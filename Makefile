.DEFAULT_GOAL := help
.PHONY: help restart restart-unconfirmed install-restart-helper

help:
	@printf '%s\n' 'make restart                 Queue a native user-service restart' 'make restart-unconfirmed     Allow restart with unconfirmed agent exits' 'make install-restart-helper  Install the helper from a host terminal'

restart:
	@state=$$(systemctl --user show nookframe-restart.service -p LoadState --value) || exit 1; \
	if [ "$$state" = not-found ]; then echo 'Missing restart helper. From a host terminal run: make install-restart-helper' >&2; exit 1; fi; \
	[ "$$state" = loaded ] || { echo "Restart helper not loaded: $$state" >&2; exit 1; }; \
	dir=$$(systemctl --user show nookframe-restart.service -p WorkingDirectory --value) && [ "$$(realpath -- "$$dir")" = "$$(pwd -P)" ] || { echo 'Restart helper does not target this checkout' >&2; exit 1; }; \
	systemctl --user start --no-block nookframe-restart.service && echo 'Restart queued.'

restart-unconfirmed:
	@systemd-run --user --no-block --unit=nookframe-restart-unconfirmed.service --working-directory="$$(pwd -P)" \
		--property=Type=oneshot --property=RuntimeDirectory=nookframe-restart --property=RuntimeDirectoryMode=0700 \
		--property=TimeoutStartSec=20min --setenv="NOOKFRAME_RESTART_PORT=$${NOOKFRAME_RESTART_PORT:-3000}" \
		/bin/bash scripts/restart-native.sh --allow-unconfirmed && echo 'Restart with unconfirmed exits queued.'

install-restart-helper:
	@python3 scripts/install-restart-helper.py
	@systemctl --user daemon-reload
