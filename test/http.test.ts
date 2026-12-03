import { test } from 'node:test';
import { request } from 'node:http';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { WebSocket } from 'ws';
import { Workspace, type Agent } from '../server/workspace.js';
import { createApp } from '../server/http.js';
import type { ServerMessage } from '../shared/protocol.js';
import { CommandStore } from '../server/jobs/command-store.js';

test('local access bootstraps cookie auth and rejects foreign HTTP and WebSocket hosts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'nookframe-local-'));
  const agent = { onEvent() { return () => {}; }, async stop() {} } as unknown as Agent;
  const workspace = new Workspace(agent, dir);
  const origin = 'http://localhost:3000';
  const app = createApp(workspace, { token: 'a'.repeat(64), localAccess: true, origin, webDir: resolve('dist/web') });
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  const address = app.server.address();
  assert.ok(address && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}`;
  // node:http preserves an explicit Host for virtual-origin guard tests.
  const fetch = (url: string, init: { headers?: Record<string, string>; method?: string } = {}) => new Promise<Response>((resolve, reject) => {
    const req = request(url, init, res => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { body += chunk; });
      res.on('end', () => resolve(new Response(body, { status: res.statusCode, headers: Object.fromEntries(Object.entries(res.headers).filter((entry): entry is [string, string | string[]] => entry[1] !== undefined).map(([key, value]) => [key, Array.isArray(value) ? value.join(', ') : value])) })));
    });
    req.on('error', reject); req.end();
  });
  try {
    assert.equal((await fetch(`${base}/auth/session`)).status, 403);
    const headers = { Host: 'localhost:3000' };
    for (const extra of [{ Origin: 'https://evil.example' }, { 'X-Forwarded-For': '127.0.0.1' }] as Record<string, string>[]) {
      assert.equal((await fetch(`${base}/auth/session`, { headers: { ...headers, ...extra } })).status, 403);
    }
    const response = await fetch(`${base}/auth/session`, { headers });
    assert.deepEqual(await response.json(), { authenticated: true });
    const cookie = response.headers.get('set-cookie')!;
    assert.match(cookie, /HttpOnly/);
    const resumed = await fetch(`${base}/auth/session`, { headers: { ...headers, Cookie: cookie.split(';')[0] } });
    assert.equal(resumed.headers.get('set-cookie'), null);
    const ws = new WebSocket(`${base.replace('http:', 'ws:')}/ws`, { origin });
    await assert.rejects(once(ws, 'open'));
    const logout = await fetch(`${base}/auth/logout`, { method: 'POST', headers: { ...headers, Origin: origin, Cookie: cookie.split(';')[0] } });
    assert.equal(logout.status, 200);
  } finally { await app.close(); await workspace.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('thread search requires browser auth, rejects foreign origins and bounds requests/results', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'nookframe-search-http-'));
  const workspace = new Workspace({ onEvent() { return () => {}; }, async stop() {} } as unknown as Agent, dir);
  const queries: string[] = [];
  workspace.searchThreads = async query => {
    queries.push(query);
    return Array.from({ length: 51 }, (_, i) => ({ id: `${i}.jsonl`, title: 'Result', updatedAt: '', excerpt: 'Matched message' }));
  };
  const origin = 'http://localhost:3000', token = 's'.repeat(64);
  const app = createApp(workspace, { token, origin, webDir: resolve('dist/web') });
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  const address = app.server.address(); assert.ok(address && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}`;
  try {
    const url = `${base}/api/threads/search?q=rollback`;
    assert.equal((await fetch(url)).status, 401);
    const login = await fetch(`${base}/auth/login`, { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ token }) });
    const cookie = login.headers.get('set-cookie')!.split(';')[0];
    const headers = { Cookie: cookie, Origin: origin };
    assert.equal((await fetch(url, { headers: { ...headers, Origin: 'https://evil.example' } })).status, 403);
    assert.equal((await fetch(url, { headers, method: 'POST' })).status, 405);
    for (const q of ['', ' '.repeat(5), 'x'.repeat(257)]) {
      assert.equal((await fetch(`${base}/api/threads/search?q=${encodeURIComponent(q)}`, { headers })).status, 400);
    }
    assert.deepEqual(queries, []);
    const response = await fetch(url, { headers });
    assert.match(response.headers.get('cache-control')!, /no-store/);
    const result = await response.json();
    assert.equal(result.threads.length, 50);
    assert.equal(result.truncated, true);
    assert.equal(result.threads[0].excerpt, 'Matched message');
    assert.deepEqual(queries, ['rollback']);
    await fetch(`${base}/auth/logout`, { method: 'POST', headers });
    assert.equal((await fetch(url, { headers })).status, 401);
  } finally { await app.close(); await workspace.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('OpenAI quota requires a same-origin browser session and is never cached', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'nookframe-quota-http-'));
  const workspace = new Workspace({ onEvent() { return () => {}; }, async stop() {} } as unknown as Agent, dir);
  const origin = 'http://localhost:3000', token = 'q'.repeat(64);
  let checks = 0;
  const quota = { status: 'ok', checkedAt: 1_700_000_000_000, windows: [{ kind: 'Primary', remainingPercent: 65 }] } as const;
  const app = createApp(workspace, { token, origin, webDir: resolve('dist/web'),
    async openAIQuota() { checks++; return { ...quota, windows: [...quota.windows] }; } });
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  const address = app.server.address(); assert.ok(address && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}`, url = `${base}/api/openai/quota`;
  try {
    assert.equal((await fetch(url, { method: 'POST', headers: { Origin: origin, Authorization: `Bearer ${token}` } })).status, 401);
    const login = await fetch(`${base}/auth/login`, { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ token }) });
    const Cookie = login.headers.get('set-cookie')!.split(';')[0];
    assert.equal((await fetch(url, { headers: { Cookie, Origin: origin } })).status, 405);
    for (const headers of [new Headers({ Cookie }), new Headers({ Cookie, Origin: 'https://evil.example' })]) {
      assert.equal((await fetch(url, { method: 'POST', headers })).status, 403);
    }
    assert.equal(checks, 0);
    const headers = { Cookie, Origin: origin };
    const response = await fetch(url, { method: 'POST', headers });
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await response.json(), quota);
    assert.equal(checks, 1);
    await fetch(`${base}/auth/logout`, { method: 'POST', headers });
    assert.equal((await fetch(url, { method: 'POST', headers })).status, 401);
    assert.equal(checks, 1);
  } finally { await app.close(); await workspace.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('command job API protects mutations and serves saved output strictly as private plain text', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'nookframe-command-http-'));
  const workspace = new Workspace({ onEvent() { return () => {}; }, async stop() {} } as unknown as Agent, dir);
  const commandStore = new CommandStore(join(dir, 'command-jobs'));
  const origin = 'http://localhost:3000', token = 'u'.repeat(64);
  const app = createApp(workspace, { token, origin, webDir: resolve('dist/web'), commandStore });
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  const address = app.server.address(); assert.ok(address && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}`, url = `${base}/api/jobs/commands`;
  try {
    const definition = { name: 'Report', executable: process.execPath, args: [], timeoutSeconds: 5,
      schedule: { kind: 'interval', seconds: 60 }, presentation: { kind: 'preview' }, postRun: { saveStdout: true } };
    const request = { method: 'POST', body: JSON.stringify(definition) };
    const json = { 'Content-Type': 'application/json' };
    const bearer = { Authorization: `Bearer ${token}`, ...json };
    assert.equal((await fetch(url)).status, 401);
    assert.equal((await fetch(url, { ...request, headers: { ...bearer, Origin: 'https://foreign.example' } })).status, 403);
    const login = await fetch(`${base}/auth/login`, { method: 'POST', headers: { Origin: origin, ...json }, body: JSON.stringify({ token }) });
    const Cookie = login.headers.get('set-cookie')!.split(';')[0];
    assert.equal((await fetch(url, { ...request, headers: { Cookie, ...json } })).status, 403);
    const retention = `${url}/retention`;
    assert.equal((await fetch(retention)).status, 401);
    const policy = { routineDays: 7, otherDays: 90, routineOutcomes: ['not_due'] };
    assert.deepEqual(await (await fetch(`${retention}/preview`, { method: 'POST', headers: bearer, body: JSON.stringify({ policy }) })).json(), { eligible: 0 });
    assert.deepEqual(await (await fetch(retention, { headers: bearer })).json(), { revision: 0, policy: null });
    const writePolicy = { method: 'PATCH', body: JSON.stringify({ revision: 0, policy }) };
    assert.equal((await fetch(retention, { ...writePolicy, headers: { Cookie, ...json } })).status, 403);
    assert.deepEqual(await (await fetch(retention, { ...writePolicy, headers: bearer })).json(), { revision: 1, policy });
    assert.equal((await fetch(retention, { ...writePolicy, headers: bearer })).status, 409);
    const created = await fetch(url, { ...request, headers: bearer });
    assert.equal(created.status, 201);
    const job = await created.json(); assert.equal(job.enabled, false);
    const tokenFile = join(dir, 'token');
    writeFileSync(tokenFile, token, { mode: 0o600 });
    const cli = await promisify(execFile)(process.execPath, [resolve('dist/server/jobs/cli.js'), 'jobs', 'commands', 'show', job.id], {
      env: { ...process.env, NOOKFRAME_COMMAND_JOBS_ORIGIN: base, NOOKFRAME_COMMAND_JOBS_TOKEN_FILE: tokenFile },
    });
    assert.equal(JSON.parse(cli.stdout).id, job.id);
    const queued = await fetch(`${url}/${job.id}/run`, { method: 'POST', headers: bearer,
      body: JSON.stringify({ revision: job.revision, requestId: '00000000-0000-4000-a000-000000000001' }) });
    assert.equal(queued.status, 202);
    const run = commandStore.tick()!;
    commandStore.finish(run, 'succeeded', 0, '<script>not markup</script>', false, false);
    const output = `${url}/runs/${run.id}/output`;
    assert.equal((await fetch(output)).status, 401);
    const report = await fetch(output, { headers: { Cookie } });
    assert.equal(report.headers.get('content-type'), 'text/plain; charset=utf-8');
    assert.equal(report.headers.get('cache-control'), 'no-store');
    assert.equal(await report.text(), '<script>not markup</script>');
    assert.equal((await fetch(`${base}/api/mail/urgency`)).status, 404);
  } finally { await app.close(); commandStore.close(); await workspace.close(); rmSync(dir, { recursive: true, force: true }); }
});

function inbox(ws: WebSocket) {
  const queue: ServerMessage[] = [];
  let pending: ((value: ServerMessage) => void) | undefined;
  ws.on('message', data => {
    const value = JSON.parse(data.toString());
    if (pending) { const resolve = pending; pending = undefined; resolve(value); }
    else queue.push(value);
  });
  return async function next(): Promise<ServerMessage> {
    if (queue.length) return queue.shift()!;
    return new Promise(resolve => { pending = resolve; });
  };
}

test('origin and token checks; disconnect preserves task; reconnect snapshot; stop', { timeout: 15000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-workspace-http-'));
  let aborts = 0;
  let prompts = 0;
  let event: (value: unknown) => void = () => {};
  const agent = {
    onEvent(fn: typeof event) { event = fn; return () => {}; },
    async getState() { return {}; },
    async getEntries() { return { entries: [], leafId: null }; },
    async prompt() { prompts++; },
    async clearQueue() { return { steering: [], followUp: [] }; },
    async abort() { aborts++; event({ type: 'agent_settled', aborted: true }); },
    async stop() {},
  } as unknown as Agent;
  const workspace = new Workspace(agent, dir);
  const token = 'a'.repeat(64);
  const origin = 'http://localhost:3000';
  const app = createApp(workspace, { token, origin, webDir: resolve('dist/web') });
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  const address = app.server.address();
  assert.ok(address && typeof address !== 'string');
  const url = `ws://127.0.0.1:${address.port}/ws`;
  const sockets: WebSocket[] = [];
  const open = async (tokenValue: string) => {
    const ws = new WebSocket(url, { origin }); sockets.push(ws);
    const next = inbox(ws);
    await once(ws, 'open');
    ws.send(JSON.stringify({ type: 'auth', token: tokenValue }));
    return { ws, next };
  };
  try {
    const base = `http://127.0.0.1:${address.port}`;
    const worker = await fetch(`${base}/notification-worker.js`);
    assert.equal(worker.status, 200);
    assert.match(worker.headers.get('content-type') ?? '', /text\/javascript/);
    assert.equal(worker.headers.get('cache-control'), 'no-cache');
    assert.match(await worker.text(), /notificationclick/);
    assert.equal((await fetch(`${base}/other-worker.js`)).status, 404);
    const forbidden = new WebSocket(url, { origin: 'https://attacker.example' });
    const [error] = await once(forbidden, 'error');
    assert.match(error.message, /403/);
    const wrong = await open('wrong');
    const [code] = await once(wrong.ws, 'close');
    assert.equal(code, 1008);
    const first = await open(token);
    assert.equal((await first.next()).type, 'snapshot');
    first.ws.send(JSON.stringify({ type: 'prompt', id: 'one', text: 'hello' }));
    let reply = await first.next();
    while (reply.type !== 'ack') reply = await first.next();
    assert.equal(prompts, 1);
    first.ws.close();
    await once(first.ws, 'close');
    assert.equal(aborts, 0);
    assert.equal(workspace.state.busy, true);
    const second = await open(token);
    const snapshot = await second.next();
    assert.equal(snapshot.type, 'snapshot');
    if (snapshot.type === 'snapshot') assert.equal(snapshot.state.busy, true);
    second.ws.send(JSON.stringify({ type: 'prompt', id: 'two', text: 'duplicate' }));
    reply = await second.next();
    while (reply.type !== 'error') reply = await second.next();
    assert.equal(prompts, 1);
    second.ws.send(JSON.stringify({ type: 'stop', id: 'three' }));
    reply = await second.next();
    while (reply.type !== 'ack') reply = await second.next();
    assert.equal(aborts, 1);
    assert.equal(workspace.state.busy, false);
    assert.equal((await fetch(base + '/healthz')).status, 200);
    assert.equal((await fetch(base + '/.env')).status, 404);
    const page = await fetch(base + '/');
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-security-policy')!, /frame-ancestors 'none'/);
  } finally {
    for (const ws of sockets) ws.terminate();
    await app.close(); await workspace.close(); rmSync(dir, { recursive: true, force: true });
  }
});
