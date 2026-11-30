# Tana

**Subscription and billing platform for INSA's products** (Debo, Erga, Serqni, …).

Tana runs on an **unmodified [Kill Bill](https://killbill.io)** billing engine. Kill Bill works out what each buyer owes. Tana adds a simple, safe API for product teams, payment channels, Ethiopian VAT invoices, signed webhooks, and two dashboards.

- **Run it locally:** [RUN.md](RUN.md)
- **Full feature reference:** [docs/REFERENCE.md](docs/REFERENCE.md)
- **API guide for product teams:** `docs/` (served at `/docs/`)

---

## How it works

```
Buyer ──► Product website (Debo, Erga…)
                │  /v1 API (API key)                      ▲ signed webhooks
                ▼                                         │ (payment.succeeded, invoice.issued…)
         ┌──────────────────────────── Tana gateway ──────┴───────┐
         │ API keys · idempotency · payments · VAT invoices ·     │
         │ webhook queue + retries · API logs · jobs · health     │
         └──────┬──────────────────────────┬──────────────────────┘
                ▼                          ▼
          Kill Bill (billing)        Postgres (Tana data)
                ▲
          Kaui dashboards: INSA admin :9090 · product teams :9091
```

1. A product's server creates customers and subscriptions through the **`/v1` API**.
2. Kill Bill bills them. Each change becomes an **event**.
3. Tana sends each event to the product as a **signed webhook**. Failed sends are retried 12 times with exponential backoff.
4. The buyer pays through a payment channel, and Tana issues the **VAT invoice** (PDF in English and Amharic).
5. INSA staff and product teams manage everything in **Kaui**.

## What's inside

| Folder | What it is |
|---|---|
| [gateway/](gateway/) | The Tana server (Node.js, TypeScript, Fastify) |
| [kaui/](kaui/) | Kaui (Kill Bill's admin UI) with the Tana look, menus and pages |
| [portal/](portal/) | INSA admin screens, built into the Kaui image |
| [team/](team/) | Product team screens, built into the Kaui image |
| [killbill/](killbill/) | Kill Bill catalog, overdue config and the pending-payment plugin (Java) |
| [platform/](platform/) | Postgres schema for Tana's own data |
| [docs/](docs/) | API guide for product teams, and the detailed reference |
| [scripts/](scripts/) | Test, backup, restore and check scripts |
| [demo/](demo/) | Example webhook receiver |

## Main features

| Area | Summary |
|---|---|
| **Products and plans** | One Kill Bill tenant per product. Plan types: flat, per user, add-on, usage |
| **API for products** | API keys with scopes, rate limits, idempotency keys, key rolling, test (sandbox) keys |
| **Webhooks** | HMAC-signed, retried with exponential backoff, SSRF-protected, manual retry |
| **Payments** | One adapter interface: sandbox wallet, Chapa, Stripe, bank transfer (telebirr and CBE Birr planned) |
| **Invoices** | Gap-free numbers, VAT, buyer TIN, credit notes, read-only ledger, PDF with QR code |
| **Grace period** | Per product: past due → limited → suspended → cancelled |
| **Operations** | Tasks, Jobs, API logs, Reports, Health checks and email alerts |
| **Security** | Hashed API keys, encrypted secrets, hash-chained audit log, roles, production safety checks |

## Quick start

You need Docker Desktop and Node.js 20 or newer.

```powershell
docker compose up -d killbill-db killbill kaui kaui-teams platform-db
cd gateway
npm install
$env:KB_URL = "http://127.0.0.1:8080"
npm run dev
```

| Open | Address |
|---|---|
| INSA admin (Kaui) | http://127.0.0.1:9090 |
| Product teams (Kaui) | http://127.0.0.1:9091 |
| Gateway and API guide | http://127.0.0.1:8000 · http://127.0.0.1:8000/docs/ |

Step-by-step instructions, test flows and production setup are in **[RUN.md](RUN.md)**.

## Tests

```powershell
cd gateway; npm test          # unit tests
node scripts/platform-test.mjs  # end-to-end (see RUN.md)
```

## Status

Working end to end in local development. Before real use, Tana still needs: telebirr and CBE Birr merchant integrations, ERCA e-invoice rules, a penetration test, and a production hosting decision. See "Still open" in [docs/REFERENCE.md](docs/REFERENCE.md#still-open).

## Configuration and secrets

Copy `.env.production.example` to `.env` and fill it in. **Never commit `.env`**: it is already listed in `.gitignore`. With `NODE_ENV=production`, the gateway refuses to start if a secret is missing or still set to a development default.
