# Native Linux service maintenance

The user unit `nookframe.service` runs the release selected by `current`, not the checkout. Run the commands below from a trusted Nookframe checkout. The update uses the checkout's committed `HEAD`; it does not pull or include uncommitted changes. The checkout must remain available until the build finishes.

| Operation | Host terminal (waits) | Nookframe (returns immediately) |
| --- | --- | --- |
| Restart the installed release | `make restart` | `make queue-restart` |
| Build and install a new release | `make update-native` | `make queue-update-native` |

Finish the chat turn after queuing so it can drain. Close active Terminal tasks before doing either operation; they are not drained. Restart does not build or need npm. Update requires Node.js 24+, npm, Git, tar, Python 3, make, and a C++ compiler. It builds a separate release and installs locked dependencies while the current release serves. Only after a successful build and chat drain does it stop the service, atomically switch `current`, and start the replacement. If startup or readiness fails, it attempts to restore and start the previous release. This does not roll back persistent data; follow any release-specific migration instructions separately. After readiness, updates keep the active release and two rollback versions. Restarts and failed updates never prune. Before enough successful updates have been recorded in `.release-history`, older builds are ranked by directory modification time, preferring builds older than the outgoing server.

Preview retention against the currently running installation (no changes):

```sh
python3 -I scripts/retain-native-releases.py "$(systemctl --user show nookframe.service -p WorkingDirectory --value)" --dry-run
```

Keep persistent data outside release trees. To pin an extra release, create a `.keep` file in its root. Cleanup ignores unrecognized or incomplete trees, symlinks and pinned releases. It skips mounted trees and visible open files or working directories of the service user; process detection is best-effort, so pin releases needed by other tasks. Cleanup errors are logged without rolling back a healthy update.

For deployments replacing the built-in mail scheduler, follow the [mail cutover checklist](command-jobs.md#mail-cutover-for-an-existing-deployment) before updating. Set `NOOKFRAME_COMMAND_JOBS=1` on the single owner (for a native unit, use a systemd user-service drop-in). The drain probe stops new command dispatch and waits for any active command job; pause and drain long jobs before maintenance.

If the helper cannot confirm an agent exited, it refuses to restart. Use `make restart-unconfirmed` (host) or `make queue-restart-unconfirmed` (Nookframe) only if interruption is acceptable. The probe uses IPv4 loopback and sends `Host: localhost:3000` by default. Export `NOOKFRAME_RESTART_PORT` or `NOOKFRAME_RESTART_HOST=127.0.0.1` before running the Make target if your service uses those settings. This does not alter browser access controls.

```sh
journalctl --user -u 'nookframe-release-*.service' -u nookframe.service -n 60 -f
```

## Migrate an existing checkout service

Preserve the original checkout's `.local` directory and your Pi profile. Finish active Terminal tasks. From the checkout with the migration code, choose one:

```sh
make migrate-native-service        # Host terminal: wait for completion
make queue-migrate-native-service  # Nookframe: queue and finish the chat turn
```

Do not stop a running service first. Migration builds the release before draining chats and switching the unit. A running legacy service must support the restart probe; if it predates the probe, stop it manually after all tasks finish and use the host-terminal command. Follow the job with `journalctl --user -u nookframe-release-migrate.service -f`.

When building from a separate worktree, pass `LEGACY_CHECKOUT=/absolute/path/to/original-checkout` to either target. Migration uses the existing `.local/start` settings, keeps the original `.local` data paths, and saves the previous unit as `nookframe.service.checkout-backup` beside the user unit. If the unit was a symlink, the backup is that symlink; migration leaves its target and any drop-ins untouched. It expects the generated checkout launcher and a service registered in your user config. If you use custom relative data paths, a custom launcher, or unit drop-ins that replace `ExecStart` or `WorkingDirectory`, review and migrate those settings manually rather than relocating data by guesswork. Do not remove the old checkout's `.local` directory. The old restart helper is no longer used by the Make targets.

If normal startup fails, inspect the service journal from a host terminal. If migrating, you can stop the service, restore the saved unit, run `systemctl --user daemon-reload`, and start the checkout service again. Do not start both installations against the same data.
