import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { CommandStore } from '../server/jobs/command-store.js';
import { CommandRunner, commandTarget } from '../server/jobs/command-runner.js';

const definition = {
  name: 'Print a report', executable: process.execPath, args: ['-e', 'console.log(process.argv[1])', 'two words; $(literal)'],
  schedule: { kind: 'interval', seconds: 60 }, timeoutSeconds: 10,
  presentation: { kind: 'preview' }, postRun: { saveStdout: true, notify: 'always' },
};
function fixture(t: { after: (cb: () => void) => void }) {
  const directory = mkdtempSync(join(tmpdir(), 'nookframe-command-jobs-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

test('paused creation, revision guard, durable occurrence IDs and skip policies', t => {
  const dir = fixture(t);
  let store = new CommandStore(dir);
  try {
    const job = store.create(definition);
    assert.equal(job.enabled, false);
    assert.equal(store.tick(0), undefined);
    assert.equal(statSync(join(dir, 'commands.sqlite')).mode & 0o777, 0o600);
    const enabled = store.change(job.id, { revision: 1, enabled: true }, 0);
    assert.equal(enabled.nextAt, 60000);
    assert.throws(() => store.change(job.id, { revision: 1, enabled: false }), /Revision conflict/);
    assert.equal(store.tick(59999), undefined);
    const run = store.tick(60000)!;
    assert.equal(run.scheduledAt, 60000);
    // An overlapping occurrence is not queued.
    assert.equal(store.tick(120000), undefined);
    assert.equal(store.runs(job.id)[0].status, 'skipped');
    store.finish(run, 'succeeded', 0, 'original', false, false, 121000);
    store.close(); store = new CommandStore(dir);
    store.recover();
    assert.equal(store.tick(120000), undefined);
    assert.equal(store.output(run.id), 'original');
    // A long outage records one missed occurrence and catches up the cursor,
    // without relaunching the command or replaying a backlog.
    assert.equal(store.tick(500000), undefined);
    assert.deepEqual(store.runs(job.id).map(r => [r.scheduledAt, r.status]), [[180000, 'skipped'], [120000, 'skipped'], [60000, 'succeeded']]);
    assert.equal(store.get(job.id).nextAt, 540000);
    store.change(job.id, { revision: enabled.revision, enabled: false }, 521000);
    assert.equal(store.tick(540000), undefined);
  } finally { store.close(); }
});

test('manual requests are idempotent; uncertain work blocks dispatch until verified', t => {
  const store = new CommandStore(fixture(t));
  try {
    assert.throws(() => store.create({ ...definition, executable: 'node' }), /absolute executable/);
    assert.throws(() => store.create({ ...definition, shell: true }), /unknown fields/);
    const first = store.create(definition);
    const second = store.create(definition);
    const request = { revision: 1, requestId: randomUUID() };
    const queued = store.manual(first.id, request, 1);
    assert.equal(store.manual(first.id, request, 2).id, queued.id);
    assert.throws(() => store.manual(second.id, request), /Request ID conflict/);
    assert.equal(store.tick(2)?.id, queued.id);
    store.recover();
    assert.equal(store.getRun(queued.id).status, 'uncertain');
    const waiting = store.manual(second.id, { revision: 1, requestId: randomUUID() }, 3);
    assert.equal(store.tick(4), undefined);
    assert.equal(store.acknowledge(queued.id).status, 'interrupted');
    assert.equal(store.tick(5)?.id, waiting.id);
  } finally { store.close(); }
});

test('retention is opt-in, preserves protected receipts, and uses configurable outcome codes', t => {
  const dir = fixture(t), day = 86400000;
  let store = new CommandStore(dir);
  const job = store.create(definition);
  store.change(job.id, { revision: 1, enabled: true }, 0);
  const scheduled = (minute: number, result: string, options: { fail?: boolean; artifact?: boolean; notify?: boolean } = {}) => {
    const at = minute * 60000, run = store.tick(at)!;
    store.finish(run, options.fail ? 'failed' : 'succeeded', options.fail ? 1 : 0, options.artifact ? 'report' : null, false, !!options.notify, at, { outcome: result });
    return run.id;
  };
  const routine = scheduled(1, 'unchanged');
  const meaningful = scheduled(2, 'updated');
  const failed = scheduled(3, 'unchanged', { fail: true });
  const artifact = scheduled(4, 'unchanged', { artifact: true });
  const notification = scheduled(5, 'unchanged', { notify: true });
  const active = store.tick(360000)!;
  const requestId = randomUUID();
  const manualJob = store.create(definition);
  store.manual(manualJob.id, { revision: 1, requestId });
  store.recover();
  store.acknowledge(active.id, 420000);
  store.finish(store.tick(420000)!, 'succeeded', 0, null, false, false, 420000);
  const config = { routineDays: 1, otherDays: 10, routineOutcomes: ['unchanged'] };
  assert.equal(store.pruneRetention(2 * day), 0);
  assert.deepEqual(store.previewRetention({ policy: config }, 2 * day), { eligible: 1 });
  assert.equal(store.getRun(routine).status, 'succeeded');
  store.setRetention({ revision: 0, policy: config });
  assert.throws(() => store.setRetention({ revision: 0, policy: null }), /revision conflict/);
  store.close(); store = new CommandStore(dir);
  try {
    assert.deepEqual(store.retention(), { revision: 1, policy: config });
    assert.equal(store.pruneRetention(2 * day), 1);
    assert.throws(() => store.getRun(routine), /not found/);
    assert.equal(store.getRun(meaningful).status, 'succeeded');
    assert.equal(store.getRun(failed).status, 'failed');
    assert.ok(store.pruneRetention(11 * day) >= 2);
    assert.throws(() => store.getRun(failed), /not found/);
    assert.equal(store.output(artifact), 'report');
    assert.equal(store.getRun(notification).notification, 'uncertain');
    assert.equal(store.manual(manualJob.id, { revision: 1, requestId }).id, requestId);
    assert.deepEqual(store.setRetention({ revision: 1, policy: null }), { revision: 2, policy: null });
  } finally { store.close(); }
});

test('result column migrates existing history and remains readable on reopen', t => {
  const dir = fixture(t);
  let store = new CommandStore(dir);
  const job = store.create(definition);
  const { id } = store.manual(job.id, { revision: 1, requestId: randomUUID() });
  store.finish(store.tick()!, 'succeeded', 0, null, false, false);
  store.close();
  const old = new DatabaseSync(join(dir, 'commands.sqlite'));
  old.exec('ALTER TABLE runs DROP COLUMN result_outcome'); old.close();
  store = new CommandStore(dir);
  try { assert.equal(store.getRun(id).result, null); assert.equal(store.getRun(id).status, 'succeeded'); }
  finally { store.close(); }
});

test('runner records bounded structured outcomes without retaining stdout or changing exit status', { timeout: 12000 }, async t => {
  const dir = fixture(t);
  const store = new CommandStore(dir);
  const runner = new CommandRunner(store, dir, () => false, async () => 'unavailable');
  try {
    await runner.start();
    for (const [stdout, code, expected] of [
      ['{"outcome":"not_due"}', 0, { outcome: 'not_due' }],
      ['{"outcome":"sync_failed"}', 1, { outcome: 'sync_failed' }],
      ['{"outcome":"not_due","extra":"private"}', 0, 'invalid'],
      [' '.repeat(1025) + '{"outcome":"not_due"}', 0, 'invalid'],
    ] as const) {
      const job = store.create({ ...definition, args: ['-e', `console.log(${JSON.stringify(stdout)});process.exitCode=${code}`],
        presentation: { kind: 'terminal' }, postRun: { captureResult: true } });
      const { id } = store.manual(job.id, { revision: 1, requestId: randomUUID() });
      while (['queued', 'running'].includes(store.getRun(id).status)) await delay(20);
      const run = store.getRun(id);
      assert.deepEqual(run.result, expected);
      assert.equal(run.status, code ? 'failed' : 'succeeded');
      assert.equal(run.artifactSaved, false);
      assert.throws(() => store.output(id), /Artifact unavailable/);
    }
  } finally { await runner.close(); store.close(); }
});

test('runner uses literal argv, bounds saved output, keeps dedicated hook receipts and times out', { timeout: 10000 }, async t => {
  const dir = fixture(t);
  const store = new CommandStore(dir);
  const targets: string[] = [];
  const runner = new CommandRunner(store, dir, () => false, async run => { targets.push(commandTarget(run)); return 'sent'; }, { SECRET_FIXTURE: 'do not inherit' });
  const other = new CommandRunner(store, dir, () => false, async () => 'unavailable');
  async function waitFor(id: string, status: string) {
    while (store.getRun(id).status !== status) await delay(25);
    return store.getRun(id);
  }
  try {
    await runner.start();
    await assert.rejects(other.start(), /already being held/);
    const first = store.create({ ...definition, args: ['-e', 'console.log(process.argv[1], process.env.SECRET_FIXTURE); process.stdout.write("x".repeat(300000))', definition.args.at(-1)!] });
    const firstRun = store.manual(first.id, { revision: 1, requestId: randomUUID() });
    const saved = await waitFor(firstRun.id, 'succeeded');
    assert.equal(saved.truncated, true);
    assert.equal(saved.notification, 'sent');
    assert.deepEqual(targets, [`/#command-run=${firstRun.id}`]);
    assert.equal(store.output(firstRun.id).length, 256 * 1024);
    assert.match(store.output(firstRun.id), /^two words; \$\(literal\) undefined\n/);
    const second = store.create({ ...definition, args: ['-e', 'setInterval(() => {}, 1000)'], timeoutSeconds: 1,
      presentation: { kind: 'terminal' }, postRun: { notify: 'failure' } });
    const secondRun = store.manual(second.id, { revision: 1, requestId: randomUUID() });
    const stopped = await waitFor(secondRun.id, 'timed_out');
    assert.equal(stopped.artifactSaved, false);
    assert.deepEqual(targets.slice(-1), ['/#terminal']);
  } finally { await runner.close(); store.close(); }
});
