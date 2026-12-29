# Kontrak API SangID Backend

Base URL: alamat Worker (mis. `https://api.sangid.id`).
Semua body JSON. Error berbentuk `{ "error": { "code": "...", "message": "..." } }`.
© SangKarya

App: `vizel` | `vizelaizer` | `catatan-ojol` | `gencumasi`.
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
ditolak `input_tidak_valid`.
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
