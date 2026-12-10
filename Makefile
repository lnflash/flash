BIN_DIR=node_modules/.bin

start-deps:
	docker compose up bats-deps -d

start-frappe:
	./dev/erpnext/start.sh

stop-frappe:
	docker compose down frappe

reset-frappe:
	./dev/erpnext/clean.sh
	./dev/erpnext/start.sh
	@echo "Waiting for frappe-create-site to finish..."
	@exit_code=$$(docker wait flash-frappe-create-site-1); if [ "$$exit_code" != "0" ]; then echo "frappe-create-site failed (exit code $$exit_code). Check logs: docker logs flash-frappe-create-site-1"; exit 1; fi
	./dev/erpnext/restore.sh dev/erpnext/backups/20260123_132015-frontend-database.sql.gz

start-deps-integration:
	docker compose up integration-deps -d

update-price-history:
	docker compose run price-history node servers/history/cron.js

start-main:
	. ./.env && yarn tsnd --respawn --files -r tsconfig-paths/register -r src/services/tracing.ts \
		src/servers/graphql-main-server.ts --configPath ./dev/config/base-config.yaml $(CONFIG_PATH)/dev-overrides.yaml | yarn pino-pretty -c -l

start-main-fast:
	yarn run watch-main | yarn pino-pretty -c -l

start-trigger:
	. ./.env && yarn tsnd --respawn --files -r tsconfig-paths/register -r src/services/tracing.ts \
		src/servers/trigger.ts --configPath ./dev/config/base-config.yaml $(CONFIG_PATH)/dev-overrides.yaml | yarn pino-pretty -c -l

start-cron: start-deps
	. ./.env && yarn tsnd --files -r tsconfig-paths/register -r src/services/tracing.ts \
		src/servers/cron.ts | yarn pino-pretty -c -l

start-bridge-funds-requests-cron: start-deps
	. ./.env && yarn tsnd --files -r tsconfig-paths/register -r src/services/tracing.ts \
		src/servers/bridge-funds-requests-cron.ts | yarn pino-pretty -c -l

start-ws:
	. ./.env && yarn tsnd --respawn --files -r tsconfig-paths/register -r src/services/tracing.ts \
		src/servers/ws-server.ts --configPath ./dev/config/base-config.yaml $(CONFIG_PATH)/dev-overrides.yaml | yarn pino-pretty -c -l

start-ibex-wh:
	. ./.env && yarn tsnd --respawn --files -r tsconfig-paths/register -r src/services/tracing.ts \
		src/servers/ibex-webhook-server.ts --configPath ./dev/config/base-config.yaml $(CONFIG_PATH)/dev-overrides.yaml | yarn pino-pretty -c -l

start-loopd:
	./dev/bin/start-loopd.sh

start: start-deps
	make start-main & make start-trigger & make start-ws & make start-ibex-wh

start-main-ci:
	node lib/servers/graphql-main-server.js

start-trigger-ci:
	node lib/servers/trigger.js

start-ws-ci:
	node lib/servers/ws-server.js

exporter: start-deps
	. ./.env && yarn tsnd --respawn --files -r tsconfig-paths/register -r src/services/tracing.ts \
		src/servers/exporter.ts | yarn pino-pretty -c -l

watch:
	yarn nodemon -V -e ts,graphql -w ./src -x make start

clean-deps:
	docker compose down -t 3

reset-deps: clean-deps start-deps
reset-deps-integration: clean-deps start-deps-integration

test: unit legacy-integration integration

test-migrate:
	docker compose down -v -t 3
	docker compose build
	docker compose -f docker-compose.yml up mongodb-migrate --exit-code-from mongodb-migrate

unit:
	yarn test:unit

watch-unit:
	$(BIN_DIR)/jest --config ./test/flash/unit/jest.config.js --clearCache
	NODE_ENV=test LOGLEVEL=warn $(BIN_DIR)/jest --watch --config ./test/flash/unit/jest.config.js

watch-compile:
	$(BIN_DIR)/tsc --watch  --noEmit

del-containers:
	docker compose rm -sfv

legacy-integration:
	yarn build && \
	yarn test:legacy-integration

reset-legacy-integration: reset-deps-integration legacy-integration

integration: reset-deps-integration
	yarn build && \
	yarn test:integration

reset-integration: reset-deps-integration integration

# UAT smoke suite (test/flash/smoke) — black-box GraphQL tests against a
# running stack. `make smoke-env-up` boots the quickstart stack (requires
# ytt/vendir + docker); `make smoke` runs the suite against it.
smoke-env-up:
	cd quickstart && \
	./bin/bump-galoy-image-digest.sh local && \
	$(MAKE) re-render && \
	. ./.envrc && \
	docker compose up -d --build && \
	./bin/quickstart.sh && \
	./bin/init-lightning.sh

smoke:
	SMOKE_DOCKER_HELPERS=$${SMOKE_DOCKER_HELPERS:-true} \
	$(BIN_DIR)/jest --config ./test/flash/smoke/jest.config.js --runInBand --verbose

smoke-all: smoke-env-up smoke

bats:
	yarn build && \
	if [ -d test/bats ]; then bats -t test/bats; else echo "No test/bats suite found; skipping"; fi

reset-bats: reset-deps bats

execute-bats-from-within-container:
	git config --global --add safe.directory /repo # otherwise bats complains
	yarn install && \
	yarn build && \
	if [ -d test/bats ]; then bats -t test/bats; else echo "No test/bats suite found; skipping"; fi

integration-in-ci:
	make create-tmp-env-ci && \
	TMP_ENV_CI=tmp.env.ci docker compose -f docker-compose.yml up integration-tests --attach integration-tests

# NODE_OPTIONS line should be removed whenever we upgrade yarn.lock to see if
# heap allocation issue has been resolved in dependencies (fails at 2048).
execute-integration-from-within-container:
	yarn install && \
	if [ -f ./test/flash/legacy-integration/jest.config.js ]; then \
		SVIX_ENDPOINT= SVIX_SECRET= NODE_OPTIONS="--max-old-space-size=6144" NODE_ENV=test LOGLEVEL=error $(BIN_DIR)/jest --config ./test/flash/legacy-integration/jest.config.js --bail --runInBand --ci --reporters=default --reporters=jest-junit; \
	else \
		echo "No legacy integration suite found; skipping"; \
	fi && \
	SVIX_ENDPOINT= SVIX_SECRET= NODE_OPTIONS="--max-old-space-size=6144" NODE_ENV=test LOGLEVEL=error $(BIN_DIR)/jest --config ./test/flash/integration/jest.config.js --bail --runInBand --ci --reporters=default --reporters=jest-junit

unit-in-ci:
	. ./.env && \
		LOGLEVEL=warn $(BIN_DIR)/jest --config ./test/flash/unit/jest.config.js --ci --bail --maxWorkers=50%

check-implicit:
	yarn tsc-check-noimplicitany

check-code: check-implicit
	yarn tsc-check
	yarn eslint-check
	yarn build
	yarn check:sdl
	yarn check-yaml
	yarn madge-check

create-tmp-env-ci:
	. ./.env && \
	envsubst < .env.ci > tmp.env.ci

# Fails on any critical advisory not accepted in audit-exceptions.json
# (each exception carries a reason and an expiry date).
audit:
	bash -c 'yarn audit --level critical --json 2>/dev/null | node scripts/audit-critical.js'

mine-block:
	container_id=$$(docker ps -q -f status=running -f name="bitcoind-1"); \
	docker exec -it "$$container_id" /bin/sh -c 'bitcoin-cli createwallet -chain=regtest || ADDR=$$(bitcoin-cli getnewaddress "") && bitcoin-cli generatetoaddress 6 $$ADDR '

lncli-1:
	docker exec -it $$(docker ps -q -f status=running -f name="lnd1-1") /bin/sh -c 'lncli -n regtest ${command}'

# to pay an invoice: make lncli-outside-1 command="payinvoice lnbcrt1... --amt=100 -f"
lncli-outside-1:
	docker exec -it $$(docker ps -q -f status=running -f name="lnd-outside-1-1") /bin/sh -c 'lncli -n regtest ${command}'

kill-graphql:
	kill $$(lsof -t -i:4001) & kill $$(lsof -t -i:4012) & kill $$(lsof -t -i:4000) & kill $$(lsof -t -i:8888)

redis-cli:
	docker-compose exec redis redis-cli

codegen:
	. ./.env && yarn write-sdl

gen-test-jwt:
	yarn gen-test-jwt
