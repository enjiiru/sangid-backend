# SangID Backend

Backend produksi SangID: **login Google, lisensi, pembayaran Midtrans, dan
laporan bug** untuk aplikasi SangKarya (VIZEL, VIZELAIZER, Catatan Ojol,
Gencumasi, VOKALIZER, GRANULIZER, FIXEL, SangID Admin).
© SangKarya

SangID hanya untuk Admin. Customer login Google dari dalam aplikasi yang ia
pakai, memilih paket sesuai tier aplikasinya, membayar, dan pembayaran yang
terverifikasi otomatis mengaktifkan paketnya. Cloud sync data aplikasi
sementara tetap backup file; backend ini fokus akun + lisensi + pembayaran.

## Arsitektur

- **Cloudflare Workers** (TypeScript, tanpa framework berat) — API di `src/index.ts`,
  logika inti murni di `src/lib.ts` (harga, token, signature; bisa dites di Node).
- **Cloudflare D1** (SQLite) — skema + seed katalog di `migrations/0001_init.sql`:
  users, admin, refresh token, katalog paket, promo/slot Founder, lisensi,
  perangkat, order, event webhook, audit, kuota Gencumasi, laporan bug +
  settings (`migrations/0003_bug_reports.sql`).
- **Login Google**: aplikasi mengirim ID token Google; server memverifikasi
  tanda tangan RS256 lewat JWKS Google + `iss`/`aud`/`exp`. Email/paket dari
  client tidak pernah dipercaya. Sesi backend berupa JWT HS256 (1 jam) +
  refresh token berotasi 30 hari (tersimpan sebagai hash; token lama yang
  dipakai lagi mencabut satu keluarga sesi).
- **Token entitlement lisensi**: JWT **Ed25519 (EdDSA)**. Kunci privat hanya di
  server; aplikasi memverifikasi **offline sampai 14 hari** memakai kunci
  publik dari `GET /.well-known/entitlement-keys`, jadi tidak ada secret yang
  tertanam di APK/web. Isinya: user, app, paket, fitur, status, Founder,
  Early Access, perangkat, masa lisensi, dan kebijakan `data_access:
  "read-export"` (lisensi habis, data lama tetap bisa dilihat/diekspor).
- **Pembayaran Midtrans Snap** (QRIS/e-wallet/VA): harga dihitung **di server**
  dari katalog + promo Founder + upgrade bayar selisih + kredit sisa
  subscription. Webhook diverifikasi `signature_key`
  SHA512(order_id+status_code+gross_amount+serverKey), nominal dicocokkan,
  dan idempoten — webhook dobel tidak memperpanjang dua kali dan slot Founder
  hanya berkurang sekali. Gagal/kedaluwarsa tidak mengubah lisensi.
  Refund/chargeback penuh mencabut lisensi; parsial ditandai untuk admin.
- **Kuota Gencumasi** 10/30/100 proyek/bulan: `reserve` atomik sebelum
  generate, `commit` setelah berhasil, `release` bila gagal.
- **Batas perangkat**: Catatan Ojol & VIZELAIZER hanya 1 device untuk semua tier (termasuk Premium) dan batas ini tidak ditampilkan ke user (tidak ada `device_limit` di katalog/lisensi kedua aplikasi itu). Standar 1, Pro 2, Premium 3, khusus VIZEL Premium 5 dan bundle VIZEL 5; Gencumasi Premium 3.
- **Laporkan Bug**: `POST /bug-reports` publik tanpa login untuk kedelapan
  aplikasi (kontrak di [docs/API.md](docs/API.md)): validasi app/teks/gambar
  (PNG/JPEG/WebP maks 2 MB, disimpan terpotong-potong di D1), honeypot,
  dedupe 10 menit, rate limit per IP (hash bergaram). Email tujuan diatur
  admin di `PUT /admin/settings` (awal kosong, hanya admin yang melihat,
  tidak pernah dikembalikan ke client publik). Email sungguhan hanya
  dikirim bila email tujuan DAN layanan kirim terkonfigurasi
  (`RESEND_API_KEY` secret + `BUG_REPORT_FROM_EMAIL`); bila belum, status
  jujur `stored`/`queued_email` dan laporan dibaca dari Admin
  (`GET /admin/bug-reports`, tandai dibaca/selesai).
- Akun pemilik (`OWNER_EMAILS`) otomatis **Premium Demo/Pemilik** semua
  aplikasi, tidak dihitung penjualan/slot/pendapatan.
- Keamanan: CORS allowlist dari env, rate limit sederhana, validasi input,
  error tidak membocorkan secret, waktu server UTC, secret hanya lewat
  `wrangler secret` / `.dev.vars` lokal.

Kontrak API lengkap ada di [docs/API.md](docs/API.md).

## Model jualan (sudah ter-seed, keputusan Sang 2026-12-29)

- **Catatan Ojol & VIZELAIZER: 2 tier** — Standar (Free, harga 0, tanpa
  checkout) + Premium **Lifetime** sekali bayar. Tidak ada Pro/subscription.
  Premium diskon/promo → normal: Catatan Ojol diskon 30rb→normal 75rb
  (keputusan Sang 2026-12-30); VIZELAIZER 50rb→100rb.
- **VIZEL: 3 tier subscription** 39rb/79rb/129rb per bulan (tahunan bayar
  10 bulan) + bundle **Semua Tier Lifetime** (`plan: "semua"`) 2.499jt→3.499jt,
  sedikit di atas Premium Lifetime lama, dengan lifetime update + Early
  Access 7–14 hari. Lifetime per tier tidak dijual.
- **Gencumasi: subscription saja** 49rb/99rb/199rb per bulan, kuota
  10/30/100 proyek/bulan, **tanpa Lifetime customer** (owner tetap Premium
  Demo/Pemilik).
- Promo Founder berakhir **5 Januari 2027** atau slot habis (slot harga
  diskon Catatan Ojol 100,
  VIZELAIZER 100, VIZEL 50, Gencumasi 20), badge Founder, upgrade bayar
  selisih, kredit sisa subscription saat pindah ke bundle Lifetime. Slot
  Gencumasi berlaku untuk subscription Founder (harga subscription tetap).
  Tanggal promo diatur lewat Admin API saat launch (`PUT /admin/promo`);
  selama belum diatur, harga Founder mati.

## Tes lokal

```bash
npm test
```

Menjalankan Worker asli di Node dengan SQLite lokal (adapter D1), JWKS Google
dan Snap Midtrans di-mock: token Google palsu ditolak, harga dari server,
webhook signature salah/nominal tidak cocok ditolak, webhook sukses
mengaktifkan lisensi, webhook dobel idempoten, slot Founder sekali, batas
perangkat, kuota Gencumasi, entitlement valid/kedaluwarsa, refund mencabut,
laporan bug (sukses/validasi/gambar kebesaran/dedupe/rate limit, email
tujuan tidak bocor di response publik, settings admin, kirim email mock).

Cek juga dengan Wrangler + D1 lokal sungguhan:

```bash
npm install
cp .dev.vars.example .dev.vars   # isi nilai dev sendiri
npm run gen:entitlement-key      # tempel hasilnya ke .dev.vars
npm run db:migrate:local
npm run dev                      # http://127.0.0.1:8787/health
```

## Yang harus Sang siapkan (atas nama Sang)

1. **Akun Cloudflare** (gratis) di dash.cloudflare.com.
2. **Akun Midtrans** di midtrans.com — mulai dari sandbox, lalu aktivasi
   production (verifikasi identitas/usaha). Ambil **Server Key** sandbox &
   production dari dashboard (Settings → Access Keys).
3. **Google OAuth client** di console.cloud.google.com → APIs & Services →
   Credentials: buat OAuth client ID tipe **Web** (dan Android bila perlu,
   dengan package + SHA-1 keystore tiap APK). Client ID inilah yang diisi ke
   `GOOGLE_CLIENT_IDS` dan dipakai aplikasi saat login Google.
4. **Domain** (opsional tapi disarankan, mis. `api.sangid.id`) untuk alamat
   API + webhook yang stabil.

Kunci/secret dimasukkan lewat form aman / `wrangler secret put`, **bukan lewat
chat**, dan tidak pernah di-commit.

## Deploy

```bash
npm install
npx wrangler login
npx wrangler d1 create sangid
# salin database_id hasilnya ke wrangler.toml, sekalian isi [vars]:
# GOOGLE_CLIENT_IDS, CORS_ORIGINS, ADMIN_EMAILS, OWNER_EMAILS
npm run gen:entitlement-key
npx wrangler secret put SESSION_SECRET            # acak panjang
npx wrangler secret put ENTITLEMENT_PRIVATE_KEY   # dari gen di atas
npx wrangler secret put ENTITLEMENT_PUBLIC_KEY
npx wrangler secret put MIDTRANS_SERVER_KEY       # sandbox dulu
# Opsional, untuk email laporan bug (tanpa ini laporan tetap tersimpan):
npx wrangler secret put RESEND_API_KEY            # API key Resend
# lalu isi BUG_REPORT_FROM_EMAIL di [vars] wrangler.toml (domain terverifikasi
# di Resend), dan email tujuan laporan di SangID Admin > Pengaturan.
npm run db:migrate:remote
npm run deploy
```

Lalu di dashboard Midtrans (Settings → Configuration) isi **Payment
Notification URL**: `https://<alamat-worker>/webhooks/midtrans`.

### Tes sandbox QRIS

1. Pastikan `MIDTRANS_IS_PRODUCTION = "false"` dan server key sandbox.
2. Login Google dari aplikasi/postman, `POST /orders`, buka `redirect_url`
   Snap, bayar QRIS memakai simulator Midtrans.
3. Cek `GET /orders/:id` berubah `paid` dan `GET /me/licenses` aktif.
4. Kirim ulang notifikasi dari dashboard Midtrans — lisensi tidak boleh
   bertambah dua kali.

### Go-live checklist

- [ ] Server key production + `MIDTRANS_IS_PRODUCTION = "true"`, deploy ulang.
- [ ] Notification URL production terpasang dan teruji satu transaksi kecil.
- [ ] Promo Founder diatur tanggalnya lewat `PUT /admin/promo` (berakhir 5 Januari 2027).
- [ ] `CORS_ORIGINS` hanya domain aplikasi sendiri.
- [ ] Email laporan bug diisi di Admin + `RESEND_API_KEY`/`BUG_REPORT_FROM_EMAIL`
      terkonfigurasi, teruji satu laporan masuk email (tanpa ini status
      laporan `stored`/`queued_email`, dibaca dari Admin).
- [ ] Backup D1 berkala (`wrangler d1 export sangid --remote`).
- [ ] Kunci entitlement privat dibackup aman di luar repo (kehilangan kunci =
      semua token offline lama tidak bisa diterbitkan ulang dengan kunci sama).
- [ ] Pertimbangkan Workers Paid (US$5/bln) + rate limiting Cloudflare saat
      customer ramai.

## Perkiraan biaya

- Cloudflare Workers: gratis untuk mulai (100 ribu request/hari), Paid
  **US$5/bulan** dengan kuota sangat longgar; D1 termasuk di dalamnya.
- Midtrans: tanpa biaya bulanan; QRIS **0,7%**, VA **Rp4.000**/transaksi,
  e-wallet 1,5–2% (tarif terpublikasi; produk digital bisa berbeda,
  konfirmasi saat pendaftaran merchant).
- Domain: perkiraan Rp150–250 ribu/tahun.

## Integrasi ke 4 aplikasi

1. **Login Google** di Android/web → dapat ID token → `POST /auth/google` →
   simpan `access_token` + `refresh_token` di penyimpanan aman aplikasi.
2. `GET /me/licenses` → simpan `entitlement_token`; verifikasi offline
   memakai kunci publik Ed25519 (pin kunci publiknya di aplikasi) untuk
   membuka fitur sesuai `features`. Token berlaku 14 hari; refresh saat online.
3. Saat pertama dipakai di perangkat: `POST /licenses/activate-device`
   dengan ID perangkat stabil.
4. **Checkout**: `POST /orders` → buka `redirect_url` Snap (WebView/browser)
   → setelah kembali, polling `GET /orders/:id` sampai `paid`, lalu refresh
   lisensi. Jangan pernah menentukan nominal dari aplikasi.
5. **Gencumasi**: `POST /usage/gencumasi/reserve` sebelum generate,
   `commit`/`release` sesudahnya.
6. Lisensi habis: tampilkan data lama read-only + ekspor, tawarkan perpanjang.
