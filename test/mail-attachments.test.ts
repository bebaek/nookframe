import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MailStore } from '../mail/store.js';
import { attachments } from '../mail/attachments.js';

test('local notmuch attachment selection and exclusive bounded export', { skip: !existsSync('/usr/bin/notmuch') }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'mail-attachments-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const inbox = join(root, 'mail'), config = join(root, 'config'), out = join(root, 'receipt');
  mkdirSync(inbox);
  writeFileSync(config, `[database]\npath=${inbox}\n[user]\nname=Test\nprimary_email=test@example.org\n`);
  const id = 'receipt@example.org', bytes = Buffer.from([0, 255, 128, 10]);
  const part = (b: Buffer) => `--p\nContent-Type: application/pdf\nContent-Disposition: attachment; filename="../../receipt.pdf"\nContent-Transfer-Encoding: base64\n\n${b.toString('base64')}\n`;
  writeFileSync(join(inbox, 'receipt'), `From: test@example.org\nSubject: Receipt\nMessage-ID: <${id}>\nMIME-Version: 1.0\nContent-Type: multipart/mixed; boundary=p\n\n--p\nContent-Type: text/plain\n\nBody\n${part(bytes)}${part(Buffer.alloc(10 * 1024 * 1024 + 1))}--p--\n`);
  execFileSync('/usr/bin/notmuch', [`--config=${config}`, 'new', '--quiet']);
  const result = await attachments(config, id);
  assert.deepEqual(result.attachments?.map(p => p.id), [3, 4]);
  await assert.rejects(attachments(config, 'id:x OR *'));
  await assert.rejects(attachments(config, 'absent@example.org'));
  await assert.rejects(attachments(config, id, { part: '2', path: out }), /ATTACHMENT_NOT_FOUND/);
  await assert.rejects(attachments(config, id, { part: '4', path: out }), /TOO_LARGE/);
  assert.ok(!existsSync(out));
  await attachments(config, id, { part: '3', path: out });
  assert.deepEqual(readFileSync(out), bytes);
  assert.equal(statSync(out).mode & 0o777, 0o600);
  await assert.rejects(attachments(config, id, { part: '3', path: out }), /EEXIST/);
  symlinkSync(join(root, 'absent'), out + '-link');
  await assert.rejects(attachments(config, id, { part: '3', path: out + '-link' }), /EEXIST/);
  assert.ok(!existsSync(join(root, 'absent')));
});

test('CLI selects one account index and excludes parts inside encrypted MIME', { skip: !existsSync('/usr/bin/notmuch') }, t => {
  const root = mkdtempSync(join(tmpdir(), 'mail-attachment-accounts-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const mailDir = join(root, 'mail'), store = new MailStore(mailDir);
  const id = 'shared@example.org';
  for (const alias of ['first', 'second']) {
    store.saveAccount({ alias, provider: 'gmail', email: `${alias}@example.org`, polling: false, oauth: { clientId: 'fixture', refreshToken: 'fixture', accessToken: 'fixture', expiresAt: 0 } });
    const inbox = store.path('maildir', alias), state = store.path('state', alias);
    mkdirSync(inbox); mkdirSync(state);
    const config = join(state, 'notmuch-config');
    writeFileSync(config, `[database]\npath=${inbox}\n[user]\nname=Test\nprimary_email=${alias}@example.org\n`);
    writeFileSync(join(inbox, 'fixture'), [
      'From: fixture@example.org', `Message-ID: <${id}>`, 'Subject: fixture', 'MIME-Version: 1.0',
      'Content-Type: multipart/mixed; boundary=outer', '', '--outer',
      'Content-Type: multipart/encrypted; protocol="application/pgp-encrypted"; boundary=inner', '', '--inner',
      'Content-Type: application/pgp-encrypted', '', 'Version: 1', '--inner',
      'Content-Type: application/octet-stream', 'Content-Disposition: attachment; filename="encrypted.asc"', '', 'opaque fixture', '--inner--',
      '--outer', 'Content-Type: application/octet-stream', `Content-Disposition: attachment; filename="${alias}.bin"`, '', alias, '--outer--', '',
    ].join('\n'));
    execFileSync('/usr/bin/notmuch', [`--config=${config}`, 'new', '--quiet']);
  }
  const cli = (...args: string[]) => JSON.parse(execFileSync(process.execPath, ['--import', 'tsx', 'mail/cli.ts', 'attachment', ...args], { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: root, MAIL_DIR: mailDir, GOOGLE_DIR: join(root, 'google'), PUBLIC_ORIGIN: 'http://localhost:3000' }, stdio: ['ignore', 'pipe', 'pipe'] }));
  for (const alias of ['first', 'second']) {
    const { attachments: parts } = cli('list', alias, id);
    assert.deepEqual(parts.map((p: { name: string }) => p.name), [`${alias}.bin`]);
    const out = join(root, alias);
    assert.throws(() => cli('export', alias, id, '4', '--out', out), (err: unknown) =>
      err instanceof Error && 'stdout' in err && JSON.parse(String(err.stdout)).error === 'ATTACHMENT_NOT_FOUND');
    assert.ok(!existsSync(out));
    cli('export', alias, id, String(parts[0].id), '--out', out);
    assert.equal(readFileSync(out, 'utf8').trim(), alias);
  }
});
