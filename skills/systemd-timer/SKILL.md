---
name: systemd-timer
description: Schedule a prompt on a native Linux Nookframe deployment using a user systemd timer and the scoped agent-runs API.
---

Use for native user timers on systemd 252+ with Python 3. Do not install units in a container or use the internal jobs scheduler for the same occurrence. For Kubernetes use the run API with a CronJob instead. Read the deployed docs/external-agent-runs.md. For a same-instance user timer, verify the runner's owner-only Unix socket exists; no credential is needed. For a network endpoint verify existence (not contents) of the operator-provisioned credential. Do not create credentials, grant tools, enable lingering or change Nookframe settings to satisfy a scheduling request.

1. Confirm exact prompt, transport and capabilities (same-user socket runs have normal chat access; TCP runs use the configured background profile), time(s), days, IANA timezone, and missed-fire behavior. Never infer timezone from the host. Review existing timers and internal schedules for overlap. Explain recurring model usage, completion push opt-in, and that `Persistent=true` coalesces missed activations. If a required background tool is unavailable, stop.
For distinct thread names, preview an optional `--timezone America/Chicago --title-template "{period} review · {date}"` using the confirmed timezone. `{time}` adds local HH:MM. Use the original trigger timestamp for retries and preserve the template. Do not include private message content in titles.

2. Choose a unique validated unit basename (`[a-zA-Z0-9_-]+`), fixed absolute paths and a stable deployed helper path. Treat prompt text as data in a private UTF-8 file, never as unit directives, executable arguments or shell. Preview the full resulting changes and obtain confirmation before writing/enabling anything. Never overwrite unknown units. Use user-owned private directories and files. Do not start the service for a configuration check: that submits real work.
3. A `.timer` can contain several `OnCalendar=` lines targeting the same service. Validate each with `systemd-analyze calendar` and inspect the next occurrence across DST. Example only: `OnCalendar=*-*-* 08,16:00:00 America/Chicago`. Include `Persistent=true` and `[Install] WantedBy=timers.target` when requested. The corresponding `.service` is `Type=oneshot`, not a daemon. Example service directives (replace paths with approved literal paths, quote per systemd syntax; no shell):

```
ExecStart=/usr/bin/python3 /absolute/nookframe/current/skills/systemd-timer/submit.py --socket /absolute/jobs/self/runs.sock --name my-review --prompt-file /absolute/private/prompt.txt
```

4. Verify both units with `systemd-analyze --user verify`, reload the user manager, enable/start **only the timer**, then inspect `systemctl --user list-timers --all NAME.timer`. Report next fire, not successful execution. For a confirmed live test, inspect the service journal for its run ID; check the run endpoint for completion. Never copy a credential into chat, shell arguments, logs or unit text. The helper retries only the same activation/key. Missing trigger metadata fails closed. Do not invent a new occurrence after an uncertain submission.
5. Stopping/disabling the timer prevents future fires, not already accepted runs. Confirm edits/removal of named units. Don't remove run history or disable existing production schedules during migration without a separate approved cutover.
