-- SangID Backend — skema D1 awal + seed katalog
-- © SangKarya
-- Semua waktu: epoch milidetik UTC. Semua uang: rupiah integer.

CREATE TABLE users (
  id TEXT PRIMARY KEY,
  google_sub TEXT NOT NULL UNIQUE,
  email TEXT NOT NULL,
  name TEXT,
  picture TEXT,
  is_owner INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX idx_users_email ON users(email);

CREATE TABLE admin_users (
  user_id TEXT PRIMARY KEY REFERENCES users(id),
  role TEXT NOT NULL DEFAULT 'admin',
  created_at INTEGER NOT NULL
);

CREATE TABLE refresh_tokens (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  token_hash TEXT NOT NULL UNIQUE,
  family_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_refresh_user ON refresh_tokens(user_id);

CREATE TABLE plans (
  app TEXT NOT NULL,
  plan TEXT NOT NULL,
  lifetime_founder_price INTEGER,   -- NULL = Lifetime tidak dijual untuk paket ini
  lifetime_normal_price INTEGER,
  monthly_price INTEGER,
  PRIMARY KEY (app, plan)
);

CREATE TABLE promo (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  founder_starts_at INTEGER,
  founder_ends_at INTEGER,
  updated_at INTEGER NOT NULL
);

CREATE TABLE promo_slots (
  app TEXT PRIMARY KEY,
  slot_limit INTEGER NOT NULL,
  claimed INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE licenses (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  app TEXT NOT NULL,
  plan TEXT NOT NULL,
  billing TEXT NOT NULL,              -- monthly | yearly | lifetime
  status TEXT NOT NULL DEFAULT 'active', -- active | expired | revoked
  is_founder INTEGER NOT NULL DEFAULT 0,
  is_owner_demo INTEGER NOT NULL DEFAULT 0,
  paid_amount INTEGER NOT NULL DEFAULT 0,
  period_start INTEGER NOT NULL,
  period_end INTEGER,                 -- NULL = Lifetime
  early_access INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (user_id, app)
);
CREATE INDEX idx_licenses_user ON licenses(user_id);

CREATE TABLE devices (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  app TEXT NOT NULL,
  device_id TEXT NOT NULL,
  device_name TEXT,
  last_seen_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE (user_id, app, device_id)
);
CREATE INDEX idx_devices_user_app ON devices(user_id, app);

CREATE TABLE orders (
  id TEXT PRIMARY KEY,                -- dipakai sebagai order_id Midtrans
  user_id TEXT NOT NULL REFERENCES users(id),
  app TEXT NOT NULL,
  plan TEXT NOT NULL,
  billing TEXT NOT NULL,
  list_price INTEGER NOT NULL,
  credit INTEGER NOT NULL DEFAULT 0,
  amount INTEGER NOT NULL,
  is_founder INTEGER NOT NULL DEFAULT 0,
  founder_claimed INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'pending', -- pending | paid | failed | expired | refunded | chargeback
  snap_token TEXT,
  redirect_url TEXT,
  expires_at INTEGER NOT NULL,
  paid_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX idx_orders_user ON orders(user_id);
CREATE INDEX idx_orders_status ON orders(status);

CREATE TABLE webhook_events (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  order_id TEXT NOT NULL,
  transaction_id TEXT,
  transaction_status TEXT NOT NULL,
  status_code TEXT,
  gross_amount TEXT,
  payload_json TEXT NOT NULL,
  processed INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  UNIQUE (provider, order_id, transaction_id, transaction_status)
);
CREATE INDEX idx_webhook_order ON webhook_events(order_id);

CREATE TABLE license_events (
  id TEXT PRIMARY KEY,
  license_id TEXT,
  user_id TEXT,
  app TEXT,
  event TEXT NOT NULL,
  detail_json TEXT,
  actor TEXT NOT NULL DEFAULT 'system',
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_license_events_user ON license_events(user_id);

CREATE TABLE gencumasi_usage (
  user_id TEXT NOT NULL REFERENCES users(id),
  month TEXT NOT NULL,                -- YYYY-MM (UTC)
  used INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, month)
);

CREATE TABLE usage_reservations (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  month TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'reserved', -- reserved | committed | released
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX idx_usage_res_user ON usage_reservations(user_id, month);

-- Seed katalog (model tier 2026-12-29):
-- Catatan Ojol & VIZELAIZER: Standar Free (0) + Premium Lifetime saja.
-- VIZEL: 3 tier subscription + bundle "semua" Lifetime (semua tier sekaligus).
-- Gencumasi: subscription saja, tanpa Lifetime customer.
INSERT INTO plans (app, plan, lifetime_founder_price, lifetime_normal_price, monthly_price) VALUES
  ('catatan-ojol','standar', 0, 0, NULL),
  ('catatan-ojol','premium', 349000, 499000, NULL),
  ('vizelaizer','standar', 0, 0, NULL),
  ('vizelaizer','premium', 229000, 349000, NULL),
  ('vizel','standar', NULL, NULL, 39000),
  ('vizel','pro', NULL, NULL, 79000),
  ('vizel','premium', NULL, NULL, 129000),
  ('vizel','semua', 2499000, 3499000, NULL),
  ('gencumasi','standar', NULL, NULL, 49000),
  ('gencumasi','pro', NULL, NULL, 99000),
  ('gencumasi','premium', NULL, NULL, 199000);

INSERT INTO promo_slots (app, slot_limit, claimed) VALUES
  ('catatan-ojol', 100, 0),
  ('vizelaizer', 100, 0),
  ('vizel', 50, 0),
  ('gencumasi', 20, 0);

-- Promo Founder berakhir 5 Januari 2027 (keputusan Sang); isi tanggal mulai/
-- selesai lewat Admin API saat launch. Selama kosong, harga Founder tidak aktif.
-- Slot: Catatan Ojol/VIZELAIZER untuk Premium Lifetime, VIZEL untuk bundle
-- Lifetime, Gencumasi untuk subscription Founder (harga subscription tetap).
INSERT INTO promo (id, founder_starts_at, founder_ends_at, updated_at) VALUES (1, NULL, NULL, 0);
