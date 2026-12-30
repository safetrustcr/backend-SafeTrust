# Shortcuts for the scripts in bin/. The logic stays in the scripts.
#   make start safetrust hotel_industry

ALL_TENANTS    := $(notdir $(wildcard metadata/tenants/*))
ACTIONS        := help start restart reset stop status logs test test-webhook
TENANT_ACTIONS := start restart reset

# Make reads every word after `make` as a target, so `make start safetrust`
# asks for two: `start` and `safetrust`. Pick out the tenants to pass them on.
TENANTS := $(filter $(ALL_TENANTS),$(MAKECMDGOALS))
UNKNOWN := $(filter-out $(ACTIONS) $(ALL_TENANTS),$(MAKECMDGOALS))

# Stop before running anything, so a typo can't start the wrong thing.
ifneq ($(UNKNOWN),)
  $(error Unknown target or tenant: $(UNKNOWN). Tenants: $(ALL_TENANTS). Run `make help`)
endif
ifneq ($(TENANTS),)
  ifeq ($(filter $(TENANT_ACTIONS),$(MAKECMDGOALS)),)
    $(error Tenants only work with: $(TENANT_ACTIONS). For example: make start $(TENANTS))
  endif
  ifneq ($(filter-out $(TENANT_ACTIONS),$(filter $(ACTIONS),$(MAKECMDGOALS))),)
    $(error Tenants only work with: $(TENANT_ACTIONS). For example: make start $(TENANTS))
  endif
endif

ifneq ($(filter reset,$(MAKECMDGOALS)),)
  LEVEL ?= volumes
  ifneq ($(words $(LEVEL)),1)
    $(error LEVEL must be volumes, images or system, not '$(LEVEL)')
  endif
  ifeq ($(filter volumes images system,$(LEVEL)),)
    $(error LEVEL must be volumes, images or system, not '$(LEVEL)')
  endif
endif

# No tenant given means all of them.
DEPLOY       := $(or $(TENANTS),$(ALL_TENANTS))
VERBOSE_FLAG := $(if $(VERBOSE),--verbose)

.DEFAULT_GOAL := help
.PHONY: $(ACTIONS) $(ALL_TENANTS)

help: ## Show this help
	@awk -F ':.*## ' '/^[a-z-]+:.*## / { printf "  make %-14s %s\n", $$1, $$2 }' $(MAKEFILE_LIST)
	@echo "  Tenants: $(ALL_TENANTS) (default: all). Add VERBOSE=1 for full metadata logs."

start: ## Start the stack and deploy tenants
	@bin/start $(VERBOSE_FLAG) $(DEPLOY)

restart: ## Recreate the containers, keep the data
	@bin/start --restart $(VERBOSE_FLAG) $(DEPLOY)

reset: ## Delete local data (LEVEL=volumes|images|system), then start fresh
	@bin/teardown --$(LEVEL)
	@bin/start $(VERBOSE_FLAG) $(DEPLOY)

stop: ## Stop the stack, keep the data (SERVICE=name for one container)
	@case "$$SERVICE" in \
	  "") bin/teardown --stop ;; \
	  postgres|graphql-engine|webhook) bin/teardown --stop "$$SERVICE" ;; \
	  *) echo "Unknown service: $$SERVICE (services: postgres, graphql-engine, webhook)." >&2; exit 2 ;; \
	esac

status: ## Show the running containers
	@docker compose ps

logs: ## Follow the container logs
	@docker compose logs -f

test: ## Run the Karate API tests in Docker
	@bin/test

test-webhook: ## Run the webhook unit tests
	@cd webhook && npm test

# The tenant names are already passed to the action above, so do nothing here.
$(ALL_TENANTS):
	@:
