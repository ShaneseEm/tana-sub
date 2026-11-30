# How to run Tana

All commands are for **PowerShell**. The project lives in `D:\Subscription`.

Use Git Bash by its full path for the `.sh` scripts. Plain `bash` in PowerShell is the WSL one and cannot reach
the gateway.

## 1. Start everything

1. Start **Docker Desktop** and wait until it says "Engine running".

2. Start Kill Bill, its admin UI and the platform database:

   ```powershell
   cd D:\Subscription
   docker compose up -d killbill-db killbill kaui kaui-teams platform-db
   ```

   Wait about two minutes for Kill Bill to boot. It is ready when this prints `"healthy":true` lines or a JSON reply:

   ```powershell
   curl.exe -s http://127.0.0.1:8080/1.0/healthcheck
   ```

3. Start the gateway in its own terminal and leave it open:

   ```powershell
   cd D:\Subscription\gateway
   $env:KB_URL = "http://127.0.0.1:8080"
   npm run dev
   ```

   If it says `EADDRINUSE ... 8000`, a gateway is already running: skip this step.
   If it says `startup failed (is platform-db running?)`, step 2 has not finished.

## 2. Use it

| What | Where | Login |
|---|---|---|
| **INSA admin (Kaui)** | http://127.0.0.1:9090 | `admin` / `password`; pick a product (tenant); everything Tana adds is in the **INSA** menu |
| **Product teams** (Debo, Erga, ...) | http://127.0.0.1:9091 (teams Kaui, its own sign-in) | **Create an account** on the sign-in page, then sign in with that email and password: My apps (API key), Developer tools, My product |
| Developer docs (public) | http://127.0.0.1:9091/docs (also on :9090/docs) | none |
| API and MCP server (no pages) | http://127.0.0.1:8000/v1, /mcp | API key |
| Gateway health | http://127.0.0.1:8000/health | none |

`http://127.0.0.1:8080` itself shows a 404 page. That is normal: Kill Bill is an API with no web page.

**First admin sign-in.** Open Kaui, sign in with `admin` / `password`, choose a product, then open the **INSA**
menu. To give someone else access: create their Kaui user (Kaui > cog menu > Users), then add the **same username**
with a role in **INSA > Staff and roles**. Without that second step they see Kaui but not the INSA pages.

The gateway's own staff sign-in (password + 6-digit code) is only used by the test scripts now. To reset its 6-digit code:

```powershell
docker compose exec platform-db psql -U postgres -d platform -c "update staff_users set totp_enrolled=false, totp_secret=null where username='admin'"
```

**Emails.** Tana sends no email to buyers (products do that from the webhooks). Staff alert emails need `SMTP_URL`
and `ALERT_EMAIL_TO`; to see them locally run `node scripts/smtp-sink.mjs 2525 mail.txt` and start the gateway with
`$env:SMTP_URL = "smtp://127.0.0.1:2525"`.

**Paying in INSA's automatic tests.** Keys made by the test scripts (never by teams) only use the test wallet: a fake provider page where you
can pay, pay with a late notification, pay with no notification at all (the gateway finds it within a minute) or decline.

In Kaui, choose a product, then the **INSA** menu:

- **Products**: add an INSA product (Debo, Erga, ...). Each has its own plans, customers, invoices and apps.
- **Plans and prices**: add plans, change a price (done at once, new buyers only), or retire a plan.
- **Developer key requests**: approve or reject a team's app; on approval the team gets the app's key.
- **Webhooks**, **Webhook log**: each app's webhook and every event sent, with replay.
- **VAT invoices**: PDFs, credit notes, refunds (done at once, written to the audit log).
- **Payments and bank transfers**: confirm a bank transfer after checking the receipt; reconciliation.
- **Operations**: **Tasks** (needs attention + to-do list), **Jobs** (webhook queue, payment checks, scheduled jobs),
  **Reports** (CSV/PDF), **API logs** (every API call, with errors).
- **Grace period**, **Audit log**, **Staff and roles**.

Product teams have the same **Operations** pages (Tasks, Jobs, Reports, API logs) under **My product**, for their own
product and apps only.

## 2b. The main flow: a product team connects its app

Start with `.\demo.ps1` (demo mode). Then:

1. **INSA** (Kaui, http://127.0.0.1:9090): INSA > **Products**: add the product, or use INSA Demo Product.
2. **The product team** (teams Kaui, http://127.0.0.1:9091): **Create an account**, sign in. It lands on **My apps**:
   **Create an app**, choose the product (or **My product is new**) and say what it does. It shows **Waiting for INSA**.
3. **INSA** in Kaui: INSA > **App requests** > **Approve** (or **Create product and approve**).
4. **The team** reloads My apps: **Show my key** (shown once), then **Developer tools** with this key and follow
   *Get started*: set the webhook, send a test, add plans.
   Lost the key? **Get a new key** in My apps: a new one at once, the old one keeps working for the time chosen.
   **Test key (sandbox):** given at once when the app is created (no INSA wait). Fake money, on the product's TEST copy.
   In Kaui: My product > **Switch to test data** (orange TEST DATA bar).
5. **The team** opens **My product > Overview**: only its own product (customers, subscriptions, invoices, payments),
   with a *Getting started* card until the first payment. (A team from the old /dev/ portal uses **Create an account**
   once with its old email and password; that sets up its Kaui sign-in.)

## 2c. Plan types (example: Meet Debo)

Each product picks how a plan is charged: **Fixed price**, **Per user** (price × users, with a minimum),
**Add-on** (an extra on top of a plan) or **Pay per use** (billed at the end of the month). Every plan can also carry
**features** (e.g. `max_participants = 300`), which reach the product in webhooks and in entitlements.

`node scripts/plan-types-demo.mjs` sets up the product "Meet Debo (demo)" with the Debo price list, sells
Business Standard for 200 users + 2 extra videobridges (one 60,000 ETB invoice), pays it with the test wallet and checks
every webhook. Its key is saved in `scripts/.meetdebo-key.txt`: paste it into Kaui > Developer tools (as a team that has a key for Meet Debo) to look around
(**2. Plans**, **3. Test a sale**, **4. Customers → Check access**).

## 3. Try the flows

```powershell
cd D:\Subscription
$bash = "C:\Program Files\Git\bin\bash.exe"

# Issue a key for the demo product (prints once), then walk the buying flow with it
cd gateway; npm run issue-key -- demo-backend insa-demo sandbox; cd ..
& $bash scripts/demo.sh <paste-the-key-here>

& $bash scripts/pay-test.sh        # payment: pending -> confirmed, no double credit
& $bash scripts/invoice-test.sh    # invoice numbering under load, PDF, immutability
```

These three move Kill Bill's test clock forward and reset it afterwards, so run them one at a time:

```powershell
& $bash scripts/grace-test.sh      # grace stages on schedule
& $bash scripts/events-test.sh     # isolation, plan change, cancel, grace, resume, renewal events
& $bash scripts/products-test.sh   # new product, own plans, price change, retire, refund
```

The webhook test needs the gateway started with development-only switches. Stop the gateway (Ctrl+C), then:

```powershell
cd D:\Subscription\gateway
$env:KB_URL = "http://127.0.0.1:8080"
$env:ALLOW_INSECURE_WEBHOOKS = "true"; $env:WEBHOOK_BACKOFF_BASE_SEC = "1"; $env:WEBHOOK_MAX_ATTEMPTS = "4"
npm run dev
# in a second terminal:
& "C:\Program Files\Git\bin\bash.exe" D:\Subscription\scripts\webhook-test.sh
```

Afterwards close that terminal and start the gateway normally again (step 1.3) so those switches are off.

The test scripts sign in through `scripts/admin-cli.mjs`. The first time, it creates two QA super admins
(`qa-script-1`, `qa-script-2`) in the local database and keeps their authenticator secrets in `scripts/.qa-staff.json`.

End-to-end test of staff 2FA, roles, selling and paying through /v1, refunds, bank transfers, automation, reports
and the audit chain. Start a second gateway on port 8001 next to the normal one:

```powershell
cd D:\Subscription\gateway
$env:KB_URL = "http://127.0.0.1:8080"; $env:PORT = "8001"; $env:PUBLIC_URL = "http://127.0.0.1:8001"; $env:DEV_SHOW_OTP = "true"
npm run dev
# in a second terminal:
node D:\Subscription\scripts\platform-test.mjs
$env:GW_URL = "http://127.0.0.1:8001"; node D:\Subscription\scripts\developer-test.mjs   # developer sign-up, key request, approval
```

Close that terminal afterwards: `DEV_SHOW_OTP` must never be set on a real server.

Unit tests: `cd D:\Subscription\gateway; npm test`

## 3b. Production (a new server)

Start from **empty databases** on the new server. Never copy this PC's Docker volumes or `gateway/config` there:
they hold test products, demo teams and test keys.

1. **Settings.** Copy `.env.production.example` to `.env`, fill in every value (passwords: `openssl rand -hex 24`,
   secrets: `openssl rand -base64 32`), then check it. Do this BEFORE the first start: database passwords are fixed
   when a database is created.
   ```bash
   node scripts/check-env.mjs .env        # must say OK
   ```
   Put a copy of the finished `.env` in INSA's password vault (without `DATA_KEY` a backup cannot be read).
2. **Start.** `docker compose up -d --build`. The gateway runs with `NODE_ENV=production` and refuses to start while
   anything is unsafe (default passwords, Kill Bill in test mode, http addresses...). It prints why in
   `docker compose logs gateway`. Every service restarts by itself after a crash or a reboot.
3. **https.** Put the reverse proxy in front: `PUBLIC_URL` → port 8000, `KAUI_PUBLIC_URL` → 127.0.0.1:9090,
   `KAUI_TEAMS_PUBLIC_URL` → 127.0.0.1:9091.
4. **First sign-in.** Kaui admin site: `admin` / your `KB_ADMIN_PASSWORD`. Then create the products in INSA > Products.
5. **Backups** (every night, plus a weekly restore test):
   ```bash
   crontab -e
   15 2 * * *  cd /srv/birtu-bill && scripts/backup.sh       >> /var/log/birtu-backup.log 2>&1
   45 3 * * 0  cd /srv/birtu-bill && scripts/restore-test.sh >> /var/log/birtu-backup.log 2>&1
   ```
   `BACKUP_DIR` must be a disk that is not the server's own, or copy the folders there afterwards.
6. Never run `demo.ps1` or set `DEV_SHOW_OTP` / `ALLOW_INSECURE_WEBHOOKS` on the production server.

Rehearse all of this on any PC with Docker, without touching anything: `scripts/fresh-start-check.sh` starts a
throwaway production copy on empty databases and checks it (about 10 minutes).

### Monitoring and alerts

The gateway checks every part once a minute: platform database, Kill Bill, both Kaui sites, webhook queue, payment
confirmations, team sign-ins in Kaui, last backup, last restore test, disk space. See them in Kaui:
**INSA > Operations > Health** ("Check now" runs them at once).

- A part that fails **two minutes in a row** raises an alert: at the top of the Health page, in **INSA > Tasks** (for
  every product), and by email to `ALERT_EMAIL_TO` (needs `SMTP_URL`). When it works again the alert closes by itself
  and an "OK again" email goes out. With several gateway servers only one sends it.
- **INSA's monitoring tool** (Zabbix, Uptime Kuma, ...) must poll `https://<PUBLIC_URL>/health/ready` every minute:
  a gateway that is down cannot send its own alert. 200 = fine, 503 = a critical part (database, Kill Bill, a Kaui
  site) is down. With `Authorization: Bearer <HEALTH_TOKEN>` the answer also says what is wrong.
- `backup.sh` and `restore-test.sh` report each run (and free disk space) to the gateway: no backup for 26 hours,
  a failed backup or restore test, or under 10 % free disk becomes an alert.
- Test: `node scripts/health-test.mjs` (about 5 minutes: a real alert is raised and closed).
- **Team sign-ins in Kaui** heal by themselves: a team whose Kaui set-up failed (Kaui restarting or upgraded when
  INSA approved its app) is retried every minute (`KAUI_RETRY_MS`) until it works; Health stays red while any team waits.
- **Webhooks** is red only when Tana itself stops sending (webhooks due but not tried for 10 minutes). A product
  team's own server refusing webhooks is a yellow note here and a warning for that team (not an outage for everyone).

**What product teams see** (gateway `team-status.ts`), each team only its own apps:
- A **red bar on every page of the teams' Kaui site** while a part they depend on has an open alert (database,
  Kill Bill, payment confirmations, the webhook queue, Kaui sign-ins), in plain words: "INSA has been told". No
  internal details; backups, disk and the INSA site are not shown. A **yellow bar** when one of their live apps has
  webhook trouble, with a link to My apps.
- On **My apps**: a card per app with trouble (live and test): webhooks not delivered, failing and retried, or
  waiting for a webhook URL, with the endpoint's last answer and what to do.
- **Emails to the team's notification contacts** (My apps > **Notifications**, like Stripe or GitHub; needs
  `SMTP_URL`). The sign-in email is always a contact; a team adds up to 10 more (e.g. its on-call mailbox), and each
  must click a confirmation link first. Each contact chooses what it gets:
  - *Webhook trouble*: a LIVE app's webhooks failing for over an hour (`TEAM_NOTICE_AFTER_MIN`, default 60): one
    email, then one "works again". Test apps are never emailed.
  - *Tana outages*: one "Incident" email to every team with a live app, then one "Resolved".
  Every email is sent to one person (nobody sees the other addresses), says why it was sent, and has an unsubscribe
  link for that kind (also the `List-Unsubscribe` header). Opening the link only asks; the button unsubscribes.
  Sent emails are listed under Notifications. Links are signed with `NOTIFY_SECRET` (default: `DATA_KEY`).
  `ALERT_EMAIL_FROM` is the sender.
- Test: `node scripts/team-status-test.mjs`.

**Sandbox: Tana's test webhook server** (gateway `sandbox-receiver.ts`). On the Jobs page a team clicks
"Use Tana's test receiver": its app's webhooks go to `<PUBLIC_URL>/sandbox/hooks/<token>` inside Tana. The
team chooses how it answers (accepts with HTTP 200 after checking the signature, fails with HTTP 500, no answer for
15 s, connection closed) and sees every webhook it got. Allowed only for TEST data on a real server (live data only when
`ALLOW_INSECURE_WEBHOOKS=true`, which `check-env` refuses in production). Saving a real webhook URL stops using it.
Test: `node scripts/sandbox-receiver-test.mjs`.

**Practice: the end of a subscription period** (your computer only). Start the gateway with `ALLOW_TEST_CLOCK=true`
and `ALLOW_INSECURE_WEBHOOKS=true`, then `node demo/webhook-demo/server.mjs` (a pretend product backend,
http://127.0.0.1:9911) and `node scripts/smtp-sink.mjs 2525 backups/mail.txt` (inbox http://127.0.0.1:8025). The demo
page's **time machine** moves Kill Bill's clock; the demo product emails its own customers for each webhook (Birtu
Bill never writes to buyers). An unpaid bill goes: 1 day late *past due*, 7 *limited*, 14 *suspended*, 30
*cancelled*. Kill Bill's clock is one for all products: click "Back to the real today" when done.
`check-env` refuses `ALLOW_TEST_CLOCK` on a real server. Test: `node scripts/period-end-test.mjs`.

### Backups and restore

| Command | What it does |
|---|---|
| `scripts/backup.sh` | Copies the platform database, Kill Bill's and Kaui's databases, row counts and checksums into `BACKUP_DIR/<time>`. Keeps `BACKUP_KEEP_DAYS` days. |
| `scripts/restore-test.sh` | Loads the newest backup into throwaway databases and compares every row count. Touches nothing. |
| `scripts/restore-drill.sh` | Practises the real restore below on a throwaway copy of the stack. |
| `scripts/restore.sh <folder> --yes-replace-all-data` | **Real restore**: replaces ALL data with that backup. Stop the gateway first and use the same `.env` (same `DATA_KEY`). |

Products and API keys are in the platform database (tables `product_configs`, `api_keys`), so the backup has them.
Until 2026-11-24 they were in `gateway/config/*.json`; the gateway moved them once and renamed the files to `*.imported`.

## 4. Stop

- Gateway: press Ctrl+C in its terminal.
- Containers: `cd D:\Subscription; docker compose stop` (keeps all data).

Do not use `docker compose down` unless you mean it: it removes the containers (Kaui's settings are kept in its database).

## 5. If something goes wrong

| Symptom | Fix |
|---|---|
| Kaui looks like plain Kill Bill (no INSA menu) | `docker compose build kaui; docker compose up -d kaui`, wait a minute |
| A script prints `HTTP 000` | You used plain `bash`. Use the full Git Bash path shown above |
| A fresh Kill Bill database (after `down -v`) has no tenant or plans | `& $bash scripts/spike.sh` once |
| Pending payments vanished after restarting Kill Bill | Expected for now: the Java test payment plugin keeps them in memory (payments through the gateway are not affected) |
| Admin sign-in says "locked" | 5 wrong attempts lock an account for 15 minutes. Wait, or another super admin re-enables it in Staff |
| A script prints `could not sign in` or an empty key | Delete `scripts/.qa-staff.json` and run it again (the QA admins are recreated) |
| Rebuild the payment plugin | `cd D:\Subscription\killbill\plugin-pending-pay` then `D:\dev\mvnd\maven-mvnd-1.0.6-windows-amd64\mvn\bin\mvn.cmd -DskipTests package` (needs `JAVA_HOME`), copy `target\*-SNAPSHOT.jar` to `killbill\plugins\insa-pending-pay\0.1.0\`, `docker compose restart killbill` |

## Where things are on disk

| Path | What |
|---|---|
| `D:\Subscription` | the project |
| `D:\DockerDesktop` | Docker's disk (images, databases) |
| `D:\dev\maven-repo`, `D:\dev\mvnd` | Maven cache and Maven itself |

## MCP server (AI assistants)

`POST /mcp` (all tools the key allows) and `POST /mcp/readonly` (read tools only), in the gateway (`gateway/src/mcp.ts`).
Signs in with a team's API key (`X-API-Key` or `Authorization: Bearer`); each tool is a normal `/v1` call, so it shows in
API logs and follows the key's scopes, IP allow-list and rate limit. Webhook signing secrets are hidden from the assistant.
Docs for teams: `/docs/#mcp`. Test: `node scripts/mcp-test.mjs`.
