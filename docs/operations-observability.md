# Operations and observability

The CMS emits structured JSON-compatible events for payment failures, public order lookups, rate limits, and inventory reservation cleanup. Logs deliberately exclude customer email addresses, phone numbers, addresses, payment secrets, and full request bodies.

## Inventory cleanup

The repository includes the one-shot command `npm run cron:release-inventory`. It calls `POST /api/inventory/release-expired` with `Authorization: Bearer <CRON_SECRET>`, validates the response, emits a structured completion/failure event, and exits. The task is idempotent: it only releases active reservations whose expiry has passed. An authenticated Payload administrator may also run the endpoint manually.

### Railway configuration

Create a second Railway service from this same GitHub repository. It is a short-lived scheduled service, not another web server:

1. Set its custom start command to `npm run cron:release-inventory`.
2. Set its cron schedule to `*/5 * * * *` (Railway evaluates this in UTC and supports a minimum five-minute interval).
3. Add `PAYLOAD_PUBLIC_SERVER_URL=https://use-me-with-style-cms-production.up.railway.app`.
4. Generate a long random `CRON_SECRET` and set the identical value on the CMS web service and this scheduled service.
5. Do not assign the scheduled service a public domain.

The command terminates after every run, as required by Railway scheduled services. A non-2xx response, timeout, missing variable, or malformed response exits unsuccessfully so Railway records a failed deployment run. Alert immediately when `inventory_cleanup_cron_failed` or `inventory_reservation_cleanup_failed` appears. For freshness monitoring, alert when the independent scheduled heartbeat has no successful run for 45 minutes; this accounts for observed GitHub Actions schedule delays while remaining fail-closed.

If Railway reports that a deployment failed before initialization or build began, check the Railway status page before changing application code. After the provider incident clears, trigger a fresh deployment of the unchanged verified revision.

### Independent heartbeat monitor

The Railway job remains the primary five-minute cleanup scheduler. GitHub Actions provides an independent cleanup execution using `.github/workflows/inventory-cleanup-heartbeat.yml`; the cleanup endpoint is idempotent, so this safely provides both a second execution path and durable success-run evidence. `.github/workflows/operations-monitor.yml` calls the same authenticated cleanup endpoint directly during each platform check. This verifies the production operation without treating GitHub's best-effort schedule timing as service health. A controlled cleanup-failure alert can be rehearsed with the workflow-dispatch input without disabling production cleanup.

The production monitor also checks the root, Angola, and Portugal storefronts, the CMS content endpoint, and the Meta webhook verification handshake every 15 minutes. Failures are sent to the shared operations mailbox. GitHub records the workflow failure as the fallback signal if Resend itself is unavailable. `.github/workflows/email-delivery-canary.yml` sends a daily canary to exercise Resend independently of customer orders.

Required GitHub configuration:

- Secrets: `CRON_SECRET`, `META_WEBHOOK_VERIFY_TOKEN`, `RESEND_API_KEY`, `RESEND_FROM_EMAIL`, `BACKUP_ENCRYPTION_PASSPHRASE`.
- Variable: `OPS_ALERT_EMAIL`.
- Alert mailbox: `usemewithstyle.master@gmail.com`, controlled by José and Raisa.

## Database backup retention

`.github/workflows/database-backup.yml` creates a PostgreSQL 18 custom-format logical dump every day at 02:20 UTC, encrypts it inside the CMS with AES-256-CBC and PBKDF2-SHA256 (200,000 iterations), and retains the encrypted GitHub artifact for 14 days. Each run streams the decrypted archive into an isolated PostgreSQL 18 instance and queries the restored products and orders before upload. This provides a 24-hour operational RPO. The Gate 3 isolated restore rehearsal measured a 205-second database restore; allow a 30-minute operational RTO for download, decryption, provisioning, restore, validation, and DNS/application recovery steps.

GitHub generates a one-time transfer key for each run. Its token binds the key to the request. The CMS encrypts with that key before sending the dump over HTTPS. On the runner, OpenSSL streams the decrypted bytes directly into a new archive encrypted with the existing Actions secret `BACKUP_ENCRYPTION_PASSPHRASE`. The backup endpoint verifies a short-lived GitHub OIDC token for the backup workflow on the transferred repository’s main branch. PostgreSQL stays on the Railway private network. Never paste it into tickets, documentation, chat, or workflow logs. A restore must target a newly created isolated database first; compare table row-count evidence before any production recovery decision.

## Recommended alerts

- Any `inventory_reservation_cleanup_failed` event: page the operator.
- Five or more payment endpoint failures in ten minutes: urgent notification.
- Sustained `order_lookup_rate_limited` volume: investigate abusive traffic and consider a shared rate-limit store.
- Any failed independent cleanup execution: verify the scheduler and CMS availability.

Use `requestId` to correlate a browser/deployment request with server logs. `durationMs` supports basic latency monitoring without recording customer data.

## Raisa’s hosting migration

The CMS for the handover is `https://use-me-with-style-cms-production-cb93153d.up.railway.app`. The `inventory-cleanup` service in the same Railway project runs `scripts/release-expired-reservations.mjs` every five minutes. Its `CRON_SECRET` references the CMS service variable. The repository secret `USEME_CMS_CRON_SECRET` authenticates the independent GitHub heartbeat and monitor.

Set `OPS_CMS_URL` in GitHub Actions to the new CMS origin. `OPS_PROTECTED_PREVIEW_URL` enables a separate check for the handover preview’s Vercel sign-in redirect. The public storefront checks continue against the live domains. Signed-in preview content is checked in the browser. During handover, `OPS_META_WEBHOOK_ENABLED=false` defers the Meta handshake until that integration is configured. At domain cutover, update the CMS origin, retire the preview check, and enable the Meta check when the integration is ready.

The November 23 recovery rehearsal used the Keychain entry `UseMeWithStyle-GitHub-Database-Backup`. José confirmed that Raisa received the recovery passphrase through their private channel. Keep the recovery key separate from the encrypted artifact.

To rebuild the Railway timer, copy `ops/inventory-cleanup.Dockerfile` as `Dockerfile` and `scripts/release-expired-reservations.mjs` into an empty directory. Upload that directory with `railway up <directory> --path-as-root --service inventory-cleanup --environment production` from the linked project. Keep the service’s five-minute cron schedule and restart policy `NEVER`. The worker runs with `--inventory-only` so the timer cannot trigger the messaging queue.

## Incident note: CMS memory exhaustion (2026-12-04 and 2026-12-05)

Symptom: every `inventory-cleanup` run failed with `The operation was aborted due to timeout` (`inventory_cleanup_cron_failed`, `durationMs ≈ 15000`) and the storefront stopped loading data. The cron was only the first alarm: the CMS web service itself had stopped answering.

Cause: the CMS container is limited to 1 GB of memory. Its memory crept up (most likely native memory from per-visitor Instagram thumbnail rendering; not yet proven with a heap snapshot) with storefront traffic until it sat at the cap; Node then spent its CPU on garbage collection, Postgres connections timed out (`Connection terminated unexpectedly` in the CMS, `canceling authentication due to timeout` in Postgres, which itself was healthy), and requests hung instead of failing. Because the process never exited, Railway's `ON_FAILURE` restart policy never fired. A manual restart recovered it both times.

Guards now in place:

- `next start` runs with `--max-old-space-size=640` and `MALLOC_ARENA_MAX=2`, so a runaway heap exits the process (and Railway restarts it) instead of freezing it. Raise the heap value if the service's memory limit is raised.
- The Postgres pool has connect, idle, statement and idle-in-transaction timeouts, so a stall becomes an error rather than a hang.
- Outbound Meta and Instagram calls time out after 10 seconds.
- Instagram feed thumbnails are rendered with sharp's cache disabled and a single thread, and the last 48 rendered thumbnails are kept in memory instead of being re-rendered for every visitor.

If it happens again: check the CMS service's memory graph in Railway first. Memory flat at the limit with steady CPU means the same failure; restart the service, then investigate what grew.
