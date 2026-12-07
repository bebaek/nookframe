import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { EventEmitter, once } from 'node:events';
import { execFileSync } from 'node:child_process';
import { MailStore } from '../mail/store.js';
import { syncMail, indexMail } from '../mail/commands.js';

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'mail-concurrency-'));
  const store = new MailStore(root);
  for (const alias of ['first', 'second', 'third']) store.saveAccount({ alias, provider: 'gmail', email: `${alias}@example.test`, polling: true,
    oauth: { clientId: 'fixture', refreshToken: 'fixture', accessToken: 'fixture', expiresAt: 0 } });
  return { store, clean: () => rmSync(root, { recursive: true, force: true }) };
}

test('account locks exclude same-account sync/index across store instances, not other accounts', async () => {
  const f = fixture(), other = new MailStore(f.store.root);
  try {
    await f.store.withAccountSyncLock('first', async () => {
      assert.equal(await other.accountSyncLocked('first'), true);
      assert.equal(await other.accountSyncLocked('second'), false);
      const cli = (...args: string[]) => JSON.parse(execFileSync(process.execPath,
        ['--import', 'tsx', resolve('mail/cli.ts'), ...args], {
          env: { ...process.env, MAIL_DIR: f.store.root, PUBLIC_ORIGIN: 'http://localhost:3000' }, encoding: 'utf8',
        }));
      const report = cli('jobs', 'status');
      assert.equal(report.syncLockHeld, true);
      assert.deepEqual(report.jobs.map((job: { syncLockHeld: boolean }) => job.syncLockHeld), [true, false, false]);
      assert.equal(cli('diagnose', 'first').syncLockHeld, true);
      assert.equal(cli('diagnose', 'second').syncLockHeld, false);
      assert.equal(cli('jobs', 'status', 'second').syncLockHeld, false);
      await assert.rejects(syncMail(other, 'first'), /MAIL_BUSY/);
      await assert.rejects(indexMail(other, 'first'), /MAIL_BUSY/);
      const result = await syncMail(other, undefined, false, undefined, async () => '');
      assert.deepEqual(result.results.map(r => [r.account, r.status]), [['first', 'busy'], ['second', 'ok'], ['third', 'ok']]);
      assert.equal(other.status('first'), undefined);
      await indexMail(other, 'second', async () => '');
    });
    assert.equal(await other.accountSyncLocked('first'), false);
  } finally { f.clean(); }
});

test('different account downloads overlap while same-account index is excluded', async () => {
  const f = fixture();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const started = new EventEmitter();
  const first = syncMail(f.store, 'first', false, undefined, async file => {
    if (file.endsWith('mbsync')) { started.emit('download'); await gate; }
    return '';
  });
  try {
    await once(started, 'download');
    const second = await syncMail(f.store, 'second', false, undefined, async () => '');
    assert.equal(second.results[0].status, 'ok');
    assert.equal(await f.store.accountSyncLocked('first'), true);
    await assert.rejects(indexMail(f.store, 'first'), /MAIL_BUSY/);
  } finally { release(); await first; f.clean(); }
});
