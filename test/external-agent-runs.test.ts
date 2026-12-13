import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, writeFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { externalRuns, listenSelfRuns } from '../server/jobs/external-http.js';
import { JobStore } from '../server/jobs/store.js';

test('timer helper submits once across retries; API is scoped and key survives reopening the store', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'external-run-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const token = 'fixture'.repeat(8), store = new JobStore(dir);
  let draining = false;
  const server = createServer((req, res) => { void externalRuns(new JobStore(dir), token, () => draining)(req, res); });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`, url = origin + '/api/agent-runs';
  const headers = { authorization: `Bearer ${token}`, 'idempotency-key': 'demo:12345', 'content-type': 'application/json' };
  const post = (body: object, extra = {}) => fetch(url, { method: 'POST', body: JSON.stringify(body), headers: { ...headers, ...extra } });
  const body = { prompt: 'test data' };
  assert.equal((await post(body, { authorization: 'Bearer not-valid' })).status, 401);
  assert.equal((await post(body, { origin })).status, 403);
  assert.equal((await post({ ...body, tools: ['bash'] })).status, 400);
  for (const title of [null, '', '  ', 'a\nb', 'a'.repeat(101), 42]) assert.equal((await post({ ...body, title })).status, 400);
  await writeFile(join(dir, 'agent-run-token'), token); await writeFile(join(dir, 'prompt'), body.prompt);
  const trigger = () => promisify(execFile)('python3', ['skills/systemd-timer/submit.py', '--title-template', '{period} review · {date} {time}', '--timezone', 'America/Chicago', '--name', 'demo', '--origin', origin, '--prompt-file', join(dir, 'prompt')], { env: { PATH: process.env.PATH, CREDENTIALS_DIRECTORY: dir, TRIGGER_TIMER_REALTIME_USEC: '12345' } });
  const [a, b] = await Promise.all([trigger(), trigger()]); assert.equal(a.stdout, b.stdout);
  const [run] = await store.runs(); assert.match(a.stdout, new RegExp(run.id));
  assert.equal((await store.runs()).length, 1); assert.deepEqual(await store.list(), []);
  assert.equal(run.title, 'Evening review · Dec 31, 1969 18:00');
  assert.equal((await post({ ...body, title: 'different' })).status, 409);
  assert.equal((await post({ ...body, title: run.title })).status, 202);
  assert.equal((await post({ prompt: 'changed', title: run.title })).status, 409);
  const threadId = randomUUID() + '.jsonl';
  await store.transition(run.id, ['queued'], { status: 'running', threadId });
  const status = await fetch(url + '/' + run.id, { headers });
  assert.deepEqual(await status.json(), { run_id: run.id, status: 'running', thread_url: '/#thread=' + threadId });
  const job = await store.create({ prompt: 'private', schedule: { kind: 'once', at: '2030-01-01T00:00:00Z' } });
  const internal = await store.requestRun(job.id, job.revision, randomUUID());
  assert.equal((await fetch(url + '/' + internal.id, { headers })).status, 404);
  const close = await listenSelfRuns(store, () => false);
  try {
    const socket = join(dir, 'self', 'runs.sock');
    assert.equal((await stat(socket)).mode & 0o777, 0o600);
    assert.equal((await stat(join(dir, 'self'))).mode & 0o777, 0o700);
    const local = await promisify(execFile)('python3', ['skills/systemd-timer/submit.py', '--socket', socket, '--name', 'local', '--prompt-file', join(dir, 'prompt'), '--occurrence', '12345'], { env: { PATH: process.env.PATH } });
    const chat = (await store.runs()).find(r => r.chatAccess)!;
    assert.match(local.stdout, new RegExp(chat.id));
    assert.equal((await post(body, { 'idempotency-key': 'local:12345' })).status, 409);
    assert.equal((await fetch(url + '/' + chat.id, { headers })).status, 404);
    assert.equal((await fetch(url)).status, 401); // TCP still checks credentials.
  } finally { await close(); }
  draining = true; assert.equal((await post(body)).status, 503);
});
