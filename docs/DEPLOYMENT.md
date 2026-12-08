# Deployment and operations

## InterWorx VPS runtime

MoziWatch runs as the dedicated `moziwatc` SiteWorx shell user. The checked-in
PM2 configuration binds Next.js to `127.0.0.1:4288`, keeping it private and
separate from other applications on the same VPS. Apache must proxy the
`moziwatch.com` virtual host to that address and preserve the forwarded host,
protocol and client address headers. Set `TRUST_PROXY_HOPS=1` for this single
controlled Apache proxy.

The tested SiteWorx proxy rules are stored in
`deploy/apache/moziwatch.htaccess`. Install that file as
`~/moziwatch.com/html/.htaccess`; it keeps ACME validation local to Apache and
proxies every other request to the private Next.js port. The domain root and a
static route must both return HTTP 200 through Apache before DNS is changed.

Prepare a production environment from a private staging copy with:

```bash
node scripts/prepare-production-env.mjs \
  /private/path/source.env \
  .env.example \
  /private/path/.env.production.local \
  --delete-source
```

The helper copies only variables documented in `.env.example`, excludes test
database and command-only seed variables, applies the `moziwatch.com` runtime
overrides, requires the current map/auth/Google/Stripe launch settings, writes
mode `0600`, and can delete the staging copy. It never prints secret values.

Build and start a release from its release directory with:

```bash
npm ci
npm run build
pm2 startOrReload ecosystem.config.cjs --update-env
pm2 save
```

When switching release directories, check `pm2 jlist` for the actual `pm_cwd` and
`pm_exec_path`. A reload can keep the previous directory even after changing the
`current` symlink. For a directory switch, remove only the dedicated `moziwatch`
process and start the new release's explicit `ecosystem.config.cjs`, health-check,
then save. Retain the previous release for rollback. Turbopack needs build-time
dependencies and rejects a `node_modules` symlink outside the release root; use
the unchanged lockfile with `npm ci --include=dev` in the new release, not the
runtime-only dependency tree.

The PM2 process must be registered for boot by a server administrator once;
routine releases remain owned and managed by `moziwatc`.

## Stripe donation checkout

1. Production uses `STRIPE_MODE=live` with a Stripe `sk_live_...` key. Keep `STRIPE_MODE=test` only in local or sandbox environments.
2. In Stripe Dashboard, add an HTTPS webhook endpoint at `https://moziwatch.com/api/stripe/webhook`.
3. Subscribe it to `checkout.session.completed`, `checkout.session.async_payment_succeeded`, `checkout.session.async_payment_failed`, and `checkout.session.expired`.
4. Add the endpoint signing secret as `STRIPE_WEBHOOK_SECRET`.
5. Set `NEXT_PUBLIC_APP_URL=https://moziwatch.com` so Checkout returns to the correct production site.

The application accepts one-time CAD contributions from $1 through $500 and stores only payment identifiers, amount, status and the email Stripe returns; card details never enter the application. Checkout adds the card statement suffix `MOZIWATCH`, so the brand appears on card transactions without changing the legal Stripe business name.

### Shared Stripe account and webhook recovery

Stripe sends every subscribed Checkout event for the account, including sessions
created by other websites. After signature verification, MoziWatch acknowledges
unrelated events with HTTP 200 **without any database query**. It only records
one-time sessions with `metadata.app=moziwatch` and
`metadata.kind=venture-donation`. Sessions created before the app marker was
introduced are supported only when their kind matches and their success URL has
the exact configured MoziWatch origin. Subscriptions are never donations.

Attributed sessions must match the configured live/test mode, CAD currency and
$1–$500 limits. Invalid attributed events return 422 for investigation rather
than silently pretending to record payment. A database failure returns 503 and a
redacted log containing the event ID/type and error code, not donor details.
Real donations are acknowledged only after the idempotent database write commits;
returning 200 before persistence without a durable queue could lose a donation.
Repeated or out-of-order pending/expired/failed events cannot downgrade a paid
donation. No additional queue or recurring worker is required for this one-row
write.

On 8 December 2026, production logs identified repeated SQLSTATE `23514` failures
on `donations_amount_check`: unrelated live Checkout amounts above $500 had been
treated as donations. Do not relax this constraint to accommodate another site's
payments. Deploy the attribution fix, resend affected events from Stripe's Event
deliveries tab, and confirm HTTP 200 plus an unchanged donation count for unrelated
sessions. A signature-only diagnostic does not prove a donation can be recorded.
For real MoziWatch payments, verify the corresponding database record as well.

The 8 December repair was deployed as `stripe-webhook-b873518`. CI passed 276
unit tests, the rollback-only real-Postgres persistence regression, lint,
typecheck, formatting and build. The production build also passed. The original
failing payload then returned HTTP 200 (`ignored: true`) in 237 ms. Stripe
accepted redelivery of all five known unrelated failed events and subsequently
reported `pending_webhooks=0` for every one. Donation counts remained unchanged
(36 expired / 7 paid); homepage, support and health checks returned HTTP 200.
Five pre-existing paid rows were attributable to another website; they were
audited but not deleted or edited as part of this repair. No payments, refunds,
endpoint settings or signing secrets were changed.

## reCAPTCHA Enterprise

Public report, contact, and campground-suggestion forms obtain a single-use score-based token with a distinct action name. The server creates an assessment through the reCAPTCHA Enterprise v1 API, verifies token validity, action, production hostname, and the configurable score threshold, then fails closed when verification is unavailable. Production requires `BOT_PROTECTION_PROVIDER=recaptcha-enterprise`, `GOOGLE_API_KEY`, `GOOGLE_CLOUD_PROJECT_ID`, and `NEXT_PUBLIC_RECAPTCHA_SITE_KEY`. `RECAPTCHA_MIN_SCORE=0.3` rejects the highest-risk score. Contact assessments below `CONTACT_RECAPTCHA_INBOX_SCORE=0.7` are retained in Spam without emailing the administrator. Enable assessment platform logs and keep the application-stored assessment ID so confirmed administrator decisions can annotate Google's site-specific model.

## Production checklist

1. Provision Supabase PostgreSQL with PostGIS, encrypted connections, automated backups, point-in-time recovery where required, and a least-privilege application role.
2. Set every production-required variable documented in `ENVIRONMENT.md`. Generate independent secrets for Better Auth and IP HMAC. Do not reuse credentials, and never deploy `TEST_DATABASE_URL` or `TEST_DATABASE_DISPOSABLE`.
3. Register the Protomaps production origin on the API key. Confirm sponsorship for commercial use.
4. Configure Google redirect URI `/api/auth/callback/google` and Facebook redirect URI `/api/auth/callback/facebook`. Request only name, email, `openid`, and basic profile scopes. Facebook emails receive site verification because Meta does not provide a reliable verification claim.
5. Configure Brevo transactional email, authenticate `moziwatch.com`, publish the generated DKIM, DMARC, and branded-subdomain records, and authorize the VPS outbound IP in Brevo. Local development logs links when `EMAIL_PROVIDER=console`.
6. Review the beta model configuration and configure the appropriate commercial or self-hosted Open-Meteo endpoint. Replace the beta artifact only after a trained model has representative data and temporal evaluation.
7. Run database migrations before the application rollout. Keep the checked-in GitHub Actions forecast workflow as the only daily scheduler; do not also start a long-running Node forecast scheduler.
8. Configure RIDB/NPS credentials, install `osmium-tool` on the import worker, and complete the dry-run/full-import sequence in `LOCATION_IMPORTS.md`. Run one location scheduler or platform cron, not both.
9. Set `TRUST_PROXY_HOPS` to the exact number of trusted reverse proxies. Leave it at zero for direct traffic.
10. Set `CONTACT_RECIPIENT_EMAIL` to a monitored private inbox, confirm contact submissions appear in the protected Admin inbox, and obtain jurisdiction-specific privacy, terms, RIDB, BC Open Government Licence, and ODbL review.
11. Set both `NEXT_PUBLIC_APP_URL=https://moziwatch.com` and `BETTER_AUTH_URL=https://moziwatch.com` before building. These values control canonical URLs, authentication callbacks and email links.
12. Register the production Stripe webhook as `https://moziwatch.com/api/stripe/webhook` and store that endpoint's live-mode `whsec_...` signing secret as `STRIPE_WEBHOOK_SECRET`.
13. Restrict the reCAPTCHA Enterprise website key to `moziwatch.com`, restrict the API key to the reCAPTCHA Enterprise API, and monitor action scores after launch.
14. After launch, submit `/sitemap.xml` in Google Search Console and monitor indexing, Core Web Vitals and crawl errors.

## Backups and migrations

Take a logical backup before every schema migration and retain daily encrypted backups separately from the primary region. Test restoration quarterly. Deploy additive migrations before code that requires them, then remove obsolete columns in a later release. Forecast cells can be regenerated; user, campground, report, moderation, audit, and authentication tables cannot.

Before a large launch or after a one-time habitat/location backfill, run `npm run prelaunch:audit`, then `npm run prelaunch:optimize -- --vacuum` during a quiet maintenance window. The optimizer updates planner statistics for location and forecast tables and vacuums only high-churn forecast storage; it does not use `VACUUM FULL` or lock tables for a rewrite.

For Supabase, use the transaction pooler URL as `DATABASE_URL` for serverless application traffic and the direct connection URL as `DIRECT_DATABASE_URL` for migrations. Direct Supabase hosts require IPv6 unless the project has the IPv4 add-on; the session pooler is an acceptable migration fallback from IPv4-only networks. Never point `TEST_DATABASE_URL` at the production project.

## OAuth setup

- Google: create a Web Application OAuth client and add `http://localhost:3000/api/auth/callback/google` plus the production HTTPS equivalent.
- Facebook: create a Business app using a user access token configuration, request `email` and `public_profile`, and add the same callback pattern ending in `/facebook`.

## Forecast operations

The worker needs outbound HTTPS to Open-Meteo and database access. Alert when the latest successful hourly batch is older than two hours or when repeated batches fail. Do not publish partial campground results. API caching may continue serving the previous complete result during a provider outage. Hourly publication is capped at 200 prioritized campgrounds, one weather request runs at a time, and GitHub concurrency prevents overlapping forecast batches. Database-wide schedule synchronization and report summarization run once in the daily maintenance workflow. Paced retention runs separately every six hours. Incomplete runs are retained for two days, today's and yesterday's daily forecast provenance remain available during staggered publication, monthly outlooks are kept for 550 days, and normalized backfill history is retained for 90 days. Full and normalized Open-Meteo inputs are stored once per shared weather target instead of being duplicated for every campground. Per-campground observation rows retain compact daily values and a reference to that shared source record.

The Admin forecast-coverage export lists up to 5,000 prioritized campgrounds that have both an active versioned habitat profile and a current outlook. Daily schedules are processed before weekly schedules, with the highest priority scores first.

### Monthly outlook retries

The seasonal weather worker retries connection and response-body interruptions,
timeouts, HTTP 408, HTTP 429, and server errors. It uses up to six attempts,
60 seconds per request, and exponential backoff starting at five seconds for
transient network/server failures. For rate limits it waits one minute by default
and honors `Retry-After`; it stops rather than retrying early if the provider asks
for more than two minutes. Invalid requests and malformed data are not retried.
Rerun the same monthly workflow without `MONTHLY_FORECAST_RESET` to resume from
completed campground batches. Results are published only after processing finishes.

### Storage maintenance and read-only failures

Forecast retention runs separately at minute 47 every six hours. It shares the
forecast workflow concurrency group so it cannot overlap publication. Expired
run children are removed in batches of 100 with one-second pauses instead of
one large cascading DELETE. Other retention deletes and payload compactions are
also paced. Ordinary `VACUUM (ANALYZE, TRUNCATE false)` makes freed space reusable
without a recurring full-table rewrite. Configure bounded batch size/delay using
`FORECAST_CLEANUP_BATCH_SIZE` and `FORECAST_CLEANUP_BATCH_DELAY_MS`.

SQLSTATE `25006` means the database is read-only; it is distinct from RLS or
permission-denied errors. Publication checks writability before starting and
exits with status 78 on read-only errors; the workflow does not pointlessly
retry that condition. Read-only mode also prevents reports and other writes,
even when basic read-only page requests still succeed.

On 28 October 2026 the production database occupied about 1.24 GB and WAL another
544 MB. The raw-weather relation occupied 616 MB for about 54 MB of retained
payloads. Supabase's configuration file had enabled protective read-only mode.
The daily bulk cleanup itself failed midway through a cascading delete. This
requires reclaiming existing physical bloat in addition to pacing future writes.

Preview the one-time recovery with `npm run forecast:recover-storage`. After
explicit operator approval, `npm run forecast:recover-storage -- --apply`
rewrites **only** `weather_observations`, retaining every row. It uses the direct
or session maintenance connection, a three-second lock timeout and a 180-second
statement timeout. It temporarily enables writes only for that reserved session
and resets the session afterward. This is never run automatically by a workflow.
Verify disk usage and read/write status afterward; Supabase normally clears its
protective mode after disk use falls below its threshold. Then dispatch a small
forecast batch and check publication before resuming the normal queue.

Reference: [Supabase database size and read-only recovery](https://supabase.com/docs/guides/platform/database-size).

If `VACUUM FULL` itself fails with SQLSTATE `53100` (no disk space), do not
repeat it. It needs working space for the replacement relation. The alternative
`worker/compact-weather-archive.ts` first exports only Open-Meteo weather rows to
a private gzip archive on the existing application VPS. Its manifest records
the row count, compressed-file SHA-256, and an aggregate of every row's checksum.
It never includes user, report, contact, donation, or account tables.

After separate explicit approval of the **truncate-and-restore method**, the
`--apply` operation checks that the live table still exactly matches the archive,
truncates only `weather_observations` without CASCADE, commits to release the
old file, and restores all IDs and values in five-row batches. It verifies every
row checksum afterward. Keep the archive; `--resume` can continue restoration
after a connection failure without truncating again. This approach temporarily
leaves raw-weather provenance incomplete during restoration, while published
forecast values remain in their own tables. It is not run by any scheduler.

The lossless round-trip regression test must run **alone** against a dedicated
empty disposable weather table, with `WEATHER_STORAGE_RECOVERY_TEST=true` and
`TEST_DATABASE_DISPOSABLE=true`. It also tests safe abort if the live rows changed
since backup, restartability, and preservation of RLS. This additional opt-in
prevents the recovery test from interfering with concurrent forecast fixtures.

On 28 October, the initial approved VACUUM FULL failed from exhausted disk;
ordinary VACUUM did not release file tails. After explicit approval of the
alternative method, the private archive restored all 1,200 weather rows with
every row checksum matching. The archive and manifest remain outside the web
root at `~/apps/moziwatch/shared/weather-storage-backup-20261028-verified.jsonl.gz`
and the adjacent `.manifest.json` file. Do not use the earlier incomplete archive
without `-verified` in its name.

Compacting forecast evidence and forecast values then retained all 17,256
evidence rows and 26,856 forecast rows. Database size fell from 1,299,491,987 bytes
to 450,301,075 bytes (450.3 MB / 429.4 MiB), below the Free Plan's 500 MB limit.
No campground, habitat, account, report, contact or donation records were removed.
Supabase automatically cleared protective read-only mode, and a normal write
transaction was verified without overriding its protection.

The follow-up [forecast verification run](https://github.com/tcwmarketing/moziwatch/actions/runs/40791666156)
succeeded at 00:05 UTC on 29 October (28 October in Vancouver). Five campgrounds
were refreshed, producing 40 v2 rows and 40 v3-shadow rows; v3 was not activated.
After publication the database occupied 450,702,483 bytes. The live homepage,
directory, Bear Creek details and health endpoint returned HTTP 200. The Data API
security audit still found 36 protected tables and zero issues.

This is measured recovery, not a guarantee that future volume will remain under
the Free Plan limit. Only about 49 MB of headroom remains at this checkpoint.
Check storage after the forecast backlog and routine retention have run; do not
silently extend retention or increase batch throughput on the Free Plan.

## Moderation operations

The protected Admin area contains Profiles, Submissions and Spam tabs. Account bans revoke active sessions and block future authenticated access; reactivation clears the ban. Deleting an account anonymizes its reports before removing the profile. Report comments and contact messages containing a URL or a configured restricted spam phrase are routed to Spam for manual review. Review both Inbox and Spam regularly; automatic classification is reversible and does not silently delete user content.

## Location import operations

The import worker needs database access, Python with `requirements-locations.txt`, and outbound HTTPS to Overture/STAC, Parks Canada, Québec Tourinsoft, Nova Scotia Socrata, RIDB, NPS, and USDA Forest Service. Run `npm run locations:scheduler` as one singleton: official feeds refresh weekly and Overture/Nova Scotia monthly. OSM is not part of this phase. Alert on failed or stale sources, back up before the first full import, and review merge candidates before advertising coverage.
