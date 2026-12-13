import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { JobStore } from '../server/jobs/store.js';
import { ThreadStore } from '../server/threads.js';

for (const external of [false, true, 'self']) test(`native job external=${external} uses the expected profile and hands its thread to installed Pi`, { timeout: 30000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'native-job-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const profile = join(root, 'agent'), sessions = join(root, 'sessions');
  await mkdir(profile);
  const requests: any[] = [];
  const provider = createServer(async (req, res) => {
    let body = ''; for await (const chunk of req) body += chunk;
    requests.push(JSON.parse(body));
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const choice of [{ index: 0, delta: { role: 'assistant', content: 'job OK' }, finish_reason: null }, { index: 0, delta: {}, finish_reason: 'stop' }]) res.write(`data: ${JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', created: 1, model: 'fixture', choices: [choice] })}\n\n`);
    res.end('data: [DONE]\n\n');
  });
  provider.listen(0, '127.0.0.1'); await once(provider, 'listening');
  t.after(() => new Promise<void>(resolve => provider.close(() => resolve())));
  const port = (provider.address() as { port: number }).port;
  await writeFile(join(profile, 'models.json'), JSON.stringify({ providers: { fixture: { baseUrl: `http://127.0.0.1:${port}/v1`, api: 'openai-completions', apiKey: 'fixture', models: [{ id: 'fixture', contextWindow: 16000, maxTokens: 1000 }] } } }));
  await writeFile(join(profile, 'settings.json'), JSON.stringify({ defaultProvider: 'fixture', defaultModel: 'fixture' }));
  const cli = join(dirname(fileURLToPath(import.meta.resolve('@earendil-works/pi-coding-agent/rpc-entry'))), 'cli.js');
  const launcher = join(root, 'pi'), log = join(root, 'args');
  await writeFile(launcher, '#!/bin/sh\nprintf "%s\\n" "$@" >> "$TEST_ARGS"\nexec "$TEST_PI" "$@"\n', { mode: 0o700 });
  const jobs = new JobStore(join(root, 'jobs'));
  const token = 'external-job-test-token'.repeat(3), tokenFile = join(root, 'token');
  await writeFile(tokenFile, token);
  const job = external ? undefined : await jobs.create({ prompt: 'Reply with job OK', schedule: { kind: 'once', at: new Date(Date.now() + 2000).toISOString() } });
  const reservation = createServer(); reservation.listen(0, '127.0.0.1'); await once(reservation, 'listening');
  const apiPort = (reservation.address() as { port: number }).port;
  await new Promise<void>(resolve => reservation.close(() => resolve()));
  const origin = `http://127.0.0.1:${apiPort}`;
  const submit = () => fetch(origin + '/api/agent-runs', { method: 'POST', headers: { authorization: `Bearer ${token}`, 'idempotency-key': 'fixture:123', 'content-type': 'application/json' }, body: JSON.stringify({ prompt: 'Reply with job OK', title: 'Scheduled review' }) });
  const child = spawn(process.execPath, [resolve('dist/server/main.js')], { env: {
    PATH: process.env.PATH, HOME: root, PORT: String(apiPort), PUBLIC_ORIGIN: origin, NOOKFRAME_AGENT_RUN_TOKEN_FILE: tokenFile, NOOKFRAME_LOCAL_ACCESS: '1', NOOKFRAME_PI_MODE: 'existing', NOOKFRAME_PI_BIN: launcher, TEST_PI: cli, TEST_ARGS: log,
    PI_CODING_AGENT_DIR: profile, PI_CODING_AGENT_SESSION_DIR: sessions, WORKSPACE_DIR: root, STATE_DIR: join(root, 'state'), NOOKFRAME_JOBS_DIR: jobs.directory, NOOKFRAME_JOBS_SLOT: 'test', NOOKFRAME_SLOT: 'test', PI_OFFLINE: '1', PI_TELEMETRY: '0',
  }, stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = ''; child.stderr.on('data', chunk => { stderr += chunk; });
  try {
    for (let i = 0; i < 90; i++) {
      assert.equal(child.exitCode, null, stderr);
      if (external === 'self' && !(await jobs.runs()).length) {
        await jobs.submitExternal('fixture:local', 'Reply with job OK', true);
      } else if (external && !(await jobs.runs()).length) {
        let response; try { response = await submit(); } catch { await delay(200); continue; }
        assert.equal(response.status, 202);
      }
      const [run] = await jobs.runs(job?.id);
      if (run && !['queued', 'running', 'stopping'].includes(run.status)) {
        assert.equal(run.status, 'completed', JSON.stringify(run));
        assert.equal(run.summary, 'job OK');
        const threads = new ThreadStore(join(root, 'ui'), root, join(root, 'state'), { root: sessions, flat: true });
        await threads.list();
        const file = threads.path(run.threadId!);
        if ((await readFile(log, 'utf8')).split('\n').includes(file)) {
          const tools = requests[0].tools.map((x: any) => x.function.name).sort();
          if (external === 'self') {
            assert.ok(tools.includes('rename_thread'));
            assert.ok(tools.includes('bash')); assert.ok(JSON.stringify(requests[0]).includes('skills/mail/SKILL.md'));
          } else assert.deepEqual(tools, ['find', 'grep', 'ls', 'read']);
          assert.match(await readFile(file, 'utf8'), /job OK/);
          if (external === true) {
            const title = async () => (await threads.list()).find(t => t.id === run.threadId)?.title;
            assert.equal(await title(), 'Scheduled review');
            const patch = (name: string, source = origin) => fetch(`${origin}/api/threads/${run.threadId}`, { method: 'PATCH', headers: { origin: source, 'content-type': 'application/json' }, body: JSON.stringify({ title: name }) });
            assert.equal((await patch('bad', 'https://example.org')).status, 403);
            assert.equal((await patch(' ')).status, 400);
            assert.equal((await patch('Updated')).status, 200);
            assert.equal(await title(), 'Updated');
            await promisify(execFile)(process.execPath, [resolve('dist/server/jobs/cli.js'), 'threads', 'rename', run.threadId!, 'Manual title'], { env: { PUBLIC_ORIGIN: origin, PATH: process.env.PATH } });
            const replay = await submit(); assert.equal(replay.status, 202);
            assert.deepEqual(await replay.json(), { run_id: run.id, status: 'completed', thread_url: '/#thread=' + run.threadId });
            assert.equal(await title(), 'Manual title');
            assert.equal((await jobs.runs()).length, 1); assert.equal(requests.length, 1);
          }
          return;
        }
      }
      await delay(200);
    }
    assert.fail(`Native run or interactive handoff did not complete: ${stderr}`);
  } finally {
    if (child.exitCode === null && child.signalCode === null) { const exit = once(child, 'exit'); child.kill('SIGTERM'); await exit; }
  }
});
