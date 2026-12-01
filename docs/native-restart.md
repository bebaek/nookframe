# Queue a native restart

For the Linux existing-Pi **user** service `nookframe.service`, running Node directly (or via an `exec` wrapper) with the checkout as its working directory. Requires systemd, curl, flock, installed build dependencies in the checkout, and the same `XDG_RUNTIME_DIR` in both services. The helper runs `node --run build` with the running service’s Node executable; npm need not be on systemd’s `PATH`. The installer sets the helper’s `WorkingDirectory` to the checkout. The probe connects directly to IPv4 loopback and sends `Host: localhost:3000` by default. If you change the app's port or use `127.0.0.1` instead of `localhost` in its tokenless `PUBLIC_ORIGIN`, set `NOOKFRAME_RESTART_PORT` or `NOOKFRAME_RESTART_HOST` as needed. Use an `Environment=` setting under `[Service]` in a user drop-in for `nookframe-restart.service`; export the same settings in the shell for `make update-native`, `make queue-update-native`, and the `restart-unconfirmed` target pair.

[`make install-native-service`](../README.md#run-continuously-with-linux-user-systemd) installs the helper for existing-Pi launchers. If you registered `nookframe.service` manually, install just the helper once from a **host terminal** (it does not restart the app):

```sh
cd ~/code/nookframe
make install-restart-helper
```

For routine code updates, run from the checkout:

```sh
make restart        # Host terminal: wait for completion and readiness
make queue-restart  # Nookframe: queue the same job and return immediately
```

Choose one. Follow the job with `journalctl --user -u nookframe-restart.service -f`.

From chat, report **queued**, then finish the turn so the helper can drain it. The helper blocks new prompts, waits up to ten minutes for active chat operations, builds, restarts, and checks readiness from the replacement PID. An unavailable agent whose process has exited does not block restart. If exit cannot be confirmed, the normal restart stops without building. The authenticated [operations sessions](operations.md) command identifies blocking thread IDs and their `restartBlocker` (`busy` or `unconfirmed`).

If interrupting unavailable agents is acceptable, use `make restart-unconfirmed` from a host terminal or `make queue-restart-unconfirmed` from Nookframe. Both still drain known active operations and require a successful build.

## Refresh dependencies

Both restart targets check that the installed dependencies match the package files and running Node ABI. If the receipt is missing (including on older installs) or stale, run this from a **host terminal** with npm and the native build prerequisites available:

```sh
make update-native
```

From Nookframe, use `make queue-update-native` instead. It starts the same update as an independent systemd user job and returns immediately. Report **queued** and finish the turn so the job can drain it. Follow progress from a host terminal with `journalctl --user -u nookframe-update.service -f`.

The update waits for chats to drain, stops the service before replacing `node_modules`, installs the locked dependencies, rebuilds `node-pty` and the app, and starts the service again. It does not pull code. Close active Terminal tasks before either command; the helper does not monitor them. Systemd removes the private drain marker after the job ends.

If installation or build fails after stopping the service, fix the error and recover from the checkout in a host terminal (with the same Node runtime as the service). Also use these steps if the service is already stopped or predates the restart probe:

```sh
systemctl --user stop nookframe.service &&
  npm ci --include=dev --ignore-scripts &&
  npm rebuild node-pty --foreground-scripts &&
  node scripts/native-dependencies.mjs record &&
  node --run build &&
  systemctl --user start nookframe.service
```

Neither command rolls back dependencies or build outputs.

```sh
systemctl --user status nookframe-restart.service nookframe-restart-unconfirmed.service nookframe-update.service nookframe.service
journalctl --user -u nookframe-restart.service -u nookframe-restart-unconfirmed.service -u nookframe-update.service -u nookframe.service -n 40
```
