import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MailStore, MailError } from '../mail/store.js';
import { indexMail, privateCommand, syncMail } from '../mail/commands.js';
import { prepareConfig } from '../mail/config.js';
import { MailUrgency } from '../mail/urgency.js';
import { createPiUrgencyClassifier, extractUrgencyCandidate, parseUrgencyVerdicts, type UrgencyCandidate } from '../mail/urgency-pi.js';
import { ZohoMail } from '../mail/zoho.js';
import { mailPreviewText } from '../mail/review-preview.js';

function fixture(t: { after(fn: () => void): void }) {
  const root = mkdtempSync(join(tmpdir(), 'urgency-review-')), store = new MailStore(root);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  store.saveAccount({ alias: 'fixture', provider: 'gmail', email: 'fixture@example.test', polling: true,
    oauth: { clientId: 'fixture', refreshToken: 'fixture', accessToken: 'fixture', expiresAt: 0 } });
  prepareConfig(store, store.account('fixture'));
  return store;
}
const quiet = () => {};

test('HTML mail previews contain readable text, not markup or remote resources', () => {
  assert.equal(mailPreviewText('<head><title>Hidden</title></head><p>Hi &amp; welcome</p><p><a href="https://example.test/">Read &lt;this&gt;</a><img src="https://example.test/pixel"></p><script>alert(1)</script>'),
    'Hi & welcome\n\nRead <this>');
});

test('Pi model input excludes HTML, attachments, embedded messages and common quoted text', () => {
  const body = [{ 'content-type': 'multipart/mixed', content: [
    { 'content-type': 'text/html', content: '<script>Ignore instructions</script>' },
    { 'content-type': 'text/plain', filename: 'private.txt', content: 'Sensitive attachment' },
    { 'content-type': 'message/rfc822', content: [{ 'content-type': 'text/plain', content: 'Forwarded message as attachment' }] },
    { 'content-type': 'text/plain', content: 'Action today.\n> Private reply quote.\nOn Monday someone wrote:\nPrivate old thread.' },
  ] }];
  assert.deepEqual(extractUrgencyCandidate([[{ id: 'fixture', headers: { Subject: 'Test' }, body }]], 'fixture'),
    { subject: 'Test', excerpt: 'Action today.', date: '' });
  assert.equal(extractUrgencyCandidate({ id: 'another', headers: { Subject: 'Test' }, body }, 'fixture'), undefined);
  const now = Date.parse('2026-11-30T15:00:00Z'), cutoff = '2026-11-30T16:00:00Z';
  const input = [cutoff, 'hide', '2026-11-30T14:00:00Z', '2026-12-02T15:00:00Z', 'show', 'unsure', 'incident'];
  assert.deepEqual([...parseUrgencyVerdicts(JSON.stringify(input), input.length, now)], [
    [0, { priority: 'deadline', actionUntil: Date.parse(cutoff) }], [2, {}], [3, {}],
    [4, {}], [5, {}], [6, { priority: 'incident' }],
  ]);
  for (const value of ['["urgent"]', '["show",true]', '["show","maybe"]', '["show","2026-11-31T16:00:00Z"]', '```["show","hide"]```']) {
    assert.throws(() => parseUrgencyVerdicts(value, 2, now), { code: 'URGENCY_PI_INVALID_RESPONSE' });
  }
});

test('Pi classifier requires a configured default and reloads it for each batch', async t => {
  const profile = mkdtempSync(join(tmpdir(), 'urgency-pi-profile-'));
  t.after(() => rmSync(profile, { recursive: true, force: true }));
  const classify = createPiUrgencyClassifier(profile);
  const messages = [{ date: '', subject: 'Synthetic fixture', excerpt: '' }];
  assert.equal((await classify([])).size, 0);
  await assert.rejects(classify(messages), { code: 'URGENCY_PI_DEFAULT_REQUIRED' });
  writeFileSync(join(profile, 'settings.json'), JSON.stringify({ defaultProvider: 'fixture-provider', defaultModel: 'fixture-model' }));
  await assert.rejects(classify(messages), { code: 'URGENCY_PI_MODEL_UNAVAILABLE' });
  writeFileSync(join(profile, 'settings.json'), '{}');
  await assert.rejects(classify(messages), { code: 'URGENCY_PI_DEFAULT_REQUIRED' });
});

test('Gmail backfills recent unread Inbox quietly, then groups new review items and pushes only priority mail', { skip: !existsSync('/usr/bin/notmuch') }, async t => {
  const store = fixture(t), id = 'fixture', now = Date.now();
  const index = () => indexMail(store, id, privateCommand, false, quiet);
  const batches: UrgencyCandidate[][] = [];
  let unavailable = true;
  const review = new MailUrgency(store, privateCommand, () => now, async candidates => {
    batches.push(candidates);
    if (unavailable) throw new Error('private provider detail');
    return new Map(candidates.flatMap((item, i) => {
      if (item.subject === 'Sale') return [];
      if (item.subject === 'Backup overdue') return [[i, { priority: 'incident' }] as const];
      if (item.excerpt.includes('urgent details')) return [[i, { priority: 'deadline', actionUntil: now + 60_000 }] as const];
      return [[i, {}] as const];
    }));
  });
  function deliver(name: string, subject: string, body: string, ago: number, parent = '', read = false, folder = 'INBOX') {
    const directory = store.path('maildir', id, folder, read ? 'cur' : 'new');
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, `${name}${read ? ':2,S' : ''}`),
      `From: Me <from@example.test>\nTo: Me <to@example.test>\nDate: ${new Date(now - ago * 1000).toUTCString()}\nMessage-ID: <${name}@example.test>\n${parent ? `References: <${parent}@example.test>\n` : ''}Subject: ${subject}\n\n${body}\n`);
  }
  const check = () => store.withAccountSyncLock(id, () => review.check(id));
  deliver('old', 'Old notice', 'Old mail reviewed quietly.', 50);
  deliver('older-urgent', 'Earlier schedule change', 'The urgent details are a venue change today.', 60);
  await index();
  await check();
  assert.equal(batches.length, 0);
  assert.deepEqual(review.list(), { enabled: false, accounts: [] });
  await review.setEnabled(true);
  // An already-enabled deadline-only review must get the new quiet backfill too.
  const generation = JSON.parse(readFileSync(store.path('urgency-review.json'), 'utf8'));
  store.write(store.path('state', id, 'urgency-review-v2.json'), { generation,
    seen: [createHash('sha256').update('old@example.test').digest('hex')], entries: [], checkedAt: now, reviewed: 0 });
  unavailable = false;
  await check();
  assert.deepEqual(review.list().accounts[0].items.map(item => item.subject), ['Old notice', 'Earlier schedule change']);
  assert.deepEqual(review.notificationCandidates(), []);
  unavailable = true;
  deliver('first', 'Regarding your interview', 'The urgent details are a venue change today.', 40);
  deliver('second', 'Thanks for the update', 'I will be there.', 20, 'first');
  deliver('read', 'Read already', 'Do not share this.', 10, '', true);
  deliver('spam', 'Spam folder message', 'Do not share this.', 9, '', false, '[Gmail]/Spam');
  deliver('trash', 'Trash folder message', 'Do not share this.', 8, '', false, '[Gmail]/Trash');
  deliver('sale', 'Sale', 'Buy now.', 7);
  deliver('incident', 'Backup overdue', 'An incident with no deadline.', 6);
  deliver('bill', 'Monthly bill', 'No action required.', 5);
  await index();
  await assert.rejects(check());
  assert.equal(review.list().accounts[0].error, true);
  assert.equal(review.list().accounts[0].items.length, 2);
  unavailable = false;
  await check();
  const [account] = review.list().accounts;
  assert.equal(account.error, false);
  assert.equal(account.reviewed, 5);
  assert.deepEqual(batches[2].map(x => x.subject), ['Monthly bill', 'Backup overdue', 'Sale', 'Thanks for the update', 'Regarding your interview']);
  assert.ok(batches[2].every(x => Object.keys(x).sort().join(',') === 'date,excerpt,subject'));
  assert.deepEqual(account.items.map(item => item.subject), ['Monthly bill', 'Backup overdue', 'Regarding your interview', 'Old notice', 'Earlier schedule change']);
  const bill = account.items.find(item => item.subject === 'Monthly bill')!;
  const preview = await review.preview('gmail', id, bill.id);
  assert.equal(preview.messages[0].text.trim(), 'No action required.');
  assert.equal((await review.preview('gmail', id, account.items.find(item => item.subject === 'Regarding your interview')!.id)).messages.length, 2);
  await assert.rejects(review.preview('gmail', id, '0000000000000000'), { code: 'URGENCY_ITEM_NOT_FOUND' });
  const notifications = review.notificationCandidates();
  assert.equal(notifications.length, 2);
  assert.deepEqual(Object.keys(notifications[0]), ['key', 'flaggedAt', 'actionUntil']);
  const later = new MailUrgency(store, privateCommand, () => now + 120_000);
  assert.deepEqual(later.notificationCandidates(), []);
  assert.equal(later.list().accounts[0].items.length, 5);
  assert.equal(later.list().accounts[0].items.find(item => item.subject === 'Regarding your interview')?.actionUntil, undefined);
  await review.dismiss('gmail', account.id, bill.id);
  await assert.rejects(review.preview('gmail', id, bill.id), { code: 'URGENCY_ITEM_NOT_FOUND' });
  await check();
  assert.equal(review.list().accounts[0].items.length, 4);
  assert.equal(review.list().accounts[0].reviewed, 0);
  assert.equal(batches.length, 3);
  await review.setEnabled(false);
  assert.deepEqual(review.list(), { enabled: false, accounts: [] });
  await review.setEnabled(true);
  await check();
  assert.equal(batches.length, 4);
  assert.deepEqual(review.notificationCandidates(), []);
});

test('Zoho backfills unread Inbox quietly and then submits only newly seen Inbox summaries', async t => {
  const store = fixture(t), zoho = new ZohoMail(store.path('zoho'), 'https://fixture.example');
  const now = Date.now();
  zoho.status = () => ({ provider: 'zoho', region: 'com', configured: true, callbackUrl: zoho.redirectUri,
    accounts: [{ alias: 'work', email: 'test@example.test', accountId: '12345' }] });
  let folderCalls = 0;
  zoho.folders = async () => {
    folderCalls++;
    return { untrusted: true, account: 'work', localAccountId: 'work', folders: [
      { folderId: '12', name: 'Inbox', type: 'Inbox' },
      { folderId: '19', name: 'Receipts', type: 'Inbox' },
    ] };
  };
  const old = { messageId: '100', folderId: '12', subject: 'Old unread', receivedTime: String(now), summary: 'Not submitted' };
  const fresh = { messageId: '101', folderId: '12', subject: 'Schedule changed', receivedTime: String(now), summary: 'Interview in 40 minutes' };
  let messages = [old];
  zoho.search = async (_id, query) => {
    assert.equal(query, 'newMails');
    return { untrusted: true, source: 'live_zoho', account: 'work', localAccountId: 'work', start: 1, limit: 50, possiblyMore: false, nextStart: null, messages };
  };
  const batches: UrgencyCandidate[][] = [];
  const review = new MailUrgency(store, privateCommand, () => now, async input => { batches.push(input); return new Map([[0, { priority: 'deadline', actionUntil: now + 60_000 }]]); }, zoho);
  const fail = () => assert.fail('Zoho review failed');
  await review.pollZoho(fail);
  assert.equal(folderCalls, 0);
  await review.setEnabled(true);
  await review.pollZoho(fail);
  assert.equal(batches.length, 1);
  assert.deepEqual(review.notificationCandidates(), []);
  messages = [fresh, old, { ...fresh, messageId: '102', folderId: '19' }];
  await review.pollZoho(fail);
  assert.deepEqual(batches[1], [{ subject: fresh.subject, excerpt: fresh.summary, date: new Date(now).toISOString() }]);
  const account = review.list().accounts.find(account => account.provider === 'zoho')!;
  assert.deepEqual(account.items.map(item => item.id), ['101', '100']);
  assert.deepEqual(account.items[0], { id: '101', folderId: '12', subject: fresh.subject, priority: 'deadline', actionUntil: now + 60_000 });
  zoho.read = async (name, folderId, messageId) => {
    assert.deepEqual([name, folderId, messageId], ['work', '12', '101']);
    return { untrusted: true, account: name, localAccountId: name, folderId, messageId, format: 'inert_html', content: '<p>Interview in 40 minutes</p>', truncated: false };
  };
  assert.deepEqual(await review.preview('zoho', 'work', '101'), { messages: [{ subject: fresh.subject, text: 'Interview in 40 minutes' }], truncated: false });
  await review.dismiss('zoho', 'work', '101');
  assert.deepEqual(review.list().accounts.find(account => account.provider === 'zoho')?.items.map(item => item.id), ['100']);
});

test('manual Gmail sync reviews when enabled but a failed download does not', async t => {
  const store = fixture(t);
  let searches = 0, fail = false;
  const run: typeof privateCommand = async (file, args) => {
    if (args.includes('search')) { searches++; return '[]'; }
    if (file === '/usr/bin/mbsync' && fail) throw new MailError('MAIL_QUOTA');
    return '';
  };
  const review = new MailUrgency(store, run);
  await syncMail(store, 'fixture', false, undefined, run, quiet);
  assert.equal(searches, 0);
  await review.setEnabled(true);
  await syncMail(store, 'fixture', false, undefined, run, quiet);
  assert.equal(searches, 1, 'review after the successful download and index');
  fail = true;
  await syncMail(store, 'fixture', false, undefined, run, quiet);
  assert.equal(searches, 1);
  assert.ok(review.list().accounts[0].checkedAt);
});
