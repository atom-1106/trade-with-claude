-- 008_app_config.sql
--
-- Single source of truth for runtime configuration. Replaces the legacy
-- `.config-overlay.json` file. Every mutable knob exposed by the dashboard
-- (and consumed by `loadConfig()`) is stored here. Bootstrap-only secrets
-- needed BEFORE the DB pool can be opened (TIMESCALE_URL, REDIS_URL) stay
-- in `.env` by design; everything else lives here.
--
-- Resolution order at runtime is preserved:
--   db override  >  process.env  >  registry default
--
-- The dashboard writes via `applyUpdateAsync()` which UPSERTs `app_config`
-- and appends an `app_config_audit` row in the same transaction, then
-- publishes `config_changed` on Redis so live workers refresh their cache
-- without a restart.

CREATE TABLE IF NOT EXISTS app_config (
  -- Registry key (matches CONFIG_FIELDS[].key in src/dashboard/configRegistry.ts).
  key          TEXT PRIMARY KEY,
  -- Stringified value. Type coercion happens in the Zod schema (env.ts).
  value        TEXT        NOT NULL,
  -- When this row was last written.
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- Who/what wrote it. `dashboard` for UI edits, `bootstrap-import` for
  -- the one-shot file→DB migration, `system` for internal updates.
  updated_by   TEXT        NOT NULL DEFAULT 'system'
);

-- Append-only history. Never updated, never deleted. Lets the dashboard
-- show "who changed PROFILE from intraday_15min to scalp_1min and when".
CREATE TABLE IF NOT EXISTS app_config_audit (
  id           BIGSERIAL PRIMARY KEY,
  key          TEXT        NOT NULL,
  -- NULL when change_kind='create' or when the value didn't exist before.
  old_value    TEXT,
  -- NULL when change_kind='delete' (key was reverted to env/default).
  new_value    TEXT,
  actor        TEXT        NOT NULL,
  change_kind  TEXT        NOT NULL CHECK (change_kind IN ('create','update','delete')),
  ts           TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS app_config_audit_key_ts_idx
  ON app_config_audit (key, ts DESC);

CREATE INDEX IF NOT EXISTS app_config_audit_ts_idx
  ON app_config_audit (ts DESC);
