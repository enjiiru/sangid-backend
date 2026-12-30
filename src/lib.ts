// SangID Backend — logika inti murni (bisa dites di Node tanpa Cloudflare).
// © SangKarya

export const APPS = ["vizel", "vizelaizer", "catatan-ojol", "gencumasi"];
export const PLANS = ["standar", "pro", "premium", "semua"]; // "semua" = bundle Lifetime VIZEL (semua tier sekaligus)
export const PLAN_RANK = { standar: 1, pro: 2, premium: 3, semua: 4 };

// Model tier (keputusan Sang 2026-12-29):
// - Catatan Ojol & VIZELAIZER: 2 tier saja — Standar (Free, harga 0, tanpa
//   checkout) + Premium Lifetime sekali bayar. Tidak ada Pro/subscription.
// - VIZEL: 3 tier subscription + bundle "semua" (beli semua tier sekaligus,
//   Lifetime). Lifetime per tier tidak dijual.
// - Gencumasi: subscription saja, TANPA Lifetime untuk customer (owner tetap
//   Premium Demo/Pemilik). Slot Founder berlaku untuk subscription Founder;
//   harga subscription tidak berubah oleh promo Founder.
// Harga rupiah (integer). lifetime: [founder, normal] atau null = tidak dijual;
// monthly: subscription/bulan atau null = tidak ada.
export const CATALOG = {
  "catatan-ojol": {
    name: "Catatan Ojol", subscription: false, founderSlots: 100,
    plans: {
      standar: { lifetime: [0, 0], monthly: null, free: true },
      premium: { lifetime: [349000, 499000], monthly: null },
    },
  },
  vizelaizer: {
    name: "VIZELAIZER", subscription: false, founderSlots: 100,
    plans: {
      standar: { lifetime: [0, 0], monthly: null, free: true },
      premium: { lifetime: [50000, 100000], monthly: null },
    },
  },
  vizel: {
    name: "VIZEL", subscription: true, founderSlots: 50,
    plans: {
      standar: { lifetime: null, monthly: 39000 },
      pro: { lifetime: null, monthly: 79000 },
      premium: { lifetime: null, monthly: 129000 },
      semua: { lifetime: [2499000, 3499000], monthly: null, bundle: true },
    },
  },
  gencumasi: {
    name: "Gencumasi", subscription: true, founderSlots: 20,
    plans: {
      standar: { lifetime: null, monthly: 49000 },
      pro: { lifetime: null, monthly: 99000 },
      premium: { lifetime: null, monthly: 199000 },
    },
  },
};

export const GENCUMASI_QUOTA = { standar: 10, pro: 30, premium: 100 };

// Batas perangkat (keputusan Sang 2026-12-29): Catatan Ojol & VIZELAIZER
// hanya 1 device untuk semua tier (termasuk Premium) dan batas ini tidak
// ditampilkan ke user. Lainnya: Standar 1, Pro 2, Premium 3, khusus
// VIZEL Premium 5 dan bundle VIZEL ("semua") 5; Gencumasi Premium 3.
export const SINGLE_DEVICE_APPS = ["catatan-ojol", "vizelaizer"];
export function deviceLimit(app, plan) {
  if (SINGLE_DEVICE_APPS.includes(app)) return 1;
  if (plan === "standar") return 1;
  if (plan === "pro") return 2;
  if (plan === "premium") return app === "vizel" ? 5 : 3;
  if (plan === "semua") return 5;
  return 0;
}

export function featuresFor(app, plan) {
  const rank = PLAN_RANK[plan] || 0;
  const base = {
    vizel: ["editor", "impor-lagu", "template-dasar", "caption-manual", "sinkron-ketuk", "preset-kinetik-dasar", "ekspor-720p"],
    vizelaizer: ["pemutar-lokal", "playlist", "cover-metadata", "overlay-lirik", "lirik-tertanam", "visualizer-dasar", "filter-lengkap", "filter-artis-satu", "pindai-folder", "playlist-folder-otomatis", "menu-tekan-lama", "multi-seleksi", "notifikasi", "backdrop-cahaya", "reset-folder"],
    "catatan-ojol": ["catat-manual", "voice-1-order", "target-harian", "ringkasan", "ekspor-csv"],
    gencumasi: ["generate-ide-storyboard", "gaya-di-dunia-ini", "caption-outline", "narator-dasar", "ekspor-720p-watermark"],
  }[app] || [];
  const pro = {
    vizel: ["ekspor-1080p", "proyek-tanpa-batas", "semua-preset-kinetik", "karaoke", "warna-per-kata", "konversi-caption", "deteksi-drum-lengkap", "autosave"],
    vizelaizer: [],
    "catatan-ojol": ["voice-multi-order", "batalkan-terakhir", "cod-otomatis", "widget-mic", "kategori-lengkap", "kpi-grafik", "impor-csv", "laporan-pdf"],
    gencumasi: ["semua-gaya-narator", "transisi-bervariasi", "animasi-mulut", "buat-series", "jadwal-konten", "ekspor-1080p"],
  }[app] || [];
  const premium = {
    vizel: ["ekspor-4k", "batch-render", "brand-kit", "backup-file", "early-access", "dukungan-prioritas"],
    vizelaizer: ["multi-artis", "kinetic-typography", "backdrop-lighting-abstrak", "kualitas-visual-maksimal", "preset-visual-kustom", "backup-file", "early-access", "dukungan-prioritas"],
    "catatan-ojol": ["backup-file", "banyak-kendaraan-platform", "pengingat-servis", "laporan-tahunan", "analisis-jam-area", "dukungan-prioritas"],
    gencumasi: ["karakter-tetap", "brand-kit", "berbagi-tim-file", "backup-file", "antrean-prioritas", "early-access", "dukungan-prioritas"],
  }[app] || [];
  let out = [...base];
  if (rank >= 2) out = out.concat(pro);
  if (rank >= 3) out = out.concat(premium);
  return out;
}

// Hitung harga DI SERVER. current = lisensi aktif sekarang (atau null):
// { plan, billing: 'monthly'|'yearly'|'lifetime', paidAmount, periodStart, periodEnd } (epoch ms)
export function computePrice({ app, plan, billing, founderActive, current, now, planPrices }) {
  const cat = CATALOG[app];
  if (!cat) throw err("app_tidak_dikenal", "Aplikasi tidak dikenal");
  const p = planPrices || cat.plans[plan];
  if (!p) throw err("paket_tidak_dikenal", "Paket tidak dikenal");
  if (p.free)
    throw err("paket_gratis", cat.name + " Standar gratis, tidak perlu checkout");
  if (billing !== "lifetime" && !cat.subscription)
    throw err("subscription_tidak_tersedia", cat.name + " hanya sekali bayar Lifetime (Premium)");
  if (billing === "lifetime" && !p.lifetime)
    throw err("lifetime_tidak_tersedia", app === "vizel"
      ? "VIZEL Lifetime hanya lewat bundle Semua Tier"
      : cat.name + " tidak menjual Lifetime, hanya subscription");
  if (billing !== "lifetime" && !p.monthly)
    throw err("subscription_tidak_tersedia", "Paket ini tidak punya subscription");
  if (current && PLAN_RANK[plan] < PLAN_RANK[current.plan])
    throw err("downgrade_tidak_langsung", "Turun paket berlaku mulai periode berikutnya, tidak ditagih sekarang");

  let listPrice, founder = false;
  if (billing === "lifetime") {
    founder = !!founderActive;
    listPrice = founder ? p.lifetime[0] : p.lifetime[1];
  } else if (billing === "monthly") { listPrice = p.monthly; founder = !!founderActive && app === "gencumasi"; }
  else if (billing === "yearly") { listPrice = p.monthly * 10; founder = !!founderActive && app === "gencumasi"; } // tahunan bayar 10 bulan
  else throw err("billing_tidak_dikenal", "Jenis pembayaran tidak dikenal");

  let credit = 0, creditKind = null;
  if (current && billing === "lifetime") {
    if (current.billing === "lifetime" && PLAN_RANK[plan] > PLAN_RANK[current.plan]) {
      // Upgrade Lifetime: bayar selisih dari yang sudah dibayar.
      credit = Math.min(current.paidAmount || 0, listPrice);
      creditKind = "upgrade-selisih";
    } else if (current.billing !== "lifetime" && current.periodEnd > now) {
      // Pindah subscription -> Lifetime: kredit sisa periode.
      const total = Math.max(1, current.periodEnd - current.periodStart);
      const sisa = Math.max(0, current.periodEnd - now);
      credit = Math.min(listPrice, Math.floor(((current.paidAmount || 0) * sisa) / total));
      creditKind = "kredit-sisa-subscription";
    }
  } else if (current && billing !== "lifetime" && PLAN_RANK[plan] > PLAN_RANK[current.plan] && current.periodEnd > now) {
    const total = Math.max(1, current.periodEnd - current.periodStart);
    const sisa = Math.max(0, current.periodEnd - now);
    credit = Math.min(listPrice, Math.floor(((current.paidAmount || 0) * sisa) / total));
    creditKind = "kredit-sisa-subscription";
  }

  const amount = Math.max(0, listPrice - credit);
  return { listPrice, credit, creditKind, amount, founder };
}

export function err(code, message, status = 400) {
  const e = new Error(message);
  e.code = code; e.status = status;
  return e;
}

// ---------- util kripto (WebCrypto, jalan di Workers & Node 20+) ----------
const enc = new TextEncoder();
export function b64url(buf) {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
export function b64urlDecode(str) {
  const s = str.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((str.length + 3) % 4);
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
export async function sha256Hex(text) {
  const h = await crypto.subtle.digest("SHA-256", enc.encode(text));
  return [...new Uint8Array(h)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
export async function sha512Hex(text) {
  const h = await crypto.subtle.digest("SHA-512", enc.encode(text));
  return [...new Uint8Array(h)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
export function timingSafeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}
export function randomToken(bytes = 32) {
  return b64url(crypto.getRandomValues(new Uint8Array(bytes)));
}
export function newId(prefix) {
  return prefix + "_" + randomToken(18);
}

// JWT sesi: HS256 dengan secret server (hanya server yang memverifikasi).
export async function signSessionJwt(payload, secret) {
  const head = b64url(enc.encode(JSON.stringify({ alg: "HS256", typ: "JWT" })));
  const body = b64url(enc.encode(JSON.stringify(payload)));
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(head + "." + body));
  return head + "." + body + "." + b64url(sig);
}
export async function verifySessionJwt(token, secret, nowSec) {
  const parts = String(token || "").split(".");
  if (parts.length !== 3) throw err("token_tidak_valid", "Token tidak valid", 401);
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  const ok = await crypto.subtle.verify("HMAC", key, b64urlDecode(parts[2]), enc.encode(parts[0] + "." + parts[1]));
  if (!ok) throw err("token_tidak_valid", "Token tidak valid", 401);
  const payload = JSON.parse(new TextDecoder().decode(b64urlDecode(parts[1])));
  if (payload.exp && payload.exp < nowSec) throw err("token_kedaluwarsa", "Token kedaluwarsa", 401);
  return payload;
}

// Token entitlement: Ed25519 (EdDSA). Kunci privat hanya di server; aplikasi
// memverifikasi offline memakai kunci publik (GET /.well-known/entitlement-keys),
// jadi tidak ada secret yang tertanam di APK/web.
export async function signEntitlement(payload, privateKeyPkcs8B64) {
  const head = b64url(enc.encode(JSON.stringify({ alg: "EdDSA", typ: "JWT", kid: "sangid-1" })));
  const body = b64url(enc.encode(JSON.stringify(payload)));
  const key = await crypto.subtle.importKey("pkcs8", b64urlDecode(privateKeyPkcs8B64), { name: "Ed25519" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("Ed25519", key, enc.encode(head + "." + body));
  return head + "." + body + "." + b64url(sig);
}
export async function verifyEntitlement(token, publicKeyRawB64, nowSec) {
  const parts = String(token || "").split(".");
  if (parts.length !== 3) throw err("entitlement_tidak_valid", "Token lisensi tidak valid", 401);
  const key = await crypto.subtle.importKey("raw", b64urlDecode(publicKeyRawB64), { name: "Ed25519" }, false, ["verify"]);
  const ok = await crypto.subtle.verify("Ed25519", key, b64urlDecode(parts[2]), enc.encode(parts[0] + "." + parts[1]));
  if (!ok) throw err("entitlement_tidak_valid", "Token lisensi tidak valid", 401);
  const payload = JSON.parse(new TextDecoder().decode(b64urlDecode(parts[1])));
  if (payload.exp && payload.exp < nowSec) throw err("entitlement_kedaluwarsa", "Token lisensi kedaluwarsa", 401);
  return payload;
}

// Verifikasi ID token Google (RS256 via JWKS). fetchJwks diinjeksi agar bisa dites.
export async function verifyGoogleIdToken(idToken, clientIds, fetchJwks, nowSec) {
  const parts = String(idToken || "").split(".");
  if (parts.length !== 3) throw err("google_token_tidak_valid", "Token Google tidak valid", 401);
  let header, payload;
  try {
    header = JSON.parse(new TextDecoder().decode(b64urlDecode(parts[0])));
    payload = JSON.parse(new TextDecoder().decode(b64urlDecode(parts[1])));
  } catch { throw err("google_token_tidak_valid", "Token Google tidak valid", 401); }
  if (header.alg !== "RS256") throw err("google_token_tidak_valid", "Algoritma token Google tidak diterima", 401);
  if (!["https://accounts.google.com", "accounts.google.com"].includes(payload.iss))
    throw err("google_token_tidak_valid", "Penerbit token Google tidak dikenal", 401);
  if (!clientIds.includes(payload.aud))
    throw err("google_token_tidak_valid", "Token Google bukan untuk aplikasi ini", 401);
  if (!payload.exp || payload.exp < nowSec) throw err("google_token_kedaluwarsa", "Token Google kedaluwarsa", 401);
  if (!payload.sub) throw err("google_token_tidak_valid", "Token Google tanpa identitas", 401);
  const jwks = await fetchJwks();
  const jwk = (jwks.keys || []).find((k) => k.kid === header.kid);
  if (!jwk) throw err("google_token_tidak_valid", "Kunci Google tidak ditemukan", 401);
  const key = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
  const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, b64urlDecode(parts[2]), enc.encode(parts[0] + "." + parts[1]));
  if (!ok) throw err("google_token_tidak_valid", "Tanda tangan token Google tidak valid", 401);
  return payload;
}

// Signature webhook Midtrans: SHA512(order_id + status_code + gross_amount + serverKey)
export async function midtransSignature(orderId, statusCode, grossAmount, serverKey) {
  return sha512Hex(String(orderId) + String(statusCode) + String(grossAmount) + String(serverKey));
}

export function periodFor(billing, fromMs) {
  if (billing === "lifetime") return { start: fromMs, end: null };
  const d = new Date(fromMs);
  if (billing === "monthly") d.setUTCMonth(d.getUTCMonth() + 1);
  else if (billing === "yearly") d.setUTCFullYear(d.getUTCFullYear() + 1);
  return { start: fromMs, end: d.getTime() };
}

export function monthKey(ms) {
  const d = new Date(ms);
  return d.getUTCFullYear() + "-" + String(d.getUTCMonth() + 1).padStart(2, "0");
}
