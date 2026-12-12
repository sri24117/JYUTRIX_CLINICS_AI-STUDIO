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
4. Generate unique admin and PostgreSQL passwords and provide the Kapso API key and webhook secret. Production mode refuses to start without `ADMIN_PASSWORD` or `DATABASE_URL`; the Compose files build `DATABASE_URL` from `POSTGRES_PASSWORD`. Do not enable clinic automation merely because the landing page is online.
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

## Clinic activation

Add the clinic with automation paused. Set hours, leave, fee, services, approved FAQs and contact details. Create an owner/receptionist account bound to this clinic. Connect the number and register its webhook as described in KAPSO.md. Enable automation only for supervised acceptance testing. Mark the reminder template approved only after Meta/Kapso approval. Complete LIVE_ACCEPTANCE.md before opening real patient traffic.

The same backend supports multiple clinics, each with one doctor/schedule. Map each WhatsApp phone number ID to exactly one clinic. Keys stay on the server.

## Backups and recovery

On the Linux host:

```bash
mkdir -p backups
docker compose exec -T db pg_dump -U jyutrix -Fc jyutrix > backups/jyutrix-$(date +%F-%H%M).dump
```

Encrypt backups, store a copy off the host, and apply clinic-approved retention. Run daily through your host scheduler. Test restoration into a separate staging database:

```bash
docker compose exec db createdb -U jyutrix jyutrix_restore_test
docker compose exec -T db pg_restore -U jyutrix -d jyutrix_restore_test < backups/CHOSEN.dump
```

Do not restore into live `jyutrix` during a test. Check row counts, sessions and appointment ranges in staging, then delete the staging database when finished. Backups contain patient data and must be controlled separately from patient deletion in the app.

## Retention and monitoring

The app runs a retention pass at startup and then daily. It deletes live message text, finished jobs, and enquiries and sales leads with no activity older than `RETENTION_DAYS` (default 90; `0` or an invalid value also means 90). Confirm the period with each clinic and set `RETENTION_DAYS` to the agreed value. Each pass that deletes something leaves a `retention.applied` entry in the audit log. Appointments, the audit log and each conversation's patient name and number are kept; use patient deletion in the workspace when a patient asks to be erased. Provider-held content, financial records and backups need separate retention arrangements: a backup still holds data the app has since deleted.

Monitor HTTPS `/health`, worker health (status panel), failed/uncertain jobs, reminder failures, database backups and disk space. Failed incoming events stay in the job queue until the retention period passes. Inspect logs and fix the cause before retrying. Inbound events are kept in order per clinic while retries are pending.

Updates: back up, review changes, run tests in staging, then `docker compose up -d --build app`. Initial schema creation is idempotent; future schema changes require an explicit reviewed migration. This release does not implement automatic schema evolution.

## Operational boundaries

Run one app process only: all data lives in that process and is mirrored to PostgreSQL (see `docs/ARCHITECTURE.md`). This favors simplicity and correctness for small clinic workloads over throughput. Do not run a bulk broadcast through this outbox. Outbound sends whose result is unknown are quarantined, including dispatches interrupted by a worker crash. Exactly-once external delivery cannot be guaranteed across a database/provider boundary; staff must reconcile uncertain outcomes in Kapso.
