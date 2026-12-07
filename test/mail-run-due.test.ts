import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { mailRuntime } from '../mail/runtime.js';
import { MailAccounts } from '../mail/account-registry.js';
import { gmailAdapter } from '../mail/providers.js';
import { syncMail } from '../mail/commands.js';

function fixture(t: { after(fn: () => void): void }) {
  const root = mkdtempSync(join(tmpdir(), 'mail-scheduler-registry-'));
  const previous = { MAIL_DIR: process.env.MAIL_DIR, GOOGLE_DIR: process.env.GOOGLE_DIR, PUBLIC_ORIGIN: process.env.PUBLIC_ORIGIN };
  process.env.MAIL_DIR = join(root, 'mail');
  process.env.GOOGLE_DIR = join(root, 'google');
  process.env.PUBLIC_ORIGIN = 'https://fixture.example';
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  });
  const runtime = mailRuntime();
  runtime.store.saveAccount({ alias: 'original', provider: 'gmail', email: 'fixture@example.test', polling: false,
    oauth: { clientId: 'fixture.apps.googleusercontent.com', refreshToken: 'fixture-refresh', accessToken: 'fixture-access', expiresAt: 0 } });
  return runtime;
}

test('mail runtime resolves stable IDs after migration, rename and restart', async t => {
  const { store } = fixture(t);
  const accounts = new MailAccounts(store.registry!, [gmailAdapter(store)]);
  await accounts.migrate();
  const id = accounts.resolve('original').account.id;
  await accounts.rename(id, 'renamed');
  assert.throws(() => store.registry!.resolve('original'), /ACCOUNT_NOT_CONNECTED/);
  const account = store.account(id); account.polling = true; store.saveAccount(account);
  // Restart the composition root used by server/main.ts and mail/cli.ts.
  const restarted = mailRuntime();
  assert.equal(restarted.store.accounts()[0].alias, id);
  assert.equal(restarted.store.accountLabel(id), 'renamed');
  await accounts.rename(id, 'renamed-again');
  account.polling = false; store.saveAccount(account);
  const child = spawnSync(process.execPath, [resolve('dist/mail/cli.js'), 'sync', id, '--scheduled'], { encoding: 'utf8' });
  assert.equal(child.status, 0, child.stdout + child.stderr);
  assert.deepEqual(JSON.parse(child.stdout), { results: [] });
  const skipped = JSON.parse(child.stderr);
  assert.equal(skipped.event, 'mail.job.skipped');
  assert.equal(skipped.reason, 'paused');
  assert.equal(skipped.accountId, id);
  assert.equal(store.path('maildir', id), join(store.root, 'maildir', 'original'));
});

test('run-due accepts a paused stable ID, honors auth blocks, and preserves the legacy flag', async t => {
  const { store } = fixture(t);
  const accounts = new MailAccounts(store.registry!, [gmailAdapter(store)]);
  await accounts.migrate();
  const id = accounts.resolve('original').account.id;
  await accounts.rename(id, 'renamed');
  const now = new Date().toISOString();
  store.write(store.path('state', `${id}.json`), { status: 'failed', attemptedAt: now, completedAt: now, error: 'RECONNECT_ACCOUNT' });
  const result = spawnSync(process.execPath, [resolve('dist/mail/cli.js'), 'run-due', id], { encoding: 'utf8', timeout: 5000 });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { skipped: true });
  const receipt = (...args: string[]) => spawnSync(process.execPath, [resolve('dist/mail/cli.js'), 'run-due', ...args, '--receipt'], { encoding: 'utf8', timeout: 5000 });
  assert.deepEqual(JSON.parse(receipt(id).stdout), { outcome: 'auth_blocked' });
  const missing = receipt('original');
  assert.equal(missing.status, 1);
  assert.deepEqual(JSON.parse(missing.stdout), { outcome: 'check_failed' });
  assert.equal(store.account(id).polling, false);
  assert.equal(store.status(id)?.error, 'RECONNECT_ACCOUNT');
  store.write(store.path('state', `${id}.json`), { status: 'failed', attemptedAt: '2020-01-01T00:00:00Z', completedAt: '2020-01-01T00:00:00Z', error: 'SYNC_FAILED' });
  const executed: string[] = [];
  const sync = await syncMail(store, id, true, undefined, async file => { executed.push(file); return ''; }, () => {}, true);
  assert.equal(sync.results[0].status, 'ok');
  assert.deepEqual(executed, ['/usr/bin/mbsync', '/usr/bin/notmuch']);
  assert.deepEqual(JSON.parse(receipt(id).stdout), { outcome: 'not_due' });
  assert.equal(store.account(id).polling, false);
});

test('scheduled CLI reports account-resolution failures on stderr without starting a job or exposing private state', async t => {
  const { store } = fixture(t);
  const accounts = new MailAccounts(store.registry!, [gmailAdapter(store)]);
  await accounts.migrate();
  const id = accounts.resolve('original').account.id;
  await accounts.rename(id, 'renamed');
  const attemptId = '12345678-1234-1234-1234-123456789abc';
  for (const work of ['sync', 'index']) {
    const result = spawnSync(process.execPath, [resolve('dist/mail/cli.js'), work, 'original', '--scheduled'], {
      env: { ...process.env, NOOKFRAME_MAIL_ATTEMPT_ID: attemptId }, encoding: 'utf8',
    });
    assert.equal(result.status, 1);
    assert.equal(JSON.parse(result.stdout).error, 'ACCOUNT_NOT_CONNECTED');
    const event = JSON.parse(result.stderr);
    assert.equal(event.event, 'mail.worker.failed');
    assert.equal(event.work, work);
    assert.equal(event.errorCode, 'ACCOUNT_NOT_CONNECTED');
    assert.equal(event.attemptId, attemptId);
    assert.equal(event.scheduled, true);
    assert.match(event.accountId, /^legacy-/);
    for (const privateValue of ['original', 'fixture-refresh', 'fixture-access', 'fixture@example.test', store.root]) {
      assert.ok(!result.stderr.includes(privateValue), `logs must not contain ${privateValue}`);
    }
  }
});

test('run-due also accepts a legacy alias before registry migration', async t => {
  const { store } = fixture(t);
  assert.equal(store.registry!.enabled, false);
  await store.withAccountSyncLock('original', async () => {
    const child = spawnSync(process.execPath, [resolve('dist/mail/cli.js'), 'run-due', 'original', '--receipt'], { encoding: 'utf8' });
    assert.equal(child.status, 0, child.stdout + child.stderr);
    assert.deepEqual(JSON.parse(child.stdout), { outcome: 'busy' });
  });
});
