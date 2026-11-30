import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createECDH, randomBytes } from 'node:crypto';
import * as webpush from 'web-push';
import { PushNotifications, validateSubscription } from '../server/push.js';
import type { ThreadChoice } from '../shared/protocol.js';

const subscription = { endpoint: 'https://updates.push.services.mozilla.com/wpush/v2/example', keys: { p256dh: 'B'.repeat(87), auth: 'a'.repeat(22) } };
test('summaries are opt-in per subscription, persisted, and removable', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'nookframe-push-summary-'));
  const calls: { endpoint: string; payload: any }[] = [];
  const send = async (s: any, payload: any) => { calls.push({ endpoint: s.endpoint, payload: JSON.parse(String(payload)) }); return {} as any; };
  try {
    let push = new PushNotifications(dir, 'https://example.test', () => true, send);
    push.subscribe('private', subscription);
    push.subscribe('preview', { ...subscription, endpoint: subscription.endpoint + '-preview' }, true);
    push = new PushNotifications(dir, 'https://example.test', () => true, send);
    await push.notify(undefined, ['thread'], new Map([['thread', '**Done**.\n\nDetails']]));
    assert.equal(calls[0].payload.summary, undefined);
    assert.equal(calls[1].payload.summary, 'Done.');
    push.subscribe('preview', { ...subscription, endpoint: subscription.endpoint + '-preview' }, false);
    calls.length = 0;
    await push.notify(undefined, ['thread'], new Map([['thread', 'Private']]));
    assert.ok(calls.every(call => !('summary' in call.payload)));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('mail push opts in per browser, drops quiet hours and backlog, and deduplicates across restarts', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'nookframe-mail-push-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const calls: { payload: unknown; ttl?: number }[] = [];
  const send: typeof webpush.sendNotification = async (_s, payload, options) => {
    calls.push({ payload: JSON.parse(String(payload)), ttl: options?.TTL }); return {} as Awaited<ReturnType<typeof webpush.sendNotification>>;
  };
  const now = Date.parse('2026-12-01T13:00:00Z'); // 7 a.m. Chicago
  let push = new PushNotifications(dir, 'https://example.test', () => true, send);
  push.subscribe('opted-in', subscription, true);
  push.subscribe('other', { ...subscription, endpoint: `${subscription.endpoint}-other` });
  assert.throws(() => push.setMail('opted-in', true, 'not-a-zone', now - 120_000));
  push.setMail('opted-in', true, 'America/Chicago', now - 120_000);
  const quiet = { key: 'quiet', flaggedAt: now - 50_000, actionUntil: now + 30_000 };
  await push.notifyMail([quiet], () => now - 30_000);
  assert.deepEqual(calls, []);
  const fresh = { key: 'urgent', flaggedAt: now, actionUntil: now + 10_000 };
  await push.notifyMail([quiet, fresh, { ...fresh, key: 'old', flaggedAt: now - 120_000 }, { ...fresh, key: 'expired', actionUntil: now }], () => now);
  assert.deepEqual(calls, [{ payload: { type: 'urgent-mail' }, ttl: 10 }]);
  push = new PushNotifications(dir, 'https://example.test', () => true, send);
  await push.notifyMail([fresh], () => now + 1_000);
  assert.equal(calls.length, 1);
  push.remove('opted-in');
  assert.equal(push.mailEnabled('opted-in'), false);
});

test('real web-push creates encrypted VAPID requests with persisted application keys', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'nookframe-push-vapid-'));
  const client = createECDH('prime256v1');
  client.generateKeys();
  const destination = {
    endpoint: subscription.endpoint,
    keys: { p256dh: client.getPublicKey().toString('base64url'), auth: randomBytes(16).toString('base64url') },
  };
  const requests: webpush.RequestDetails[] = [];
  try {
    const send: typeof webpush.sendNotification = async (s, payload, options) => {
      requests.push(webpush.generateRequestDetails(s, payload ?? undefined, options));
      return { statusCode: 201, body: '', headers: {} };
    };
    const first = new PushNotifications(dir, 'https://example.test', () => true, send);
    first.subscribe('phone', destination);
    const restored = new PushNotifications(dir, 'https://example.test', () => true, send);
    await restored.notify('phone');
    assert.equal(requests.length, 1, 'request generation errors must not be swallowed as delivery failures');
    const request = requests[0];
    assert.equal(request.method, 'POST');
    assert.equal(request.endpoint, destination.endpoint);
    assert.equal(request.headers.TTL, 3600);
    assert.equal(request.headers['Content-Encoding'], 'aes128gcm');
    assert.match(String(request.headers.Authorization), /^vapid t=.+, k=/);
    assert.ok(String(request.headers.Authorization).endsWith(`k=${first.publicKey}`));
    assert.ok(Buffer.isBuffer(request.body));
    assert.equal(request.body.includes(Buffer.from('attention')), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('push subscription destinations and keys are strictly validated', () => {
  assert.deepEqual(validateSubscription(subscription), subscription);
  for (const endpoint of ['http://updates.push.services.mozilla.com/x', 'https://localhost/x', 'https://127.0.0.1/x', 'https://updates.push.services.mozilla.com.evil.test/x', 'https://user@updates.push.services.mozilla.com/x']) {
    assert.throws(() => validateSubscription({ ...subscription, endpoint }));
  }
  assert.throws(() => validateSubscription({ ...subscription, keys: {} }));
});

test('focused completions are suppressed across devices; different threads still push', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'nookframe-push-focus-'));
  const calls: string[] = [];
  const destinations: string[] = [];
  let focused = true;
  try {
    const push = new PushNotifications(dir, 'https://example.test', () => true,
      async (s, payload) => { calls.push(s.endpoint); destinations.push(JSON.parse(String(payload)).threadId); return {} as any; },
      thread => focused && thread === 'a');
    push.subscribe('phone', subscription);
    push.subscribe('desktop', { ...subscription, endpoint: subscription.endpoint + '-desktop' });
    const threads = (a: boolean, b = false) => [{ id: 'a', busy: a }, { id: 'b', busy: b }] as ThreadChoice[];
    push.update(threads(true)); push.update(threads(false));
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(calls, [], 'same thread focused on any device silences all subscriptions');
    calls.length = 0;
    focused = false;
    push.update(threads(true)); push.update(threads(false));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(calls.length, 2);
    calls.length = 0;
    focused = true;
    push.update(threads(true, true)); push.update(threads(false));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(calls.length, 2, 'only b notifies both devices when a is focused');
    assert.deepEqual(destinations.slice(-2), ['b', 'b']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('push persists keys, isolates sessions, removes expired subscriptions and sends generic completions once', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'nookframe-push-'));
  const calls: string[] = [];
  const valid = new Set(['one', 'two']);
  const send = async (_s: unknown, payload?: string | Buffer | null) => { calls.push(String(payload)); return {} as any; };
  try {
    const push = new PushNotifications(dir, 'https://example.test', id => valid.has(id), send);
    push.subscribe('one', subscription);
    push.subscribe('two', subscription);
    assert.equal(push.has('one'), false, 'same browser is rebound to the new login');
    assert.equal(new PushNotifications(dir, 'https://example.test', () => true, send).publicKey, push.publicKey);
    assert.equal(statSync(join(dir, 'push.json')).mode & 0o777, 0o600);
    const threads = (busy: boolean) => [{ id: 'private-thread', name: 'Private title', busy }] as unknown as ThreadChoice[];
    push.update(threads(false)); assert.equal(calls.length, 0);
    push.update(threads(true)); push.update(threads(false));
    await new Promise(resolve => setImmediate(resolve));
    push.update(threads(false)); assert.equal(calls.length, 1);
    assert.deepEqual(JSON.parse(calls[0]), { type: 'attention', threadId: 'private-thread' });
    assert.equal(calls[0].includes('Private title'), false);
    valid.clear(); await push.notify();
    assert.equal(push.has('two'), false); assert.equal(calls.length, 1);
    valid.add('one');
    const gone = new PushNotifications(dir, 'https://example.test', id => valid.has(id), async () => { throw { statusCode: 410 }; });
    gone.subscribe('one', subscription); await gone.notify(); assert.equal(gone.has('one'), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
