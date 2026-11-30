# Birtu Bill

INSA Subscription & Billing Platform. **To run it, see [RUN.md](RUN.md).**

Built on an **unmodified Kill Bill** (never forked). Customisation lives in configuration, plugins and external services.

| SRS item | Where it lives |
|---|---|
| Products (PRJ) | one Kill Bill tenant per INSA product, created from the portal (`gateway/src/projects.ts`) |
| Plans (PLN) | edited in the portal; `gateway/src/plans.ts` generates the Kill Bill catalog. `killbill/catalog.xml` only seeds the demo product |
| Grace period / dunning (SUB) | grace editor in the portal; `gateway/src/grace.ts` generates Kill Bill's overdue config per product |
| Project isolation (PRJ-3) | One Kill Bill **tenant per project**, kept in the platform database (table `product_configs`, tenant secrets encrypted) |
| Integrator API, keys, scopes, rate limit, idempotency, signing (INT) | `gateway/src/index.ts`, `keys.ts` |
| Payments (PAY) | `gateway/src/payments.ts`: one adapter interface; sandbox, Chapa, Stripe and bank transfer adapters; Telebirr and CBE Birr wait for merchant documents. `killbill/plugin-pending-pay/` is the Java pending-payment spike plugin |
| Invoice/VAT/PDF (INV) | `gateway/src/invoices.ts` + `pdf.ts`, numbers and ledger in Postgres (`platform/schema.sql`) |
| Webhook delivery (DLV, PRV) | `gateway/src/events.ts` + `delivery.ts`, events in Postgres |
| Staff roles, one-person sensitive actions, audit (ADM, SEC-1, SEC-9) | `gateway/src/staff.ts`, `approvals.ts`, `audit.ts`, `admin.ts` |
| Admin portal (ADM) | `portal/` |
| Payment providers' callbacks and the test wallet page (no buyer pages) | `gateway/src/providers.ts` |
| Product teams in Kaui | `gateway/src/kaui.ts`, `gateway/src/developers.ts`, `kaui/config/routes.rb` |
| Dashboards and reports (ADM-4, ADM-5) | `gateway/src/reports.ts` |
| Database | `platform/schema.sql` + `platform/schema-2.sql`, applied by the gateway at every start |

## Admin = Kaui

The only admin console is **Kaui** (`http://127.0.0.1:9090`), Kill Bill's own console with the INSA look. Staff sign
in to Kaui once and pick a product (Kaui calls it a tenant). The **INSA** menu opens the Birtu Bill pages inside Kaui
(`/insa?page=keys`): overview, developer key requests, products, plans, customers, VAT invoices, payments and bank
transfers, webhooks, grace period, reports, audit log, staff and roles.

How it works: Kaui's server (`kaui/controllers/insa_controller.rb`) passes each INSA call on to the gateway's
`/admin/api`, adding the Kaui username, the chosen product and the shared secret `KAUI_GATEWAY_SECRET` (same value
in both containers; the gateway refuses to start in production with the development default). The gateway gives
the Kaui user the role of the staff member with the same username (INSA > Staff and roles); a Kaui user who is not on
that list gets nothing. POST/PUT/DELETE need Kaui's CSRF token. The screens themselves are the files in `portal/`,
built into the Kaui image and served at `/insa-static/`. The old `http://127.0.0.1:8000/portal/` redirects to Kaui.

Staff passwords are Kaui's (Kill Bill users). Kaui has no two-factor sign-in, so change Kill Bill's default
`admin` / `password` before real use and keep Kaui on the internal network. The gateway's own staff sign-in with
password and 6-digit code (`/admin/api/login`) still exists for the test scripts (`scripts/admin-cli.mjs`).

**Roles.** Super admin (everything), finance (invoices, payments, refunds, prices, reconciliation, reports),
support (customers, grace extensions, resending invoices, replays, tasks), auditor (read-only plus the audit log).
Tabs and buttons a role cannot use are hidden, and the server checks the permission on every call.

**No second approver (product owner's choice, replaces SRS ADM-3).** Refunds, price changes (from staff or from a
product's API key) and bank-transfer payments are done at once by one person with the right role, and each is written
to the audit log (`refund.done`, `price_change.done`, `bank_transfer.done`). A database lock per action stops a double
click from doing it twice. API keys are made only when INSA approves a team's app.

**Audit log (ADM-6, SEC-9).** Every sign-in, change, approval, export and payment state change is written to
`audit_log`. Rows cannot be changed or deleted (database trigger), and each row's hash covers the previous row's, so
"Verify the chain" in the Audit tab detects an edited, removed or re-ordered row. Searchable by user, object, action
and date.

Tabs: Overview (dashboard), Products, Customers (detail view with history, grace extension), Plans,
Grace period, Invoices, Payments (channels, bank transfers, reconciliation), Integrators,
Deliveries, API keys, Reports, Audit log, Staff.

**Both dashboards are Kaui, plus one open guide.** The start page `/` links to them:

| Who | Where | What |
|---|---|---|
| Product teams (Debo, Erga, Serqni, ...) | **Teams Kaui** `:9091` (teal, product teams only) | **Create an account** on Kaui's sign-in page, sign in, **My apps**: create an app (= ask for the API key), see it once when INSA approves, **Developer tools** (webhook, plans, test sale, with the key). Then the **product team dashboard** (teal header, "Erga · Product team", **My product** menu: Overview with revenue and KPIs, Subscribers, VAT invoices with PDF, Payments, Plans), plus Kaui's own customer pages for **their own product only** (change or cancel subscriptions, charge, credit, refund). They cannot create buyers in Kaui: buyers come from the product's website through `/v1` |
| INSA admin | **Admin Kaui** `:9090` (navy, INSA staff only) | Kill Bill's console with the Birtu Bill logo and colours and an **INSA** menu with the Birtu Bill pages inside Kaui: developer key requests, products, VAT invoices, payments, webhooks, reports, audit log, staff (see "Admin = Kaui") |
| Everyone | `/docs/` | The API guide (public, no secrets) |

**Product teams ask; INSA approves.** A team signs up in Kaui (sign-in page > Create an account) and creates an *app* in My apps: it picks its
product, or chooses **My product is new** and types the product name, the legal seller name and the TIN printed on
VAT invoices. That is a request to INSA. Approving a new-product request (**Create product and approve**, super
admin) creates the product (Kill Bill tenant, grace policy, event feed, Kaui tenant; id and invoice code made from the
name) and then the key. INSA can still create products itself in Kaui > INSA > Products. A first-time team sees an
"Approved! next steps" box in the portal and a **Getting started** card on My product > Overview in Kaui (webhook,
plans, website connected, first payment) until those steps are done. One INSA admin approves or
rejects it in Kaui (INSA > Developer key requests). On approval the app's key is made (live: real customers and money;
teams get no other kind) and shown to the team once. Kaui access to that product opens with the first approved app
and closes when INSA revokes the key; after a revoke or a rejection the team can ask again.
**Roll key** (lost or leaked key, like Stripe): in My apps the team clicks **Get a new key** and gets a new key for
the same app at once, without asking INSA again. It picks when the old key stops: in 1 hour, 24 hours (default),
7 days, or right now (leaked). Until then both keys work, so the live website keeps running during the swap. The roll
is written to the audit log (`key.rolled`); API logs keep the old key's calls; if INSA revokes the app's key, an old
key still in its overlap stops too. Test: `scripts/roll-key-test.mjs`.

**Sandbox** (like Stripe test mode): every app also gets a **test key** (`birtu_test_...`) **at once** when the team
creates it, without INSA approval; the live key still waits for INSA. A test key works only on the product's **TEST
copy**: its own Kill Bill tenant "<product> TEST" (made on first use with a copy of the product's plans; gateway
`index.ts` `ensureTestTwin`, product setting `testOf`), invoice numbers with a `TEST...` code, seller "TEST - ...",
PDFs marked TEST INVOICE, and the test wallet as the only way to pay. Test buyers, invoices and payments never appear
in the real product or its reports. In Kaui the team picks **My product > Switch to test data** and sees an orange
TEST DATA bar. A test key can be rolled (Get a new test key); a rejected app loses its test key; an app made before
sandbox existed gets one with **Get a test key**. A team asking for a new product gets its test key when INSA creates
the product. Test: `scripts/sandbox-test.mjs`.
Team accounts: scrypt passwords, 5 wrong tries lock 15 minutes, sessions 2 h idle / 24 h max.
Fake-money keys (test wallet) still exist inside the system for INSA's own automatic tests only (`scripts/admin-cli.mjs`);
no screen offers them. Test: `scripts/developer-test.mjs`.

**Two Kaui sites, one image** (like a staff site and a customer site). `docker-compose.yml` runs `kaui` (KAUI_MODE=admin,
:9090, INSA staff only) and `kaui-teams` (KAUI_MODE=teams, :9091, product teams only, with Create an account). Each keeps
its sign-in in its own cookie (`_birtu_admin_session`, `_birtu_teams_session`), so signing in to one never replaces the
other; the wrong kind of user is signed out with a message saying where to go (`kaui/config/initializers/insa_mode.rb`).
Production: two addresses, `KAUI_PUBLIC_URL` (admin) and `KAUI_TEAMS_PUBLIC_URL` (teams).

**There is no `/dev/` portal any more** (old links go to the teams site's sign-in). Its screens are in `team/portal/`, shown in Kaui
at `/team/apps`; Kaui's server (`kaui/controllers/team_controller.rb`) passes their calls on: `/team/dev/...` to the
gateway's `/dev/api/...` (the team is known from its Kaui sign-in: shared secret + email; only apps and key requests)
and `/team/v1/...` to `/v1/...` with the API key the team pasted into Developer tools. Sign-up is
`kaui/controllers/signup_controller.rb` -> `/dev/api/signup`.

**Product teams in Kaui** (`gateway/src/kaui.ts`). Each team is a Kill Bill user: username = its email, password = the
one it chose at sign-up (the Kill Bill user is made then; a team from the old portal uses Create an account once with
its old email and password, which sets up its Kaui sign-in). While it has an active live
key it has the Kill Bill role `product_team` (customers, subscriptions, invoices, payments, payment methods, tags,
custom fields, usage; no catalog, overdue, tenant, user or admin rights) and Kaui links it to that product only. After a
revoke the role and the product are taken away and Kaui shows "No product yet". Staff usernames never contain "@",
so Kaui tells teams apart by that: teams get no INSA menu, and Kaui's Tenants, Users, Admin and plugin pages send them
back to the start page (`kaui/config/routes.rb`). The "My product" pages are files in `team/`, built into the Kaui
image at `/team-static/`; Kaui's server (`kaui/controllers/team_controller.rb`) passes their GET calls to the
gateway's `/team/api/...` with the shared secret, the team's email and the product chosen in Kaui, and the gateway
answers only while that team has an active key for that product (`gateway/src/developers.ts`). Teams have no
`account:create` permission, so every buyer is created by the product's server and its webhooks reach the product.

**Who tells the buyer, who cleans up.** Birtu Bill sends **no email or SMS to buyers**. Every event (invoice issued,
payment received or failed, overdue stages, suspended, cancelled, refund) goes to the product by webhook, and the
product emails its own buyers and does its own clean-up when a subscription ends. There are no automation rules;
products decide when to cancel (in Kaui or through `/v1`). INSA keeps the grace period per product.

**Kaui customisation** lives in `kaui/` (Dockerfile, layout views, `insa.css`, logo) and is built by
`docker compose build kaui`. Kill Bill and Kaui's code are not changed; only Kaui's header, menu, footer and styles
are replaced. The gateway adds every product to Kaui as a tenant at start and when a product is created
(`gateway/src/kaui.ts`; `KAUI_URL`, `KAUI_USER`, `KAUI_PASSWORD`, `KAUI_URL=off` to disable). Changes made directly in
Kaui skip Birtu Bill's audit log and VAT credit notes: a refund made with Kaui's own refund button (staff or a
product team) gets no credit note, so VAT refunds stay in INSA > Invoices.

## Payments

Every channel implements one adapter interface (PAY-1): create a checkout on the provider's page, check a
notification's signature, query the status, refund.

| Channel | State |
|---|---|
| Sandbox wallet | built in, for development and demos. Its hosted page at `/sandbox-provider/...` can pay, pay with a 20 s late notification, pay with no notification at all, or decline |
| Chapa | adapter written against Chapa's public API; switched on by `CHAPA_SECRET_KEY` and `CHAPA_WEBHOOK_SECRET`. Not tested against Chapa (no account). Refunds are made in the Chapa dashboard |
| Stripe | adapter for hosted checkout, webhooks and refunds; switched on by `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET`. Not tested against Stripe |
| Bank transfer | customer uploads proof (PNG, JPEG or PDF, checked by content, max 5 MB); one finance person checks it, a second approves (PAY-3) |
| telebirr, CBE Birr | shown as "not connected". Their protocols are only in documents given to merchants, so they are written once INSA has the agreements |

Rules for every channel:

- **PAY-4** a notification only says "look at this payment"; the status is always queried from the provider. Bad
  signatures are refused and logged (`provider_notifications`).
- **PAY-5** amount and currency must equal what was due; a mismatch records nothing and alerts finance.
- **PAY-6** duplicate and late notifications are safe (row lock, and Kill Bill gets each payment once under a
  `channel:reference` key). A payment whose notification never arrives is found by the background re-query within
  about a minute. An unpaid payment attempt expires (`CHECKOUT_TTL_MINUTES`, default 1 day). A payment for an invoice that was
  already paid is flagged for refund instead of being recorded twice.
- A confirmed payment is recorded in Kill Bill as an external payment against the invoice, so Kill Bill's normal
  events issue the tax invoice and tell the integrator.
- **PAY-7** refunds go back through the channel the money came in on, then the credit note is issued, after approval.
- **PAY-8** reconciliation: finance uploads a provider or bank statement (CSV with a reference column and an amount
  column) and gets matched, amount differs, missing from the statement and unknown lines. Channels with a status API
  are also re-checked automatically once a day. Any mismatch raises a staff alert.
- **PAY-9** replaced: no public pay page. The product's server asks `POST /v1/invoices/{id}/pay` for the provider's
  page (see "No buyer pages"). `POST /v1/subscriptions` and `GET /v1/invoices/{id}` list the methods (`payWith`).

## No buyer pages

Birtu Bill has no pages for buyers. A buyer only sees the product's own website (Debo, Erga, ...). The product's server
does everything through `/v1`: create the customer and the subscription, then `POST /v1/invoices/{id}/pay` with the
chosen method and a `returnUrl` on its own site; it sends the buyer to the provider's page it gets back. A bank
transfer receipt is uploaded with `POST /v1/invoices/{id}/bank-transfer`. Renewals arrive as `invoice.issued`
webhooks and are paid the same way. The product tells its buyers (Birtu Bill sends them nothing). Only the payment providers reach the gateway directly (`/payments/notify/...`) plus the test
wallet's page (`/sandbox-provider/...`, INSA's automatic tests only); `gateway/src/providers.ts`.

## Grace period editor

Products > Grace period: for each stage (GRACE full access, LIMITED limited, SUSPENDED no access, CANCELLED ended)
choose whether it is used, on which day it starts and whether the integrator is told. Saving uploads the generated
Kill Bill overdue configuration for that product. Support staff can pause enforcement for one customer for 1 to 90 days with a reason
(SUB-4); service comes back at once and the clock resumes when the extension ends.

The policy is per product. Kill Bill's overdue engine works per tenant, so a different policy per plan (SUB-2 "per
plan") would need one product per plan.

## Staff alerts

Staff alerts (NTF-3) cover failed deliveries, events waiting for a webhook URL, payment mismatches, bank transfers to
review and reconciliation mismatches. They show on the Overview and are emailed when `SMTP_URL` and `ALERT_EMAIL_TO`
are set. These are the only emails Birtu Bill sends.

## Operations: Tasks, Jobs, Reports, API logs

On both Kaui sites (`gateway/src/operations.ts`). The admin site shows them for the product chosen in Kaui (INSA menu >
Operations); the teams site for the team's own product and **only its own apps** (My product > Operations).

| Page | What it shows |
|---|---|
| Tasks | "Needs attention", found by itself: webhooks that failed (Retry), events waiting for a webhook URL, late buyers, bank transfers to check, payments stuck at a provider; admin also failed jobs, open alerts, app requests. Plus a to-do list people add to and tick off; INSA's and each team's lists are separate. |
| Jobs | The background work: webhook queue (queued, retrying, failed with Retry, delivered in 24 h), scheduled jobs (end of grace extensions; admin only, Retry), payment checks still asking the provider. |
| Reports | VAT, invoice register, payments, subscriptions, overdue; any period; CSV or PDF. Teams get the same reports for their product. |
| API logs | Every `/v1` call: when, app and key, method and route, status, time, and the error message of a failed call; 24 h totals (calls, errors, average and 95% time); filter by app and errors only. |

## Dashboards and reports

Overview shows revenue this month and by month, active subscriptions and trials, 30-day churn, overdue amount and
customers by stage, failed payments, delivery failures and transfers to review (ADM-4). Reports
(ADM-5) export as CSV or PDF: VAT report by month, invoice register, payments received, subscriptions, overdue
customers.

## Integrator API additions

- `GET /v1/me`: the integrator's own key, limits, last-24-hour usage, recent errors and failed deliveries (INT-7).
- `Idempotency-Key` header on every POST: a repeat returns the first answer (`Idempotent-Replayed: true`); the same
  key with a different body answers 422.
- Every call is logged (key id, route, status, time) in `api_calls`, never the key or the body (INT-5).
- Keys are made when INSA approves a team's app and can be revoked in Kaui (INSA > Developer key requests / API keys).
  A team whose key was revoked asks again. Keys can have scopes, an IP allowlist, their own rate limit and an expiry (INT-3).
- Integrators marked "require signed API requests" must send `X-Timestamp` and
  `X-Signature: sha256=HMAC(signing secret, "<timestamp>.<body>")` (INT-6).
- `POST /v1/subscriptions` returns the first invoice and a checkout URL (PRV-1). `POST .../cancel` takes a `reason`.

## Products and plans

Birtu Bill sells INSA's own products. Each product is a **project** with its own plans, customers, invoices,
API keys and delivery settings; nothing is shared between products. "Integrators" are the INSA product teams'
own backend systems, not outside companies.

- **Add a product** in the portal's Products tab. This creates its Kill Bill tenant, loads the default grace policy
  and connects its event feed. Its invoice numbers carry its own code, for example `INV-VS-2026-000001`.
- **Plans** are edited per product in the Plans tab. Saving publishes a new Kill Bill catalog version.
  - A **price change** applies to new buyers; existing subscribers keep their price (verified at renewal).
  - A plan cannot be deleted (Kill Bill keeps every plan), only **retired**: hidden from `/v1/plans` and refused for
    new subscriptions and plan changes, while existing subscribers keep renewing.
  - Tier names may contain spaces ("Pro Plus"); Kill Bill stores them with dashes.
- An API key belongs to one product. Asking for another product with it answers `403`.

Open decisions: every product currently uses the same seller TIN, so INSA finance should confirm whether invoice
numbers should be one series for all of INSA or one per product (it is one per product now). Product settings are in the platform database
(table `product_configs`, tenant secrets encrypted); API keys too (table `api_keys`, hashes only).

## Invoices

Kill Bill decides what is owed. The gateway turns each Kill Bill invoice into a legal document stored in Postgres:

- **Proforma** (`PRO-YYYY-000001`) while unpaid, **tax invoice** (`INV-...`) once paid, **credit note** (`CRN-...`) for refunds.
- Numbers come from a counter bumped in the same transaction as the insert, so they are gap-free per series and year.
- Database triggers reject any update or delete of issued invoices, ledger entries and audit rows.
- A tax invoice writes balanced double-entry ledger rows; a credit note writes the reverse.
- Kill Bill pushes invoice and payment events to `/internal/kb-events/...`, so documents appear without manual action.
- PDF: English and Amharic labels, seller and buyer TIN, VAT, QR code.

Open decisions for INSA finance and legal before this is used for real:

1. `pricesIncludeVat` is `true`: a 15,000 ETB plan is treated as 13,043.48 net + 1,956.52 VAT. If prices should be
   VAT-exclusive (customer pays 17,250), Kill Bill must add the tax line itself, which needs a small invoice plugin.
2. A product's `sellerTin` (set in INSA > Products) must be the real TIN before its first real invoice.
3. The Amharic wording and the QR payload are drafts. ERCA e-invoice rules (INV-8) are still unconfirmed.
4. A credit note can refund the payment (portal asks; a second finance person approves). The money goes back through the channel it was paid on; a refund does not cancel the subscription.
5. Buyer TINs are encrypted at rest with `DATA_KEY`.

## Delivery to integrators

Kill Bill pushes its notifications to the gateway, which turns them into platform events and stores them per
integrator. An integrator only receives events about customers it created.

| Event | Sent when |
|---|---|
| `customer.created` | the integrator creates a customer |
| `invoice.issued` | each legal document is issued (proforma, then tax invoice) |
| `payment.succeeded` / `payment.failed` | a payment is confirmed or really fails (a pending payment is not a failure) |
| `subscription.activated` | first successful payment, or at once for trials and free plans |
| `subscription.renewed` | a later invoice for the same subscription is paid |
| `subscription.upgraded` / `downgraded` | the plan changes |
| `subscription.past_due` / `suspended` / `cancelled` / `resumed` | the grace stage changes, or the subscription is cancelled |

- **Webhook mode:** `POST` with `X-Event-Id`, `X-Timestamp`, `X-Signature: sha256=HMAC(secret, "<timestamp>.<body>")`.
  A 2xx reply is the acknowledgement. Failures retry with exponential backoff (30 s doubling, 12 attempts), then the
  event is marked failed and an admin can replay it. Callback URLs must be https and must not resolve to a private
  address. `scripts/webhook-receiver.mjs` is a reference receiver.
- **Webhook only.** There is no batch or pull mode. Events for an integrator without a URL wait and go out as soon as it
  registers one (`PUT /v1/webhook` with its key, or the Integrators tab); after an hour of waiting staff are alerted.
- `POST /v1/webhooks/test` sends a test event to the configured callback.
- Admin portal: **Integrators** tab (webhook URL, signing secret) and **Deliveries** tab (log, replay).

Verified by `scripts/webhook-test.sh`. Run the gateway for that test with
`ALLOW_INSECURE_WEBHOOKS=true WEBHOOK_BACKOFF_BASE_SEC=1 WEBHOOK_MAX_ATTEMPTS=4` so it can reach a local http receiver
and retry quickly. Never set those in production.

All event types above are verified by `scripts/events-test.sh` (plan change, cancel, grace stages, resume, renewal).

### Isolation between integrators

A key can only touch customers its own integrator created. Subscriptions, entitlements, invoices and PDFs of anyone
else's customer answer `404`, exactly like an id that does not exist. Reusing another integrator's `externalKey`
answers `409` and returns no data. Ids are validated as UUIDs and plan names against a strict pattern before they
reach Kill Bill.

### Security settings for real use

Copy `.env.production.example` to `.env` and fill it in. With `NODE_ENV=production` (set in the Docker image) the
gateway refuses to start while a test switch is on or a secret is missing or still a development default.

| Setting | Purpose |
|---|---|
| `DATA_KEY` | base64 of 32 random bytes. Encrypts webhook signing secrets at rest (AES-256-GCM). Without it a public development key is used and the gateway logs a warning. Generate with `openssl rand -base64 32` and keep it in a vault. |
| `SMTP_URL`, `ALERT_EMAIL_TO`, `ALERT_EMAIL_FROM` | Staff alert emails, for example when a webhook delivery runs out of retries. Alerts also show on the portal Overview and close themselves when the event is delivered. |
| `ADMIN_USER`, `ADMIN_PASSWORD`, `KB_EVENT_SECRET` | Replace the development defaults. `ADMIN_*` is used only on the first start, to create the first super admin. |
| `PUBLIC_URL` | The gateway's public address (API, product portal, provider notification URLs). |
| `CHAPA_SECRET_KEY`, `CHAPA_WEBHOOK_SECRET`, `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` | Switch those payment channels on. |
| `DISABLE_SANDBOX_PAYMENTS=true` | Turns the test wallet off. Customers created with a **test** key only get the test wallet; customers created with a **live** key never see it. |
| `DEV_SHOW_OTP`, `ALLOW_INSECURE_WEBHOOKS` | Test switches only. **Never set them in production.** |
| `TRUST_PROXY=true` | When the gateway runs behind a reverse proxy (so IP allowlists and rate limits see the real client). |

Webhook requests connect to the exact address that passed the private-range check (no second DNS lookup, no
connection reuse), which closes DNS rebinding. Redirects are not followed.

`scripts/smtp-sink.mjs` is a local mail sink for testing alert emails without a mail server.

Still open: changing `DATA_KEY` later needs a re-encryption step that does not exist yet. Staff 2FA secrets, buyer TINs,
webhook secrets and tenant secrets are all encrypted with it.

## Run the Phase 0 spike

```bash
docker compose up -d killbill-db killbill kaui platform-db   # Kill Bill :8080, Kaui :9090, Postgres :5433
bash scripts/spike.sh                            # tenant, catalog, overdue, customer, subscription
```

Then try the gateway:

```bash
cd gateway && npm install
npm run issue-key -- demo-integrator insa-demo sandbox   # prints key once
KB_URL=http://127.0.0.1:8080 npm run dev                # products and keys are in the platform database
curl -H "X-API-Key: <key>" localhost:8000/v1/plans
```

## Spike checklist (SRS 8.2) - what is and is not proven

| # | Test | Status |
|---|---|---|
| 1 | Kill Bill in Docker, tenant, accounts, subscriptions via API | **Passed** (`scripts/spike.sh`) |
| 2 | Pending-payment plugin with late notification, no double credit | **Passed** (`scripts/pay-test.sh`, plugin in `killbill/plugin-pending-pay/`) |
| 3 | Overdue stages run on schedule | **Passed** (`scripts/grace-test.sh`): GRACE, LIMITED, SUSPENDED, CANCELLED on schedule; paying while suspended returns to CLEAR |
| 4 | VAT invoice with TIN, sequential number, PDF | **Passed** (`scripts/invoice-test.sh`): gap-free numbers under parallel load, VAT split, TIN, bilingual PDF with QR, credit notes, immutable rows |
| 5 | Catalog versioning | **Passed** (`scripts/products-test.sh`): after a price change the early buyer renews at the old price, the late buyer at the new one |

Payment plugin notes: transaction state is in memory (lost when Kill Bill restarts), the provider calls are stubs,
and it is built against the Kill Bill 0.24 libraries (Java 11 level). Rebuild with
`mvn -DskipTests package` in `killbill/plugin-pending-pay/`, copy the jar to `killbill/plugins/insa-pending-pay/0.1.0/`,
then `docker compose restart killbill`.

Redirect payments vs. Kill Bill's stored-payment-method model: settled. Accounts have no stored payment method, so Kill
Bill never auto-charges; renewals are invoices the product asks its buyer to pay (`invoice.issued` webhook, then `/v1/invoices/{id}/pay`), and a confirmed payment is recorded as an external
payment (`gateway/src/payments.ts`).

## Tests

| What | How |
|---|---|
| Unit tests (billing maths, delivery, security, TOTP, grace, product team permissions, calendar) | `cd gateway; npm test` |
| Phase 2 to 4 end to end: 2FA, roles, lockout, selling and paying through /v1 (no buyer pages), sandbox payment, forged and duplicate notifications, tax invoice, no buyer email, refund, bank transfer and price change (one person), key issuance, idempotency, grace editor, reports, audit chain | `node scripts/platform-test.mjs` against a second gateway on :8001 (see RUN.md) |
| Spike and earlier phases | `scripts/*-test.sh` (they use `scripts/admin-cli.mjs` to sign in) |

## Still open

Not buildable from code alone:

- telebirr and CBE Birr adapters (merchant agreements and their integration documents), the choice of aggregator
  (Chapa adapter is ready, untested), whether Stripe is available to INSA.
- ERCA e-invoice / fiscal receipt rules (INV-8); the adapter placeholder is the legal invoice layer.
- Penetration test and retest (SEC-12), threat model, CI with scanning and signed images (SEC-11), production
  hosting decision. (Backups with a tested restore are built: `scripts/backup.sh`, `restore-test.sh`, `restore.sh`.)
- Connect INSA's monitoring tool to `GET /health/ready` (built: gateway `health.ts`, Kaui > INSA > Health, alert
  emails; see RUN.md "Monitoring and alerts") and set `SMTP_URL`, `ALERT_EMAIL_TO`, `HEALTH_TOKEN`.
- Dashboard speed for large products: the Overview, overdue list and some reports ask Kill Bill two questions per
  customer (about 0.1 s each; 8 at a time, kept 60 s). Fine for hundreds of customers (~8 s first load); a product
  with thousands needs these numbers kept in the platform database from Kill Bill's events instead.
- Kaui team accounts are set up by filling in Kaui's own web forms (kaui.ts). A failure now shows on the Health page
  ("Team sign-ins in Kaui") and raises an alert; still try a team sign-up after every Kaui upgrade.
- Legal review of personal data handling and record retention; native-speaker review of the Amharic texts.

Not built yet (smaller, can follow):

- Row-level security in Postgres (SEC-6): isolation is enforced by one Kill Bill tenant per product and by every
  query filtering on the product, and is tested, but the gateway still connects as one database user.
- Add-ons, discount codes and coupons (PLN-4, Should), consolidated invoices and purchase-order references (INV-9,
  Should), USSD prompts (PAY-9, Should).
- Invoice lead time before renewal (INV-5) is Kill Bill's default (invoice on the billing date).
- Re-encryption when `DATA_KEY` changes; moving project settings and API keys from JSON files into the database;
  Redis queue (the job queue runs on Postgres with `SKIP LOCKED`, which is enough at the SRS capacity target).
- Automation rules (AUT) and buyer notifications (NTF-1, NTF-2) were removed on purpose (2026-11-23): products email
  their buyers and clean up after the webhooks.
#   t a n a  
 