import { attentionInstructions, findingKey } from './attention.js';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import lockfile from 'proper-lockfile';
import { AgentCapacityError } from '../agent-capacity.js';
import type { WorkspaceLease, Workspaces } from '../workspaces.js';
import { JobStore, type JobRun, type RunStatus } from './store.js';

import { notificationSummary } from '../../shared/notification-summary.js';

function externalPreview(run: JobRun, status: RunStatus, text: string) {
  if (!run.externalKey) return '';
  // A standalone section heading often precedes the first actual finding.
  const result = status === 'completed'
    ? notificationSummary(text.trimStart().replace(/^#{1,6}[ \t]+[^\n]*\n\s*/, '')) || 'Completed'
    : status === 'timed_out' ? 'Timed out' : status === 'cancelled' ? 'Cancelled' : 'Failed';
  return notificationSummary(run.title ? `${run.title}: ${result}` : result);
}

export class JobRunner {
  private timer?: ReturnType<typeof setInterval>;
  private release?: () => Promise<void>;
  private pending?: Promise<void>;
  private closing = false;
  private compromised = false;
  private lastScheduleCheck = -Infinity;
  private active?: { run: JobRun; lease: WorkspaceLease; deadline: number };
  constructor(private store: JobStore, private pool: Workspaces, private notify: (threadId: string, summary: string) => Promise<void> = async () => {}) {}
  async start() {
    const directory = join(this.store.directory, 'runner');
    await mkdir(directory, { recursive: true, mode: 0o700 });
    this.release = await lockfile.lock(directory, { stale: 30_000, update: 10_000, retries: 0, onCompromised: () => {
      this.compromised = true; this.closing = true;
      if (this.timer) clearInterval(this.timer);
      void this.active?.lease.workspace.close().catch(() => {});
    } });
    try {
      for (const run of await this.store.runs()) if (['running', 'stopping'].includes(run.status)) {
        await this.store.transition(run.id, ['running', 'stopping'], { status: 'uncertain', summary: 'Server interrupted. No automatic retry; inspect the process and thread before recovery.' });
      }
      this.timer = setInterval(() => { void this.tick().catch(() => { /* Durable state stays blocked on failure. */ }); }, 500);
      this.timer.unref();
    } catch (error) { await this.release(); this.release = undefined; throw error; }
  }
  tick(): Promise<void> {
    if (this.pending) return this.pending;
    this.pending = this.step().catch(async error => {
      this.closing = true;
      if (this.timer) clearInterval(this.timer);
      if (this.active) {
        this.active.lease.workspace.stoppingBackground();
        await this.active.lease.workspace.close().catch(() => {});
        await this.store.transition(this.active.run.id, ['running', 'stopping'], { status: 'uncertain', summary: 'Runner failed; execution stopped or remains unconfirmed. Inspect before recovery.' }).catch(() => {});
      }
      throw error;
    }).finally(() => { this.pending = undefined; });
    return this.pending;
  }
  private async step() {
    if (this.closing) return;
    if (performance.now() - this.lastScheduleCheck >= 5000) {
      await this.store.enqueueDue();
      this.lastScheduleCheck = performance.now();
    }
    const runs = await this.store.runs();
    if (this.active) {
      const { run, lease, deadline } = this.active;
      const current = runs.find(r => r.id === run.id);
      if (!current) throw new Error('Active run disappeared');
      if (current.cancelRequested) await this.finish('cancelled');
      else if (Date.now() >= deadline) await this.finish('timed_out');
      else if (!lease.workspace.state.available) await this.finish('failed');
      else if (!lease.workspace.state.busy) {
        const last = lease.workspace.state.messages.filter(m => m.role === 'assistant').at(-1);
        await this.finish(last?.error || !last ? 'failed' : 'completed');
      }
      return;
    }
    // An interrupted process may still exist. Never start another automatically.
    if (runs.some(r => ['uncertain', 'running', 'stopping'].includes(r.status))) return;
    const run = runs.find(r => r.status === 'queued');
    if (!run) return;
    let lease: WorkspaceLease | undefined;
    try {
      lease = await this.pool.connect(undefined, true, {
        id: run.id, chatAccess: run.chatAccess,
        cancel: async () => { await this.store.cancelRun(run.id); },
        beforeStart: async threadId => {
          if (this.closing) throw new Error('Runner stopping');
          await this.store.transition(run.id, ['queued'], { status: 'running', threadId, startedAt: new Date().toISOString() });
        },
      });
      this.active = { run, lease, deadline: Date.now() + run.job.timeoutSeconds * 1000 };
      if (this.compromised) { await lease.workspace.close(); return; }
      if (this.closing) return;
      const claimed = (await this.store.runs()).find(r => r.id === run.id);
      if (!claimed || claimed.status !== 'running' || !Number.isFinite(Date.parse(claimed.startedAt ?? ''))) throw new Error('Run claim changed');
      this.active.deadline = Date.parse(claimed.startedAt!) + run.job.timeoutSeconds * 1000;
      if (claimed.cancelRequested) { await this.finish('cancelled'); return; }
      if (Date.now() >= this.active.deadline) { await this.finish('timed_out'); return; }
      await lease.workspace.startBackground((run.chatAccess ? 'This timer starts a normal chat, not advance approval for actions. If fresh user confirmation or input is needed, ask in this thread and end the turn without taking that action.\n\n' : '') + run.job.prompt + (run.job.notify === 'attention' ? attentionInstructions : ''), run.title,
        run.scheduledFor ? 'scheduled' : run.externalKey ? 'external' : 'manual');
    } catch (error) {
      if (lease) { if (this.closing) throw error; await this.finish('failed'); return; }
      const current = (await this.store.runs()).find(r => r.id === run.id);
      // Capacity errors happen before durable dispatch; leave queued for later.
      if (current?.status === 'queued' && error instanceof AgentCapacityError) return;
      if (current && ['queued', 'running'].includes(current.status)) await this.store.transition(run.id, [current.status], {
        status: current.status === 'running' ? 'uncertain' : 'failed', summary: 'Agent startup failed; no automatic retry.', endedAt: new Date().toISOString(),
      });
    }
  }
  private async finish(status: RunStatus) {
    const active = this.active;
    if (!active) return;
    const workspace = active.lease.workspace;
    const threadId = workspace.state.threadId;
    const text = workspace.state.messages.filter(m => m.role === 'assistant').at(-1)?.text ?? '';
    const key = status === 'completed' && active.run.job.notify === 'attention' ? findingKey(text) : undefined;
    let notify = false;
    try {
      workspace.stoppingBackground();
      await this.store.transition(active.run.id, ['running', 'stopping'], { status: 'stopping' });
      await this.pool.finishBackground(threadId, async () => {
        if (this.compromised) throw new Error('Runner ownership lost');
        notify = await this.store.finish(active.run.id, status, text.slice(0, 24000), key);
      });
      active.lease.release(); this.active = undefined;
      if (notify) void this.notify(threadId, externalPreview(active.run, status, text)).catch(() => { /* Best effort; never replay a job for a push failure. */ });
    } catch (error) {
      this.closing = true;
      // A failed ledger write must not leave the agent executing indefinitely.
      // Stop failures retain session ownership, including for current viewers.
      await workspace.close().catch(() => {});
      const current = (await this.store.runs()).find(r => r.id === active.run.id);
      if (current && ['running', 'stopping'].includes(current.status)) await this.store.transition(active.run.id, [current.status], { status: 'uncertain', summary: 'Termination or persistence unconfirmed. Interactive continuation is blocked.' });
      throw error;
    }
  }
  async close() {
    this.closing = true;
    if (this.timer) clearInterval(this.timer);
    await this.pending;
    // Shutdown does not open an interactive replacement. Leave an interruption
    // record rather than report successful completion or replay after restart.
    if (this.active) {
      await this.active.lease.workspace.close();
      const run = (await this.store.runs()).find(r => r.id === this.active!.run.id);
      if (run && ['running', 'stopping'].includes(run.status)) await this.store.transition(run.id, [run.status], { status: 'failed', endedAt: new Date().toISOString(), summary: 'Server shut down; background process exit confirmed.' });
      this.active.lease.release(); this.active = undefined;
    }
    if (!this.compromised) await this.release?.();
    this.release = undefined;
  }
}
