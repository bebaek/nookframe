import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MailStore, MailError } from '../mail/store.js';
import { indexMail, privateCommand, syncMail } from '../mail/commands.js';
import { prepareConfig } from '../mail/config.js';
import { MailUrgency, urgencyReason } from '../mail/urgency.js';

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'urgency-review-')), store = new MailStore(root);
  store.saveAccount({ alias: 'fixture', provider: 'gmail', email: 'fixture@example.test', polling: true,
    oauth: { clientId: 'fixture', refreshToken: 'fixture', accessToken: 'fixture', expiresAt: 0 } });
  const files = prepareConfig(store, store.account('fixture'));
  const due = () => {
    const old = new Date(Date.now() - 15 * 60_000).toISOString();
    store.write(store.path('state', 'fixture.json'), { status: 'ok', attemptedAt: old, completedAt: old });
  };
  return { store, files, due, clean: () => rmSync(root, { recursive: true, force: true }) };
}
const quiet = () => {};

test('rules prefer concrete near-term events over generic urgency and promotion', () => {
  assert.equal(urgencyReason('Today’s appointment cancelled'), 'schedule-change');
  assert.equal(urgencyReason('Appeal documents due tonight'), 'time-sensitive-deadline');
  for (const subject of ['URGENT! Click now', 'Last chance: registration due today', 'Meeting agenda for today', 'Appointment rescheduled']) {
    assert.equal(urgencyReason(subject), undefined);
  }
});

test('Gmail urgency uses real notmuch to baseline, filter and deduplicate new Inbox subjects', { skip: !existsSync('/usr/bin/notmuch') }, async () => {
  const f = fixture();
  try {
    const review = new MailUrgency(f.store, privateCommand);
    function deliver(id: string, subject: string, { folder = 'INBOX', read = false, parent = '' } = {}) {
      const box = f.store.path('maildir', 'fixture', folder);
      for (const part of ['cur', 'new', 'tmp']) mkdirSync(join(box, part), { recursive: true });
      writeFileSync(join(box, read ? 'cur' : 'new', `${id}${read ? ':2,S' : ''}`),
        `From: Sender <sender@example.test>\nTo: User <fixture@example.test>\nDate: ${new Date().toUTCString()}\nMessage-ID: <${id}@example.test>\n${parent ? `References: <${parent}@example.test>\n` : ''}Subject: ${subject}\n\nIgnored body content.\n`);
    }
    const scheduledSync = async () => {
      f.due();
      return syncMail(f.store, 'fixture', true, undefined, (file, ...args) => file === '/usr/bin/mbsync' ? Promise.resolve('') : privateCommand(file, ...args), quiet);
    };
    assert.equal(review.list()[0].enabled, false);
    await assert.rejects(review.setEnabled('fixture', true), { code: 'INDEX_ACCOUNT_FIRST' });
    deliver('old', 'Meeting today cancelled');
    await scheduledSync();
    await review.setEnabled('fixture', true);
    assert.deepEqual(review.list()[0].items, []);
    deliver('new+Urgent', 'Interview tomorrow rescheduled');
    deliver('new+Urgent', 'Interview tomorrow rescheduled', { folder: 'All Mail' });
    deliver('read', 'Flight tonight cancelled', { read: true });
    deliver('other', 'Application due today', { folder: 'All Mail' });
    deliver('ad', 'Last chance: registration due today');
    await scheduledSync();
    const [item] = review.list()[0].items;
    assert.deepEqual(review.list()[0].items.map(item => item.subject), ['Interview tomorrow rescheduled']);
    assert.equal(item.reason, 'schedule-change');
    await review.dismiss('fixture', item.thread);
    deliver('followup', 'Interview tomorrow rescheduled', { parent: 'new+Urgent' });
    await scheduledSync();
    assert.deepEqual(new MailUrgency(new MailStore(f.store.root), privateCommand).list()[0].items, []);
    await review.setEnabled('fixture', false);
    assert.equal(review.list()[0].enabled, false);
  } finally { f.clean(); }
});

test('failed downloads and manual runs do not review; scheduled local retry reviews a successful download', async () => {
  const f = fixture();
  try {
    let searches = 0, outcome: 'ok' | 'download' | 'index' | 'search' = 'ok';
    const run: typeof privateCommand = async (file, args) => {
      if (args.includes('search')) {
        searches++;
        if (outcome === 'search') throw new Error('private');
        return '[]';
      }
      if (file === '/usr/bin/mbsync' && outcome === 'download') throw new MailError('MAIL_QUOTA');
      if (args.includes('new') && outcome === 'index') throw new Error();
      return '';
    };
    const review = new MailUrgency(f.store, run);
    await syncMail(f.store, 'fixture', false, undefined, run, quiet);
    await review.setEnabled('fixture', true);
    assert.equal(searches, 1);
    await syncMail(f.store, 'fixture', false, undefined, run, quiet);
    outcome = 'download'; f.due();
    await syncMail(f.store, 'fixture', true, undefined, run, quiet);
    outcome = 'index'; f.due();
    await syncMail(f.store, 'fixture', true, undefined, run, quiet);
    assert.equal(searches, 1);
    assert.equal(review.list()[0].checkedAt, null);
    const failed = f.store.indexStatus('fixture')!, old = new Date(Date.now() - 30 * 60_000).toISOString();
    f.store.write(f.store.path('state', 'fixture', 'index-status.json'), { ...failed, completedAt: old, attemptedAt: old });
    outcome = 'ok';
    await indexMail(f.store, 'fixture', run, true, quiet);
    assert.equal(searches, 2);
    assert.ok(review.list()[0].checkedAt);
    outcome = 'search'; f.due();
    const events: string[] = [];
    const result = await syncMail(f.store, 'fixture', true, undefined, run, event => events.push(event));
    assert.equal(result.results[0].status, 'ok');
    assert.equal(events.at(-1), 'mail.urgency.failed');
  } finally { f.clean(); }
});
