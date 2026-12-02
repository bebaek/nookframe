import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, unlinkSync } from 'node:fs';
import { MailError, type MailStore } from './store.js';
import { projectThread, type privateCommand } from './commands.js';
import { mailPreviewText } from './review-preview.js';
import { extractUrgencyCandidate, piBatchLimit, type UrgencyCandidate, type UrgencyClassifier, type ReviewVerdict } from './urgency-pi.js';
import type { ZohoMail } from './zoho.js';
import type { MailReviewPreview, UrgencyAccount, UrgencyItem, UrgencyReview } from '../shared/mail-urgency.js';

const day = 86_400_000;
const inboxLimit = 500, batchLimit = 50, retention = 7 * day;
const threadId = /^[a-f0-9]{16,64}$/;
const zohoId = /^[1-9][0-9]{0,29}$/;
// A narrow subset of Message-ID syntax; safe inside an exact id: query.
const queryableId = /^[a-zA-Z0-9.!#$%&'*+\-/=?^_`{|}~@]{1,300}$/;
const digest = (id: string) => createHash('sha256').update(id).digest('hex');
const candidateQuery = (ids: string[]) => `folder:INBOX AND tag:unread AND NOT tag:gmail-trash AND (${ids.map(id => `id:"${id}"`).join(' OR ')})`;
const short = (text: unknown, max: number) => typeof text === 'string' ? text.slice(0, max).replace(/[\p{Cc}\p{Cf}]/gu, ' ').trim() : '';
const absent = (error: unknown) => (error as NodeJS.ErrnoException)?.code === 'ENOENT';

type Entry = UrgencyItem & { flaggedAt: number; pushUntil?: number; dismissed?: true };
interface State {
  generation: string;
  seen: string[] | null;
  overflow: boolean;
  checkedAt: number | null;
  limited: boolean;
  entries: Entry[];
  reviewed: number | null;
  error?: boolean;
}

export class MailUrgency {
  constructor(private store: MailStore, private run: typeof privateCommand, private now = Date.now,
    private classify?: UrgencyClassifier, private zoho?: ZohoMail) {}
  private generation(): string | undefined {
    try {
      const value: unknown = JSON.parse(readFileSync(this.store.path('urgency-review.json'), 'utf8'));
      if (typeof value === 'string' && /^[a-f0-9-]{36}$/.test(value)) return value;
      throw new MailError('URGENCY_REVIEW_UNAVAILABLE');
    } catch (error) { if (!absent(error)) throw error; }
  }
  async setEnabled(enabled: boolean) {
    await this.store.withUrgencyConfigLock(async () => {
      const path = this.store.path('urgency-review.json');
      if (!enabled) {
        try { unlinkSync(path); } catch (error) { if (!absent(error)) throw error; }
      } else if (!this.generation()) this.store.write(path, randomUUID());
    });
  }
  private path(store: MailStore, id: string) { return store.path('state', store.accountId(id), 'urgency-review-v3.json'); }
  private read(store: MailStore, id: string, generation: string): State {
    try {
      const state = JSON.parse(readFileSync(this.path(store, id), 'utf8')) as State;
      if (state.generation === generation) {
        if ((state.seen !== null && !Array.isArray(state.seen)) || !Array.isArray(state.entries)) throw new MailError('URGENCY_REVIEW_UNAVAILABLE');
        return state;
      }
    } catch (error) { if (!absent(error)) throw error; }
    return { generation, seen: null, overflow: false, checkedAt: null, reviewed: null, limited: false, entries: [] };
  }
  private save(store: MailStore, id: string, state: State) {
    if (this.generation() === state.generation) store.write(this.path(store, id), state);
  }
  private search(id: string, output: 'messages' | 'threads', limit: number, query: string) {
    return this.run('/usr/bin/notmuch', [`--config=${this.store.path('state', id, 'notmuch-config')}`, 'search',
      '--format=json', `--output=${output}`, '--sort=newest-first', '--exclude=false', `--limit=${limit}`, '--', query], undefined, 5000);
  }
  private async snapshot(id: string, now: number) {
    const query = `folder:INBOX AND date:@${Math.floor((now - day) / 1000)}..@${Math.floor((now + 300_000) / 1000)}`;
    const ids: unknown = JSON.parse(await this.search(id, 'messages', inboxLimit + 1, query));
    if (!Array.isArray(ids) || !ids.every(id => typeof id === 'string')) throw new MailError('URGENCY_REVIEW_UNAVAILABLE');
    return { ids: ids.slice(0, inboxLimit).filter(id => queryableId.test(id)) as string[], overflow: ids.length > inboxLimit };
  }
  private async gmailCandidates(id: string, fresh: string[]) {
    if (!fresh.length) return { candidates: [], skipped: false };
    const matches: unknown = JSON.parse(await this.search(id, 'messages', piBatchLimit + 1, candidateQuery(fresh)));
    const available = new Set(fresh);
    if (!Array.isArray(matches) || matches.some(message => typeof message !== 'string' || !available.has(message))) throw new MailError('URGENCY_REVIEW_UNAVAILABLE');
    const candidates: (UrgencyCandidate & { id: string })[] = [];
    let skipped = matches.length > piBatchLimit;
    for (const message of matches.slice(0, piBatchLimit)) {
      try {
        const raw = await this.run('/usr/bin/notmuch', [`--config=${this.store.path('state', id, 'notmuch-config')}`, 'show',
          '--format=json', '--body=true', '--entire-thread=false', '--decrypt=false', '--', `id:"${message}"`], undefined, 2000);
        const item = extractUrgencyCandidate(JSON.parse(raw), message);
        if (item) candidates.push({ id: message, ...item });
        else skipped = true;
      } catch { skipped = true; }
    }
    return { candidates, skipped };
  }
  private accounts() {
    const gmail = this.store.accounts().map(account => ({ provider: 'gmail' as const, id: account.alias,
      alias: this.store.accountLabel(account.alias), polling: account.polling, store: this.store }));
    return [...gmail, ...this.zohoAccounts()];
  }
  private zohoAccounts() {
    if (!this.zoho) return [];
    const store = this.zoho.store;
    return this.zoho.status().accounts.map(account => ({ provider: 'zoho' as const, id: account.localAccountId ?? account.alias,
      alias: account.alias, polling: true, store }));
  }
  list(): UrgencyReview {
    const generation = this.generation(), cutoff = this.now() - retention;
    if (!generation) return { enabled: false, accounts: [] };
    const accounts = this.accounts().map(({ store, ...account }): UrgencyAccount => {
      const state = this.read(store, account.id, generation);
      return { ...account, checkedAt: state.checkedAt, reviewed: state.reviewed, error: !!state.error, limited: state.limited,
        items: state.entries.filter(entry => !entry.dismissed && entry.flaggedAt > cutoff).map(({ id, subject, folderId, priority, actionUntil }) => ({
          id, subject, folderId, ...(priority === 'incident' ? { priority } : actionUntil && actionUntil > this.now() ? { priority, actionUntil } : {}),
        })) };
    });
    return { enabled: true, accounts };
  }
  notificationCandidates() {
    const generation = this.generation(), now = this.now();
    if (!generation) return [];
    return this.accounts().flatMap(({ store, provider, id }) => this.read(store, id, generation).entries
      .flatMap(entry => !entry.dismissed && entry.pushUntil && entry.pushUntil > now
        ? [{ key: digest(`${provider}:${id}:${entry.id}`), flaggedAt: entry.flaggedAt, actionUntil: entry.pushUntil }] : []));
  }
  async preview(provider: 'gmail' | 'zoho', id: string, item: string): Promise<MailReviewPreview> {
    const account = this.list().accounts.find(account => account.provider === provider && account.id === id);
    const listed = account?.items.find(entry => entry.id === item);
    if (!listed) throw new MailError('URGENCY_ITEM_NOT_FOUND');
    if (provider === 'zoho' && this.zoho && listed.folderId && zohoId.test(item)) {
      const message = await this.zoho.read(id, listed.folderId, item);
      const text = mailPreviewText(message.content);
      return { messages: [{ subject: listed.subject, text: text.slice(0, 10000) }], truncated: message.truncated || text.length > 10000 };
    }
    if (provider !== 'gmail' || !threadId.test(item)) throw new MailError('URGENCY_ITEM_NOT_FOUND');
    const raw = await this.run('/usr/bin/notmuch', [`--config=${this.store.path('state', id, 'notmuch-config')}`, 'show',
      '--format=json', '--body=true', '--include-html', '--decrypt=false', '--entire-thread=false', '--',
      `thread:${item} AND folder:INBOX AND NOT tag:gmail-trash`], undefined, 5000);
    const { messages, truncated } = projectThread(JSON.parse(raw), true);
    if (!messages.length) throw new MailError('URGENCY_ITEM_NOT_FOUND');
    return { truncated, messages: messages.map(message => ({ subject: String(message.subject), from: String(message.from),
      date: String(message.date), text: message.format === 'text' ? String(message.text) : mailPreviewText(String(message.text)) })) };
  }
  async dismiss(provider: 'gmail' | 'zoho', id: string, item: string) {
    const generation = this.generation();
    if (!generation || !(provider === 'gmail' ? threadId : zohoId).test(item)) throw new MailError('URGENCY_ITEM_NOT_FOUND');
    const account = this.accounts().find(account => account.provider === provider && account.id === id);
    if (!account) throw new MailError('URGENCY_ITEM_NOT_FOUND');
    await account.store.withAccountUrgencyLock(id, async () => {
      const state = this.read(account.store, id, generation);
      const entry = state.entries.find(entry => entry.id === item && entry.flaggedAt > this.now() - retention);
      if (!entry) throw new MailError('URGENCY_ITEM_NOT_FOUND');
      entry.dismissed = true;
      this.save(account.store, id, state);
    });
  }
  private async runModel(generation: string, candidates: UrgencyCandidate[]) {
    if (!candidates.length || this.generation() !== generation) return new Map<number, ReviewVerdict>();
    if (!this.classify) throw new MailError('URGENCY_PI_DEFAULT_REQUIRED');
    return this.classify(candidates.map(({ subject, excerpt, date }) => ({ subject, excerpt, date })));
  }
  private finish(store: MailStore, id: string, state: State, ids: string[], now: number, overflow: boolean,
    limited: boolean, count: number, added: UrgencyItem[]) {
    const existing = new Map(state.entries.filter(entry => entry.flaggedAt > now - retention).map(entry => [entry.id, entry]));
    const saved = new Map<string, Entry>();
    const flaggedAt = this.now();
    const priority = (item?: UrgencyItem) => item?.priority === 'incident' || (item?.actionUntil ?? 0) > flaggedAt;
    for (const item of added) {
      const previous = saved.get(item.id) ?? existing.get(item.id);
      // Group Gmail threads without letting a routine reply mask a priority item.
      if (previous && (previous.dismissed || priority(previous) || !priority(item))) continue;
      existing.delete(item.id);
      const pushUntil = state.seen === null ? undefined : item.priority === 'incident' ? flaggedAt + 120_000 : item.actionUntil;
      saved.set(item.id, { ...item, flaggedAt, pushUntil });
    }
    this.save(store, id, { generation: state.generation, seen: ids.map(digest), overflow, limited,
      checkedAt: now, reviewed: count, entries: [...saved.values(), ...existing.values()].slice(0, batchLimit) });
  }
  // Called while holding the sync lock, only after successful Gmail sync and indexing.
  async check(id: string) {
    const generation = this.generation();
    if (!generation) return;
    await this.store.withAccountUrgencyLock(id, async () => {
      const state = this.read(this.store, id, generation), now = this.now();
      try {
        const { ids, overflow } = await this.snapshot(id, now);
        const seen = new Set(state.seen);
        const fresh = !overflow && !state.overflow ? ids.filter(id => !seen.has(digest(id))) : [];
        const { candidates, skipped } = await this.gmailCandidates(id, fresh.slice(0, batchLimit));
        const flagged = await this.runModel(generation, candidates);
        const added: UrgencyItem[] = [];
        for (const [i, verdict] of flagged) {
          const item = candidates[i];
          if (!item) continue;
          const threads: unknown = JSON.parse(await this.search(id, 'threads', 1, `id:"${item.id}"`));
          const thread = Array.isArray(threads) ? threads[0] : undefined;
          if (typeof thread === 'string' && threadId.test(thread)) added.push({ id: thread, subject: item.subject || '(No subject)', ...verdict });
        }
        this.finish(this.store, id, state, ids, now, overflow, overflow || state.overflow || skipped || fresh.length > batchLimit, candidates.length, added);
      } catch (error) {
        this.save(this.store, id, { ...state, error: true });
        throw error;
      }
    });
  }
  async pollZoho(onFailure: () => void) {
    const generation = this.generation(), zoho = this.zoho;
    if (!generation || !zoho) return;
    for (const { id, store } of this.zohoAccounts()) {
      if (this.generation() !== generation) return;
      try {
        await store.withAccountUrgencyLock(id, async () => {
          const state = this.read(store, id, generation), now = this.now();
          try {
            const { folders } = await zoho.folders(id);
            // Zoho may label multiple folders as type Inbox. Prefer the exact name.
            const named = folders.filter(folder => folder.name.toLowerCase() === 'inbox');
            const inboxes = named.length ? named : folders.filter(folder => folder.type.toLowerCase() === 'inbox');
            if (inboxes.length !== 1) throw new MailError('URGENCY_ZOHO_INBOX_UNAVAILABLE');
            const { messages, possiblyMore } = await zoho.search(id, 'newMails', 1, batchLimit);
            const inbox = messages.filter(message => message.folderId === inboxes[0].folderId);
            const seen = new Set(state.seen);
            const fresh = inbox.flatMap(message => {
              const rawDate = message.receivedTime ?? message.receivedtime ?? '';
              const time = /^\d{13}$/.test(rawDate) ? Number(rawDate) : Date.parse(rawDate);
              if (!Number.isFinite(time) || time < now - day || time > now + 300_000 || seen.has(digest(message.messageId))) return [];
              // Zoho supplies an API summary. Skip it if it resembles markup.
              const excerpt = /<[^>]+>/.test(message.summary ?? '') ? '' : short(message.summary, 800);
              const subject = short(message.subject, 300);
              if (!subject && !excerpt) return [];
              return [{ id: message.messageId, folderId: message.folderId, subject, excerpt, date: new Date(time).toISOString() }];
            });
            const candidates = fresh.slice(0, piBatchLimit);
            const flagged = await this.runModel(generation, candidates);
            const added = [...flagged].flatMap(([i, verdict]) => {
              const item = candidates[i];
              return item ? [{ id: item.id, subject: item.subject || '(No subject)', folderId: item.folderId, ...verdict }] : [];
            });
            this.finish(store, id, state, inbox.map(message => message.messageId), now, false, possiblyMore || fresh.length > piBatchLimit, candidates.length, added);
          } catch (error) {
            this.save(store, id, { ...state, error: true });
            throw error;
          }
        });
      } catch { onFailure(); }
    }
  }
}
