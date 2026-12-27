import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs, { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { WebSocket } from 'ws';
import { ThreadStore } from '../server/threads.js';
import { Workspace, type Agent } from '../server/workspace.js';
import { Workspaces } from '../server/workspaces.js';
import { createApp } from '../server/http.js';
import { resolveModelSelection } from '../server/models.js';
import { persistSession } from './session-fixture.js';
import type { ServerMessage } from '../shared/protocol.js';

import { agentCapacity, availableMiB } from '../server/agent-capacity.js';

function fixture(max: number | ReturnType<typeof agentCapacity> = 4, idleMs = 300_000) {
  const dir = mkdtempSync(join(tmpdir(), 'nookframe-workspaces-'));
  const store = new ThreadStore(join(dir, 'sessions'), dir, join(dir, 'state'));
  const firstFile = store.create();
  persistSession(firstFile, dir);
  const first = store.id(firstFile);
  const agents = new Map<string, { emit: (event: unknown) => void; prompts: number; stops: number; stateDir: string; exited: boolean }>();
  const factory = (file: string, stateDir: string) => {
    let emit: (event: unknown) => void = () => {};
    const record = { emit: (event: unknown) => emit(event), prompts: 0, stops: 0, stateDir, exited: false };
    let model = { provider: 'test', id: 'first' };
    const agent = {
      onEvent(fn: typeof emit) { emit = fn; return () => {}; },
      async getState() { return { sessionFile: file, model }; },
      async getAvailableModels() { return ['first', 'second'].map(id => ({ provider: 'test', id })); },
      async getEntries() { return { entries: [], leafId: null }; },
      async prompt(text: string) {
        record.prompts++;
        persistSession(file, dir, text);
        emit({ type: 'message_end', message: { role: 'user', content: text } });
      },
      async setModel(provider: string, id: string) { model = { provider, id }; },
      async clearQueue() {},
      async abort() { emit({ type: 'agent_settled' }); },
      async stop() { record.stops++; },
      hasExited() { return record.exited; },
    } as unknown as Agent;
    agents.set(store.id(file), record);
    const workspace = new Workspace(agent, stateDir, resolveModelSelection(stateDir, dir, {}), store, true);
    return { workspace, async start() {} };
  };
  const pool = new Workspaces(store, first, factory, max, idleMs);
  return { dir, store, first, agents, pool, factory, async close() { await pool.close(); rmSync(dir, { recursive: true, force: true }); } };
}

test('memory headroom respects host and enclosing cgroups', () => {
  const files: Record<string, string> = {
    '/proc/meminfo': 'MemAvailable:   3145728 kB', '/proc/self/cgroup': '0::/parent/app',
    '/sys/fs/cgroup/parent/app/memory.max': 'max', '/sys/fs/cgroup/parent/memory.max': '2147483648',
    '/sys/fs/cgroup/parent/memory.current': '536870912', '/sys/fs/cgroup/memory.max': 'max',
  };
  const sample = () => availableMiB(path => files[path]!);
  assert.equal(sample(), 1536);
  files['/proc/meminfo'] = 'MemAvailable: 1048576 kB';
  assert.equal(sample(), 1024);
  files['/proc/meminfo'] = '';
  assert.equal(sample(), null);
  assert.equal(agentCapacity({}, sample)(7).capacity, 4);
  assert.throws(() => agentCapacity({ NOOKFRAME_AGENT_MEMORY_MIB: '0' }), /positive integer/);
});

test('adaptive pool admits above four, reclaims idle agents and preserves existing connections under pressure', async () => {
  let memory = 8192;
  const f = fixture(agentCapacity({ NOOKFRAME_MAX_AGENTS: '5' }, () => memory));
  try {
    const first = await f.pool.connect(f.first);
    for (let i = 0; i < 4; i++) await f.pool.connect(undefined, true);
    await assert.rejects(f.pool.connect(undefined, true), /All 5 agent slots/);
    first.release();
    memory = 900;
    await assert.rejects(f.pool.connect(undefined, true), /Not enough memory/);
    assert.equal(f.agents.get(f.first)?.stops, 1);
    const status = f.pool.operationSessions();
    assert.equal(status.count, 4);
    assert.equal(status.memoryMiB, 900);
    assert.equal(status.capacity, 4);
    memory = 1280;
    const saved = await f.pool.connect(f.first);
    memory = 0;
    assert.equal((await f.pool.connect(f.first)).workspace, saved.workspace);
  } finally { await f.close(); }
});

test('restart waits for active work and distinguishes unconfirmed agents from exited ones', async () => {
  const f = fixture();
  try {
    await f.pool.initialize();
    const failed = await f.pool.connect(f.first);
    const running = await f.pool.connect(undefined, true);
    assert.equal(f.pool.restartStatus(), 'idle');
    failed.workspace.state.available = false;
    assert.equal(f.pool.restartStatus(), 'unconfirmed');
    assert.equal(f.pool.operationSessions().sessions.find(session => session.id === f.first)?.restartBlocker, 'unconfirmed');
    running.workspace.state.modelChanging = true;
    assert.equal(f.pool.restartStatus(), 'busy', 'an override must not bypass known active work');
    f.agents.get(f.first)!.exited = true;
    assert.equal(f.pool.restartStatus(), 'busy');
    running.workspace.state.modelChanging = false;
    assert.equal(f.pool.restartStatus(), 'idle');
    assert.equal(f.pool.operationSessions().sessions.find(session => session.id === f.first)?.restartBlocker, undefined);
  } finally { await f.close(); }
});

test('drafts reconnect locally, stay out of history, and disappear on release', async () => {
  const f = fixture();
  try {
    await f.pool.initialize();
    const draft = await f.pool.connect(undefined, true);
    const id = draft.workspace.state.threadId;
    const file = f.store.livePath(id);
    assert.equal(existsSync(file), false);
    assert.equal(f.pool.snapshot(draft.workspace).threadId, id);
    assert.equal(f.pool.snapshot().threads.some(t => t.id === id), false);
    assert.equal(f.pool.hasThread(id), true, 'catalog absence must not detach its viewer');
    f.pool.assertThread(id); // Uploads and stale-request checks support a live draft.
    const reconnected = await f.pool.connect(id);
    assert.equal(reconnected.workspace, draft.workspace);
    reconnected.release();
    await draft.releaseThread();
    assert.equal(existsSync(file), false);
    assert.equal(f.pool.hasThread(id), false);
    await assert.rejects(f.pool.connect(id));
    await assert.rejects(draft.workspace.prompt('stale'), /unavailable/);
    const next = await f.pool.connect(undefined, true);
    assert.notEqual(next.workspace.state.threadId, id);
    await f.pool.deleteThread(next.workspace.state.threadId);
    next.release();
  } finally { await f.close(); }
});

test('new chat and first save never enumerate history or open unrelated sessions', async t => {
  const f = fixture();
  try {
    await f.pool.initialize();
    const original = f.store.path(f.first);
    const list = t.mock.method(f.store, 'list');
    const open = t.mock.method(fs, 'openSync');
    const stream = t.mock.method(fs, 'createReadStream');
    const read = t.mock.method(fs, 'readFileSync');
    syncBuiltinESMExports();
    const draft = await f.pool.connect(undefined, true);
    await draft.workspace.prompt('Only this session');
    (await f.pool.connect(draft.workspace.state.threadId)).release();
    assert.equal(f.pool.snapshot().threads.length, 2);
    assert.equal(list.mock.callCount(), 0);
    for (const spy of [open, stream, read]) assert.ok(!spy.mock.calls.some(call => call.arguments[0] === original));
    await draft.workspace.abort();
    draft.release();
  } finally { t.mock.restoreAll(); syncBuiltinESMExports(); await f.close(); }
});

test('first Pi write updates history without changing identity or releasing ownership', async () => {
  const f = fixture();
  const otherStore = new ThreadStore(f.store.directory, f.dir, join(f.dir, 'other-state'));
  const other = new Workspaces(otherStore, '', f.factory);
  try {
    await f.pool.initialize();
    const draft = await f.pool.connect(undefined, true);
    const id = draft.workspace.state.threadId;
    await assert.rejects(other.connect(id), /ENOENT/); // Other instances cannot open an unknown draft.
    await draft.workspace.prompt('First saved prompt');
    (await f.pool.connect(id)).release(); // Wait for serialized catalog refresh.
    assert.equal(draft.workspace.state.threadId, id);
    assert.equal(f.pool.snapshot().threads.find(t => t.id === id)?.title, 'First saved prompt');
    await assert.rejects(other.connect(id), /another server/, 'same lock protects the path after materialization');
    await draft.workspace.abort();
    await draft.releaseThread();
    const saved = await other.connect(id);
    assert.equal(saved.workspace.state.threadId, id);
    saved.release();
  } finally { await other.close(); await f.close(); }
});

test('one agent per thread; parallel runs, independent models/markers, same-thread serialization', async () => {
  const f = fixture();
  try {
    await f.pool.initialize();
    const [a, same] = await Promise.all([f.pool.connect(), f.pool.connect()]);
    assert.equal(a.workspace, same.workspace);
    const b = await f.pool.connect(undefined, true);
    await a.workspace.setModel('test', 'second');
    assert.equal(b.workspace.state.model, 'test/first');
    await Promise.all([a.workspace.prompt('a'), b.workspace.prompt('b')]);
    await assert.rejects(same.workspace.prompt('duplicate'), /already active/);
    await f.pool.connect(b.workspace.state.threadId).then(lease => lease.release()); // Drain catalog discovery.
    assert.equal(f.pool.snapshot(b.workspace).threads.filter(t => t.busy).length, 2);
    const ar = f.agents.get(f.first)!;
    const br = f.agents.get(b.workspace.state.threadId)!;
    assert.notEqual(ar.stateDir, br.stateDir);
    assert.ok(existsSync(join(ar.stateDir, 'run-active')));
    await b.workspace.abort();
    assert.equal(a.workspace.state.busy, true);
    assert.ok(existsSync(join(ar.stateDir, 'run-active')));
    assert.equal(existsSync(join(br.stateDir, 'run-active')), false);
    a.release(); same.release(); b.release();
    const reconnected = await f.pool.connect(f.first);
    assert.equal(reconnected.workspace.state.busy, true);
    assert.equal(ar.prompts, 1);
    reconnected.release();
    assert.equal(existsSync(join(f.dir, 'state/active-thread.json')), false, 'selection is never persisted globally');
  } finally { await f.close(); }
});

test('session ownership blocks another server until stopped; invalid paths and startup failures release safely', async () => {
  const f = fixture();
  const other = new Workspaces(f.store, f.first, f.factory);
  try {
    const lease = await f.pool.connect();
    await lease.workspace.setModel('test', 'second');
    await assert.rejects(other.connect(), /another server/);
    await assert.rejects(f.pool.connect('../outside.jsonl'), /Invalid thread/);
    lease.release();
    await f.pool.close();
    const takeover = await other.connect();
    assert.notEqual(takeover.workspace, lease.workspace);
    assert.equal(takeover.workspace.state.model, 'test/second', 'thread preference survives ownership transfer');
    takeover.release();
    const failedFile = f.store.create();
    persistSession(failedFile, f.dir);
    const failedId = f.store.id(failedFile);
    const broken = new Workspaces(f.store, failedId, () => { throw new Error('startup failed'); });
    try { await assert.rejects(broken.connect(), /startup failed/); }
    finally { await broken.close(); }
    const recovered = await other.connect(failedId); recovered.release();
  } finally { await other.close(); await f.close(); }
});

test('confirmed takeover stops active owner with multiple tabs before opening on the requester', async () => {
  const f = fixture();
  const other = new Workspaces(f.store, f.first, f.factory);
  let finish!: () => void;
  try {
    const a = await f.pool.connect(), same = await f.pool.connect();
    await a.workspace.setModel('test', 'second');
    await a.workspace.prompt('in progress');
    const close = a.workspace.close.bind(a.workspace);
    const gate = new Promise<void>(resolve => { finish = resolve; });
    let entered!: () => void;
    const stopping = new Promise<void>(resolve => { entered = resolve; });
    a.workspace.close = async () => { const stopped = close(); entered(); await gate; await stopped; };
    const r = await other.takeovers.request(f.first);
    await f.pool.takeovers.decide(f.first, r.id, 'allow');
    await f.pool.pollTakeovers();
    await stopping;
    assert.equal(same.workspace.state.available, false);
    await assert.rejects(other.connect(), /another server/);
    await assert.rejects(same.workspace.prompt('late prompt'), /unavailable/i);
    finish();
    for (let i = 0; i < 100 && (await other.takeovers.status(f.first, r.id)).status !== 'released'; i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal((await other.takeovers.status(f.first, r.id)).status, 'released');
    assert.match(a.workspace.state.notice, /moved to slot/);
    const b = await other.connect();
    assert.equal(b.workspace.state.model, 'test/second');
    assert.notEqual(b.workspace, a.workspace);
    assert.ok(existsSync(f.store.path(f.first)));
    a.release(); same.release(); b.release();
  } finally { finish?.(); await other.close(); await f.close(); }
});

test('takeover failure and background runs never release the session lock', async () => {
  const f = fixture();
  const other = new Workspaces(f.store, f.first, f.factory);
  try {
    const a = await f.pool.connect();
    a.workspace.background('job', async () => {});
    const r = await other.takeovers.request(f.first);
    await f.pool.takeovers.decide(f.first, r.id, 'allow');
    await f.pool.pollTakeovers();
    for (let i = 0; i < 100 && (await other.takeovers.status(f.first, r.id)).status !== 'failed'; i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal((await other.takeovers.status(f.first, r.id)).status, 'failed');
    await assert.rejects(other.connect(), /another server/);
    assert.equal(a.workspace.state.available, true);
    delete a.workspace.state.backgroundRun;
    const close = a.workspace.close.bind(a.workspace);
    a.workspace.close = async () => { a.workspace.state.available = false; throw new Error('exit unknown'); };
    const second = await other.takeovers.request(f.first);
    await f.pool.takeovers.decide(f.first, second.id, 'allow');
    await f.pool.pollTakeovers();
    for (let i = 0; i < 100 && (await other.takeovers.status(f.first, second.id)).status !== 'failed'; i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal((await other.takeovers.status(f.first, second.id)).status, 'failed');
    await assert.rejects(other.connect(), /another server/);
    a.workspace.close = close;
    a.release();
  } finally { await other.close(); await f.close(); }
});

test('explicit release transfers ownership immediately and preserves saved preferences and catalog', async () => {
  const f = fixture();
  const other = new Workspaces(f.store, f.first, f.factory);
  try {
    await f.pool.initialize();
    const lease = await f.pool.connect();
    await lease.workspace.setModel('test', 'second');
    await lease.releaseThread();
    assert.ok(existsSync(f.store.path(f.first)));
    assert.ok(f.pool.snapshot().threads.some(t => t.id === f.first));
    const takeover = await other.connect();
    assert.equal(takeover.workspace.state.model, 'test/second');
    await assert.rejects(lease.releaseThread(), /selected thread changed/);
    lease.release(); // Idempotent after explicit release.
    takeover.release();
  } finally { await other.close(); await f.close(); }
});

test('release rejects other viewers, busy/background/uncertain agents and detached leases', async () => {
  const f = fixture();
  try {
    const a = await f.pool.connect(), b = await f.pool.connect();
    await assert.rejects(a.releaseThread(), /other tabs/);
    assert.equal(a.workspace.state.available, true);
    b.release();
    await assert.rejects(b.releaseThread(), /selected thread changed/);
    await a.workspace.prompt('working');
    await assert.rejects(a.releaseThread(), /finishes running/);
    await a.workspace.abort();
    a.workspace.background('job', async () => {});
    await assert.rejects(a.releaseThread(), /finishes running/);
    a.workspace.state.available = false;
    await assert.rejects(a.releaseThread(), /uncertain/);
    a.release();
  } finally { await f.close(); }
});

test('release holds lock and blocks prompts until shutdown completes; failures retain ownership', async () => {
  const f = fixture();
  const other = new Workspaces(f.store, f.first, f.factory);
  let finish!: () => void;
  try {
    const a = await f.pool.connect();
    const close = a.workspace.close.bind(a.workspace);
    const gate = new Promise<void>(resolve => { finish = resolve; });
    let entered!: () => void;
    const stopping = new Promise<void>(resolve => { entered = resolve; });
    a.workspace.close = async () => { const stopped = close(); entered(); await gate; await stopped; throw new Error('exit uncertain'); };
    const releasing = a.releaseThread();
    const rejected = assert.rejects(releasing, /exit uncertain/);
    await stopping;
    await assert.rejects(a.workspace.prompt('race'), /unavailable/i);
    await assert.rejects(other.connect(), /another server/);
    finish(); await rejected;
    await assert.rejects(other.connect(), /another server/);
    a.workspace.close = close;
    a.release();
  } finally { finish?.(); await other.close(); await f.close(); }
});

test('release serializes with a new viewer and tolerates requester disconnect during shutdown', async () => {
  const f = fixture();
  let finish!: () => void;
  try {
    const a = await f.pool.connect();
    const newViewer = f.pool.connect();
    await assert.rejects(a.releaseThread(), /other tabs/);
    (await newViewer).release();
    const close = a.workspace.close.bind(a.workspace);
    let entered!: () => void;
    const stopping = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { finish = resolve; });
    a.workspace.close = async () => { const stopped = close(); entered(); await gate; await stopped; };
    const releasing = a.releaseThread();
    await stopping;
    a.release(); // Socket disconnect while explicit shutdown is in flight.
    const reopening = f.pool.connect();
    finish(); await releasing;
    const b = await reopening;
    assert.notEqual(a.workspace, b.workspace);
    assert.equal(b.workspace.state.available, true);
    await b.releaseThread(); // No dangling/double-decremented references.
  } finally { finish?.(); await f.close(); }
});

test('deletion rejects busy/foreign-owned threads, stops idle writers and persists across restart', async () => {
  const f = fixture();
  const other = new Workspaces(f.store, f.first, f.factory);
  try {
    await f.pool.initialize();
    const a = await f.pool.connect();
    const file = f.store.path(f.first);
    f.store.remember(file);
    await assert.rejects(other.deleteThread(f.first), /another server/);
    await a.workspace.prompt('running');
    await assert.rejects(f.pool.deleteThread(f.first), /finishes running/);
    await a.workspace.abort();
    await a.workspace.setModel('test', 'second');
    const stateDir = f.agents.get(f.first)!.stateDir;
    await f.pool.deleteThread(f.first);
    assert.equal(f.agents.get(f.first)!.stops, 1);
    assert.equal(existsSync(file), false);
    assert.equal(existsSync(stateDir), false);
    assert.equal(f.pool.snapshot().threads.length, 0);
    await assert.rejects(a.workspace.prompt('stale'), /unavailable/);
    await assert.rejects(f.pool.connect(f.first));
    await assert.rejects(f.pool.deleteThread('../outside.jsonl'), /Invalid thread/);
    a.release();
    const fresh = await f.store.initial();
    assert.notEqual(fresh, file, 'legacy preference does not prevent startup');
    const b = await f.pool.connect(undefined, true);
    const second = b.workspace.state.threadId;
    await b.workspace.prompt('Keep this thread');
    await b.workspace.abort();
    b.release();
    await f.pool.close();
    await other.initialize();
    await other.deleteThread(second); // Nonresident session uses the same lock.
    assert.equal((await f.store.list()).some(t => t.id === second), false);
  } finally { await other.close(); await f.close(); }
});

test('failed deletion retains the session and allows reopening without a second writer', async t => {
  const f = fixture();
  try {
    await f.pool.initialize();
    const a = await f.pool.connect();
    const file = f.store.path(f.first);
    const deletion = t.mock.method(f.store, 'delete', () => { throw new Error('unlink failed'); });
    await assert.rejects(f.pool.deleteThread(f.first), /unlink failed/);
    deletion.mock.restore();
    assert.ok(existsSync(file));
    assert.equal(f.pool.snapshot().threads.length, 1);
    assert.equal(f.agents.get(f.first)!.stops, 1);
    await assert.rejects(a.workspace.prompt('stale'), /unavailable/);
    const reopened = await f.pool.connect(f.first);
    assert.notEqual(reopened.workspace, a.workspace);
    a.release(); reopened.release();
  } finally { await f.close(); }
});

test('deletion serializes reconnects and blocks prompts while stopping the writer', async () => {
  const f = fixture();
  let finishStop!: () => void;
  const stopped = new Promise<void>(resolve => { finishStop = resolve; });
  try {
    const a = await f.pool.connect();
    const close = a.workspace.close.bind(a.workspace);
    let stopping!: () => void;
    const started = new Promise<void>(resolve => { stopping = resolve; });
    a.workspace.close = async () => { await close(); stopping(); await stopped; };
    const deletion = f.pool.deleteThread(f.first);
    await started;
    await assert.rejects(a.workspace.prompt('race'), /unavailable/);
    const reconnect = assert.rejects(f.pool.connect(f.first));
    finishStop();
    await deletion; await reconnect;
    assert.equal((await f.store.list()).length, 0);
    a.release();
  } finally { finishStop(); await f.close(); }
});

test('capacity never evicts subscribed or busy agents; disconnected idle agents are reaped', async () => {
  const f = fixture(1, 25);
  try {
    const a = await f.pool.connect();
    await assert.rejects(f.pool.connect(undefined, true), /slots are in use/);
    await a.workspace.prompt('keep running'); a.release();
    await new Promise(resolve => setTimeout(resolve, 80));
    assert.equal(f.agents.get(f.first)!.stops, 0);
    await assert.rejects(f.pool.connect(undefined, true), /slots are in use/);
    await a.workspace.abort();
    await new Promise(resolve => setTimeout(resolve, 80));
    assert.equal(f.agents.get(f.first)!.stops, 1);
    const b = await f.pool.connect(undefined, true); b.release();
  } finally { await f.close(); }
});

test('takeover websocket requests are connection scoped and malformed targets cannot dispatch', async () => {
  const f = fixture();
  const other = new Workspaces(f.store, f.first, f.factory);
  const origin = 'http://localhost:3000', token = 't'.repeat(64);
  const app = createApp(other, { origin, token, webDir: resolve('dist/web') });
  const sockets: WebSocket[] = [];
  try {
    const owner = await f.pool.connect();
    await other.initialize();
    app.server.listen(0, '127.0.0.1'); await once(app.server, 'listening');
    const address = app.server.address(); assert.ok(address && typeof address !== 'string');
    async function open() {
      const ws = new WebSocket(`ws://127.0.0.1:${(address as { port: number }).port}/ws`, { origin });
      sockets.push(ws);
      const messages: ServerMessage[] = [];
      ws.on('message', raw => messages.push(JSON.parse(raw.toString())));
      async function wait(predicate: (m: ServerMessage) => boolean) {
        for (let i = 0; i < 300; i++) {
          const index = messages.findIndex(predicate);
          if (index >= 0) return messages.splice(index, 1)[0];
          await new Promise(resolve => setTimeout(resolve, 10));
        }
        throw new Error('Message timeout');
      }
      await once(ws, 'open');
      ws.send(JSON.stringify({ type: 'auth', token, threadId: f.first }));
      const error = await wait(m => m.type === 'error');
      assert.equal(error.type === 'error' && error.lockedThreadId, f.first);
      await wait(m => m.type === 'snapshot');
      return { ws, wait, send(command: object) { ws.send(JSON.stringify(command)); } };
    }
    const a = await open(), b = await open();
    a.send({ type: 'takeover_request', id: 'request', targetId: f.first });
    const response = await a.wait(m => m.type === 'takeovers' && !!m.outgoing);
    assert.equal(response.type, 'takeovers');
    if (response.type !== 'takeovers' || !response.outgoing) throw new Error('Missing request');
    const r = response.outgoing;
    await a.wait(m => m.type === 'ack' && m.id === 'request');
    b.send({ type: 'takeover_decide', id: 'foreign', targetId: f.first, requestId: r.id, decision: 'cancel' });
    const foreign = await b.wait(m => m.type === 'error' && m.id === 'foreign');
    assert.match(foreign.type === 'error' ? foreign.message : '', /another connection/);
    a.send({ type: 'takeover_decide', id: 'early-force', targetId: f.first, requestId: r.id, decision: 'force' });
    await a.wait(m => m.type === 'error' && m.id === 'early-force');
    a.send({ type: 'takeover_open', id: 'early-open', targetId: f.first, requestId: r.id });
    await a.wait(m => m.type === 'error' && m.id === 'early-open');
    a.send({ type: 'takeover_request', id: 'invalid', targetId: '../outside.jsonl' });
    await a.wait(m => m.type === 'error' && m.id === 'invalid');
    assert.equal(owner.workspace.state.available, true);
    assert.equal(f.agents.get(f.first)!.stops, 0);
    a.send({ type: 'takeover_decide', id: 'cancel', targetId: f.first, requestId: r.id, decision: 'cancel' });
    await a.wait(m => m.type === 'ack' && m.id === 'cancel');
    assert.equal((await other.takeovers.status(f.first, r.id)).status, 'cancelled');
    owner.release();
  } finally {
    for (const ws of sockets) ws.terminate();
    await app.close(); await other.close(); await f.close();
  }
});

test('two websocket clients select independently; background runs, reconnect, catalog and stale request isolation', { timeout: 15_000 }, async () => {
  const f = fixture(); await f.pool.initialize();
  const origin = 'http://localhost:3000', token = 't'.repeat(64);
  const app = createApp(f.pool, { origin, token, webDir: resolve('dist/web') });
  app.server.listen(0, '127.0.0.1'); await once(app.server, 'listening');
  const address = app.server.address(); assert.ok(address && typeof address !== 'string');
  const port = address.port;
  const sockets: WebSocket[] = [];
  async function open(threadId = f.first, startRequestId?: string) {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { origin }); sockets.push(ws);
    const messages: ServerMessage[] = [];
    ws.on('message', raw => messages.push(JSON.parse(raw.toString())));
    async function wait(predicate: (m: ServerMessage) => boolean) {
      for (let i = 0; i < 500; i++) {
        const index = messages.findIndex(predicate);
        if (index >= 0) return messages.splice(index, 1)[0];
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      throw new Error('Message timeout');
    }
    await once(ws, 'open'); ws.send(JSON.stringify({ type: 'auth', token, threadId, startRequestId }));
    const initial = await wait(m => m.type === 'snapshot');
    assert.equal(initial.type, 'snapshot');
    if (initial.type !== 'snapshot') throw new Error('Expected snapshot');
    return { ws, messages, wait, initial: initial.state, send(command: object) { ws.send(JSON.stringify(command)); } };
  }
  try {
    const a = await open(), b = await open();
    a.send({ type: 'prompt', threadId: f.first, id: 'run-a', text: 'first' });
    await a.wait(m => m.type === 'ack' && m.id === 'run-a');
    b.send({ type: 'new_thread', threadId: f.first, id: 'new' });
    const reply = await b.wait(m => m.type === 'snapshot' && m.state.threadId !== f.first);
    assert.equal(reply.type, 'snapshot'); if (reply.type !== 'snapshot') return;
    const second = reply.state.threadId;
    await b.wait(m => m.type === 'ack' && m.id === 'new');
    b.send({ type: 'prompt', threadId: second, id: 'run-b', text: 'second' });
    await b.wait(m => m.type === 'ack' && m.id === 'run-b');
    await a.wait(m => m.type === 'threads' || (m.type === 'snapshot' && m.state.threads.length === 2));
    assert.ok(a.messages.every(m => m.type !== 'snapshot' || m.state.threadId === f.first));
    b.send({ type: 'stop', threadId: f.first, id: 'stale' });
    await b.wait(m => m.type === 'error' && m.id === 'stale');
    assert.equal(f.agents.get(f.first)!.prompts, 1);
    a.ws.close(); await once(a.ws, 'close');
    const externalFile = f.store.create();
    persistSession(externalFile, f.dir);
    const external = f.store.id(externalFile);
    assert.ok(!f.pool.snapshot().threads.some(t => t.id === external), 'external creation bypasses the cached catalog');
    const resident = f.agents.get(f.first);
    const resumed = await open();
    assert.ok(resumed.initial.threads.some(t => t.id === external), 'reconnect discovers threads created outside this pool');
    assert.equal(f.agents.get(f.first), resident, 'refresh does not restart the selected agent');
    resumed.send({ type: 'stop', threadId: f.first, id: 'stop-a' });
    await resumed.wait(m => m.type === 'ack' && m.id === 'stop-a');
    const lease = await f.pool.connect(second);
    assert.equal(lease.workspace.state.busy, true); lease.release();
    b.send({ type: 'switch_thread', threadId: second, targetId: f.first, id: 'switch' });
    await b.wait(m => m.type === 'snapshot' && m.state.threadId === f.first);
    await b.wait(m => m.type === 'ack' && m.id === 'switch');
    b.send({ type: 'release_thread', threadId: second, id: 'stale-release' });
    await b.wait(m => m.type === 'error' && m.id === 'stale-release');
    b.send({ type: 'release_thread', threadId: f.first, id: 'shared-release' });
    await b.wait(m => m.type === 'error' && m.id === 'shared-release');
    resumed.ws.close(); await once(resumed.ws, 'close');
    b.send({ type: 'release_thread', threadId: f.first, id: 'release' });
    await b.wait(m => m.type === 'ack' && m.id === 'release');
    await b.wait(m => m.type === 'snapshot' && m.selected === true && m.state.threadId === '');
    b.send({ type: 'prompt', threadId: f.first, id: 'released-prompt', text: 'stale' });
    await b.wait(m => m.type === 'error' && m.id === 'released-prompt');
    b.send({ type: 'release_thread', threadId: '', id: 'no-selection-release' });
    await b.wait(m => m.type === 'error' && m.id === 'no-selection-release');
    const externalChooserFile = f.store.create();
    persistSession(externalChooserFile, f.dir);
    const externalForChooser = f.store.id(externalChooserFile);
    const chooser = await open('');
    assert.ok(chooser.initial.threads.some(t => t.id === externalForChooser), 'empty selection also refreshes the catalog');
    assert.equal(chooser.initial.threadId, '');
    assert.equal(f.agents.get(f.first)!.stops, 1, 'empty selection must not reopen the default');
    chooser.ws.close(); await once(chooser.ws, 'close');
    b.send({ type: 'switch_thread', threadId: '', targetId: f.first, id: 'reopen' });
    await b.wait(m => m.type === 'ack' && m.id === 'reopen');
    const viewer = await open();
    b.send({ type: 'delete_thread', threadId: f.first, targetId: second, id: 'wrong-delete' });
    await b.wait(m => m.type === 'error' && m.id === 'wrong-delete');
    b.send({ type: 'delete_thread', threadId: f.first, targetId: f.first, id: 'delete' });
    await b.wait(m => m.type === 'ack' && m.id === 'delete');
    await viewer.wait(m => m.type === 'snapshot' && m.selected === true && m.state.threadId === '');
    assert.equal(f.pool.snapshot().threads.some(t => t.id === f.first), false);
    viewer.send({ type: 'prompt', threadId: f.first, id: 'deleted-prompt', text: 'stale' });
    await viewer.wait(m => m.type === 'error' && m.id === 'deleted-prompt');

    const before = f.agents.size;
    viewer.send({ type: 'draft_thread', threadId: '', id: 'blank' });
    await viewer.wait(m => m.type === 'ack' && m.id === 'blank');
    assert.equal(f.agents.size, before, 'opening a blank composer allocates no agent');
    viewer.send({ type: 'prompt', threadId: '', id: 'invalid-first', text: '' });
    await viewer.wait(m => m.type === 'error' && m.id === 'invalid-first');
    assert.equal(f.agents.size, before, 'invalid first messages allocate nothing');
    viewer.send({ type: 'prompt', threadId: '', id: 'first-send', text: 'A new conversation' });
    const created = await viewer.wait(m => m.type === 'snapshot' && !!m.state.threadId);
    assert.ok(created.type === 'snapshot');
    const createdId = created.state.threadId;
    await viewer.wait(m => m.type === 'ack' && m.id === 'first-send');
    assert.equal(f.agents.size, before + 1);
    assert.equal(f.agents.get(createdId)!.prompts, 1);
    viewer.ws.close(); await once(viewer.ws, 'close');
    const recovered = await open('', 'first-send');
    assert.equal(recovered.initial.threadId, createdId, 'lost first-send selection is recoverable');
    assert.equal(f.agents.get(createdId)!.prompts, 1, 'recovery never replays the prompt');
    recovered.send({ type: 'draft_thread', threadId: createdId, id: 'detach' });
    await recovered.wait(m => m.type === 'ack' && m.id === 'detach');
    assert.equal(f.agents.get(createdId)!.stops, 0, 'New thread leaves the previous run alone');
    recovered.send({ type: 'prompt', threadId: '', id: 'first-send', text: 'duplicate' });
    await recovered.wait(m => m.type === 'error' && m.id === 'first-send');
    assert.equal(f.agents.size, before + 1, 'duplicate first-send IDs cannot create another thread');
    assert.equal(f.agents.get(createdId)!.prompts, 1);
  } finally {
    for (const ws of sockets) ws.terminate();
    await app.close(); await f.close();
  }
});
