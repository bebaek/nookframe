import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createOpenAIQuotaReader, openAIQuotaReader, parseOpenAIQuota } from '../server/openai-quota.js';

const payload = Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: 'fixture-account' } })).toString('base64url');
const access = `fixture.${payload}.signature`;
const checkedAt = 1_700_000_000_000;

test('quota normalizes windows and only exposes display fields', () => {
  assert.deepEqual(parseOpenAIQuota({ account_id: 'private', rate_limit: {
    primary_window: { used_percent: 12.5, limit_window_seconds: 18000, reset_at: 1_700_000_100, reset_after_seconds: 123 },
    secondary_window: { used_percent: 105, reset_after_seconds: 3600 },
  } }, checkedAt), { status: 'ok', checkedAt, windows: [
    { kind: 'Primary', remainingPercent: 87.5, durationSeconds: 18000, resetsAt: checkedAt + 100_000 },
    { kind: 'Secondary', remainingPercent: 0, resetsAt: checkedAt + 3_600_000 },
  ] });
  for (const value of [null, {}, { rate_limit: { primary_window: { used_percent: '10' }, secondary_window: { used_percent: -1 } } }]) {
    assert.deepEqual(parseOpenAIQuota(value, checkedAt), { status: 'unavailable' });
  }
});

test('quota resolves only the configured Pi profile and makes an authenticated, non-redirecting request', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'nookframe-quota-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const request = t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(url, 'https://chatgpt.com/backend-api/wham/usage');
    assert.equal(init.redirect, 'error');
    const headers = new Headers(init.headers);
    assert.equal(headers.get('Authorization'), `Bearer ${access}`);
    assert.equal(headers.get('ChatGPT-Account-Id'), 'fixture-account');
    return Response.json({ rate_limit: { primary_window: { used_percent: 10 } }, private: access });
  });
  await writeFile(join(dir, 'auth.json'), JSON.stringify({ openai: { type: 'api_key', key: 'not-for-codex' } }));
  const read = createOpenAIQuotaReader(dir);
  assert.deepEqual(await read(), { status: 'sign-in-required' });
  assert.equal(request.mock.callCount(), 0);
  await writeFile(join(dir, 'auth.json'), JSON.stringify({ openai: { type: 'api_key', key: 'not-for-codex' },
    'openai-codex': { type: 'oauth', access, refresh: 'fixture', expires: Date.now() + 3_600_000 } }));
  const quota = await read();
  assert.equal(quota.status, 'ok');
  if (quota.status === 'ok') assert.deepEqual(quota.windows, [{ kind: 'Primary', remainingPercent: 90 }]);
  assert.equal(request.mock.callCount(), 1);
});

test('quota handles provider failures and shares only in-flight checks', async () => {
  let calls = 0;
  const read = openAIQuotaReader(async () => access, async () => { calls++; return new Response(null, { status: 429 }); });
  const first = read();
  assert.equal(read(), first);
  assert.deepEqual(await first, { status: 'rate-limited' });
  assert.deepEqual(await read(), { status: 'rate-limited' });
  assert.equal(calls, 2);
  for (const [status, expected] of [[401, 'sign-in-required'], [503, 'unavailable']] as const) {
    const fail = openAIQuotaReader(async () => access, async () => new Response('private', { status }));
    assert.deepEqual(await fail(), { status: expected });
  }
  const fail = openAIQuotaReader(async () => access, async () => new Response('not JSON'));
  assert.deepEqual(await fail(), { status: 'unavailable' });
});
