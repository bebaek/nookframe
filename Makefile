.DEFAULT_GOAL := help
.PHONY: help install-native install-native-service install-native-tools native-tools-plan restart queue-restart restart-unconfirmed queue-restart-unconfirmed update-native queue-update-native migrate-native-service queue-migrate-native-service

help:
	@printf '%s\n' \
		'make install-native          Build and create a native launcher (NATIVE_INSTALL_ARGS=...)' \
		'make install-native-service  Build and enable a standalone Linux user service' \
		'make migrate-native-service  Migrate a checkout service and wait (host terminal)' \
		'make queue-migrate-native-service  Queue migration without waiting (including from Nookframe)' \
		'make install-native-tools    Install useful Linux host packages (may use sudo)' \
		'make native-tools-plan       Preview the host package command' \
		'make restart                 Restart and wait for readiness (host terminal)' \
		'make queue-restart           Queue a restart without waiting (including from Nookframe)' \
		'make restart-unconfirmed     Restart and wait, allowing unconfirmed agent exits' \
		'make queue-restart-unconfirmed  Queue a restart allowing unconfirmed agent exits' \
		'make update-native           Refresh native dependencies and wait (host terminal)' \
		'make queue-update-native     Queue a release update without waiting (including from Nookframe)'

install-native:
	@bash scripts/install-native.sh $(NATIVE_INSTALL_ARGS)

install-native-service:
	@python3 scripts/install-native-service.py $(NATIVE_INSTALL_ARGS)

migrate-native-service:
	@bash scripts/run-native-maintenance.sh --wait $@

queue-migrate-native-service:
	@bash scripts/run-native-maintenance.sh --no-block migrate-native-service

install-native-tools:
	@bash scripts/install-native-tools.sh

native-tools-plan:
	@bash scripts/install-native-tools.sh --dry-run

restart restart-unconfirmed update-native:
	@bash scripts/run-native-maintenance.sh --wait $@

queue-restart queue-restart-unconfirmed queue-update-native:
	@bash scripts/run-native-maintenance.sh --no-block $(@:queue-%=%)
