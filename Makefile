.DEFAULT_GOAL := help
.PHONY: help install-native install-native-service install-native-tools native-tools-plan restart queue-restart restart-unconfirmed queue-restart-unconfirmed update-native queue-update-native install-restart-helper

help:
	@printf '%s\n' \
		'make install-native          Build and create a native launcher (NATIVE_INSTALL_ARGS=...)' \
		'make install-native-service  Enable and start the built launcher with Linux user systemd' \
		'make install-native-tools    Install useful Linux host packages (may use sudo)' \
		'make native-tools-plan       Preview the host package command' \
		'make restart                 Restart and wait for readiness (host terminal)' \
		'make queue-restart           Queue a restart without waiting (including from Nookframe)' \
		'make restart-unconfirmed     Restart and wait, allowing unconfirmed agent exits' \
		'make queue-restart-unconfirmed  Queue a restart allowing unconfirmed agent exits' \
		'make update-native           Refresh native dependencies and wait (host terminal)' \
		'make queue-update-native     Queue a dependency update without waiting (including from Nookframe)' \
		'make install-restart-helper  Install the helper from a host terminal'

install-native:
	@bash scripts/install-native.sh $(NATIVE_INSTALL_ARGS)

install-native-service:
	@python3 scripts/install-native-service.py

install-native-tools:
	@bash scripts/install-native-tools.sh

native-tools-plan:
	@bash scripts/install-native-tools.sh --dry-run

restart:
	@bash scripts/run-native-restart.sh --wait

queue-restart:
	@bash scripts/run-native-restart.sh --no-block

restart-unconfirmed:
	@bash scripts/run-native-restart.sh --wait --allow-unconfirmed

queue-restart-unconfirmed:
	@bash scripts/run-native-restart.sh --no-block --allow-unconfirmed

update-native:
	@bash scripts/run-native-update.sh --wait

queue-update-native:
	@bash scripts/run-native-update.sh --no-block

install-restart-helper:
	@python3 scripts/install-restart-helper.py
	@systemctl --user daemon-reload
