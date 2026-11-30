-- Birtu Bill platform database (PostgreSQL). Kill Bill keeps subscriptions/invoices/payments; this holds what
-- surrounds them. Money is integer minor units (santim) + currency, never floats (SRS 6.4).
-- Idempotent: the gateway runs this file at startup.

CREATE TABLE IF NOT EXISTS projects (
  id text PRIMARY KEY,
  name text NOT NULL,
  currency char(3) NOT NULL DEFAULT 'ETB',
  vat_rate_bp int NOT NULL DEFAULT 1500,            -- basis points: 1500 = 15%
  prices_include_vat boolean NOT NULL DEFAULT true, -- see README: business decision still open
  seller_name text NOT NULL,
  seller_tin text NOT NULL,
  seller_address text
);

-- Gap-free legal invoice numbers per series (INV-2). The counter is bumped in the SAME transaction that inserts
-- the invoice, so a rollback returns the number and no gap can appear.
CREATE TABLE IF NOT EXISTS invoice_series (
  id text PRIMARY KEY,                 -- e.g. "insa-demo:tax:2026"
  project_id text NOT NULL REFERENCES projects(id),
  kind text NOT NULL,
  prefix text NOT NULL,
  year int NOT NULL,
  next_no bigint NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS legal_invoices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id text NOT NULL REFERENCES projects(id),
  series_id text NOT NULL REFERENCES invoice_series(id),
  seq bigint NOT NULL,
  number text UNIQUE NOT NULL,
  kind text NOT NULL CHECK (kind IN ('proforma','tax','credit_note')),
  kb_invoice_id uuid NOT NULL,
  kb_account_id uuid NOT NULL,
  buyer_name text NOT NULL,
  buyer_tin text,                      -- TODO field-level encryption (SEC-7)
  lines jsonb NOT NULL,
  net_minor bigint NOT NULL,
  vat_minor bigint NOT NULL,
  total_minor bigint NOT NULL,
  vat_rate_bp int NOT NULL,
  currency char(3) NOT NULL,
  seller_name text NOT NULL,
  seller_tin text NOT NULL,
  reason text,                         -- credit notes: why
  credit_for uuid REFERENCES legal_invoices(id),
  issued_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (series_id, seq)
);
-- One proforma and one tax invoice per Kill Bill invoice; one full credit note per tax invoice.
CREATE UNIQUE INDEX IF NOT EXISTS legal_invoices_one_per_kind ON legal_invoices (kb_invoice_id, kind) WHERE kind <> 'credit_note';
CREATE UNIQUE INDEX IF NOT EXISTS legal_invoices_one_credit ON legal_invoices (credit_for) WHERE kind = 'credit_note';

-- Double-entry ledger (append-only). Every txn_id must balance: sum(debit) = sum(credit).
CREATE TABLE IF NOT EXISTS ledger_entries (
  id bigserial PRIMARY KEY,
  txn_id uuid NOT NULL,
  project_id text NOT NULL REFERENCES projects(id),
  account text NOT NULL,               -- receivable | revenue | vat_payable
  debit_minor bigint NOT NULL DEFAULT 0 CHECK (debit_minor >= 0),
  credit_minor bigint NOT NULL DEFAULT 0 CHECK (credit_minor >= 0),
  currency char(3) NOT NULL,
  invoice_id uuid REFERENCES legal_invoices(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((debit_minor = 0) <> (credit_minor = 0))
);

CREATE TABLE IF NOT EXISTS audit_log (
  id bigserial PRIMARY KEY,
  actor text NOT NULL, action text NOT NULL, object text NOT NULL,
  detail jsonb, at timestamptz NOT NULL DEFAULT now()
);

-- Issued invoices, ledger rows and audit rows can never be changed or deleted (INV-2, SEC-9).
CREATE OR REPLACE FUNCTION forbid_mutation() RETURNS trigger AS $$
BEGIN RAISE EXCEPTION '% is append-only', TG_TABLE_NAME; END $$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS invoices_immutable ON legal_invoices;
CREATE TRIGGER invoices_immutable BEFORE UPDATE OR DELETE ON legal_invoices FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
DROP TRIGGER IF EXISTS ledger_append_only ON ledger_entries;
CREATE TRIGGER ledger_append_only BEFORE UPDATE OR DELETE ON ledger_entries FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
DROP TRIGGER IF EXISTS audit_append_only ON audit_log;
CREATE TRIGGER audit_append_only BEFORE UPDATE OR DELETE ON audit_log FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

-- ---------------------------------------------------------------------------------------------------------------
-- Delivery to integrators (SRS DLV / PRV)
-- ---------------------------------------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS integrators (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id text NOT NULL REFERENCES projects(id),
  name text NOT NULL,                              -- matches ApiKeyRecord.integrator
  delivery_mode text NOT NULL DEFAULT 'webhook' CHECK (delivery_mode IN ('webhook','batch')), -- webhook only since v2; 'batch' kept for old rows
  callback_url text,
  webhook_secret text NOT NULL,                    -- TODO move to a vault / field encryption (SEC-7)
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (project_id, name)
);

-- Which integrator created which customer. Events about a customer go only to that integrator.
CREATE TABLE IF NOT EXISTS customer_owners (
  kb_account_id uuid PRIMARY KEY,
  project_id text NOT NULL REFERENCES projects(id),
  integrator_id uuid NOT NULL REFERENCES integrators(id)
);

-- What we last told the integrator, so repeated Kill Bill notifications do not produce repeated events.
CREATE TABLE IF NOT EXISTS subscription_state (
  kb_subscription_id uuid PRIMARY KEY,
  plan_name text NOT NULL,
  price_minor bigint NOT NULL DEFAULT 0,
  activated boolean NOT NULL DEFAULT false
);
CREATE TABLE IF NOT EXISTS account_state (
  kb_account_id uuid PRIMARY KEY,
  stage text NOT NULL DEFAULT 'CLEAR'
);

-- Provisioning events, delivered by webhook. dedupe_key makes emitting idempotent.
CREATE TABLE IF NOT EXISTS events (
  seq bigserial PRIMARY KEY,
  id uuid UNIQUE NOT NULL DEFAULT gen_random_uuid(),
  project_id text NOT NULL REFERENCES projects(id),
  integrator_id uuid NOT NULL REFERENCES integrators(id),
  type text NOT NULL,
  payload jsonb NOT NULL,
  dedupe_key text NOT NULL,
  mode text NOT NULL,                              -- delivery mode at the time the event was created
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','acked','failed')),
  attempts int NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  last_status int,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  acked_at timestamptz,
  UNIQUE (integrator_id, dedupe_key)
);
CREATE INDEX IF NOT EXISTS events_due ON events (next_attempt_at) WHERE status = 'pending' AND mode = 'webhook';
CREATE INDEX IF NOT EXISTS events_by_integrator ON events (integrator_id, seq);

-- Every delivery attempt, kept for the admin delivery log (DLV-2).
CREATE TABLE IF NOT EXISTS delivery_attempts (
  id bigserial PRIMARY KEY,
  event_id uuid NOT NULL REFERENCES events(id),
  at timestamptz NOT NULL DEFAULT now(),
  ok boolean NOT NULL,
  http_status int,
  error text,
  duration_ms int NOT NULL
);

-- Staff alerts (NTF-3): raised when something needs a person, closed when it is resolved.
CREATE TABLE IF NOT EXISTS alerts (
  id bigserial PRIMARY KEY,
  project_id text NOT NULL REFERENCES projects(id),
  kind text NOT NULL,                  -- delivery_failed | ...
  ref text NOT NULL,                   -- what it is about, e.g. the event id
  message text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz,
  emailed boolean NOT NULL DEFAULT false
);
CREATE UNIQUE INDEX IF NOT EXISTS alerts_one_open ON alerts (kind, ref) WHERE resolved_at IS NULL;

-- ---------------------------------------------------------------------------------------------------------------
-- Plans per project (SRS PLN). This table is the source of truth; the Kill Bill catalog is generated from it.
-- ---------------------------------------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS plans (
  project_id text NOT NULL REFERENCES projects(id),
  plan_id text NOT NULL,                 -- e.g. "pro-monthly"; never changes once created
  product text NOT NULL,                 -- e.g. "Pro"
  billing_period text NOT NULL CHECK (billing_period IN ('MONTHLY','QUARTERLY','ANNUAL')),
  price_minor bigint NOT NULL CHECK (price_minor >= 0),
  trial_days int NOT NULL DEFAULT 0 CHECK (trial_days >= 0),
  description text,
  retired boolean NOT NULL DEFAULT false, -- hidden from new buyers, still served to existing ones (PLN-5)
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, plan_id)
);
