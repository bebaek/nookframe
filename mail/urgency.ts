import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, unlinkSync } from 'node:fs';
import { MailError, type MailStore } from './store.js';
import type { privateCommand } from './commands.js';
import type { UrgencyAccount, UrgencyItem, UrgencyReason } from '../shared/mail-urgency.js';

const day = 86_400_000;
const inboxLimit = 500, batchLimit = 50, retention = 7 * day;
const threadId = /^[a-f0-9]{16,64}$/;
// A deliberately narrow subset of Message-ID syntax; safe inside an exact id: query.
const queryableId = /^[a-zA-Z0-9.!#$%&'*+\-/=?^_`{|}~@]{1,300}$/;
const digest = (id: string) => createHash('sha256').update(id).digest('hex');

type Entry = UrgencyItem & { flaggedAt: number; dismissed?: true };
interface State {
  version: 1;
  seen: string[];
  overflow: boolean;
  checkedAt: number | null;
  limited: boolean;
  entries: Entry[];
}

export function urgencyReason(subject: string): UrgencyReason | undefined {
  // Text only. No model, tools, HTML, attachment reads, or network requests.
  if (/\b(?:sale|discount|offer|deal|coupon|exclusive|promo|unsubscribe|newsletter|last chance|verify your account|password|gift card)\b/i.test(subject)) return;
  if (/\b(?:today|tonight|tomorrow|this (?:morning|afternoon|evening))\b/i.test(subject) &&
      /\b(?:appointment|meeting|flight|train|interview|reservation)\b/i.test(subject) &&
      /\b(?:cancel(?:l?ed|lation)|rescheduled|delayed|moved)\b/i.test(subject)) return 'schedule-change';
  if (/\b(?:due (?:today|tonight)|deadline (?:is )?(?:today|tonight)|by (?:end of day|midnight tonight))\b/i.test(subject) &&
      /\b(?:application|enrollment|registration|appeal|filing|documents|paperwork)\b/i.test(subject)) return 'time-sensitive-deadline';
}

export class MailUrgency {
  constructor(private store: MailStore, private run: typeof privateCommand, private now = Date.now) {}
  private path(id: string) { return this.store.path('state', this.store.accountId(id), 'urgency-review.json'); }
  private read(id: string): State | undefined {
    try {
      const state = JSON.parse(readFileSync(this.path(id), 'utf8')) as State;
      if (state.version !== 1 || !Array.isArray(state.seen) || !Array.isArray(state.entries)) throw new Error();
      return state;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw new MailError('URGENCY_REVIEW_UNAVAILABLE');
    }
  }
  private search(id: string, output: 'messages' | 'summary', limit: number, query: string) {
    return this.run('/usr/bin/notmuch', [`--config=${this.store.path('state', id, 'notmuch-config')}`, 'search',
      '--format=json', `--output=${output}`, '--sort=newest-first', '--exclude=false', `--limit=${limit}`, '--', query], undefined, 5000);
  }
  private async snapshot(id: string, now: number) {
    const query = `folder:INBOX AND date:@${Math.floor((now - day) / 1000)}..@${Math.floor((now + 300_000) / 1000)}`;
    const ids: unknown = JSON.parse(await this.search(id, 'messages', inboxLimit + 1, query));
    if (!Array.isArray(ids) || !ids.every(id => typeof id === 'string')) throw new MailError('URGENCY_REVIEW_UNAVAILABLE');
    return { ids: ids.slice(0, inboxLimit).filter(id => queryableId.test(id)) as string[], overflow: ids.length > inboxLimit };
  }
  list(): UrgencyAccount[] {
    const cutoff = this.now() - retention;
    return this.store.accounts().map(account => {
      const id = account.alias, state = this.read(id);
      return { id, alias: this.store.accountLabel(id), polling: account.polling, enabled: !!state,
        ready: !!this.store.indexStatus(id)?.lastSuccess, checkedAt: state?.checkedAt ?? null, limited: !!state?.limited,
        items: (state?.entries ?? []).filter(entry => !entry.dismissed && entry.flaggedAt > cutoff)
          .map(({ thread, subject, timestamp, reason }) => ({ thread, subject, timestamp, reason })) };
    });
  }
  async setEnabled(id: string, enabled: boolean) {
    id = this.store.account(id).alias;
    await this.store.withAccountUrgencyLock(id, async () => {
      if (!enabled) {
        try { unlinkSync(this.path(id)); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
        return;
      }
      if (this.read(id)) return;
      if (!this.store.indexStatus(id)?.lastSuccess) throw new MailError('INDEX_ACCOUNT_FIRST');
      const { ids, overflow } = await this.snapshot(id, this.now());
      mkdirSync(this.store.path('state', id), { recursive: true, mode: 0o700 });
      this.store.write(this.path(id), { version: 1, seen: ids.map(digest), overflow, limited: overflow, checkedAt: null, entries: [] } satisfies State);
    });
  }
  async dismiss(id: string, thread: string) {
    if (!threadId.test(thread)) throw new MailError('INVALID_MAIL_REFERENCE');
    id = this.store.account(id).alias;
    await this.store.withAccountUrgencyLock(id, async () => {
      const state = this.read(id);
      const entry = state?.entries.find(item => item.thread === thread);
      if (!state || !entry || entry.flaggedAt <= this.now() - retention) throw new MailError('URGENCY_ITEM_NOT_FOUND');
      entry.dismissed = true;
      this.store.write(this.path(id), state);
    });
  }
  // Called under the sync lock only after successful scheduled download + index
  // (or its deferred index retry). The separate lock serializes local feedback.
  async check(id: string) {
    if (!this.read(id)) return;
    await this.store.withAccountUrgencyLock(id, async () => {
      const state = this.read(id);
      if (!state) return;
      const now = this.now(), { ids, overflow } = await this.snapshot(id, now);
      const seen = new Set(state.seen);
      const fresh = ids.filter(id => !seen.has(digest(id)));
      const entries = state.entries.filter(item => item.flaggedAt > now - retention);
      const existing = new Set(entries.map(item => item.thread));
      if (!overflow && !state.overflow && fresh.length) {
        const query = `folder:INBOX AND tag:unread AND NOT tag:gmail-trash AND (${fresh.slice(0, batchLimit).map(id => `id:"${id}"`).join(' OR ')})`;
        const summaries: unknown = JSON.parse(await this.search(id, 'summary', batchLimit, query));
        if (!Array.isArray(summaries)) throw new MailError('URGENCY_REVIEW_UNAVAILABLE');
        const added: Entry[] = [];
        for (const item of summaries.slice(0, batchLimit)) {
          if (typeof item?.thread !== 'string' || !threadId.test(item.thread) || existing.has(item.thread) ||
              typeof item.subject !== 'string' || !Number.isSafeInteger(item.timestamp)) continue;
          const subject = item.subject.slice(0, 300).replace(/[\p{Cc}\p{Cf}]/gu, ' ').trim();
          const reason = urgencyReason(subject);
          if (!reason) continue;
          existing.add(item.thread);
          added.push({ thread: item.thread, subject, timestamp: item.timestamp, reason, flaggedAt: now });
        }
        entries.unshift(...added);
      }
      this.store.write(this.path(id), { version: 1, seen: ids.map(digest), overflow, checkedAt: now,
        limited: overflow || state.overflow || fresh.length > batchLimit, entries: entries.slice(0, 50) } satisfies State);
    });
  }
}
