# Scheduled command jobs

A command job runs a configured executable without Pi or a shell wrapper. Enable
`NOOKFRAME_COMMAND_JOBS=1` on exactly one Nookframe instance. Put
`NOOKFRAME_COMMAND_JOBS_DIR` (default `$STATE_DIR/command-jobs`) on that owner's
local persistent disk. Other instances and operators use the owner's HTTP API;
never share the SQLite database over a network filesystem. If backing it up,
stop the owner or use a SQLite-aware backup rather than copying the database file
while writes may be in its WAL.

## Define and run a job

Put a definition in a private JSON file. For example:

```json
{
  "name": "Report disk usage",
  "executable": "/usr/bin/df",
  "args": ["-h", "."],
  "schedule": {"kind": "weekly", "time": "08:00", "timezone": "America/Chicago", "days": [1, 2, 3, 4, 5]},
  "timeoutSeconds": 30,
  "presentation": {"kind": "preview"},
  "postRun": {"saveStdout": true, "notify": "failure"}
}
```

Schedules also accept `{"kind":"once","at":"2030-01-01T08:00:00-06:00"}`
or `{"kind":"interval","seconds":60}` (60 to 86400 seconds, anchored on
resume). Weekly jobs use explicit timezones and Sunday=0, skip missing DST minutes,
and use only the first repeated minute. The first occurrence must be in the
future. There is one execution slot. Due occurrences older than 30 seconds or
overlapping the same job are skipped; there is no backlog replay or automatic
retry. One skipped receipt covers a gap with multiple missed occurrences.

Point the CLI at the owner with `NOOKFRAME_COMMAND_JOBS_ORIGIN` (otherwise
`PUBLIC_ORIGIN` or loopback) and `NOOKFRAME_COMMAND_JOBS_TOKEN_FILE` (otherwise
`ACCESS_TOKEN_FILE`). HTTPS is required except for direct loopback HTTP. Native
tokenless owners require no token file. In a checkout, use
`npm run jobs -- commands …`.

```sh
nookframe jobs commands create --file report.json    # starts paused
nookframe jobs commands run JOB_ID --revision 1 --request-id UUID
nookframe jobs commands runs JOB_ID
nookframe jobs commands output RUN_ID
nookframe jobs commands resume JOB_ID --revision 1
nookframe jobs commands pause JOB_ID --revision 2
```

Generate a UUID once per manual request (`node -p 'crypto.randomUUID()'`); retries
with the same ID return the original run. Use `show JOB_ID` for the current revision.
Pausing skips queued runs and lets an active run finish. Replace definitions with
`edit JOB_ID --revision N --file FILE` while paused; `delete JOB_ID --revision N`
requires pause and drain and leaves history intact. Run listings show the latest
100 records; `run-show` retrieves a retained run by ID.

The API root is `/api/jobs/commands`: `GET` lists definitions and `POST` creates
one. `GET /:id` reads a job, `PATCH /:id` accepts `{revision, enabled, definition?}`,
`DELETE /:id` accepts `{revision}`, and `POST /:id/run` accepts `{revision, requestId}`.
Read history with `GET /runs`, `GET /:id/runs`, `GET /runs/:runId` and
`GET /runs/:runId/output`. The CLI uses these same authenticated routes.

## Run-history retention

Retention is off until an operator sets a policy. For example, save
`{"routineDays":7,"otherDays":90,"routineOutcomes":["not_due","busy"]}` in a
JSON file. The routine window applies to skipped occurrences and successful
runs with a configured outcome code. All other eligible runs, including failures,
use the longer window. Manual requests, unfinished or uncertain runs, saved
artifacts, and runs with notification receipts are never pruned by this policy.

```sh
nookframe jobs commands retention
nookframe jobs commands retention preview --file policy.json
nookframe jobs commands retention set --revision 0 --file policy.json
```

Preview counts eligible rows without deleting them. Use the current revision
(`0` on first use). The owner prunes up to 1,000 eligible rows per minute when
idle; deletions are permanent. Set the policy to JSON `null` to stop pruning.
SQLite reuses freed space; pruning does not shrink the file in place. API routes
are `GET /retention`, `POST /retention/preview` (`{policy}`), and `PATCH /retention`
(`{revision,policy}`), relative to the command jobs API root.

## Output, notifications, and recovery

- Commands run in the owner's workspace with literal arguments and a timeout.
  `PATH`, `HOME`, and `LANG` are inherited; list any additional environment names
  in `inheritEnv`. Use absolute executable paths that survive release changes.
  This is **not a sandbox**. A job can read or change anything the service user can.
  Treat job writes like Terminal access. Don't place credentials in definitions or
  stdout, and don't use programs that daemonize or escape their process group.
- Omit `postRun` to discard output and send no notification. `saveStdout` stores
  up to 256 KiB of UTF-8 stdout per run (stderr is discarded). `notify` can be
  `always` or `failure`. Set `captureResult: true` to record a command's single
  JSON stdout object `{"outcome":"some_code"}` separately from its exit status.
  The token is limited to 64 lowercase letters, digits or underscores, starting
  with a letter. Output over 1 KiB or outside the schema is marked `invalid`.
  The raw stdout is not retained unless `saveStdout` is also set. Push uses the owner's ordinary HTTPS browser subscriptions;
  no result content is included. A receipt records push submission separately
  from execution; a failed or uncertain delivery is not retried automatically.
- Set `presentation` to `preview` for the authenticated plain-text artifact
  (requires `saveStdout`), `terminal` for the ordinary Terminal tab, or `chat` with
  an existing `threadId` on the owner. Chat does not inject output or start an agent;
  Terminal navigation never executes the job. These are destinations, not triggers.
- On an unclean stop, a previously dispatched run is marked `uncertain`. Dispatch
  blocks until an operator **verifies that its processes have exited** and uses
  `acknowledge RUN_ID --verified-processes-exited` (API: `POST /runs/:runId/acknowledge`
  with `{"verifiedProcessesExited":true}`). This records an interruption, not a
  successful run. Never acknowledge solely because the old scheduler is unreachable.
