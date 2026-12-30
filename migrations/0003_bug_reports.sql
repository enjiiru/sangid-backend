-- Laporkan Bug SangKarya: laporan bug publik + pengaturan admin.
-- © SangKarya
-- Email tujuan laporan bug HANYA ada di tabel settings (admin-only lewat API),
-- tidak pernah dikembalikan ke client publik / ditampilkan di aplikasi.

CREATE TABLE settings (
  key TEXT PRIMARY KEY,
  value TEXT,
  updated_at INTEGER NOT NULL DEFAULT 0,
  updated_by TEXT
);

-- Awal kosong: admin mengisi lewat PUT /admin/settings.
INSERT OR IGNORE INTO settings (key, value, updated_at, updated_by)
VALUES ('bug_report_email', '', 0, NULL);

CREATE TABLE bug_reports (
  id TEXT PRIMARY KEY,
  app TEXT NOT NULL,                    -- vizel|vizelaizer|catatan-ojol|gencumasi|vokalizer|granulizer|fixel|sangid-admin
  app_version TEXT,
  platform TEXT,
  error_message TEXT NOT NULL,
  error_stack TEXT,
  occurred_at INTEGER,                  -- epoch ms, dari client (boleh NULL)
  user_note TEXT,
  image_name TEXT,
  image_mime TEXT,                      -- image/png|image/jpeg|image/webp
  image_size INTEGER,                   -- ukuran file gambar (byte, hasil decode)
  dedupe_hash TEXT NOT NULL,            -- sha256(app + error_message + awal stack)
  ip_hash TEXT,                         -- sha256 bergaram IP pengirim (IP mentah tidak disimpan)
  status TEXT NOT NULL DEFAULT 'stored', -- stored | queued_email | emailed
  email_error TEXT,                     -- alasan gagal kirim terakhir (admin-only)
  read_at INTEGER,
  resolved_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX idx_bug_reports_created ON bug_reports(created_at DESC);
CREATE INDEX idx_bug_reports_app ON bug_reports(app, created_at DESC);
CREATE INDEX idx_bug_reports_dedupe ON bug_reports(dedupe_hash, created_at DESC);
CREATE INDEX idx_bug_reports_ip ON bug_reports(ip_hash, created_at DESC);
CREATE INDEX idx_bug_reports_status ON bug_reports(status, created_at DESC);

-- Gambar disimpan terpotong-potong: base64 gambar 2 MB (~2,8 juta karakter)
-- melebihi batas satu baris D1 (~2 MB), jadi dipecah per 500 ribu karakter.
CREATE TABLE bug_report_image_chunks (
  report_id TEXT NOT NULL REFERENCES bug_reports(id),
  idx INTEGER NOT NULL,
  data TEXT NOT NULL,
  PRIMARY KEY (report_id, idx)
);
