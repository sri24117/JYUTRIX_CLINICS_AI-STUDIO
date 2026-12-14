# Deploy Jyutrix

## Prerequisites

A Linux host with Docker Compose, a DNS A record for your chosen domain, available ports 80/443, a connected Kapso project/number and clinic-approved appointment information. Docker Compose includes PostgreSQL, the application (which runs its message worker in the same process) and the Caddy HTTPS proxy.

If Coolify already owns ports 80/443, use `compose.coolify.yaml`: Coolify's proxy fronts the `app` service and there is no `proxy` service. Do not launch a second proxy on those ports. Assign the domain to app port 3000 and leave PostgreSQL private. With exactly one proxy in front, keep `TRUST_PROXY_HOPS=1`.

**Proxy note (Cloudflare or any second proxy).** The app's rate limits (login, sign-up, demo requests, website widget) use the client address that the proxies pass along. By default Caddy, and Traefik under Coolify, ignore forwarded addresses from proxies they don't trust and record the address they see. If Cloudflare sits in front, that address is a Cloudflare server, so every visitor would share one rate limit and real staff and patients would get "too many requests". Before adding Cloudflare: tell the inner proxy to trust Cloudflare's published IP ranges (in Caddy, a `trusted_proxies static <Cloudflare ranges>` setting for `reverse_proxy`; in Traefik, the entry point's `forwardedHeaders.trustedIPs`), then set `TRUST_PROXY_HOPS=2`. This setup has not been tested yet. Set all required variables in that deployment.

## Hostinger KVM and jyutrix.cloud

This setup is for a single Ubuntu KVM server. It is a single-node deployment: it does not provide high availability, and a VPS outage interrupts the service until recovered.

1. In Hostinger, point the apex `jyutrix.cloud` A record to the KVM's public IPv4 address. Point `www.jyutrix.cloud` to the same address (A record) or make it a CNAME to the apex. Remove stale conflicting records. Allow inbound TCP 22 (restricted to your admin IP if practical), 80 and 443 in both the Hostinger firewall and the server firewall. Do not open PostgreSQL port 5432.
2. Install a supported Ubuntu LTS image, apply security updates, and install Docker Engine plus the Docker Compose plugin using Docker's official Ubuntu instructions. Keep SSH key authentication enabled and disable password SSH login after verifying key access.
3. Put the project on the server, for example at `/opt/jyutrix`. Copy `.env.example` to `.env`, set permissions to `600`, and replace demo values before starting production. Set `SITE_DOMAIN=jyutrix.cloud` and `PUBLIC_URL=https://jyutrix.cloud`. Caddy serves the apex and redirects `www` to the apex.
4. Generate unique admin and PostgreSQL passwords and provide the Kapso API key and webhook secret. The Compose files build `DATABASE_URL` from `POSTGRES_PASSWORD`. Keep clinic automation paused until the live acceptance checks are complete.
5. Run Compose from the project directory using the first-deployment commands below. Caddy obtains HTTPS certificates when DNS is correct and ports 80/443 are reachable. The public marketing page is `/`; the clinic workspace is `/app`. Public demo requests are visible under **Sales enquiries** after an administrator signs in.
6. Test `https://jyutrix.cloud`, `https://jyutrix.cloud/app`, `/health`, a demo-request submission, admin lead tracking/deletion, and the clinic go-live checklist before sharing the domain publicly.

Keep the KVM patched. Configure off-server encrypted backups and test restoration; a persistent Docker volume on the same VPS is not a backup. The bundled Compose file keeps the database private and only binds the app to loopback behind Caddy.

## First deployment

1. Extract the source folder on the server, for example `/opt/jyutrix`.
2. Copy `.env.example` to `.env` and set:
   - `APP_MODE=production`.
   - `PUBLIC_URL=https://YOUR_DOMAIN` and `SITE_DOMAIN=YOUR_DOMAIN`.
   - A unique `ADMIN_PASSWORD` of at least 16 characters.
   - A random `POSTGRES_PASSWORD` (prefer URL-safe hex characters).
   - `KAPSO_API_KEY` and `KAPSO_WEBHOOK_SECRET` (32+ characters).
   - Approved `REMINDER_TEMPLATE` and its exact `TEMPLATE_LANGUAGE`.
   - Clinic-approved `RETENTION_DAYS` and `TRUST_PROXY_HOPS=1` for the single public proxy.
3. Keep `.env` private (`chmod 600 .env`). Never commit it. Generate random values with `openssl rand -hex 32`.
4. Run:

```bash
docker compose up -d --build
docker compose ps
docker compose logs --tail=100 app
curl -fsS https://YOUR_DOMAIN/health
```

Expected health: `{"status":"ok"}`. Then sign in and check the status panel: it should show PostgreSQL connected and the worker online. If the app exits at startup with `DATABASE_URL is required when APP_MODE=production`, set `DATABASE_URL` (or `POSTGRES_PASSWORD` with the supplied Compose files) and start it again. The first administrator is `admin`; the password comes from your environment only at first initialization. Later changes to the environment do not overwrite the stored password. Change it with the password form after signing in. There is no password-reset script yet.

Database initialization needs permission to create tables and the `uq_live_active_slot` unique index. The supplied PostgreSQL container provisions a database owner able to do that.

Startup creates any missing tables and indexes; this is idempotent. Take a backup before every upgrade and try it on staging first.

Startup validates the app's production variables before initializing PostgreSQL. Compose supplies defaults for the reminder template, language, retention period and proxy count. With a direct Node deployment, set these explicitly and supply `DATABASE_URL`; `POSTGRES_PASSWORD` is required by Compose to provision PostgreSQL.

When Clerk keys are set, the workspace opens the hosted Clerk sign-in page and returns to `/app`. Verify hosted sign-in, callback and sign-out on the staging domain. The workspace CSP allows the configured Clerk Frontend API and its challenge services.

The widget loads `/widget.js`, `/widget.css` and its public API from the Jyutrix origin. A clinic site with its own CSP should allow that origin in `script-src`, `style-src` and `connect-src`. The widget links back to the Jyutrix privacy notice from any embedding site.

## Clinic activation

Add the clinic with automation paused. Set hours, leave, fee, services, approved FAQs and contact details. Create an owner/receptionist account bound to this clinic. Connect the number and register its webhook as described in KAPSO.md. Enable automation only for supervised acceptance testing. Mark the reminder template approved only after Meta/Kapso approval. Complete LIVE_ACCEPTANCE.md before opening real patient traffic.

The same backend supports multiple clinics, each with one doctor/schedule. Map each WhatsApp phone number ID to exactly one clinic. Keys stay on the server.

## Backups and recovery

Run a daily backup on the Linux host through the host scheduler. Give the job a named owner and alert on a failed exit or a missing off-host backup. Substitute `docker compose -f compose.coolify.yaml` for `docker compose` when using Coolify.

```bash
set -eu
umask 077
mkdir -p backups
dump="backups/jyutrix-$(date -u +%Y%m%dT%H%M%SZ).dump"
docker compose exec -T db pg_dump -U jyutrix -Fc jyutrix > "$dump.partial"
docker compose exec -T db pg_restore --list < "$dump.partial" > /dev/null
mv "$dump.partial" "$dump"
```

Encrypt the completed dump before transferring it off-host. Track the age of the verified off-host copy and apply clinic-approved retention. Limit filesystem and encryption-key access to the backup and restore operators. Live deletion removes working records. Older encrypted copies can retain them until the backup expires.

On an isolated staging Compose project, with fictional data and automation paused, record the source counts in a quiet window around the dump. Use a fresh restore database on that staging project:

```bash
docker compose exec -T db createdb -U jyutrix jyutrix_restore_test
docker compose exec -T db pg_restore -U jyutrix --single-transaction --exit-on-error \
  -d jyutrix_restore_test < backups/CHOSEN.dump
docker compose exec -T db psql -XAt -U jyutrix -d jyutrix_restore_test \
  -v ON_ERROR_STOP=1 < scripts/backup-verification.sql
```

Compare the results against the source baseline, accounting for the verification time when comparing session expiry. With one app process attached to the restored database in isolated staging, verify a valid fictional session works and an expired session is denied. Keep provider traffic disabled during a restore drill. Stop that app before dropping the disposable database with `docker compose exec -T db dropdb -U jyutrix jyutrix_restore_test`. Record the dump reference, timestamp and result in the clinic acceptance record.

For the staging resilience drill, create a clinic and a confirmed appointment and save an authenticated session. Restart the app and verify all three, then repeat after force-stopping only the staging app. Stop the staging database and verify that `/health` responds with HTTP 503 and `{"status":"error"}`. Start the database, wait for PostgreSQL to become healthy, and verify that `/health` returns HTTP 200 and `{"status":"ok"}`. Repeat a signed synthetic webhook across the outage and verify it is acknowledged only after its save succeeds. Record the test window, statuses and evidence.

## Retention and monitoring

The worker runs a retention pass after startup and then daily. It deletes live message text, finished jobs, voice call records, and inactive enquiries and sales leads older than `RETENTION_DAYS`. Compose defaults to 90 days and production requires a positive whole number. The privacy page displays the configured period. Each pass that deletes something leaves a `retention.applied` entry in the audit log. Use patient deletion in the workspace for erasure requests. Provider-held content and backups have their own retention schedules.

Set `PUBLIC_OPERATOR_NAME`, `PUBLIC_OPERATOR_ADDRESS`, `PUBLIC_HOSTING_LOCATION`, and `PUBLIC_SUPPORT_EMAIL` to the approved operator details before publishing. Set `PUBLIC_SALES_WHATSAPP` only for an approved public business contact. Verify the footer, privacy notice, and contact links on the deployed domain. Capture the operator’s approval of the privacy notice and offboarding schedule in the release record.

Record the alert destination and named owner in the [release checklist](RELEASE_CHECKLIST.yaml). Configure these alert checks for the production host and confirm the destination receives a test alert.

| Alert | Signal |
| --- | --- |
| HTTPS health | External `GET /health` fails or returns a non-200 response. |
| PostgreSQL unavailable | Authenticated `GET /api/status` reports `database_healthy: false` or the app logs a database startup failure. |
| Worker heartbeat stale | Authenticated status reports `worker_healthy: false` or `worker_last_seen` is at least 60 seconds old. |
| Delivery stalled | Due pending jobs remain unchanged across checks. Use the Delivery tab to inspect retries and reminder failures. |
| Delivery failed | A new failed inbound, outbound or reminder job appears in the Delivery tab. |
| Delivery outcome unknown | A new uncertain job appears. Review the provider send log before recording a resolution. |
| Backup failed or stale | The backup job exits unsuccessfully or the newest verified encrypted off-host copy is older than 26 hours. |
| Disk space low | Free space on the database or backup filesystem falls below the operator's capacity threshold. |
| Certificate expiring | Public TLS certificate has fewer than 14 days remaining. |
| Container restarting | Container restart count increases since the previous check. |

Use public HTTP and host monitoring for infrastructure. An authenticated operator can read worker status at `/api/status` and recent delivery jobs at `/api/jobs?clinic_id=CLINIC_ID`. Monitor job IDs, status and due time, and keep credentials in the operator's secret store. Failed incoming events remain in the queue until retention removes them, and retries preserve per-clinic order.

## Incident and rollback

1. Record the start time and symptoms. Pause the affected clinic's automation and direct reception to phone and walk-in scheduling.
2. Check HTTPS health, PostgreSQL, app and proxy logs, and the authenticated worker heartbeat. Inspect failed and uncertain jobs. Reconcile unknown sends in Kapso before retrying or marking them sent.
3. Before an upgrade, record the previous commit or image digest, take a verified custom-format backup, confirm one app process, and review schema changes on staging.
4. Deploy the candidate app and verify health, login and a read-only clinic view. If the candidate fails and the schema is compatible, stop the app, redeploy the previous image or commit against the same database volume, and repeat the checks.
5. If the database must be restored, stop the app, preserve a copy of the current state, and use the reviewed staging restore procedure with an explicitly selected recovery database. Reconcile bookings, webhooks and sends since the backup before switching traffic. Preserve the named volumes throughout rollback.
6. Resume automation once the cause and recovery are understood. Record the incident timeline, resolution, owner and follow-up alongside the release checklist.

## Operational boundaries

Run one app process only: all data lives in that process and is mirrored to PostgreSQL (see `docs/ARCHITECTURE.md`). This favors simplicity and correctness for small clinic workloads over throughput. Do not run a bulk broadcast through this outbox. Outbound sends whose result is unknown are quarantined, including dispatches interrupted by a worker crash. Exactly-once external delivery cannot be guaranteed across a database/provider boundary; staff must reconcile uncertain outcomes in Kapso.
