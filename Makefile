ACTIONS := help test test-webhook

.DEFAULT_GOAL := help
.PHONY: $(ACTIONS)

help: ## Show this help
	@awk -F ':.*## ' '/^[a-z-]+:.*## / { printf "  make %-14s %s\n", $$1, $$2 }' $(MAKEFILE_LIST)

test: ## Run the Karate API tests in Docker
	@bin/test

test-webhook: ## Run the webhook unit tests
	@cd webhook && npm test
