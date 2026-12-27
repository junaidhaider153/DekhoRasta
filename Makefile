.PHONY: check lint typecheck test-unit test-integration gate up down logs db-init db-migrate db-deploy db-generate

check:
	node scripts/check_consistency.mjs

lint:
	pnpm run lint

typecheck:
	pnpm run typecheck

test-unit:
	pnpm run test:unit

test-integration:
	pnpm run test:integration

gate: check lint typecheck test-unit

db-init:
	pnpm run db:init

db-migrate:
	pnpm run db:migrate

db-deploy:
	pnpm run db:deploy

db-generate:
	pnpm run db:generate

up:
	docker compose up -d postgres

down:
	docker compose down

logs:
	docker compose logs -f
