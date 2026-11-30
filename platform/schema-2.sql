-- Birtu Bill platform database, part 2 (applied after schema.sql at every gateway start; idempotent).
-- Staff and roles, audit chain, approvals, payments, customer portal, notifications, automation, grace policies,
-- integrator API log.
CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- ---- staff (ADM-1, SEC-1): password (scrypt) + mandatory TOTP, roles, lockout ----
CREATE TABLE IF NOT EXISTS staff_users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  username text UNIQUE NOT NULL,
  display_name text NOT NULL,
  role text NOT NULL CHECK (role IN ('super_admin','finance','support','auditor')),
  password_hash text NOT NULL,
  totp_secret text,                    -- encrypted; null until 2FA is enrolled
  totp_enrolled boolean NOT NULL DEFAULT false,
  failed_logins int NOT NULL DEFAULT 0,
  locked_until timestamptz,
  disabled boolean NOT NULL DEFAULT false,
  last_totp_step bigint NOT NULL DEFAULT 0,  -- each TOTP code works once
  created_at timestamptz NOT NULL DEFAULT now()
);

-- ---- tamper-evident audit chain (SEC-9, ADM-6): each row's hash covers the previous row's hash ----
ALTER TABLE audit_log ADD COLUMN IF NOT EXISTS project_id text;
ALTER TABLE audit_log ADD COLUMN IF NOT EXISTS prev_hash text;
ALTER TABLE audit_log ADD COLUMN IF NOT EXISTS hash text;
CREATE INDEX IF NOT EXISTS audit_by_actor ON audit_log (actor, at);
CREATE INDEX IF NOT EXISTS audit_by_object ON audit_log (object, at);
CREATE TABLE IF NOT EXISTS audit_head (id int PRIMARY KEY CHECK (id = 1), hash text NOT NULL);
INSERT INTO audit_head (id, hash) VALUES (1, 'genesis') ON CONFLICT DO NOTHING;

-- What the hash covers. Timestamps are taken as integer microseconds so the text is the same in every session.
CREATE OR REPLACE FUNCTION audit_payload(a audit_log) RETURNS text AS $$
  SELECT a.actor || '|' || a.action || '|' || a.object || '|' || coalesce(a.project_id, '') || '|' ||
         coalesce(a.detail::text, '') || '|' || (extract(epoch FROM a.at) * 1000000)::bigint::text
$$ LANGUAGE sql STABLE;

CREATE OR REPLACE FUNCTION audit_chain() RETURNS trigger AS $$
DECLARE prev text;
BEGIN
  SELECT hash INTO prev FROM audit_head WHERE id = 1 FOR UPDATE;  -- serialises writers, so the chain never forks
  NEW.at := date_trunc('microseconds', clock_timestamp());
  NEW.prev_hash := prev;
  NEW.hash := encode(digest(prev || '|' || audit_payload(NEW), 'sha256'), 'hex');
  UPDATE audit_head SET hash = NEW.hash WHERE id = 1;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS audit_chain_insert ON audit_log;
CREATE TRIGGER audit_chain_insert BEFORE INSERT ON audit_log FOR EACH ROW EXECUTE FUNCTION audit_chain();

-- ---- two-person approval (ADM-3) ----
CREATE TABLE IF NOT EXISTS approvals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id text NOT NULL,
  action text NOT NULL,                 -- refund | price_change | key_issue | bank_transfer
  summary text NOT NULL,
  payload jsonb NOT NULL,
  reason text NOT NULL,
  requested_by text NOT NULL,
  requested_at timestamptz NOT NULL DEFAULT now(),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','failed')),
  decided_by text,
  decided_at timestamptz,
  decision_note text,
  result jsonb,
  secret_once text                      -- encrypted output shown once to the requester (a new API key)
);
CREATE INDEX IF NOT EXISTS approvals_pending ON approvals (project_id, status);

-- ---- integrators: contact details (INT-1), request signing (INT-6) ----
ALTER TABLE integrators ADD COLUMN IF NOT EXISTS contact_name text;
ALTER TABLE integrators ADD COLUMN IF NOT EXISTS contact_email text;
ALTER TABLE integrators ADD COLUMN IF NOT EXISTS require_signature boolean NOT NULL DEFAULT false;

-- ---- every integrator API call (INT-5) and idempotent writes ----
CREATE TABLE IF NOT EXISTS api_calls (
  id bigserial PRIMARY KEY,
  key_id text NOT NULL,
  project_id text NOT NULL,
  method text NOT NULL,
  route text NOT NULL,
  status int NOT NULL,
  duration_ms int NOT NULL,
  at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS api_calls_by_key ON api_calls (key_id, at);
CREATE TABLE IF NOT EXISTS idempotency_keys (
  key_id text NOT NULL,
  idem_key text NOT NULL,
  request_hash text NOT NULL,
  status int,
  response jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (key_id, idem_key)
);

-- ---- payments: checkouts through any channel (PAY-1..6) ----
CREATE TABLE IF NOT EXISTS checkouts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  token text UNIQUE NOT NULL,           -- the pay link
  project_id text NOT NULL REFERENCES projects(id),
  kb_account_id uuid NOT NULL,
  kb_invoice_id uuid NOT NULL,
  amount_minor bigint NOT NULL CHECK (amount_minor > 0),
  currency char(3) NOT NULL,
  channel text,
  provider_ref text,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','pending','paid','failed','expired','cancelled')),
  kb_payment_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  started_at timestamptz,
  expires_at timestamptz NOT NULL,
  paid_at timestamptz,
  last_error text
);
CREATE UNIQUE INDEX IF NOT EXISTS checkouts_provider_ref ON checkouts (channel, provider_ref) WHERE provider_ref IS NOT NULL;
CREATE INDEX IF NOT EXISTS checkouts_by_invoice ON checkouts (kb_invoice_id);

-- Every notification a provider sent, as received: late and duplicate handling (PAY-6) is visible here.
CREATE TABLE IF NOT EXISTS provider_notifications (
  id bigserial PRIMARY KEY,
  channel text NOT NULL,
  provider_ref text,
  signature_ok boolean NOT NULL,
  outcome text NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now()
);

-- Manual bank transfer (PAY-3): proof uploaded by the customer, then two staff members approve.
CREATE TABLE IF NOT EXISTS bank_transfers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id text NOT NULL REFERENCES projects(id),
  checkout_id uuid NOT NULL REFERENCES checkouts(id),
  bank_reference text NOT NULL,
  payer_name text NOT NULL,
  proof_name text NOT NULL,
  proof_type text NOT NULL,
  proof bytea NOT NULL,
  status text NOT NULL DEFAULT 'submitted' CHECK (status IN ('submitted','in_approval','approved','rejected')),
  submitted_at timestamptz NOT NULL DEFAULT now()
);

-- Reconciliation (PAY-8): a provider or bank statement matched against confirmed payments.
CREATE TABLE IF NOT EXISTS reconciliation_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id text NOT NULL REFERENCES projects(id),
  source text NOT NULL,
  run_by text NOT NULL,
  run_at timestamptz NOT NULL DEFAULT now(),
  matched int NOT NULL,
  mismatched int NOT NULL,
  missing_in_statement int NOT NULL,
  unknown_in_statement int NOT NULL,
  items jsonb NOT NULL
);

-- ---- customer portal (CUS) ----
CREATE TABLE IF NOT EXISTS customer_otps (
  id bigserial PRIMARY KEY,
  project_id text NOT NULL,
  identity text NOT NULL,               -- lower-case email
  code_hash text NOT NULL,
  attempts int NOT NULL DEFAULT 0,
  expires_at timestamptz NOT NULL,
  used boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS customer_otps_lookup ON customer_otps (project_id, identity, created_at);
CREATE TABLE IF NOT EXISTS customer_profiles (
  kb_account_id uuid PRIMARY KEY,
  project_id text NOT NULL,
  phone text,
  language text NOT NULL DEFAULT 'en' CHECK (language IN ('en','am')),
  company text,
  address text,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS cancellations (
  id bigserial PRIMARY KEY,
  project_id text NOT NULL,
  kb_subscription_id uuid NOT NULL,
  kb_account_id uuid NOT NULL,
  policy text NOT NULL,
  reason text NOT NULL,
  by_whom text NOT NULL,
  at timestamptz NOT NULL DEFAULT now()
);

-- ---- grace policy per project (SUB-2/3) and staff extensions (SUB-4) ----
CREATE TABLE IF NOT EXISTS grace_policies (
  project_id text PRIMARY KEY REFERENCES projects(id),
  policy jsonb NOT NULL,
  updated_by text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS grace_extensions (
  id bigserial PRIMARY KEY,
  project_id text NOT NULL,
  kb_account_id uuid NOT NULL,
  until timestamptz NOT NULL,
  reason text NOT NULL,
  by_whom text NOT NULL,
  ended boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- ---- notifications (NTF) ----
CREATE TABLE IF NOT EXISTS notification_templates (
  project_id text NOT NULL,
  event text NOT NULL,
  language text NOT NULL CHECK (language IN ('en','am')),
  channel text NOT NULL CHECK (channel IN ('email','sms')),
  subject text,
  body text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, event, language, channel)
);
CREATE TABLE IF NOT EXISTS notifications (
  id bigserial PRIMARY KEY,
  project_id text NOT NULL,
  kb_account_id uuid,
  event text NOT NULL,
  channel text NOT NULL,
  recipient text NOT NULL,
  status text NOT NULL,                 -- sent | failed | skipped
  error text,
  dedupe_key text UNIQUE,
  at timestamptz NOT NULL DEFAULT now()
);

-- ---- automation (AUT) ----
CREATE TABLE IF NOT EXISTS automation_rules (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id text NOT NULL REFERENCES projects(id),
  name text NOT NULL,
  enabled boolean NOT NULL DEFAULT true,
  trigger_event text NOT NULL,
  conditions jsonb NOT NULL DEFAULT '[]',
  steps jsonb NOT NULL,
  stop_on jsonb NOT NULL DEFAULT '[]',  -- events that cancel this rule's waiting steps for the same customer
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
-- Scheduled work: waiting rule steps, grace-ending reminders, end of grace extensions.
CREATE TABLE IF NOT EXISTS jobs (
  id bigserial PRIMARY KEY,
  project_id text NOT NULL,
  kind text NOT NULL,
  kb_account_id uuid,
  rule_id uuid,
  payload jsonb NOT NULL,
  run_at timestamptz NOT NULL,
  status text NOT NULL DEFAULT 'waiting' CHECK (status IN ('waiting','running','done','cancelled','failed')),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS jobs_due ON jobs (run_at) WHERE status = 'waiting';
CREATE TABLE IF NOT EXISTS automation_runs (
  id bigserial PRIMARY KEY,
  project_id text NOT NULL,
  rule_id uuid,
  rule_name text NOT NULL,
  kb_account_id uuid,
  trigger text NOT NULL,
  input jsonb NOT NULL,
  result jsonb NOT NULL,
  ok boolean NOT NULL,
  dry_run boolean NOT NULL DEFAULT false,
  duration_ms int NOT NULL,
  at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS customer_tags (
  kb_account_id uuid NOT NULL,
  tag text NOT NULL,
  added_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (kb_account_id, tag)
);
CREATE TABLE IF NOT EXISTS staff_tasks (
  id bigserial PRIMARY KEY,
  project_id text NOT NULL,
  kb_account_id uuid,
  text text NOT NULL,
  source text NOT NULL,
  done boolean NOT NULL DEFAULT false,
  done_by text,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Built-in sandbox payment provider (development and demos only): plays the part of Telebirr / CBE Birr, with a
-- hosted page, a signed late notification and a status query, so the whole flow can be tested without a merchant.
CREATE TABLE IF NOT EXISTS sandbox_provider (
  ref text PRIMARY KEY,
  amount_minor bigint NOT NULL,
  currency char(3) NOT NULL,
  status text NOT NULL DEFAULT 'pending',
  notify_url text NOT NULL,
  return_url text NOT NULL,
  description text,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Delivery is by webhook only. Old batch integrators become webhook integrators (they register a URL to receive);
-- events that were waiting to be pulled are set aside as failed so they are not pushed by surprise: replay them
-- from the Deliveries tab once the integrator has a URL.
ALTER TABLE integrators ALTER COLUMN delivery_mode SET DEFAULT 'webhook';
UPDATE events SET status = 'failed', mode = 'webhook', last_error = 'batch delivery was removed: replay after the integrator registers a webhook'
  WHERE mode = 'batch' AND status = 'pending';
UPDATE events SET mode = 'webhook' WHERE mode = 'batch';
UPDATE integrators SET delivery_mode = 'webhook' WHERE delivery_mode <> 'webhook';
UPDATE alerts SET resolved_at = now() WHERE kind = 'batch_unacknowledged' AND resolved_at IS NULL;

-- Test or real customer: true = created with a sandbox key (test wallet only), false = live key (never the test
-- wallet), null = signed up in the customer portal (test wallet only while DISABLE_SANDBOX_PAYMENTS is not true).
ALTER TABLE customer_owners ADD COLUMN IF NOT EXISTS sandbox boolean;

-- Plan types (flat price, per user, add-on, pay per use) and a feature list per plan.
ALTER TABLE plans ADD COLUMN IF NOT EXISTS kind text NOT NULL DEFAULT 'flat';
ALTER TABLE plans ADD COLUMN IF NOT EXISTS min_quantity int NOT NULL DEFAULT 1;
ALTER TABLE plans ADD COLUMN IF NOT EXISTS unit text;               -- "users" for per-user plans, "scans" etc. for pay per use
ALTER TABLE plans ADD COLUMN IF NOT EXISTS unit_price_minor bigint; -- pay per use: price of one unit
ALTER TABLE plans ADD COLUMN IF NOT EXISTS features jsonb NOT NULL DEFAULT '{}';
DO $$ BEGIN
  ALTER TABLE plans ADD CONSTRAINT plans_kind_check CHECK (kind IN ('flat','per_user','addon','usage'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
-- Which plan and how many (users, add-ons) each subscription has. Kill Bill renames a plan whose price was
-- set per subscription (pro-monthly -> pro-monthly-7), so this is where the real plan id is kept.
CREATE TABLE IF NOT EXISTS subscription_items (
  kb_subscription_id uuid PRIMARY KEY,
  project_id text NOT NULL,
  plan_id text NOT NULL,
  quantity int NOT NULL DEFAULT 1,
  addon_of uuid,
  updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE subscription_state ADD COLUMN IF NOT EXISTS quantity int NOT NULL DEFAULT 1;

-- Developer accounts (product teams such as Debo, Erga, Serqni). A developer signs up in the developer portal,
-- asks for an API key for a product, and an INSA admin approves or rejects the request. The approved key is kept
-- encrypted only until the developer has seen it once, then it is wiped (only its hash stays in keys.json).
CREATE TABLE IF NOT EXISTS developers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email text NOT NULL UNIQUE,
  name text NOT NULL,
  organization text NOT NULL,
  password_hash text NOT NULL,
  failed_logins int NOT NULL DEFAULT 0,
  locked_until timestamptz,
  disabled boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS developer_sessions (
  token_hash text PRIMARY KEY,
  developer_id uuid NOT NULL REFERENCES developers(id),
  idle_until timestamptz NOT NULL,
  hard_until timestamptz NOT NULL
);
CREATE TABLE IF NOT EXISTS key_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  developer_id uuid NOT NULL REFERENCES developers(id),
  project_id text,                 -- existing product, or null when the developer asks for a new product
  product_name text NOT NULL,      -- what the developer typed / picked
  env text NOT NULL CHECK (env IN ('sandbox','live')),
  purpose text NOT NULL,
  webhook_url text,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
  decided_by text,
  decided_at timestamptz,
  note text,
  key_id text,
  key_prefix text,
  key_secret_enc text,             -- encrypted full key, wiped after the developer sees it once
  revealed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS key_requests_status ON key_requests (status, created_at);

-- An app is a product team's system under one product; its test key is self-service, live needs INSA.
ALTER TABLE key_requests ADD COLUMN IF NOT EXISTS app_name text;

-- A team may ask for a NEW product with its key: {name, sellerName, sellerTin}. INSA creates it on approval.
ALTER TABLE key_requests ADD COLUMN IF NOT EXISTS new_product jsonb;

-- Operations pages (2026-11-24): the to-do list is kept per site (INSA staff or the product team), and the API log
-- keeps the error message of a failed call.
ALTER TABLE staff_tasks ADD COLUMN IF NOT EXISTS audience text NOT NULL DEFAULT 'insa';
ALTER TABLE api_calls ADD COLUMN IF NOT EXISTS error text;
CREATE INDEX IF NOT EXISTS api_calls_project_id ON api_calls (project_id, id DESC);

-- Roll key (2026-11-24): a team makes a new key for its approved app itself. The old key keeps working for the
-- overlap the team chose, then stops. Old key ids stay here so the API log still shows their calls.
ALTER TABLE key_requests ADD COLUMN IF NOT EXISTS old_key_ids text[] NOT NULL DEFAULT '{}';
ALTER TABLE key_requests ADD COLUMN IF NOT EXISTS old_key_prefix text;
ALTER TABLE key_requests ADD COLUMN IF NOT EXISTS old_key_until timestamptz;
ALTER TABLE key_requests ADD COLUMN IF NOT EXISTS rolled_at timestamptz;

-- Sandbox (2026-11-24): each app also has a TEST key for the product's test copy (projects testOf). Given at once when
-- the app is created (no INSA approval); fake money only. Shown once, can be rolled like the live key.
ALTER TABLE key_requests ADD COLUMN IF NOT EXISTS test_project_id text;
ALTER TABLE key_requests ADD COLUMN IF NOT EXISTS test_key_id text;
ALTER TABLE key_requests ADD COLUMN IF NOT EXISTS test_key_prefix text;
ALTER TABLE key_requests ADD COLUMN IF NOT EXISTS test_key_secret_enc text;
ALTER TABLE key_requests ADD COLUMN IF NOT EXISTS test_revealed_at timestamptz;
ALTER TABLE key_requests ADD COLUMN IF NOT EXISTS test_old_key_ids text[] NOT NULL DEFAULT '{}';
ALTER TABLE key_requests ADD COLUMN IF NOT EXISTS test_old_key_prefix text;
ALTER TABLE key_requests ADD COLUMN IF NOT EXISTS test_old_key_until timestamptz;

-- Team notifications (2026-11-25), like Stripe or GitHub: each product team keeps a list of contacts who get its
-- emails. The sign-in email is always on it (is_account); added addresses must click a confirmation link first.
-- Each contact chooses what it gets: webhook trouble in the team's live apps, and Birtu Bill outages.
CREATE TABLE IF NOT EXISTS team_contacts (
  id bigserial PRIMARY KEY,
  developer_id uuid NOT NULL REFERENCES developers(id),
  email text NOT NULL,
  label text,
  is_account boolean NOT NULL DEFAULT false,
  webhooks boolean NOT NULL DEFAULT true,
  incidents boolean NOT NULL DEFAULT true,
  verified_at timestamptz,
  verify_sent_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (developer_id, email)
);
-- Every email sent to a team (shown on My apps > Notifications).
CREATE TABLE IF NOT EXISTS team_notifications (
  id bigserial PRIMARY KEY,
  developer_id uuid NOT NULL REFERENCES developers(id),
  contact_email text NOT NULL,
  kind text NOT NULL,
  subject text NOT NULL,
  sent boolean NOT NULL,
  error text,
  at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS team_notifications_dev ON team_notifications (developer_id, id DESC);

-- Team pages (2026-11-26): a product team's to-do list is its own (several teams can work on one product).
ALTER TABLE staff_tasks ADD COLUMN IF NOT EXISTS team_id uuid;
CREATE INDEX IF NOT EXISTS staff_tasks_team ON staff_tasks (project_id, audience, team_id);

-- Webhook tries (2026-11-26): a try made by a person (Retry on the Jobs page) is marked, with who did it.
ALTER TABLE delivery_attempts ADD COLUMN IF NOT EXISTS manual boolean NOT NULL DEFAULT false;
ALTER TABLE delivery_attempts ADD COLUMN IF NOT EXISTS by_who text;
CREATE INDEX IF NOT EXISTS delivery_attempts_event ON delivery_attempts (event_id, id DESC);

-- MCP keys (2026-11-27): keys a product team makes for an AI assistant (My apps > AI assistants), separate from the
-- app's server key so they can be revoked on their own. Same integrator as the app (same customers and webhooks).
CREATE TABLE IF NOT EXISTS mcp_keys (
  id bigserial PRIMARY KEY,
  key_request_id uuid NOT NULL,
  developer_id uuid NOT NULL,
  env text NOT NULL CHECK (env IN ('test', 'live')),
  access text NOT NULL CHECK (access IN ('read', 'full')),
  name text NOT NULL,
  key_id text NOT NULL,
  prefix text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz
);
CREATE INDEX IF NOT EXISTS mcp_keys_dev ON mcp_keys (developer_id, created_at DESC);

-- MCP keys are their own kind of key (2026-11-27): tana_mcp_<prefix>.<secret>, only for the MCP server (/mcp), never for
-- the REST API. Only the hash is kept. key_id stays the internal API key that gives the assistant its app and scopes.
ALTER TABLE mcp_keys ADD COLUMN IF NOT EXISTS mcp_prefix text;
ALTER TABLE mcp_keys ADD COLUMN IF NOT EXISTS mcp_hash text;
CREATE UNIQUE INDEX IF NOT EXISTS mcp_keys_prefix ON mcp_keys (mcp_prefix) WHERE mcp_prefix IS NOT NULL;
