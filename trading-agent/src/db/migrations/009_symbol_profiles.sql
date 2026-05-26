-- 009_symbol_profiles.sql
--
-- Named symbol watchlists. Operators define profiles (e.g. "FX Majors",
-- "Metals Only") and activate one at a time from the dashboard. Activating
-- a profile writes its CSV symbol list into `app_config.SYMBOLS` (so the
-- worker picks it up on the next config-cache refresh) and flips the
-- `is_active` flag on the chosen row, clearing it on all others.
--
-- Only one profile is active at any time. The CHECK constraint is
-- enforced at the application layer (single-row UPDATE in a transaction)
-- because Postgres partial-unique on a boolean would also reject all-false
-- states which we need during initial seeding.

CREATE TABLE IF NOT EXISTS symbol_profiles (
  id          BIGSERIAL PRIMARY KEY,
  -- Human-readable label shown in the UI. Unique so operators can refer
  -- to a profile by name.
  name        TEXT        NOT NULL UNIQUE,
  -- Comma-separated symbol list. Same format as the SYMBOLS env var
  -- (e.g. "EUR/USD,GBP/USD,XAU/USD"). Validation lives in the API layer.
  symbols     TEXT        NOT NULL,
  -- True for the currently-active profile. At most one row is true at
  -- any moment; activating profile X sets all others to false in the
  -- same transaction.
  is_active   BOOLEAN     NOT NULL DEFAULT FALSE,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS symbol_profiles_active_idx
  ON symbol_profiles (is_active) WHERE is_active = TRUE;
