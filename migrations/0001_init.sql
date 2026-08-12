-- Baseline schema. The Worker also self-heals via ensureDatabase() at runtime,
-- but running this once with `wrangler d1 execute` is recommended.

CREATE TABLE IF NOT EXISTS bot_users (
  telegram_id INTEGER PRIMARY KEY,
  username TEXT,
  first_name TEXT,
  city TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  alerts_enabled INTEGER NOT NULL DEFAULT 1,
  blocked INTEGER NOT NULL DEFAULT 0,
  last_query TEXT,
  pending_action TEXT
);

CREATE TABLE IF NOT EXISTS user_cities (
  telegram_id INTEGER NOT NULL,
  city TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (telegram_id, city)
);

CREATE TABLE IF NOT EXISTS user_codes (
  telegram_id INTEGER NOT NULL,
  code TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (telegram_id, code)
);

CREATE TABLE IF NOT EXISTS sent_alerts (
  telegram_id INTEGER NOT NULL,
  fingerprint TEXT NOT NULL,
  sent_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (telegram_id, fingerprint)
);

CREATE TABLE IF NOT EXISTS broadcast_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  message TEXT NOT NULL,
  audience TEXT,
  total INTEGER,
  sent INTEGER,
  failed INTEGER,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_user_codes_code ON user_codes (code);
CREATE INDEX IF NOT EXISTS idx_sent_alerts_fp ON sent_alerts (fingerprint);
