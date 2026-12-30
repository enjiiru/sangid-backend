// Tes integrasi SangID Backend: Worker asli + SQLite lokal (adapter D1),
// JWKS Google dan Snap Midtrans di-mock. Jalankan: npm test
// © SangKarya
import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import worker from "../src/index.ts";
import { computePrice, midtransSignature, verifyEntitlement, b64url } from "../src/lib.ts";

let pass = 0, fail = 0;
function check(name, cond, extra = "") {
  if (cond) { pass++; console.log("PASS", name); }
  else { fail++; console.log("FAIL", name, extra); }
}

// --- adapter D1 di atas node:sqlite ---
const sqlite = new DatabaseSync(":memory:");
for (const f of readdirSync(new URL("../migrations/", import.meta.url)).filter((x) => x.endsWith(".sql")).sort())
  sqlite.exec(readFileSync(new URL("../migrations/" + f, import.meta.url), "utf8"));
const DB = {
  prepare(sql) {
    return {
      _args: [],
      bind(...a) { this._args = a; return this; },
      async first() { return sqlite.prepare(sql).get(...this._args) || null; },
      async all() { return { results: sqlite.prepare(sql).all(...this._args) }; },
      async run() { const r = sqlite.prepare(sql).run(...this._args); return { success: true, meta: { changes: Number(r.changes) } }; },
    };
  },
};

// --- kunci entitlement Ed25519 untuk tes ---
const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
const privB64 = b64url(new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey)));
const pubB64 = b64url(new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey)));

// --- mock Google: pasangan RSA + JWKS ---
const gPair = await crypto.subtle.generateKey(
  { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
  true, ["sign", "verify"]);
const gJwk = await crypto.subtle.exportKey("jwk", gPair.publicKey);
gJwk.kid = "test-key-1"; gJwk.alg = "RS256"; gJwk.use = "sig";
async function googleToken({ sub = "google-123", email = "andi@example.com", aud = "test-client", expOffset = 3600, signKey = gPair.privateKey } = {}) {
  const now = Math.floor(Date.now() / 1000);
  const head = b64url(new TextEncoder().encode(JSON.stringify({ alg: "RS256", kid: "test-key-1", typ: "JWT" })));
  const body = b64url(new TextEncoder().encode(JSON.stringify({
    iss: "https://accounts.google.com", aud, sub, email, email_verified: true,
    name: "Andi", iat: now, exp: now + expOffset,
  })));
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", signKey, new TextEncoder().encode(head + "." + body));
  return head + "." + body + "." + b64url(new Uint8Array(sig));
}

const MIDTRANS_KEY = "SB-Mid-server-test";
let snapCalls = [], resendCalls = [];
globalThis.fetch = async (url, opts = {}) => {
  if (String(url).includes("googleapis.com/oauth2")) return Response.json({ keys: [gJwk] });
  if (String(url).includes("midtrans.com/snap")) {
    snapCalls.push(JSON.parse(opts.body));
    return Response.json({ token: "snap-token-test", redirect_url: "https://app.sandbox.midtrans.com/snap/test" });
  }
  if (String(url).includes("api.resend.com")) {
    resendCalls.push(JSON.parse(opts.body));
    return Response.json({ id: "email-test" });
  }
  throw new Error("fetch tidak di-mock: " + url);
};

const env = {
  DB,
  GOOGLE_CLIENT_IDS: "test-client",
  SESSION_SECRET: "secret-tes-saja",
  ENTITLEMENT_PRIVATE_KEY: privB64,
  ENTITLEMENT_PUBLIC_KEY: pubB64,
  MIDTRANS_SERVER_KEY: MIDTRANS_KEY,
  MIDTRANS_IS_PRODUCTION: "false",
  CORS_ORIGINS: "https://app.contoh.id",
  ADMIN_EMAILS: "admin@sangid.id",
  OWNER_EMAILS: "sang@example.com",
};

async function call(method, path, { token, body } = {}) {
  const req = new Request("https://api.test" + path, {
    method,
    headers: { "content-type": "application/json", ...(token ? { authorization: "Bearer " + token } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const res = await worker.fetch(req, env);
  return { status: res.status, json: await res.json().catch(() => ({})) };
}
async function webhook(orderId, amount, txStatus = "settlement", { badSig = false, txId = "tx-" + Math.random() } = {}) {
  const gross = amount.toFixed(2);
  const sig = badSig ? "0".repeat(128) : await midtransSignature(orderId, "200", gross, MIDTRANS_KEY);
  return call("POST", "/webhooks/midtrans", { body: {
    order_id: orderId, status_code: "200", gross_amount: gross, signature_key: sig,
    transaction_status: txStatus, transaction_id: txId, fraud_status: "accept",
  }});
}

// 1. Token Google palsu (kunci lain) ditolak
const other = await crypto.subtle.generateKey(
  { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
  true, ["sign", "verify"]);
let r = await call("POST", "/auth/google", { body: { id_token: await googleToken({ signKey: other.privateKey }) } });
check("token Google palsu ditolak", r.status === 401, JSON.stringify(r.json));
r = await call("POST", "/auth/google", { body: { id_token: await googleToken({ aud: "aplikasi-lain" }) } });
check("token Google aud salah ditolak", r.status === 401);

// 2. Login Google valid + sesi + refresh berotasi
r = await call("POST", "/auth/google", { body: { id_token: await googleToken() } });
check("login Google valid", r.status === 200 && r.json.access_token && r.json.user.email === "andi@example.com");
const andi = r.json.access_token, andiRefresh = r.json.refresh_token;
r = await call("POST", "/auth/refresh", { body: { refresh_token: andiRefresh } });
check("refresh token berotasi", r.status === 200 && r.json.refresh_token !== andiRefresh);
const andi2 = r.json.access_token;
r = await call("POST", "/auth/refresh", { body: { refresh_token: andiRefresh } });
check("refresh token lama dipakai lagi ditolak", r.status === 401);

// 3. Harga dihitung server (client tidak bisa menentukan nominal)
const price = computePrice({ app: "vizel", plan: "pro", billing: "yearly", founderActive: false, current: null, now: Date.now() });
check("harga tahunan = 10x bulanan", price.amount === 790000);
const bundle = computePrice({ app: "vizel", plan: "semua", billing: "lifetime", founderActive: true, current: null, now: Date.now() });
check("bundle VIZEL semua tier Founder 2.499.000", bundle.amount === 2499000 && bundle.founder === true);
const bundleNormal = computePrice({ app: "vizel", plan: "semua", billing: "lifetime", founderActive: false, current: null, now: Date.now() });
check("bundle VIZEL normal 3.499.000", bundleNormal.amount === 3499000);
const ojolDiskon = computePrice({ app: "catatan-ojol", plan: "premium", billing: "lifetime", founderActive: true, current: null, now: Date.now() });
check("Catatan Ojol Premium Lifetime diskon 30.000", ojolDiskon.amount === 30000);
const ojolNormal = computePrice({ app: "catatan-ojol", plan: "premium", billing: "lifetime", founderActive: false, current: null, now: Date.now() });
check("Catatan Ojol Premium Lifetime normal 75.000", ojolNormal.amount === 75000);
for (const [nama, args] of [
  ["Standar Free tanpa checkout", { app: "catatan-ojol", plan: "standar", billing: "lifetime" }],
  ["Pro Catatan Ojol tidak ada", { app: "catatan-ojol", plan: "pro", billing: "lifetime" }],
  ["Pro VIZELAIZER tidak ada", { app: "vizelaizer", plan: "pro", billing: "lifetime" }],
  ["Gencumasi tanpa Lifetime", { app: "gencumasi", plan: "premium", billing: "lifetime" }],
  ["VIZEL Lifetime per tier tidak dijual", { app: "vizel", plan: "premium", billing: "lifetime" }],
]) {
  let ditolak = false;
  try { computePrice({ ...args, founderActive: true, current: null, now: Date.now() }); } catch { ditolak = true; }
  check(nama + " ditolak", ditolak);
}

// Aktifkan promo Founder untuk tes slot
const now = Date.now();
sqlite.prepare("UPDATE promo SET founder_starts_at=?, founder_ends_at=? WHERE id=1").run(now - 1000, now + 30 * 24 * 3600e3);

// 4. Checkout Catatan Ojol Premium diskon -> harga server 30rb, Snap dipanggil
r = await call("POST", "/orders", { token: andi2, body: { app: "catatan-ojol", plan: "standar", billing: "lifetime" } });
check("checkout Standar Free ditolak (gratis, tanpa checkout)", r.status === 400, JSON.stringify(r.json));
r = await call("POST", "/orders", { token: andi2, body: { app: "catatan-ojol", plan: "pro", billing: "lifetime" } });
check("checkout Pro Catatan Ojol ditolak (tier tidak ada)", r.status === 400, JSON.stringify(r.json));
r = await call("POST", "/orders", { token: andi2, body: { app: "gencumasi", plan: "premium", billing: "lifetime" } });
check("checkout Lifetime Gencumasi ditolak", r.status === 400, JSON.stringify(r.json));
r = await call("POST", "/orders", { token: andi2, body: { app: "catatan-ojol", plan: "premium", billing: "lifetime", amount: 1 } });
check("checkout harga dari server (bukan dari client)", r.status === 201 && r.json.amount === 30000 && r.json.founder === true, JSON.stringify(r.json));
check("Snap Midtrans dipanggil dengan nominal server", snapCalls.at(-1).transaction_details.gross_amount === 30000);
const order1 = r.json.order_id;

// 5. Webhook signature salah ditolak
r = await webhook(order1, 30000, "settlement", { badSig: true });
check("webhook signature salah ditolak", r.status === 403);

// 6. Webhook nominal tidak cocok ditolak
r = await webhook(order1, 1000, "settlement");
check("webhook nominal tidak cocok ditolak", r.status === 400);

// 7. Webhook sukses mengaktifkan lisensi + klaim slot Founder sekali
r = await webhook(order1, 30000, "settlement", { txId: "tx-1" });
check("webhook sukses diterima", r.status === 200);
r = await call("GET", "/me/licenses", { token: andi2 });
const licOjol = r.json.licenses.find((l) => l.app === "catatan-ojol");
check("lisensi aktif setelah bayar", licOjol && licOjol.plan === "premium" && licOjol.status === "active" && licOjol.is_founder === true);
let slots = sqlite.prepare("SELECT claimed FROM promo_slots WHERE app='catatan-ojol'").get();
check("slot Founder berkurang sekali", slots.claimed === 1);

// 8. Webhook dobel idempoten (event sama + settlement ulang transaksi lain)
r = await webhook(order1, 30000, "settlement", { txId: "tx-1" });
check("webhook dobel terdeteksi duplikat", r.status === 200 && r.json.duplicate === true);
r = await webhook(order1, 30000, "settlement", { txId: "tx-1b" });
slots = sqlite.prepare("SELECT claimed FROM promo_slots WHERE app='catatan-ojol'").get();
const paidOrders = sqlite.prepare("SELECT COUNT(*) n FROM orders WHERE status='paid'").get();
check("settlement ulang tidak mengklaim slot lagi", slots.claimed === 1 && paidOrders.n === 1);

// 9. Token entitlement valid + kedaluwarsa
const payload = await verifyEntitlement(licOjol.entitlement_token, pubB64, Math.floor(Date.now() / 1000));
check("token entitlement valid", payload.app === "catatan-ojol" && payload.plan === "premium" && payload.features.includes("cod-otomatis"));
let expiredRejected = false;
try { await verifyEntitlement(licOjol.entitlement_token, pubB64, payload.exp + 10); } catch { expiredRejected = true; }
check("token entitlement kedaluwarsa ditolak", expiredRejected);

// 10. Premium Catatan Ojol hanya 1 device; batas tidak ditampilkan ke user
check("device_limit tidak tampil di lisensi Catatan Ojol", !("device_limit" in licOjol));
r = await call("GET", "/catalog");
check("device_limit tidak tampil di katalog Catatan Ojol & VIZELAIZER",
  !("device_limit" in r.json.apps["catatan-ojol"].plans.premium) &&
  !("device_limit" in r.json.apps.vizelaizer.plans.premium) &&
  r.json.apps.vizel.plans.premium.device_limit === 5 &&
  r.json.apps.vizel.plans.semua.device_limit === 5 &&
  r.json.apps.gencumasi.plans.pro.device_limit === 2 &&
  r.json.apps.gencumasi.plans.premium.device_limit === 3);
r = await call("POST", "/licenses/activate-device", { token: andi2, body: { app: "catatan-ojol", device_id: "hp-1" } });
check("perangkat 1 aktif", r.status === 200);
r = await call("POST", "/licenses/activate-device", { token: andi2, body: { app: "catatan-ojol", device_id: "hp-1" } });
check("perangkat sama tetap aktif", r.status === 200);
r = await call("POST", "/licenses/activate-device", { token: andi2, body: { app: "catatan-ojol", device_id: "hp-2" } });
check("perangkat 2 ditolak (Premium Catatan Ojol 1 device)", r.status === 403);

// 11. Pembayaran gagal tidak mengubah lisensi
r = await call("POST", "/orders", { token: andi2, body: { app: "vizelaizer", plan: "premium", billing: "lifetime" } });
check("checkout VIZELAIZER Premium promo 50rb", r.status === 201 && r.json.amount === 50000);
const orderGagal = r.json.order_id;
r = await webhook(orderGagal, 50000, "expire", { txId: "tx-gagal" });
r = await call("GET", "/me/licenses", { token: andi2 });
check("bayar gagal/kedaluwarsa tidak memberi lisensi", !r.json.licenses.some((l) => l.app === "vizelaizer"));

// 12. Kuota Gencumasi Standar = 10/bulan
r = await call("POST", "/orders", { token: andi2, body: { app: "gencumasi", plan: "standar", billing: "monthly" } });
check("checkout subscription Gencumasi 49rb + Founder (harga tetap)", r.status === 201 && r.json.amount === 49000 && r.json.founder === true, JSON.stringify(r.json));
await webhook(r.json.order_id, 49000, "settlement", { txId: "tx-gencumasi" });
const slotGencumasi = sqlite.prepare("SELECT claimed FROM promo_slots WHERE app='gencumasi'").get();
check("slot Founder Gencumasi terpakai untuk subscription", slotGencumasi.claimed === 1);
let lastReserve = null, quotaOk = true;
for (let i = 0; i < 10; i++) {
  const rr = await call("POST", "/usage/gencumasi/reserve", { token: andi2, body: {} });
  if (rr.status !== 201) quotaOk = false;
  lastReserve = rr.json.reservation_id;
}
check("kuota 10 proyek bisa direservasi", quotaOk);
r = await call("POST", "/usage/gencumasi/reserve", { token: andi2, body: {} });
check("reservasi ke-11 ditolak (kuota habis)", r.status === 403);
r = await call("POST", "/usage/gencumasi/release", { token: andi2, body: { reservation_id: lastReserve } });
check("release mengembalikan kuota", r.status === 200);
r = await call("POST", "/usage/gencumasi/reserve", { token: andi2, body: {} });
check("setelah release bisa reservasi lagi", r.status === 201);

// 13. Pemilik = Premium semua aplikasi, tidak dihitung penjualan
r = await call("POST", "/auth/google", { body: { id_token: await googleToken({ sub: "google-sang", email: "sang@example.com" }) } });
const sang = r.json.access_token;
r = await call("GET", "/me/licenses", { token: sang });
check("pemilik Premium Demo semua aplikasi",
  r.json.licenses.length === 4 && r.json.licenses.every((l) => l.plan === "premium" && l.is_owner_demo));

// 14. Admin: customer biasa ditolak, admin bisa ringkasan
r = await call("GET", "/admin/summary", { token: andi2 });
check("bukan admin ditolak dari /admin", r.status === 403);
r = await call("POST", "/auth/google", { body: { id_token: await googleToken({ sub: "google-admin", email: "admin@sangid.id" }) } });
const admin = r.json.access_token;
r = await call("GET", "/admin/summary", { token: admin });
check("admin bisa lihat ringkasan", r.status === 200 && r.json.revenue_total === 30000 + 49000, JSON.stringify(r.json));

// 15. Refund penuh mencabut lisensi
r = await webhook(order1, 30000, "refund", { txId: "tx-refund" });
r = await call("GET", "/me/licenses", { token: andi2 });
const licAfterRefund = r.json.licenses.find((l) => l.app === "catatan-ojol");
check("refund penuh mencabut lisensi", licAfterRefund.status === "revoked");


// 16. Laporkan Bug: publik tanpa login, email tujuan tidak pernah bocor
const PNG_1PX = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=";
r = await call("POST", "/bug-reports", { body: {
  app: "vizel", app_version: "1.4.2", platform: "android",
  error_message: "Render gagal: encoder null", error_stack: "Error: encoder null\n at render()",
  occurred_at: new Date().toISOString(), user_note: "Pas ekspor 1080p", image: null,
}});
check("laporan bug publik tersimpan (email belum diatur)",
  r.status === 201 && r.json.ok === true && r.json.report_id && r.json.delivery === "stored",
  JSON.stringify(r.json));
const bug1 = r.json.report_id;
r = await call("POST", "/bug-reports", { body: { app: "vizel", error_message: "Render gagal: encoder null", error_stack: "Error: encoder null\n at render()" } });
check("laporan bug sama ter-dedupe", r.status === 201 && r.json.report_id === bug1 && r.json.duplicate === true, JSON.stringify(r.json));
r = await call("POST", "/bug-reports", { body: { app: "aplikasi-asing", error_message: "boom" } });
check("laporan bug app tidak dikenal ditolak", r.status === 400);
r = await call("POST", "/bug-reports", { body: { app: "fixel" } });
check("laporan bug tanpa pesan error ditolak", r.status === 400);
r = await call("POST", "/bug-reports", { body: { app: "fixel", error_message: "boom", website: "http://spam.example" } });
check("laporan bug honeypot terisi ditolak", r.status === 400);
r = await call("POST", "/bug-reports", { body: { app: "fixel", error_message: "boom",
  image: { name: "x.gif", mime: "image/gif", data_base64: PNG_1PX } } });
check("gambar format tidak didukung ditolak", r.status === 400);
r = await call("POST", "/bug-reports", { body: { app: "fixel", error_message: "boom",
  image: { name: "x.png", mime: "image/png", data_base64: "A".repeat(2_900_000) } } });
check("gambar kebesaran (>2 MB) ditolak", r.status === 413, JSON.stringify(r.json));
r = await call("POST", "/bug-reports", { body: { app: "sangid-admin", app_version: "1.1",
  platform: "web", error_message: "Panel admin error contoh",
  image: { name: "bukti.png", mime: "image/png", data_base64: PNG_1PX } } });
check("laporan bug dengan gambar PNG valid tersimpan", r.status === 201 && r.json.delivery === "stored", JSON.stringify(r.json));
const bugImg = r.json.report_id;

// Admin: daftar/detail/settings hanya admin
r = await call("GET", "/admin/bug-reports", { token: andi2 });
check("bukan admin ditolak dari daftar laporan bug", r.status === 403);
r = await call("GET", "/admin/settings", { token: andi2 });
check("bukan admin ditolak dari settings", r.status === 403);
r = await call("GET", "/admin/settings");
check("tanpa login ditolak dari settings", r.status === 401);
r = await call("GET", "/admin/settings", { token: admin });
check("email laporan bug awal kosong", r.status === 200 && r.json.bug_report_email === "" && r.json.email_delivery_configured === false, JSON.stringify(r.json));
r = await call("PUT", "/admin/settings", { token: admin, body: { bug_report_email: "bukan-email" } });
check("email laporan bug format salah ditolak", r.status === 400);
r = await call("GET", "/admin/bug-reports", { token: admin });
check("admin bisa daftar laporan bug", r.status === 200 && r.json.bug_reports.length >= 2 &&
  r.json.bug_reports.every((b) => !("ip_hash" in b) && !(b.image && b.image.data_base64)), JSON.stringify(r.json).slice(0, 300));
r = await call("GET", "/admin/bug-reports/" + bugImg, { token: admin });
check("detail laporan bug berisi gambar utuh", r.status === 200 &&
  r.json.bug_report.image.data_base64 === PNG_1PX && r.json.bug_report.status === "stored");

// Email tujuan diatur tetapi layanan kirim belum: jujur queued_email, tidak bocor
r = await call("PUT", "/admin/settings", { token: admin, body: { bug_report_email: "laporan@contoh.id" } });
check("admin simpan email laporan bug", r.status === 200 && r.json.bug_report_email === "laporan@contoh.id" && r.json.sender_configured === false);
const auditRow = sqlite.prepare("SELECT detail_json FROM license_events WHERE event='settings.bug_report_email_updated' ORDER BY created_at DESC").get();
check("audit ubah email tercatat tanpa menyalin alamat", !!auditRow && !auditRow.detail_json.includes("laporan@contoh.id"));
r = await call("POST", "/bug-reports", { body: { app: "granulizer", error_message: "Pad bunyi pecah" } });
check("ada email tujuan, layanan belum siap: queued_email jujur",
  r.status === 201 && r.json.delivery === "queued_email", JSON.stringify(r.json));
check("email tujuan tidak bocor di response publik", !JSON.stringify(r.json).includes("laporan@contoh.id"));
const bugQueued = r.json.report_id;
r = await call("GET", "/admin/bug-reports/" + bugQueued, { token: admin });
check("status laporan menunggu email di admin", r.json.bug_report.status === "queued_email");

// Layanan kirim terkonfigurasi: email sungguhan terkirim ke tujuan settings
env.RESEND_API_KEY = "re_test_saja";
env.BUG_REPORT_FROM_EMAIL = "bug@contoh.id";
r = await call("POST", "/bug-reports", { body: { app: "vokalizer", error_message: "Enhance gagal contoh",
  image: { name: "bukti.png", mime: "image/png", data_base64: PNG_1PX } } });
check("laporan terkirim email: response tetap kontrak publik",
  r.status === 201 && r.json.delivery === "queued_email" && !JSON.stringify(r.json).includes("laporan@contoh.id"),
  JSON.stringify(r.json));
const bugEmailed = r.json.report_id;
check("email dikirim ke tujuan settings dengan lampiran",
  resendCalls.length === 1 && resendCalls[0].to[0] === "laporan@contoh.id" &&
  resendCalls[0].attachments[0].content === PNG_1PX);
r = await call("GET", "/admin/bug-reports/" + bugEmailed, { token: admin });
check("status laporan emailed di admin", r.json.bug_report.status === "emailed");
r = await call("GET", "/admin/settings", { token: admin });
check("settings melaporkan pengiriman email siap", r.json.email_delivery_configured === true);
delete env.RESEND_API_KEY; delete env.BUG_REPORT_FROM_EMAIL;

// Tandai dibaca / selesai
r = await call("POST", "/admin/bug-reports/" + bug1 + "/read", { token: admin, body: {} });
check("admin tandai laporan dibaca", r.status === 200 && !!r.json.read_at);
r = await call("POST", "/admin/bug-reports/" + bug1 + "/resolve", { token: admin, body: {} });
check("admin tandai laporan selesai", r.status === 200 && !!r.json.resolved_at);
r = await call("GET", "/admin/bug-reports?unread=1", { token: admin });
check("filter belum dibaca tidak memuat yang selesai",
  r.status === 200 && !r.json.bug_reports.some((b) => b.id === bug1));

// Rate limit persisten: laporan berbeda-beda dari IP sama akhirnya 429
let kenaRateLimit = false;
for (let i = 0; i < 12 && !kenaRateLimit; i++) {
  const rr = await call("POST", "/bug-reports", { body: { app: "gencumasi", error_message: "spam contoh " + i } });
  if (rr.status === 429) kenaRateLimit = true;
}
check("rate limit laporan bug per IP bekerja", kenaRateLimit);

console.log(`\nHasil: ${pass} PASS, ${fail} FAIL`);
process.exit(fail ? 1 : 0);
