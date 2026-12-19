import { spawn } from 'node:child_process';
import lockfile from 'proper-lockfile';
import { logger } from '../logging.js';
import { MAX_RESULT_BYTES, parseCommandResult } from './command-result.js';
import { CommandStore, type CommandRun, type Outcome } from './command-store.js';

export const commandTarget = (run: CommandRun) => run.job.presentation.kind === 'chat' ? `/#thread=${encodeURIComponent(run.job.presentation.threadId)}` :
  run.job.presentation.kind === 'terminal' ? '/#terminal' : `/#command-run=${run.id}`;

export class CommandRunner {
  private release?: () => Promise<void>;
  private timer?: ReturnType<typeof setInterval>;
  private active?: Promise<void>;
  private stopProcess?: () => void;
  private closing = false;
  private broken = false;
  private nextPruneAt = 0;
  constructor(private store: CommandStore, private cwd: string, private paused: () => boolean,
    private notify: (run: CommandRun) => Promise<'sent' | 'failed' | 'unavailable'>,
    private env = process.env) {}
  async start() {
    // An expired heartbeat alone is not evidence that old child processes exited.
    this.release = await lockfile.lock(this.store.directory, { stale: 30_000, update: 10_000, retries: 0, onCompromised: () => {
      this.broken = true; this.stopProcess?.(); logger.error('Command runner lost ownership');
    } });
    try { this.store.recover(); }
    catch (error) { await this.release(); this.release = undefined; throw error; }
    this.timer = setInterval(() => this.tick(), 1000);
    this.timer.unref();
  }
  get busy() { return !!this.active; }
  private tick() {
    if (this.closing || this.broken || this.paused() || this.active) return;
    this.active = Promise.resolve().then(async () => {
      if (this.closing || this.broken || this.paused()) return;
      const now = Date.now();
      if (now >= this.nextPruneAt) {
        this.nextPruneAt = now + 60_000;
        try { this.store.pruneRetention(now); }
        catch { logger.error('Command history retention failed; will retry'); }
      }
      const run = this.store.tick(now);
      if (!run) return;
      const result = await this.execute(run);
      if (this.broken) return;
      const when = run.job.postRun?.notify;
      const notify = when === 'always' || (when === 'failure' && result.status !== 'succeeded');
      this.store.finish(run, result.status, result.code, result.output, result.truncated, notify, Date.now(), result.receipt);
      if (notify) this.store.notification(run.id, await this.notify(run).catch(() => 'failed' as const));
    }).catch(() => { this.broken = true; logger.error('Command runner stopped after an internal error; inspect run history'); })
      .finally(() => { this.active = undefined; });
  }
  private execute(run: CommandRun): Promise<{ status: Outcome; code: number | null; output: string | null; truncated: boolean; receipt: CommandRun['result'] }> {
    const save = run.job.postRun?.saveStdout === true;
    const capture = run.job.postRun?.captureResult === true;
    const limit = save ? 256 * 1024 : MAX_RESULT_BYTES;
    // Inherit only the selected application variables and basic process context.
    const env = Object.fromEntries([...new Set(['PATH', 'HOME', 'LANG', ...run.job.inheritEnv ?? []])]
      .filter(key => this.env[key] !== undefined).map(key => [key, this.env[key]]));
    return new Promise(resolve => {
      const child = spawn(run.job.executable, run.job.args, { cwd: this.cwd, env, detached: true, shell: false, stdio: ['ignore', save || capture ? 'pipe' : 'ignore', 'ignore'] });
      const chunks: Buffer[] = [];
      let length = 0, truncated = false, termination: Outcome | undefined, hardKill: ReturnType<typeof setTimeout> | undefined;
      let spawnFailed = false;
      child.on('error', () => { spawnFailed = true; });
      child.stdout?.on('data', (data: Buffer) => {
        const kept = data.subarray(0, Math.max(0, limit - length));
        if (kept.length) chunks.push(Buffer.from(kept));
        length += kept.length;
        truncated ||= kept.length !== data.length;
      });
      const signal = (name: NodeJS.Signals) => {
        if (!child.pid) return;
        try { process.kill(-child.pid, name); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') this.broken = true; }
      };
      const stop = (outcome: Outcome) => {
        if (termination) return;
        termination = outcome;
        signal('SIGTERM');
        hardKill = setTimeout(() => signal('SIGKILL'), 2000);
      };
      this.stopProcess = () => stop('interrupted');
      const timeout = setTimeout(() => stop('timed_out'), run.job.timeoutSeconds * 1000);
      child.on('exit', () => signal('SIGKILL')); // No background work may outlive the direct child in its group.
      child.on('close', code => {
        clearTimeout(timeout); clearTimeout(hardKill);
        this.stopProcess = undefined;
        const stdout = Buffer.concat(chunks, length).toString('utf8');
        const receipt = capture && !termination && !spawnFailed ? (!truncated && parseCommandResult(stdout)) || 'invalid' : null;
        resolve({ status: termination ?? (code === 0 && !spawnFailed ? 'succeeded' : 'failed'), code,
          output: save ? stdout : null, truncated: save && truncated, receipt });
      });
    });
  }
  async close() {
    this.closing = true;
    clearInterval(this.timer);
    this.stopProcess?.();
    await this.active;
    await this.release?.().catch(() => {});
  }
}
