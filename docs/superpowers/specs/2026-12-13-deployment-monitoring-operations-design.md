# Production readiness: Deployment, monitoring and operations

## Status
Design spec for implementation and operator setup.

## Why
The repository is ready to build and test, but a production operator needs a repeatable deployment, alerting, backup and rollback procedure.

## Goals
1. Define a safe one-process production deployment.
2. Configure HTTPS and proxy trust without shared rate-limit bugs.
3. Establish health, worker and delivery monitoring.
4. Define backup and rollback procedures.
5. Add a machine-readable release checklist.

## Non-goals
- High availability.
- Horizontal app scaling.
- A second app process or separate worker service.
- Automatic schema migration across versions.
- A managed secrets platform.

## Deployment shapes

### Compose with Caddy
Use `compose.yaml` only for a single Hostinger or Linux server with Caddy as the sole public proxy.

Required:
- App bound only to loopback or private network.
- PostgreSQL private.
- Caddy owns ports 80 and 443.
- DNS points the domain to the host.
- `TRUST_PROXY_HOPS=1`.

### Compose with Coolify
Use `compose.coolify.yaml` only when Coolify/Traefik owns public ports.

Required:
- Domain assigned to `app` port 3000.
- PostgreSQL private.
- No additional proxy container.
- `TRUST_PROXY_HOPS=1` unless the outer proxy configuration is deliberately tested.

### Outer proxy
Do not add Cloudflare or a second proxy without changing trusted-proxy configuration:
- Configure the inner proxy to trust only the outer proxy ranges.
- Set `TRUST_PROXY_HOPS=2`.
- Test spoofed `X-Forwarded-For` behavior.
- Verify real users receive independent rate limits.

## Required environment
Use unique production values for:
- `APP_MODE=production`
- `DATABASE_URL`
- `ADMIN_PASSWORD`
- `PUBLIC_URL`
- `POSTGRES_PASSWORD`
- `KAPSO_API_KEY`
- `KAPSO_WEBHOOK_SECRET`
- `REMINDER_TEMPLATE`
- `TEMPLATE_LANGUAGE`
- `RETENTION_DAYS`
- `TRUST_PROXY_HOPS`

Optional:
- `CLERK_*`
- `VOICE_TOOL_KEY`
- `REMINDER_BUTTON_TEMPLATE`
- `SITE_DOMAIN`

Fail startup for missing required values. Never expose secret values through `/health`, `/api/status` or frontend configuration.

## Security
- Restrict PostgreSQL to private Docker network access.
- Serve the app through HTTPS.
- Keep environment files mode `600`.
- Never commit `.env`, dumps or private keys.
- Patch the host and Docker Engine.
- Restrict SSH to key authentication.
- Add `Content-Security-Policy`, as defined in the widget consent and CSP spec.
- Preserve CSRF, HttpOnly cookies, secure cookies and clinic scope checks.

## Health and readiness
Keep public `/health` minimal:

```json
{"status":"ok"}
```

or HTTP 503 with the same public shape.

Move operator details to authenticated `/api/status`, where current tests and UI already expect database, worker and integration fields.

Monitor:
- HTTP health response
- PostgreSQL connectivity
- Worker heartbeat
- Failed and uncertain jobs
- Disk usage
- Backup success and age
- TLS expiry
- Container restart count

## Worker monitoring
An operator must be able to identify:
- A worker heartbeat older than 60 seconds.
- Pending jobs not progressing.
- Retry, failed or uncertain jobs.
- Unknown outcomes requiring provider reconciliation.

Do not mark uncertain sends as sent or retry them automatically.

## Incident runbook
For an incident:
1. Record time and symptoms.
2. Pause clinic automation.
3. Direct reception to phone and walk-in workflows.
4. Check `/health`, database, container logs and worker status.
5. Check failed and uncertain jobs.
6. Restore database or application service only from a reviewed procedure.
7. Reconcile any provider send with unknown outcome.
8. Resume automation only after the root issue is understood.
9. Record resolution and follow-up in the audit or incident log.

## Backup and rollback
Before every upgrade:
1. Take a PostgreSQL custom-format backup.
2. Confirm the app is running one process.
3. Review schema changes.
4. Deploy the app.
5. Verify `/health`, login and a read-only clinic view.
6. If failure occurs, stop the app and restore only through the reviewed database procedure.

Do not use `docker compose down -v` or delete named volumes during rollback.

## Release checklist
Add `docs/RELEASE_CHECKLIST.md` or a machine-readable form with fields for:
- Target environment
- Commit or image digest
- Database backup reference
- Operator
- HTTP health
- Database health
- Worker heartbeat
- WhatsApp webhook
- Failed job count
- Uncertain job count
- TLS certificate
- Proxy hops
- Rollback owner

No deploy is complete until the checklist is stored outside the chat.

## Acceptance criteria
- A clean production deployment passes health and login.
- Public health does not disclose database or secret details.
- Exactly one app process and one public proxy are running.
- Backups run daily and can be restored.
- Worker and delivery failures have named alerts.
- A second proxy is not enabled before proxy trust is tested.
- An incident rollback can be executed without deleting data.
