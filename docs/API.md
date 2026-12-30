# Kontrak API SangID Backend

Base URL: alamat Worker (mis. `https://api.sangid.id`).
Semua body JSON. Error berbentuk `{ "error": { "code": "...", "message": "..." } }`.
© SangKarya

App lisensi: `vizel` | `vizelaizer` | `catatan-ojol` | `gencumasi`.
App laporan bug: kedelapan aplikasi SangKarya (lihat `POST /bug-reports`).
Paket: `standar` | `pro` | `premium`. Billing: `monthly` | `yearly` | `lifetime`
(Catatan Ojol & VIZELAIZER hanya `lifetime`).

## Publik

### GET /health
`{ "ok": true, "service": "sangid-backend", "time": "..." }`

### GET /catalog
Katalog paket + harga + fitur + sisa slot Founder per aplikasi.

### GET /.well-known/entitlement-keys
Kunci publik Ed25519 untuk verifikasi token lisensi offline di aplikasi.
`{ "keys": [{ "kid": "sangid-1", "alg": "EdDSA", "public_key_raw_b64url": "..." }] }`

## Laporkan Bug (publik, semua aplikasi)

### POST /bug-reports
Tanpa login, dari dialog "Laporkan Bug" aplikasi mana pun. Kontrak bersama:
```json
{ "app": "vizel", "app_version": "1.4.2", "platform": "android",
  "error_message": "Render gagal: encoder null", "error_stack": "Error: ...",
  "occurred_at": "2026-12-30T08:00:00.000Z", "user_note": "Pas ekspor 1080p",
  "image": { "name": "bukti.png", "mime": "image/png", "data_base64": "..." },
  "website": "" }
```
- `app` wajib salah satu: `vizel` | `vizelaizer` | `catatan-ojol` |
  `gencumasi` | `vokalizer` | `granulizer` | `fixel` | `sangid-admin`.
- `error_message` wajib (maks 2.000 karakter, lebihnya dipotong);
  `error_stack` maks 20.000, `user_note` maks 2.000, `app_version`/`platform`
  maks 64. `occurred_at` epoch ms atau ISO string.
- `image` opsional/`null`: PNG/JPEG/WebP, maks 2 MB, magic bytes dicek.
  Kebesaran → 413 `gambar_terlalu_besar`.
- `website` adalah honeypot anti-bot: wajib kosong/absen, tidak ditampilkan
  ke pengguna.
- Anti-spam: dedupe hash `app`+error dalam 10 menit (response membawa
  `duplicate: true` dan `report_id` lama), rate limit per IP (hash bergaram,
  IP mentah tidak disimpan) maks 10 laporan/10 menit dan 30/hari → 429.

Response 201:
```json
{ "ok": true, "report_id": "bug_...", "delivery": "stored" }
```
`delivery: "stored"` = tersimpan di server, email tujuan belum diatur admin.
`delivery: "queued_email"` = email tujuan sudah diatur; laporan menunggu/
sudah diteruskan ke layanan email. **Email tujuan tidak pernah ada di
response ini dan tidak ditampilkan di dialog aplikasi.** Pengiriman email
sungguhan hanya terjadi bila email tujuan (settings admin) DAN layanan kirim
(`RESEND_API_KEY` + `BUG_REPORT_FROM_EMAIL`) terkonfigurasi; bila belum,
laporan tetap tersimpan dan terlihat di Admin, tidak diklaim terkirim.
Bila backend tidak terjangkau, aplikasi mengantre laporan secara lokal dan
mengirim ulang nanti.

## Auth

### POST /auth/google
Request: `{ "id_token": "<ID token dari Google Sign-In>" }`
Response 200:
```json
{ "user": { "id": "usr_...", "email": "andi@example.com", "name": "Andi", "picture": "...", "is_owner": false },
  "access_token": "...", "refresh_token": "...", "token_type": "Bearer", "expires_in": 3600 }
```
Token palsu/aud salah/kedaluwarsa → 401.

### POST /auth/refresh
`{ "refresh_token": "..." }` → sesi baru; refresh token lama langsung mati
(rotasi). Token lama yang dipakai lagi mencabut satu keluarga sesi → 401.

### POST /auth/logout
`{ "refresh_token": "..." }` → `{ "ok": true }`

Header untuk endpoint customer/admin: `Authorization: Bearer <access_token>`.

## Customer

### GET /me
Profil user yang login.

### GET /me/licenses
```json
{ "licenses": [{ "app": "vizel", "plan": "pro", "billing": "monthly",
  "status": "active", "is_founder": true, "is_owner_demo": false,
  "early_access": false, "period_start": 1798500000000, "period_end": 1801100000000,
  "device_limit": 2, "features": ["editor", "..."],
  "entitlement_token": "<JWT EdDSA, berlaku 14 hari>" }] }
```
Catatan Ojol & VIZELAIZER hanya 1 device untuk semua tier (termasuk Premium);
`device_limit` tidak ditampilkan untuk kedua aplikasi itu, baik di lisensi
maupun katalog. Standar 1, Pro 2, Premium 3, khusus VIZEL Premium 5 dan bundle VIZEL 5; Gencumasi Premium 3.
```
Payload entitlement: `sub, app, plan, billing, features, status, is_founder,
is_owner_demo, early_access, device, data_access ("read-export"),
license_exp, iat, exp`.

### POST /licenses/activate-device
`{ "app": "vizel", "device_id": "id-stabil-perangkat", "device_name": "HP Andi" }`
→ `{ "license": { ...termasuk entitlement_token terikat perangkat... } }`.
Melebihi batas perangkat → 403 `batas_perangkat`.

### GET /devices · POST /devices/remove
Daftar perangkat / lepas perangkat (`{ "app": "...", "device_id": "..." }`).

### POST /orders
Harga dihitung server; nominal dari client diabaikan. Model tier:
Catatan Ojol & VIZELAIZER hanya `standar` (Free, checkout ditolak
`paket_gratis`) + `premium` Lifetime; VIZEL `standar`/`pro`/`premium`
subscription + `semua` (bundle semua tier, Lifetime); Gencumasi
`standar`/`pro`/`premium` subscription saja (Lifetime ditolak
`lifetime_tidak_tersedia`). Paket yang tidak ada untuk aplikasi itu
ditolak `input_tidak_valid`. Catatan Ojol Premium Lifetime: diskon
Rp30.000, normal Rp75.000 sekali bayar (keputusan Sang 2026-12-30).
```json
{ "app": "vizel", "plan": "semua", "billing": "lifetime" }
```
Response 201:
```json
{ "order_id": "SANGID-...", "amount": 2499000, "list_price": 2499000, "credit": 0,
  "founder": true, "status": "pending", "snap_token": "...",
  "redirect_url": "https://app.midtrans.com/snap/...", "expires_at": 1798500000000 }
```
Buka `redirect_url` untuk pembayaran QRIS/e-wallet/VA. Bila kredit upgrade
menutup penuh, `amount: 0` dan status langsung `paid`.

### GET /orders/:id
Status order milik sendiri: `pending | paid | failed | expired | refunded | chargeback`.

### POST /webhooks/midtrans
Khusus Midtrans. Diverifikasi signature SHA512 + nominal, idempoten.
Settlement/capture → lisensi aktif + slot Founder terklaim sekali.
Gagal/kedaluwarsa → lisensi tidak berubah. Refund/chargeback penuh → lisensi
dicabut; parsial ditandai untuk admin.

## Kuota Gencumasi

- `GET /usage/gencumasi` → `{ month, plan, quota, used, remaining }`
- `POST /usage/gencumasi/reserve` → 201 `{ reservation_id, month, quota, used, remaining }`;
  kuota habis → 403 `kuota_habis`.
- `POST /usage/gencumasi/commit` `{ "reservation_id": "..." }` setelah generate berhasil.
- `POST /usage/gencumasi/release` `{ "reservation_id": "..." }` bila generate gagal (kuota kembali).

## Admin (hanya Admin SangID)

- `GET /admin/summary` → order terbayar, total pendapatan, estimasi MRR,
  lisensi aktif per app/paket, slot Founder.
- `GET /admin/customers?q=` → cari customer.
- `GET /admin/customers/:id` → detail customer + lisensi + order.
- `POST /admin/licenses/grant` `{ user_id, app, plan, billing?, is_founder? }`
  beri/perpanjang lisensi manual (tercatat audit).
- `POST /admin/licenses/:id/revoke` cabut lisensi (tercatat audit).
- `PUT /admin/catalog/:app/:plan`
  `{ lifetime_founder_price, lifetime_normal_price, monthly_price }`
- `PUT /admin/promo`
  `{ founder_starts_at, founder_ends_at, slots?: { "vizel": 50 } }`
  (epoch ms; atur 30 hari saat launch).
- `GET /admin/bug-reports?app=&status=&unread=1&limit=&offset=` → daftar
  laporan bug (tanpa data gambar/IP). Status: `stored` (tersimpan, email
  tujuan belum diatur), `queued_email` (menunggu layanan email), `emailed`
  (sudah diteruskan ke layanan email).
- `GET /admin/bug-reports/:id` → detail + `error_stack` + gambar utuh
  (`image.data_base64`).
- `POST /admin/bug-reports/:id/read` `{ "read": true|false }` dan
  `POST /admin/bug-reports/:id/resolve` `{ "resolved": true|false }`
  tandai dibaca/selesai.
- `GET /admin/settings` →
  `{ settings: { bug_report_email }, bug_report_email, sender_configured,
  email_delivery_configured }`. Awalnya `bug_report_email` kosong.
- `PUT /admin/settings` `{ "bug_report_email": "laporan@contoh.id" }`
  (kosong untuk menghapus; format divalidasi; tercatat audit tanpa menyalin
  alamatnya). Email ini hanya untuk Admin — tidak ditampilkan ke
  customer/aplikasi dan tidak masuk response publik mana pun.
