import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { logger } from '../server/logging.js';
import { Workspace, type Agent } from '../server/workspace.js';
import type { JsonAgentSessionEvent } from '@earendil-works/pi-coding-agent';

export function fakeAgent() {
  let listener: (event: JsonAgentSessionEvent) => void = () => {};
  const calls: string[] = [];
  let model = { provider: 'test', id: 'first' };
  const agent = {
    onEvent(fn: typeof listener) { listener = fn; return () => {}; },
    async getState() { return { model }; },
    async getAvailableModels() { return ['first', 'second'].map(id => ({ provider: 'test', id })); },
    async setModel(provider: string, id: string) { calls.push(`model:${provider}/${id}`); model = { provider, id }; return model; },
    async getEntries() { return { entries: [], leafId: null }; },
    async prompt(text: string) { calls.push(text); },
    async clearQueue() { calls.push('clear'); return { steering: [], followUp: [] }; },
    async abort() { calls.push('abort'); listener({ type: 'agent_settled', aborted: true }); },
    async stop() { calls.push('stop'); },
  } as unknown as Agent;
  return { agent, calls, emit: (event: unknown) => listener(event as JsonAgentSessionEvent) };
}

test('one run, streamed blocks, authoritative final message, settled not agent_end', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-workspace-test-'));
  const fake = fakeAgent();
  const workspace = new Workspace(fake.agent, dir);
  try {
    await workspace.initialize();
    await workspace.prompt('hello');
    await assert.rejects(workspace.prompt('second'), /already active/);
    assert.equal(existsSync(join(dir, 'run-active')), true);
    fake.emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'hel' } });
    fake.emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'lo' } });
    assert.equal(workspace.state.liveText, 'hello');
    fake.emit({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'final' }] } });
    assert.equal(workspace.state.liveText, '');
    assert.equal(workspace.state.messages[0].text, 'final');
    fake.emit({ type: 'agent_end', messages: [], willRetry: true });
    assert.equal(workspace.state.busy, true);
    fake.emit({ type: 'agent_settled', aborted: false });
    assert.equal(workspace.state.busy, false);
    assert.equal(existsSync(join(dir, 'run-active')), false);
    await workspace.prompt('again');
    await workspace.abort();
    assert.deepEqual(fake.calls.slice(-2), ['clear', 'abort']);
    assert.equal(workspace.state.busy, false);
    assert.equal(existsSync(join(dir, 'run-active')), false);
  } finally { await workspace.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('notification summary is final-only and cannot carry across runs or aborts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-summary-test-'));
  const fake = fakeAgent();
  const workspace = new Workspace(fake.agent, dir);
  try {
    await workspace.initialize();
    workspace.state.threadId = 'thread';
    workspace.state.threads = [{ id: 'thread', title: 'Test', updatedAt: '' }];
    const summary = () => workspace.state.threads[0].notificationSummary;
    await workspace.prompt('hello');
    fake.emit({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: '**Done**.\n\nDetails' }] } });
    assert.equal(summary(), undefined, 'hidden until settled');
    fake.emit({ type: 'agent_settled', aborted: false });
    assert.equal(summary(), 'Done.');
    for (const stopReason of ['toolUse', 'error', 'aborted', 'length']) {
      await workspace.prompt('again');
      assert.equal(summary(), undefined);
      fake.emit({ type: 'message_end', message: { role: 'assistant', stopReason, content: [{ type: 'text', text: 'Not final' }] } });
      fake.emit({ type: 'agent_settled', aborted: false });
      assert.equal(summary(), undefined);
    }
    await workspace.prompt('again');
    fake.emit({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'Aborted run' }] } });
    fake.emit({ type: 'agent_settled', aborted: true });
    assert.equal(summary(), undefined);
  } finally { await workspace.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('client context is validated before dispatch and reset for prompts without metadata', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-client-context-'));
  const fake = fakeAgent();
  const contexts: unknown[] = [];
  const workspace: Workspace = new Workspace(fake.agent, dir, undefined, undefined, false, async context => {
    assert.equal(workspace.state.busy, true, 'other clients cannot interleave metadata updates');
    contexts.push(context);
  });
  try {
    await workspace.initialize();
    await assert.rejects(workspace.prompt('invalid', [], { timezone: 'bad', timezoneSource: 'browser' }), /Invalid client timezone/);
    assert.deepEqual(fake.calls, []);
    assert.deepEqual(contexts, []);
    await workspace.prompt('hello', [], { city: 'Seoul' });
    await assert.rejects(workspace.prompt('other browser', [], { city: 'Paris' }), /already active/);
    assert.deepEqual(contexts, [{ city: 'Seoul' }]);
    fake.emit({ type: 'agent_settled', aborted: false });
    await workspace.prompt('no sharing');
    assert.deepEqual(contexts, [{ city: 'Seoul' }, undefined]);
    assert.deepEqual(fake.calls, ['hello', 'no sharing']);
    assert.doesNotMatch(JSON.stringify(workspace.state), /Seoul|Paris/);
  } finally { await workspace.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('tool cards retain arguments, reconcile results, and mark unfinished calls interrupted', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-tools-test-'));
  const fake = fakeAgent();
  const workspace = new Workspace(fake.agent, dir);
  try {
    await workspace.initialize();
    const args = { path: 'example.ts', edits: [{ oldText: 'before', newText: 'after' }] };
    fake.emit({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'toolCall', id: 'edit-1', name: 'edit', arguments: args }] } });
    assert.equal(workspace.state.messages.length, 1, 'no empty assistant card');
    fake.emit({ type: 'tool_execution_start', toolCallId: 'edit-1', toolName: 'edit', args });
    fake.emit({ type: 'tool_execution_update', toolCallId: 'edit-1', toolName: 'edit', partialResult: { content: [{ type: 'text', text: 'editing' }] } });
    const tool = workspace.state.messages[0].tool!;
    assert.deepEqual(tool.args, args);
    assert.equal(tool.output, 'editing');
    assert.equal(tool.status, 'running');
    fake.emit({ type: 'tool_execution_end', toolCallId: 'edit-1', toolName: 'edit', isError: false, result: { content: [{ type: 'text', text: 'Done' }] } });
    fake.emit({ type: 'message_end', message: { role: 'toolResult', toolCallId: 'edit-1', toolName: 'edit', content: [{ type: 'text', text: 'Done' }] } });
    assert.equal(workspace.state.messages.length, 1);
    assert.equal(tool.status, 'succeeded');
    assert.ok(tool.endedAt! >= tool.startedAt!);
    assert.deepEqual(workspace.state.tools, {});
    fake.emit({ type: 'tool_execution_start', toolCallId: 'bash-1', toolName: 'bash', args: { command: 'sleep 10' } });
    fake.emit({ type: 'agent_settled', aborted: true });
    assert.equal(workspace.state.messages[1].tool?.status, 'interrupted');
    assert.equal(tool.status, 'succeeded');
    fake.emit({ type: 'message_end', message: { role: 'toolResult', toolCallId: 'orphan', toolName: 'custom', isError: true, content: [{ type: 'text', text: 'Failed' }] } });
    assert.equal(workspace.state.messages[2].tool?.status, 'failed');
  } finally { await workspace.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('tool telemetry is opt-in, bounded, and counted once per live execution', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-telemetry-'));
  const fake = fakeAgent();
  const workspace = new Workspace(fake.agent, dir);
  const previous = process.env.NOOKFRAME_TOOL_TELEMETRY;
  const info = t.mock.method(logger, 'info', () => {});
  const begin = (toolName = 'bash') => fake.emit({ type: 'tool_execution_start', toolName, toolCallId: 'private', args: { command: 'private' } });
  const end = (text: string, isError = true) => fake.emit({ type: 'tool_execution_end', toolCallId: 'private', toolName: 'bash', isError, result: { content: [{ type: 'text', text }] } });
  try {
    await workspace.initialize();
    delete process.env.NOOKFRAME_TOOL_TELEMETRY;
    begin(); end('private');
    assert.equal(info.mock.callCount(), 0);
    process.env.NOOKFRAME_TOOL_TELEMETRY = '1';
    workspace.state.model = 'private/gpt-6.3-astra';
    begin(); end('bash: jq: command not found\nCommand exited with code 127');
    end('duplicate');
    fake.emit({ type: 'message_end', message: { role: 'toolResult', toolCallId: 'private', isError: true, content: [] } });
    const first = info.mock.calls[0].arguments[0] as Record<string, unknown>;
    assert.deepEqual(first, { event: 'tool_execution', tool: 'bash', outcome: 'failed', category: 'missing_dependency', dependency: 'jq', model: 'gpt-6.3-astra', source: 'interactive', durationMs: first.durationMs });
    assert.ok(typeof first.durationMs === 'number' && first.durationMs >= 0);
    workspace.state.model = 'private';
    workspace.background('private', async () => {});
    await workspace.startBackground('private', undefined, 'scheduled');
    begin(); end("KeyError: 'private'");
    begin(); end("ModuleNotFoundError: No module named 'private'");
    begin(); end('private', false);
    begin('private'); fake.emit({ type: 'agent_settled', aborted: true });
    const records = info.mock.calls.map(call => call.arguments[0] as Record<string, unknown>);
    assert.equal(records.length, 5);
    assert.equal(records[1].category, 'invalid_input');
    assert.equal(records[1].source, 'scheduled');
    assert.equal(records[2].dependency, 'other');
    assert.equal(records[3].outcome, 'succeeded');
    assert.equal(records[4].outcome, 'interrupted');
    assert.doesNotMatch(JSON.stringify(records), /private/);
    info.mock.mockImplementation(() => { throw new Error('sink failed'); });
    begin(); end('private');
  } finally {
    if (previous === undefined) delete process.env.NOOKFRAME_TOOL_TELEMETRY;
    else process.env.NOOKFRAME_TOOL_TELEMETRY = previous;
    await workspace.close(); rmSync(dir, { recursive: true, force: true });
  }
});

test('history reconstructs joined tool cards without inventing execution times', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-tool-history-test-'));
  const fake = fakeAgent();
  fake.agent.getEntries = async () => ({ leafId: 'b', entries: [
    { id: 'a', parentId: null, type: 'message', message: { role: 'assistant', content: [
      { type: 'toolCall', id: 'complete', name: 'read', arguments: { path: 'file.ts' } },
      { type: 'toolCall', id: 'unfinished', name: 'custom', arguments: {} },
    ] } },
    { id: 'b', parentId: 'a', type: 'message', message: { role: 'toolResult', toolCallId: 'complete', toolName: 'read', content: [{ type: 'text', text: 'file content' }] } },
  ] }) as Awaited<ReturnType<Agent['getEntries']>>;
  const workspace = new Workspace(fake.agent, dir);
  try {
    await workspace.initialize();
    assert.equal(workspace.state.messages.length, 2);
    const tool = workspace.state.messages[0].tool!;
    assert.equal(tool.status, 'succeeded');
    assert.equal(tool.output, 'file content');
    assert.equal(tool.args.path, 'file.ts');
    assert.equal(tool.startedAt, undefined);
    assert.equal(tool.endedAt, undefined);
    assert.equal(workspace.state.messages[1].tool?.status, 'interrupted');
  } finally { await workspace.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('restart exposes interruption marker without resubmitting', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-workspace-test-'));
  const first = new Workspace(fakeAgent().agent, dir);
  const fake = fakeAgent();
  let second: Workspace | undefined;
  try {
    await first.prompt('do work');
    second = new Workspace(fake.agent, dir);
    await second.initialize();
    assert.match(second.state.notice, /interrupted/);
    assert.deepEqual(fake.calls, []);
  } finally { await first.close(); await second?.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('ambiguous prompt failure prevents duplicate work', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-workspace-test-'));
  const fake = fakeAgent();
  fake.agent.prompt = async () => { throw new Error('timeout'); };
  const workspace = new Workspace(fake.agent, dir);
  try {
    await assert.rejects(workspace.prompt('hello'), /uncertain/);
    assert.equal(workspace.state.available, false);
    assert.equal(existsSync(join(dir, 'run-active')), true);
    await assert.rejects(workspace.prompt('retry'), /unavailable/);
  } finally { await workspace.close(); rmSync(dir, { recursive: true, force: true }); }
});
