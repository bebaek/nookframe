# Queue a native restart

For the Linux existing-Pi **user** service `nookframe.service`, running Node directly (or via an `exec` wrapper) with the checkout as its working directory. Requires systemd, curl, flock, installed build dependencies in the checkout, and the same `XDG_RUNTIME_DIR` in both services. The helper runs `node --run build` with the running service’s Node executable; npm need not be on systemd’s `PATH`. Set `Environment=NOOKFRAME_RESTART_PORT=...` in the helper unit if the app doesn't listen on loopback port 3000. The installer sets the helper’s `WorkingDirectory` to the checkout. Use a systemd user drop-in for custom port settings.

[`make install-native-service`](../README.md#run-continuously-with-linux-user-systemd) installs the helper for existing-Pi launchers. If you registered `nookframe.service` manually, install just the helper once from a **host terminal** (it does not restart the app):

```sh
cd ~/code/nookframe
make install-restart-helper
```

If the running service predates the restart probe, first run `npm run build && systemctl --user restart nookframe.service` from a host terminal with chats and terminal tasks idle. For routine code updates, explicitly queue from the checkout (including from a chat):

```sh
make restart
```

From chat, report **queued**, then finish the turn so the helper can drain it. The helper blocks new prompts, waits up to ten minutes for active chat operations, builds, restarts, and checks readiness from the replacement PID. An unavailable agent whose process has exited does not block restart. If exit cannot be confirmed, the normal restart stops without building. The authenticated [operations sessions](operations.md) command identifies blocking thread IDs and their `restartBlocker` (`busy` or `unconfirmed`).

If interrupting unavailable agents is acceptable, explicitly queue `make restart-unconfirmed`. It still waits for known active operations and requires a successful build. Set `NOOKFRAME_RESTART_PORT` in the command environment if this instance uses another port.

Systemd removes the private drain marker after the job ends. Close active Terminal tasks before queuing; the helper does not monitor them. It does not pull code, install dependencies, or roll back build outputs. For failed startup, recover from a host terminal.

```sh
systemctl --user status nookframe-restart.service nookframe-restart-unconfirmed.service nookframe.service
journalctl --user -u nookframe-restart.service -u nookframe-restart-unconfirmed.service -n 40
```
