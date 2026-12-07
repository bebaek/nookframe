import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createMailLog, safeMailError, type MailLogFields } from '../mail/logging.js';
import { MailStore } from '../mail/store.js';
import { syncMail, indexMail, MailCommandError } from '../mail/commands.js';
import { classifyFailure } from '../mail/diagnostics.js';

function capture() {
  const lines: string[] = [];
  const log = createMailLog({ write: line => { lines.push(line); } });
  return { log, lines, events: () => lines.map(line => JSON.parse(line)) };
}
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'mail-logging-')), store = new MailStore(root);
  store.saveAccount({ alias: 'private-name', provider: 'gmail', email: 'private-email@example.test', polling: true,
    oauth: { clientId: 'private-client', refreshToken: 'private-token', accessToken: 'private-access', expiresAt: 0 } });
  return { root, store, clean: () => rmSync(root, { recursive: true, force: true }) };
}

test('structured logging projects only safe fields, masks legacy aliases and excludes arbitrary errors', () => {
  const c = capture();
  c.log('mail.job.failed', { accountId: 'private-name', attemptId: 'private-token', errorCode: 'PRIVATE_TOKEN',
    phase: 'private-phase', signal: 'private-signal', reason: 'private-reason', nextRetryAt: 'private-date',
    durationMs: Infinity, err: new Error('private-message'), token: 'private-token', email: 'private-email' } as MailLogFields, 'warn');
  const [event] = c.events();
  assert.deepEqual(Object.keys(event).sort(), ['accountId', 'component', 'errorCode', 'event', 'level', 'service', 'slot', 'time'].sort());
  assert.match(event.accountId, /^legacy-[a-f0-9]{16}$/);
  assert.equal(event.errorCode, 'MAIL_OPERATION_FAILED');
  assert.equal(event.level, 'warn');
  assert.equal(event.service, 'nookframe');
  assert.equal(event.component, 'mail');
  assert.match(event.time, /^\d{4}-.*Z$/);
  assert.ok(!c.lines.join('').includes('private-'));
  assert.equal(safeMailError(new Error('private-token')), 'MAIL_OPERATION_FAILED');
  assert.equal(safeMailError({ code: 'PRIVATE_TOKEN' }), 'MAIL_OPERATION_FAILED');
  assert.equal(safeMailError({ code: 'MAIL_QUOTA' }), 'MAIL_QUOTA');
});

test('sync and independent index log correlated lifecycle, failures and retry deadlines without private output', async () => {
  const f = fixture(), c = capture();
  try {
    await syncMail(f.store, 'private-name', false, undefined, async () => 'private-stdout', c.log);
    const events = c.events();
    assert.deepEqual(events.map(e => e.event), ['mail.job.started', 'mail.job.phase_changed', 'mail.job.phase_changed', 'mail.job.phase_changed', 'mail.job.succeeded']);
    assert.deepEqual(events.filter(e => e.phase).map(e => e.phase), ['preparing', 'download', 'index', 'complete']);
    assert.equal(new Set(events.map(e => e.attemptId)).size, 1);
    assert.equal(events.at(-1).nextRetryAt, new Date(Date.parse(f.store.status('private-name')!.completedAt!) + 600000).toISOString());
    const failed = capture();
    await syncMail(f.store, 'private-name', false, undefined, async file => {
      if (file.endsWith('mbsync')) throw new MailCommandError(classifyFailure({ code: 1 }, '[OVERQUOTA] private-stderr private-token', false, 12, 1000));
      return '';
    }, failed.log);
    const terminal = failed.events().at(-1);
    assert.equal(terminal.event, 'mail.job.failed');
    assert.equal(terminal.errorCode, 'MAIL_QUOTA');
    assert.equal(terminal.failures, 1);
    assert.equal(Date.parse(terminal.nextRetryAt) - Date.parse(f.store.status('private-name')!.completedAt!), 24 * 3600000);
    const index = capture();
    await assert.rejects(indexMail(f.store, 'private-name', async () => { throw new Error('private-token'); }, false, index.log));
    assert.deepEqual(index.events().map(e => e.event), ['mail.job.started', 'mail.job.phase_changed', 'mail.job.failed']);
    assert.equal(index.events().at(-1).errorCode, 'INDEX_FAILED');
    assert.equal(index.events().at(-1).failures, 1);
    assert.ok(index.events().at(-1).nextRetryAt);
    for (const logs of [c, failed, index]) assert.ok(!logs.lines.join('').includes('private-'));
  } finally { f.clean(); }
});

test('paused/not-due/busy workers emit skipped instead of started/succeeded', async () => {
  const f = fixture(), c = capture();
  try {
    const account = f.store.account('private-name'); account.polling = false; f.store.saveAccount(account);
    await syncMail(f.store, account.alias, true, undefined, async () => { throw new Error('must not run'); }, c.log);
    await indexMail(f.store, account.alias, undefined, true, c.log);
    account.polling = true; f.store.saveAccount(account);
    await syncMail(f.store, account.alias, false, undefined, async () => '', () => {});
    await syncMail(f.store, account.alias, true, undefined, undefined, c.log);
    await f.store.withAccountSyncLock(account.alias, async () => {
      await syncMail(f.store, undefined, true, undefined, undefined, c.log);
    });
    assert.deepEqual(c.events().map(e => [e.event, e.reason]), [
      ['mail.job.skipped', 'paused'], ['mail.job.skipped', 'paused'], ['mail.job.skipped', 'not_due'], ['mail.job.skipped', 'locked'],
    ]);
  } finally { f.clean(); }
});

test('CLI polling changes log JSON on stderr without contaminating stdout or logging redundant changes', () => {
  const f = fixture();
  try {
    const cli = () => spawnSync(process.execPath, ['--import', 'tsx', resolve('mail/cli.ts'), 'jobs', 'pause', 'private-name'], {
      env: { ...process.env, MAIL_DIR: f.root, PUBLIC_ORIGIN: 'http://localhost:3000' }, encoding: 'utf8',
    });
    const result = cli();
    assert.equal(result.status, 0);
    assert.equal(JSON.parse(result.stdout).enabled, false);
    assert.equal(JSON.parse(result.stderr).event, 'mail.polling.changed');
    assert.ok(!result.stderr.includes('private-'));
    assert.equal(cli().stderr, '');
  } finally { f.clean(); }
});
