import { randomUUID } from 'node:crypto';
import { closeSync, mkdirSync, openSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { CommandResult } from './command-result.js';
import { nextOccurrence } from './schedules.js';
import { validateSchedule, type Schedule } from './store.js';

export const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
type CommandSchedule = Schedule | { kind: 'interval'; seconds: number };
export interface CommandDefinition {
  name: string; executable: string; args: string[]; schedule: CommandSchedule; timeoutSeconds: number;
  inheritEnv?: string[];
  presentation: { kind: 'preview' } | { kind: 'terminal' } | { kind: 'chat'; threadId: string };
  postRun?: { saveStdout?: boolean; captureResult?: boolean; notify?: 'always' | 'failure' };
}
export interface CommandJob extends CommandDefinition { id: string; revision: number; enabled: boolean; nextAt: number | null }
export type Outcome = 'succeeded' | 'failed' | 'timed_out' | 'interrupted';
export interface CommandRun {
  id: string; jobId: string; job: CommandDefinition; revision: number; scheduledAt: number | null;
  createdAt: number; startedAt: number | null; endedAt: number | null;
  status: 'queued' | 'running' | 'skipped' | 'uncertain' | Outcome;
  exitCode: number | null; artifactSaved: boolean; truncated: boolean;
  result: CommandResult | 'invalid' | null;
  notification: 'pending' | 'sent' | 'unavailable' | 'failed' | 'uncertain' | null;
}

export class CommandJobError extends Error { constructor(message: string, readonly status = 400) { super(message); } }
export function fields(input: unknown, keys: string[]): Record<string, unknown> {
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(k => !keys.includes(k))) throw new CommandJobError('Invalid or unknown fields');
  return input as Record<string, unknown>;
}
const text = (value: unknown, max: number): value is string => typeof value === 'string' && value.length <= max && !value.includes('\0');
const integer = (value: unknown, min: number, max = Number.MAX_SAFE_INTEGER): value is number => Number.isSafeInteger(value) && Number(value) >= min && Number(value) <= max;
export function validateDefinition(input: unknown): CommandDefinition {
  const v = fields(input, ['name', 'executable', 'args', 'schedule', 'timeoutSeconds', 'inheritEnv', 'presentation', 'postRun']);
  if (!text(v.name, 200) || !v.name.trim() || !text(v.executable, 4096) || !isAbsolute(v.executable) ||
      !Array.isArray(v.args) || v.args.length > 128 || v.args.some(arg => !text(arg, 4096)) || !integer(v.timeoutSeconds, 1, 28800)) {
    throw new CommandJobError('Require a name, absolute executable, argument array and timeoutSeconds (1–28800)');
  }
  if (v.inheritEnv !== undefined && (!Array.isArray(v.inheritEnv) || v.inheritEnv.length > 32 || v.inheritEnv.some(key => typeof key !== 'string' || !/^[A-Z_][A-Z0-9_]{0,63}$/.test(key)))) throw new CommandJobError('Invalid inheritEnv');
  const schedule = fields(v.schedule, ['kind', 'seconds', 'at', 'time', 'timezone', 'days']);
  if (schedule.kind === 'interval') {
    fields(schedule, ['kind', 'seconds']);
    if (!integer(schedule.seconds, 60, 86400)) throw new CommandJobError('Interval seconds must be 60–86400');
  } else {
    try { validateSchedule(schedule); } catch { throw new CommandJobError('Invalid weekly or once schedule'); }
  }
  const p = fields(v.presentation, ['kind', 'threadId']);
  if (p.kind === 'chat' ? !text(p.threadId, 1024) || !p.threadId || /[\u0000-\u001f\u007f\uD800-\uDFFF]/u.test(p.threadId) :
    !['preview', 'terminal'].includes(String(p.kind)) || 'threadId' in p) throw new CommandJobError('Invalid presentation');
  if (v.postRun !== undefined) {
    const h = fields(v.postRun, ['saveStdout', 'captureResult', 'notify']);
    if (('saveStdout' in h && typeof h.saveStdout !== 'boolean') || ('captureResult' in h && typeof h.captureResult !== 'boolean') || ('notify' in h && h.notify !== 'always' && h.notify !== 'failure')) throw new CommandJobError('Invalid post-run hooks');
  }
  if (p.kind === 'preview' && !(v.postRun as CommandDefinition['postRun'])?.saveStdout) throw new CommandJobError('Preview requires saving stdout');
  return structuredClone(v) as unknown as CommandDefinition;
}
function next(schedule: CommandSchedule, after: number) {
  if (schedule.kind === 'interval') return after + schedule.seconds * 1000;
  const iso = nextOccurrence(schedule, new Date(after));
  return iso === null ? null : Date.parse(iso);
}
function job(row: Record<string, unknown>): CommandJob {
  return { ...JSON.parse(String(row.definition)), id: row.id, revision: row.revision, enabled: !!row.enabled, nextAt: row.next_at };
}
const run = (row: Record<string, unknown>): CommandRun => ({
  id: String(row.id), jobId: String(row.job_id), job: JSON.parse(String(row.definition)), revision: Number(row.revision),
  scheduledAt: row.scheduled_at as number | null, createdAt: Number(row.created_at), startedAt: row.started_at as number | null,
  endedAt: row.ended_at as number | null, status: row.status as CommandRun['status'], exitCode: row.exit_code as number | null,
  result: typeof row.result_outcome === 'string' ? row.result_outcome === '!' ? 'invalid' : { outcome: row.result_outcome } : null,
  artifactSaved: !!row.artifact_saved, truncated: !!row.truncated, notification: row.notification as CommandRun['notification'],
});
const recent = 30_000;
const day = 86_400_000;
interface RetentionPolicy { routineDays: number; otherDays: number; routineOutcomes: string[] }
function retentionPolicy(input: unknown): RetentionPolicy | null {
  if (input === null) return null;
  const { routineDays, otherDays, routineOutcomes } = fields(input, ['routineDays', 'otherDays', 'routineOutcomes']);
  if (!integer(routineDays, 1, 3650) || !integer(otherDays, routineDays, 3650) || !Array.isArray(routineOutcomes) ||
      routineOutcomes.length > 64 || routineOutcomes.some(v => typeof v !== 'string' || !/^[a-z][a-z0-9_]{0,63}$/.test(v)) ||
      new Set(routineOutcomes).size !== routineOutcomes.length) throw new CommandJobError('Require 1–3650 retention days, otherDays >= routineDays, and up to 64 unique routine outcome codes');
  return { routineDays, otherDays, routineOutcomes };
}
// Never expire manual idempotency receipts, saved artifacts, or delivery evidence.
const eligibleForRetention = `scheduled_at IS NOT NULL AND ended_at IS NOT NULL AND artifact_saved=0 AND notification IS NULL
  AND status IN ('succeeded','failed','timed_out','interrupted','skipped')`;

// Local disk only. The HTTP owner is the only host that opens this database.
export class CommandStore {
  private db: DatabaseSync;
  constructor(readonly directory: string) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const path = join(directory, 'commands.sqlite');
    closeSync(openSync(path, 'a', 0o600));
    this.db = new DatabaseSync(path);
    try {
      this.db.exec('PRAGMA busy_timeout=3000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;');
      const version = this.db.prepare('PRAGMA user_version').get()?.user_version;
      if (version === 0) this.db.exec(`BEGIN IMMEDIATE;
        CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, definition TEXT NOT NULL, revision INTEGER NOT NULL, enabled INTEGER NOT NULL, next_at INTEGER);
        CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, job_id TEXT NOT NULL, definition TEXT NOT NULL, revision INTEGER NOT NULL,
          scheduled_at INTEGER, created_at INTEGER NOT NULL, started_at INTEGER, ended_at INTEGER, status TEXT NOT NULL,
          exit_code INTEGER, output TEXT, artifact_saved INTEGER NOT NULL DEFAULT 0, truncated INTEGER NOT NULL DEFAULT 0, notification TEXT,
          UNIQUE (job_id, scheduled_at));
        CREATE INDEX IF NOT EXISTS run_queue ON runs(status, created_at);
        CREATE INDEX IF NOT EXISTS run_history ON runs(job_id, created_at DESC);
        PRAGMA user_version=1; COMMIT;`);
      else if (version !== 1) throw new Error('Unsupported command job database');
      // Additive: old releases can still open the ledger and ignore the new field.
      this.transaction(() => {
        if (!this.db.prepare('PRAGMA table_info(runs)').all().some(column => column.name === 'result_outcome')) {
          this.db.exec('ALTER TABLE runs ADD COLUMN result_outcome TEXT');
        }
        this.db.exec(`CREATE TABLE IF NOT EXISTS run_retention (id INTEGER PRIMARY KEY CHECK (id=1), revision INTEGER NOT NULL, policy TEXT);
          INSERT OR IGNORE INTO run_retention VALUES (1,0,NULL);
          CREATE INDEX IF NOT EXISTS run_expiry ON runs(ended_at) WHERE ${eligibleForRetention};`);
      });
    } catch (error) { this.db.close(); throw error; }
  }
  close() { this.db.close(); }
  private transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try { const result = fn(); this.db.exec('COMMIT'); return result; }
    catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  list() { return this.db.prepare('SELECT * FROM jobs ORDER BY id').all().map(job); }
  get(id: string) {
    const row = this.db.prepare('SELECT * FROM jobs WHERE id=?').get(id);
    if (!row) throw new CommandJobError('Command job not found', 404);
    return job(row);
  }
  create(input: unknown) {
    const definition = validateDefinition(input), id = randomUUID();
    if (Number(this.db.prepare('SELECT count(*) AS count FROM jobs').get()?.count) >= 100) throw new CommandJobError('Command job limit reached', 409);
    this.db.prepare('INSERT INTO jobs VALUES (?, ?, 1, 0, NULL)').run(id, JSON.stringify(definition));
    return this.get(id);
  }
  change(id: string, input: unknown, now = Date.now()) {
    const { revision, enabled, definition } = fields(input, ['revision', 'enabled', 'definition']);
    if (!integer(revision, 1) || typeof enabled !== 'boolean') throw new CommandJobError('Require revision and enabled');
    return this.transaction(() => {
      const old = this.get(id);
      if (old.revision !== revision) throw new CommandJobError('Revision conflict', 409);
      if (definition !== undefined && (old.enabled || enabled)) throw new CommandJobError('Pause before replacing a definition', 409);
      const replacement = definition === undefined ? undefined : validateDefinition(definition);
      const nextAt = enabled ? old.enabled ? old.nextAt : next(old.schedule, now) : null;
      if (enabled && !old.enabled && nextAt === null) throw new CommandJobError('No future occurrence; edit the schedule first', 409);
      this.db.prepare('UPDATE jobs SET definition=COALESCE(?,definition), revision=revision+1, enabled=?, next_at=? WHERE id=?')
        .run(replacement ? JSON.stringify(replacement) : null, Number(enabled), nextAt, id);
      if (!enabled) this.db.prepare("UPDATE runs SET status='skipped', ended_at=? WHERE job_id=? AND status='queued'").run(now, id);
      return this.get(id);
    });
  }
  remove(id: string, input: unknown) {
    const { revision } = fields(input, ['revision']);
    if (!integer(revision, 1)) throw new CommandJobError('Require revision');
    return this.transaction(() => {
      const old = this.get(id);
      if (old.revision !== revision) throw new CommandJobError('Revision conflict', 409);
      if (old.enabled || this.db.prepare("SELECT 1 FROM runs WHERE job_id=? AND status IN ('queued','running','uncertain')").get(id)) {
        throw new CommandJobError('Pause and drain before deleting a job', 409);
      }
      this.db.prepare('DELETE FROM jobs WHERE id=?').run(id);
      return { id, deleted: true };
    });
  }
  manual(id: string, input: unknown, now = Date.now()) {
    const { revision, requestId } = fields(input, ['revision', 'requestId']);
    if (!integer(revision, 1) || typeof requestId !== 'string' || !uuid.test(requestId)) throw new CommandJobError('Require revision and requestId UUID');
    return this.transaction(() => {
      const existing = this.db.prepare('SELECT * FROM runs WHERE id=?').get(requestId);
      if (existing) {
        if (existing.job_id !== id || existing.revision !== revision || existing.scheduled_at !== null) throw new CommandJobError('Request ID conflict', 409);
        return run(existing);
      }
      if (this.get(id).revision !== revision) throw new CommandJobError('Revision conflict', 409);
      if (this.db.prepare("SELECT 1 FROM runs WHERE job_id=? AND status IN ('queued','running','uncertain')").get(id)) throw new CommandJobError('Job already queued, running or uncertain', 409);
      this.insert(id, requestId, null, now, 'queued');
      return this.getRun(requestId);
    });
  }
  private insert(jobId: string, id: string, at: number | null, now: number, status: 'queued' | 'skipped') {
    this.db.prepare(`INSERT INTO runs (id, job_id, definition, revision, scheduled_at, created_at, ended_at, status)
      SELECT ?, id, definition, revision, ?, ?, ?, ? FROM jobs WHERE id=? ON CONFLICT(job_id,scheduled_at) DO NOTHING`)
      .run(id, at, now, status === 'skipped' ? now : null, status, jobId);
  }
  tick(now = Date.now()) {
    return this.transaction(() => {
      this.db.prepare("UPDATE runs SET status='skipped', ended_at=? WHERE status='queued' AND scheduled_at<?").run(now, now - recent);
      const due = this.db.prepare('SELECT * FROM jobs WHERE enabled=1 AND next_at<=? ORDER BY next_at, id').all(now);
      for (const row of due) {
        const j = job(row), at = j.nextAt!;
        const overlap = this.db.prepare(`SELECT 1 FROM runs WHERE job_id=? AND (status IN ('queued','running','uncertain')
          OR (started_at<=? AND ended_at>?)) LIMIT 1`).get(j.id, at, at);
        this.insert(j.id, randomUUID(), at, now, overlap || now - at > recent ? 'skipped' : 'queued');
        const cursor = j.schedule.kind === 'interval' ? at + Math.floor((now - at) / (j.schedule.seconds * 1000)) * j.schedule.seconds * 1000 : now;
        this.db.prepare('UPDATE jobs SET next_at=? WHERE id=?').run(next(j.schedule, cursor), j.id);
      }
      if (this.db.prepare("SELECT 1 FROM runs WHERE status IN ('running','uncertain') LIMIT 1").get()) return;
      const row = this.db.prepare("UPDATE runs SET status='running', started_at=? WHERE id=(SELECT id FROM runs WHERE status='queued' ORDER BY created_at, rowid LIMIT 1) RETURNING *").get(now);
      return row && run(row);
    });
  }
  recover() {
    this.transaction(() => {
      this.db.exec("UPDATE runs SET status='uncertain' WHERE status='running'; UPDATE runs SET notification='uncertain' WHERE notification='pending';");
    });
  }
  acknowledge(id: string, now = Date.now()) {
    if (!this.db.prepare("UPDATE runs SET status='interrupted', ended_at=? WHERE id=? AND status='uncertain'").run(now, id).changes) throw new CommandJobError('Run is not uncertain', 409);
    return this.getRun(id);
  }
  finish(run: CommandRun, status: Outcome, code: number | null, output: string | null, truncated: boolean, notify: boolean, now = Date.now(), result: CommandRun['result'] = null) {
    if (!this.db.prepare(`UPDATE runs SET status=?, ended_at=?, exit_code=?, output=?, artifact_saved=?, truncated=?, notification=?, result_outcome=?
      WHERE id=? AND status='running'`).run(status, now, code, output, Number(output !== null), Number(truncated), notify ? 'pending' : null, result === 'invalid' ? '!' : result?.outcome ?? null, run.id).changes) throw new Error('Command ownership lost');
  }
  notification(id: string, outcome: 'sent' | 'failed' | 'unavailable') {
    this.db.prepare("UPDATE runs SET notification=? WHERE id=? AND notification='pending'").run(outcome, id);
  }
  getRun(id: string) {
    const row = this.db.prepare('SELECT * FROM runs WHERE id=?').get(id);
    if (!row) throw new CommandJobError('Run not found', 404);
    return run(row);
  }
  retention() {
    const row = this.db.prepare('SELECT revision, policy FROM run_retention WHERE id=1').get()!;
    return { revision: Number(row.revision), policy: row.policy === null ? null : retentionPolicy(JSON.parse(String(row.policy))) };
  }
  setRetention(input: unknown) {
    const { revision, policy } = fields(input, ['revision', 'policy']);
    if (!integer(revision, 0)) throw new CommandJobError('Require current retention revision');
    const config = retentionPolicy(policy);
    if (!this.db.prepare('UPDATE run_retention SET revision=revision+1, policy=? WHERE id=1 AND revision=?')
      .run(config ? JSON.stringify(config) : null, revision).changes) throw new CommandJobError('Retention revision conflict', 409);
    return this.retention();
  }
  private retentionFilter(policy: RetentionPolicy, now: number) {
    const routine = ['status=\'skipped\'', ...(policy.routineOutcomes.length ?
      [`(status='succeeded' AND result_outcome IN (${policy.routineOutcomes.map(() => '?').join(',')}))`] : [])].join(' OR ');
    return { where: `${eligibleForRetention} AND ended_at<? AND (ended_at<? OR (${routine}))`,
      params: [now - policy.routineDays * day, now - policy.otherDays * day, ...policy.routineOutcomes] };
  }
  previewRetention(input: unknown, now = Date.now()) {
    const policy = retentionPolicy(fields(input, ['policy']).policy);
    if (!policy) return { eligible: 0 };
    const { where, params } = this.retentionFilter(policy, now);
    return { eligible: Number(this.db.prepare(`SELECT count(*) AS count FROM runs WHERE ${where}`).get(...params)?.count) };
  }
  pruneRetention(now = Date.now()) {
    const { policy } = this.retention();
    if (!policy) return 0;
    const { where, params } = this.retentionFilter(policy, now);
    return Number(this.db.prepare(`DELETE FROM runs WHERE rowid IN (SELECT rowid FROM runs WHERE ${where} ORDER BY ended_at LIMIT 1000)`)
      .run(...params).changes);
  }
  runs(jobId?: string) {
    const rows = jobId === undefined ? this.db.prepare('SELECT * FROM runs ORDER BY created_at DESC, rowid DESC LIMIT 100').all() :
      this.db.prepare('SELECT * FROM runs WHERE job_id=? ORDER BY created_at DESC, rowid DESC LIMIT 100').all(jobId);
    return rows.map(run);
  }
  output(id: string) {
    const row = this.db.prepare('SELECT output FROM runs WHERE id=?').get(id);
    if (typeof row?.output !== 'string') throw new CommandJobError('Artifact unavailable', 404);
    return row.output;
  }
}
