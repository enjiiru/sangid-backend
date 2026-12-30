-- Catatan Ojol Premium Lifetime: diskon Rp30.000, normal Rp75.000 sekali bayar (keputusan Sang 2026-12-30).
-- Kolom lifetime_founder_price adalah kolom harga diskon/promo yang sudah ada di skema.
UPDATE plans SET lifetime_founder_price = 30000, lifetime_normal_price = 75000 WHERE app = 'catatan-ojol' AND plan = 'premium';
