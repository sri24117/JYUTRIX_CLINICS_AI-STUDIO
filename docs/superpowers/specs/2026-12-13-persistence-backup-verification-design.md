# Production readiness: PostgreSQL persistence and backup verification

## Status
Design spec for implementation and operations.

## Why
The application keeps authoritative working data in memory and mirrors it to PostgreSQL. Production readiness requires proof that persistence, restart behavior, backup restore, and database failure handling work on the real deployment shape.

## Goals
1. Make PostgreSQL database tests mandatory in CI.
2. Verify clean restart and incremental-save behavior.
3. Verify backup and restore into disposable staging.
4. Document database failure and recovery procedures.
5. Prevent accidental use of a live database in tests.

## Non-goals
- Multi-process scaling.
- A separate worker process.
- Automatic database migrations with arbitrary schema evolution.
- A managed database or hosted backup implementation.

## Existing surfaces
- `src/persistence.ts`
- `src/store.ts`
- `tests/persistence.test.ts`
- `.github/workflows/test.yml`
- `compose.yaml`
- `compose.coolify.yaml`
- `docs/DEPLOYMENT.md`

## CI design
The PostgreSQL service is already available in GitHub Actions. Update CI so `TEST_DATABASE_URL` is always set for the test job and `tests/persistence.test.ts` is not skipped.

The test database must be disposable and isolated. Preserve the existing safeguard that rejects or never touches databases outside a test-specific name.

Recommended job validation:

```powershell
npm ci --ignore-scripts
npm run lint
npm test
```

Tests must run with:

```text
TEST_DATABASE_URL=postgresql://jyutrix:testonly@localhost:5432/jyutrix_test
```

The suite may wipe the public schema only in this test database.

Add a CI step that fails if the persistence suite reports that it was skipped.

## Persistence test expansion
Retain existing tests and add:
- Production startup exits without `DATABASE_URL`.
- Startup loads a previously saved clinic, appointment and session.
- Incremental save writes zero rows when state is unchanged.
- Save, restart, and save again creates no change rows.
- Interrupted save leaves no partially committed database state.
- A full rewrite is used correctly for conflicting appointment slot swaps.
- Expired sessions, holds and old audit rows are pruned as designed.
- Database health failure is reflected as HTTP 503 on `/health`.

Do not weaken the unique appointment slot index or persist demo/live bookings into conflicting slots.

## Deployment database verification
Before live activation, complete this procedure on staging:

1. Start production mode with PostgreSQL.
2. Confirm `/health` reports `{"status":"ok"}`.
3. Sign in and create a clinic record and confirmed appointment.
4. Restart the app container.
5. Confirm the clinic, appointment and session remain available.
6. Stop or remove the app container without a successful shutdown.
7. Restart and confirm no live booking is silently duplicated or lost.
8. Stop the database temporarily and confirm `/health` becomes HTTP 503.
9. Restore the database and confirm the app reconnects or exits cleanly.

Record the time, database state, and evidence in `docs/LIVE_ACCEPTANCE.md`.

## Backup verification
Use PostgreSQL custom-format backups.

Required staging procedure:

```bash
docker compose exec -T db pg_dump -U jyutrix -Fc jyutrix > backups/jyutrix-staging.dump
docker compose exec db createdb -U jyutrix jyutrix_restore_test
docker compose exec -T db pg_restore -U jyutrix -d jyutrix_restore_test < backups/jyutrix-staging.dump
```

Verify at minimum:
- Clinic count
- User count
- Appointment count and status range
- Conversation count
- Message count
- Audit count
- Session expiry behavior

Then drop the staging restoration database. Never restore a test dump into live `jyutrix`.

## Backup policy
Before production:
- A daily encrypted off-host backup exists.
- The backup schedule is owned by a named operator.
- Backup age and failure are monitored.
- A restore drill is completed and recorded.
- Patient deletion and retention differences are documented:
  - app deletion removes live working rows;
  - a backup may retain deleted data until it expires.

## Failure behavior
Document and test:
- Database unavailable at startup: app exits in production mode.
- Database unavailable after startup: `/health` returns 503 and the app does not silently change to memory-only mode.
- PostgreSQL save failure: webhook acknowledgement is delayed or rejected, as designed.
- Disk full or backup failure: operator receives an alert.

## Acceptance criteria
- CI runs and passes persistence tests against PostgreSQL.
- Restart persistence is verified on staging.
- A backup is successfully restored into a separate database.
- Row counts and appointment ranges match a manual or exported baseline.
- `/health` accurately indicates database health.
- No test run can write to a live database through `TEST_DATABASE_URL`.
