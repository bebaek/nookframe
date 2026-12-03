# Native Linux service maintenance

The user unit `nookframe.service` runs the release selected by `current`, not the checkout. Run the commands below from a trusted Nookframe checkout. The update uses the checkout's committed `HEAD`; it does not pull or include uncommitted changes. The checkout must remain available until the build finishes.

| Operation | Host terminal (waits) | Nookframe (returns immediately) |
| --- | --- | --- |
| Restart the installed release | `make restart` | `make queue-restart` |
| Build and install a new release | `make update-native` | `make queue-update-native` |

Finish the chat turn after queuing so it can drain. Close active Terminal tasks before doing either operation; they are not drained. Restart does not build or need npm. Update requires Node.js 24+, npm, Git, tar, Python 3, make, and a C++ compiler. It builds a separate release and installs locked dependencies while the current release serves. Only after a successful build and chat drain does it stop the service, atomically switch `current`, and start the replacement. If startup or readiness fails, it attempts to restore and start the previous release. This does not roll back persistent data; follow any release-specific migration instructions separately. Releases are retained on disk; do not delete the active or rollback release.

If the helper cannot confirm an agent exited, it refuses to restart. Use `make restart-unconfirmed` (host) or `make queue-restart-unconfirmed` (Nookframe) only if interruption is acceptable. The probe uses IPv4 loopback and sends `Host: localhost:3000` by default. Export `NOOKFRAME_RESTART_PORT` or `NOOKFRAME_RESTART_HOST=127.0.0.1` before running the Make target if your service uses those settings. This does not alter browser access controls.

```sh
journalctl --user -u 'nookframe-release-*.service' -u nookframe.service -n 60 -f
```

## Migrate an existing checkout service

From the original checkout, preserve `.local` and your Pi profile. Wait for chats and Terminal tasks to finish, then run from a **host terminal**:

```sh
systemctl --user stop nookframe.service
make migrate-native-service
```

When building from a separate worktree, run `make migrate-native-service LEGACY_CHECKOUT=/absolute/path/to/original-checkout` instead. Migration uses the existing `.local/start` settings, keeps the original `.local` data paths, and saves the previous unit as `nookframe.service.checkout-backup` beside the user unit. It expects the generated checkout launcher and a stopped service registered in your user config. If you use custom relative data paths, a custom launcher, or unit drop-ins that replace `ExecStart` or `WorkingDirectory`, review and migrate those settings manually rather than relocating data by guesswork. Do not remove the old checkout's `.local` directory. The old restart helper is no longer used by the Make targets.

If normal startup fails, inspect the service journal from a host terminal. If migrating, you can stop the service, restore the saved unit, run `systemctl --user daemon-reload`, and start the checkout service again. Do not start both installations against the same data.
