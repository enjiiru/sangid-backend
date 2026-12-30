// SangID Backend — Cloudflare Worker (login Google, lisensi, pembayaran Midtrans)
// © SangKarya
// SangID admin-only; customer login dari aplikasi yang ia pakai.

import {
  APPS, PLANS, CATALOG, GENCUMASI_QUOTA, SINGLE_DEVICE_APPS, deviceLimit, featuresFor, computePrice,
  err, sha256Hex, timingSafeEqual, randomToken, newId, signSessionJwt,
  verifySessionJwt, signEntitlement, verifyGoogleIdToken, midtransSignature,
  periodFor, monthKey,
  validateBugReport, isValidEmail,
} from "./lib.ts";

const SESSION_TTL_SEC = 60 * 60;          // access token 1 jam
const REFRESH_TTL_MS = 30 * 24 * 3600e3;  // refresh 30 hari, berotasi
const ENTITLEMENT_TTL_SEC = 14 * 24 * 3600; // cek offline maks 14 hari
const ORDER_TTL_MS = 24 * 3600e3;

// Rate limit sederhana per isolate (cukup untuk awal; skala besar pakai
// Cloudflare Rate Limiting / Turnstile).
const hits = new Map();
function rateLimit(ip, bucket, max, windowMs, now) {
  const key = bucket + ":" + ip;
  const arr = (hits.get(key) || []).filter((t) => now - t < windowMs);
  arr.push(now);
  hits.set(key, arr);
  if (arr.length > max) throw err("terlalu_banyak_permintaan", "Terlalu banyak permintaan, coba lagi sebentar", 429);
}

function json(data, status = 200, cors = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...cors },
  });
}
function corsHeaders(req, env) {
  const origin = req.headers.get("origin") || "";
  const allow = (env.CORS_ORIGINS || "").split(",").map((s) => s.trim()).filter(Boolean);
  const headers = { "access-control-allow-methods": "GET,POST,PUT,DELETE,OPTIONS", "access-control-allow-headers": "content-type,authorization", vary: "Origin" };
  if (origin && allow.includes(origin)) headers["access-control-allow-origin"] = origin;
  return headers;
}

async function body(req) {
  try { return await req.json(); } catch { throw err("json_tidak_valid", "Body harus JSON"); }
}
function need(v, name) {
  if (v === undefined || v === null || v === "") throw err("input_kurang", "Field wajib: " + name);
  return v;
}
const first = (env, sql, ...a) => env.DB.prepare(sql).bind(...a).first();
const all = async (env, sql, ...a) => (await env.DB.prepare(sql).bind(...a).all()).results || [];
const run = (env, sql, ...a) => env.DB.prepare(sql).bind(...a).run();

async function audit(env, { licenseId = null, userId = null, app = null, event, detail = null, actor = "system" }) {
  await run(env, "INSERT INTO license_events (id,license_id,user_id,app,event,detail_json,actor,created_at) VALUES (?,?,?,?,?,?,?,?)",
    newId("evt"), licenseId, userId, app, event, detail ? JSON.stringify(detail) : null, actor, Date.now());
}


// ---------- Laporkan Bug ----------
// Email tujuan hanya dibaca dari settings D1 (diisi admin) dan hanya dipakai
// server saat mengirim; tidak pernah masuk response publik / dialog aplikasi.
async function getSetting(env, key) {
  const row = await first(env, "SELECT value FROM settings WHERE key=?", key);
  return row && row.value ? String(row.value) : "";
}
function bugSenderConfigured(env) {
  return !!(env.RESEND_API_KEY && env.BUG_REPORT_FROM_EMAIL);
}
async function sendBugReportEmail(env, report, destination) {
  const lines = [
    "Laporan bug baru dari aplikasi SangKarya.",
    "",
    "Aplikasi: " + report.app + (report.app_version ? " v" + report.app_version : ""),
    "Platform: " + (report.platform || "-"),
    "Waktu kejadian: " + (report.occurred_at ? new Date(report.occurred_at).toISOString() : "-"),
    "ID laporan: " + report.id,
    "",
    "Pesan error:",
    report.error_message,
  ];
  if (report.error_stack) lines.push("", "Stack:", report.error_stack);
  if (report.user_note) lines.push("", "Keterangan pengguna:", report.user_note);
  if (report.image) lines.push("", "Gambar terlampir: " + report.image.name);
  const payload = {
    from: env.BUG_REPORT_FROM_EMAIL,
    to: [destination],
    subject: ("[Bug " + report.app + "] " + report.error_message).slice(0, 180),
    text: lines.join("\n"),
  };
  if (report.image) payload.attachments = [{
    filename: report.image.name, content: report.image.data_base64,
    content_type: report.image.mime,
  }];
  const resp = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + env.RESEND_API_KEY },
    body: JSON.stringify(payload),
  });
  if (!resp.ok) throw new Error("layanan email menolak (HTTP " + resp.status + ")");
}

async function handleBugReport(req, env, ip) {
  const len = Number(req.headers.get("content-length") || 0);
  if (len > 3_500_000) throw err("laporan_terlalu_besar", "Laporan terlalu besar", 413);
  rateLimit(ip, "bug-reports", 30, 60e3, Date.now());
  const report = validateBugReport(await body(req));
  const now = Date.now();
  const dedupeHash = await sha256Hex(
    report.app + "\n" + report.error_message + "\n" + (report.error_stack || "").slice(0, 500));
  // Dedupe: error yang sama dari aplikasi yang sama dalam 10 menit = laporan
  // yang sama (mis. user menekan Kirim dua kali / aplikasi retry).
  const dup = await first(env,
    "SELECT id,status FROM bug_reports WHERE dedupe_hash=? AND created_at>? ORDER BY created_at DESC LIMIT 1",
    dedupeHash, now - 10 * 60e3);
  if (dup) return { ok: true, report_id: dup.id,
    delivery: dup.status === "stored" ? "stored" : "queued_email", duplicate: true };
  // Rate limit persisten per IP (hash bergaram; IP mentah tidak disimpan):
  // maks 10 laporan / 10 menit dan 30 / hari dari satu IP.
  const ipHash = await sha256Hex("bug-report:" + ip + ":" + (env.SESSION_SECRET || "sangid"));
  const recent = await first(env,
    "SELECT COUNT(*) n FROM bug_reports WHERE ip_hash=? AND created_at>?", ipHash, now - 10 * 60e3);
  const daily = await first(env,
    "SELECT COUNT(*) n FROM bug_reports WHERE ip_hash=? AND created_at>?", ipHash, now - 24 * 3600e3);
  if ((recent && recent.n >= 10) || (daily && daily.n >= 30))
    throw err("terlalu_banyak_permintaan", "Terlalu banyak laporan, coba lagi nanti", 429);

  const destination = (await getSetting(env, "bug_report_email")).trim();
  // Jujur soal status: belum ada email tujuan = tersimpan saja; ada email
  // tujuan tetapi layanan kirim belum terkonfigurasi = menunggu email.
  let status = destination ? "queued_email" : "stored";
  const id = newId("bug");
  await run(env,
    `INSERT INTO bug_reports (id,app,app_version,platform,error_message,error_stack,occurred_at,
       user_note,image_name,image_mime,image_size,dedupe_hash,ip_hash,status,created_at,updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    id, report.app, report.app_version, report.platform, report.error_message,
    report.error_stack, report.occurred_at, report.user_note,
    report.image ? report.image.name : null, report.image ? report.image.mime : null,
    report.image ? report.image.size : null, dedupeHash, ipHash, status, now, now);
  if (report.image) {
    const data = report.image.data_base64;
    for (let i = 0, idx = 0; i < data.length; i += 500_000, idx++)
      await run(env, "INSERT INTO bug_report_image_chunks (report_id,idx,data) VALUES (?,?,?)",
        id, idx, data.slice(i, i + 500_000));
  }
  // Kirim sungguhan hanya bila email tujuan DAN layanan kirim terkonfigurasi.
  if (destination && bugSenderConfigured(env)) {
    try {
      await sendBugReportEmail(env, { id, ...report }, destination);
      status = "emailed";
      await run(env, "UPDATE bug_reports SET status='emailed',updated_at=? WHERE id=?", Date.now(), id);
    } catch (e) {
      // Gagal kirim bukan gagal lapor: laporan tetap tersimpan, status menunggu.
      await run(env, "UPDATE bug_reports SET email_error=?,updated_at=? WHERE id=?",
        String(e && e.message || "gagal kirim").slice(0, 300), Date.now(), id);
    }
  }
  // Kontrak publik: hanya ok/report_id/delivery. Email tujuan tidak ikut.
  return { ok: true, report_id: id, delivery: status === "stored" ? "stored" : "queued_email" };
}

function bugReportListView(r) {
  return {
    id: r.id, app: r.app, app_version: r.app_version, platform: r.platform,
    error_message: r.error_message, occurred_at: r.occurred_at, user_note: r.user_note,
    image: r.image_mime ? { name: r.image_name, mime: r.image_mime, size: r.image_size } : null,
    status: r.status, email_error: r.email_error,
    read_at: r.read_at, resolved_at: r.resolved_at,
    created_at: r.created_at, updated_at: r.updated_at,
  };
}

async function requireUser(req, env) {
  const m = /^Bearer (.+)$/.exec(req.headers.get("authorization") || "");
  if (!m) throw err("belum_login", "Silakan login dulu", 401);
  const payload = await verifySessionJwt(m[1], env.SESSION_SECRET, Math.floor(Date.now() / 1000));
  const user = await first(env, "SELECT * FROM users WHERE id=?", payload.sub);
  if (!user) throw err("belum_login", "Sesi tidak dikenal", 401);
  return user;
}
async function requireAdmin(req, env) {
  const user = await requireUser(req, env);
  const emails = (env.ADMIN_EMAILS || "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  const row = await first(env, "SELECT user_id FROM admin_users WHERE user_id=?", user.id);
  if (!row && !emails.includes(String(user.email).toLowerCase()))
    throw err("bukan_admin", "SangID hanya bisa dibuka oleh Admin", 403);
  return user;
}

async function issueSession(env, user, familyId = null) {
  const nowSec = Math.floor(Date.now() / 1000);
  const access = await signSessionJwt({ sub: user.id, email: user.email, iat: nowSec, exp: nowSec + SESSION_TTL_SEC }, env.SESSION_SECRET);
  const refresh = randomToken(32);
  await run(env, "INSERT INTO refresh_tokens (id,user_id,token_hash,family_id,expires_at,created_at) VALUES (?,?,?,?,?,?)",
    newId("rt"), user.id, await sha256Hex(refresh), familyId || newId("fam"), Date.now() + REFRESH_TTL_MS, Date.now());
  return { access_token: access, refresh_token: refresh, token_type: "Bearer", expires_in: SESSION_TTL_SEC };
}

async function ensureOwnerLicenses(env, user) {
  const owners = (env.OWNER_EMAILS || "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (!owners.includes(String(user.email).toLowerCase())) return;
  const now = Date.now();
  await run(env, "UPDATE users SET is_owner=1 WHERE id=?", user.id);
  for (const app of APPS) {
    await run(env,
      `INSERT INTO licenses (id,user_id,app,plan,billing,status,is_founder,is_owner_demo,paid_amount,period_start,period_end,early_access,created_at,updated_at)
       VALUES (?,?,?,'premium','lifetime','active',0,1,0,?,NULL,1,?,?)
       ON CONFLICT(user_id,app) DO UPDATE SET plan='premium',billing='lifetime',status='active',is_owner_demo=1,period_end=NULL,early_access=1,updated_at=excluded.updated_at`,
      newId("lic"), user.id, app, now, now, now);
  }
}

function publicUser(u) { return { id: u.id, email: u.email, name: u.name, picture: u.picture, is_owner: !!u.is_owner }; }

async function licenseView(env, lic, deviceId = null) {
  const nowSec = Math.floor(Date.now() / 1000);
  const active = lic.status === "active" && (!lic.period_end || lic.period_end > Date.now());
  let entitlement = null;
  if (env.ENTITLEMENT_PRIVATE_KEY) {
    entitlement = await signEntitlement({
      sub: lic.user_id, app: lic.app, plan: lic.plan, billing: lic.billing,
      features: active ? featuresFor(lic.app, lic.plan) : [],
      status: active ? "active" : lic.status,
      is_founder: !!lic.is_founder, is_owner_demo: !!lic.is_owner_demo,
      early_access: !!lic.early_access, device: deviceId,
      // Kebijakan: lisensi habis -> data lama tetap bisa dilihat/diekspor.
      data_access: "read-export",
      license_exp: lic.period_end ? Math.floor(lic.period_end / 1000) : null,
      iat: nowSec, exp: nowSec + ENTITLEMENT_TTL_SEC,
    }, env.ENTITLEMENT_PRIVATE_KEY);
  }
  return {
    app: lic.app, plan: lic.plan, billing: lic.billing, status: active ? "active" : lic.status,
    is_founder: !!lic.is_founder, is_owner_demo: !!lic.is_owner_demo, early_access: !!lic.early_access,
    period_start: lic.period_start, period_end: lic.period_end,
    ...(SINGLE_DEVICE_APPS.includes(lic.app) ? {} : { device_limit: deviceLimit(lic.app, lic.plan) }),
    features: active ? featuresFor(lic.app, lic.plan) : [],
    entitlement_token: entitlement,
  };
}

async function founderState(env, app, now) {
  const promo = await first(env, "SELECT * FROM promo WHERE id=1");
  const slots = await first(env, "SELECT * FROM promo_slots WHERE app=?", app);
  const inWindow = promo && promo.founder_starts_at && promo.founder_ends_at &&
    now >= promo.founder_starts_at && now <= promo.founder_ends_at;
  // Slot yang sedang direservasi order pending Founder belum kedaluwarsa ikut dihitung.
  const reserved = await first(env,
    "SELECT COUNT(*) AS n FROM orders WHERE app=? AND is_founder=1 AND status='pending' AND expires_at>?",
    app, now);
  const remaining = slots ? slots.slot_limit - slots.claimed - (reserved ? reserved.n : 0) : 0;
  return { active: !!inWindow && remaining > 0, remaining: Math.max(0, remaining), ends_at: promo ? promo.founder_ends_at : null };
}

async function activateLicense(env, order, actor = "payment") {
  const now = Date.now();
  const existing = await first(env, "SELECT * FROM licenses WHERE user_id=? AND app=?", order.user_id, order.app);
  let period;
  if (order.billing === "lifetime") period = { start: now, end: null };
  else if (existing && existing.billing !== "lifetime" && existing.plan === order.plan &&
           existing.period_end && existing.period_end > now && order.credit === 0) {
    // Perpanjang subscription yang sama: sambung dari akhir periode berjalan.
    period = periodFor(order.billing, existing.period_end);
    period.start = existing.period_start;
  } else period = periodFor(order.billing, now);

  const early = order.billing === "lifetime" && order.app === "vizel" ? 1 : 0; // Early Access: bundle Lifetime VIZEL
  const paidAmount = order.billing === "lifetime"
    ? ((existing && existing.billing === "lifetime" ? existing.paid_amount : 0) + order.amount)
    : order.amount;
  const id = existing ? existing.id : newId("lic");
  await run(env,
    `INSERT INTO licenses (id,user_id,app,plan,billing,status,is_founder,is_owner_demo,paid_amount,period_start,period_end,early_access,created_at,updated_at)
     VALUES (?,?,?,?,?,'active',?,0,?,?,?,?,?,?)
     ON CONFLICT(user_id,app) DO UPDATE SET plan=excluded.plan,billing=excluded.billing,status='active',
       is_founder=MAX(licenses.is_founder,excluded.is_founder),paid_amount=excluded.paid_amount,
       period_start=excluded.period_start,period_end=excluded.period_end,
       early_access=MAX(licenses.early_access,excluded.early_access),updated_at=excluded.updated_at`,
    id, order.user_id, order.app, order.plan, order.billing, order.is_founder,
    paidAmount, period.start, period.end, early, now, now);
  await audit(env, { licenseId: id, userId: order.user_id, app: order.app, event: "license.activated",
    detail: { order_id: order.id, plan: order.plan, billing: order.billing, amount: order.amount, founder: !!order.is_founder }, actor });
  return id;
}

async function handleMidtransWebhook(req, env) {
  const payload = await body(req);
  const orderId = need(payload.order_id, "order_id");
  const statusCode = String(need(payload.status_code, "status_code"));
  const gross = String(need(payload.gross_amount, "gross_amount"));
  const signature = String(need(payload.signature_key, "signature_key"));
  const expected = await midtransSignature(orderId, statusCode, gross, env.MIDTRANS_SERVER_KEY || "");
  if (!timingSafeEqual(expected, signature.toLowerCase()))
    throw err("signature_tidak_valid", "Signature webhook tidak valid", 403);

  const order = await first(env, "SELECT * FROM orders WHERE id=?", orderId);
  if (!order) throw err("order_tidak_ditemukan", "Order tidak ditemukan", 404);
  // Cocokkan nominal: gross_amount Midtrans format "99000.00".
  if (Math.round(parseFloat(gross)) !== order.amount)
    throw err("nominal_tidak_cocok", "Nominal pembayaran tidak cocok dengan order", 400);

  const txStatus = String(payload.transaction_status || "");
  const txId = payload.transaction_id ? String(payload.transaction_id) : null;
  // Idempotensi: catat event unik; bila sudah pernah diproses, berhenti.
  const ins = await run(env,
    "INSERT OR IGNORE INTO webhook_events (id,provider,order_id,transaction_id,transaction_status,status_code,gross_amount,payload_json,processed,created_at) VALUES (?,?,?,?,?,?,?,?,0,?)",
    newId("wh"), "midtrans", orderId, txId, txStatus, statusCode, gross, JSON.stringify(payload), Date.now());
  const inserted = ins && ins.meta && ins.meta.changes > 0;
  if (!inserted) return { ok: true, duplicate: true };

  const now = Date.now();
  const fraudOk = !payload.fraud_status || payload.fraud_status === "accept";
  if ((txStatus === "settlement" || txStatus === "capture") && fraudOk) {
    if (order.status !== "paid") {
      // Klaim slot Founder atomik, sekali saja per order.
      if (order.is_founder && !order.founder_claimed) {
        const claim = await run(env,
          "UPDATE promo_slots SET claimed=claimed+1 WHERE app=? AND claimed<slot_limit", order.app);
        const claimedOk = claim && claim.meta && claim.meta.changes > 0;
        await run(env, "UPDATE orders SET founder_claimed=1 WHERE id=?", order.id);
        if (!claimedOk)
          await audit(env, { userId: order.user_id, app: order.app, event: "founder.slot_penuh_saat_bayar",
            detail: { order_id: order.id }, actor: "webhook" });
      }
      await run(env, "UPDATE orders SET status='paid',paid_at=?,updated_at=? WHERE id=?", now, now, order.id);
      order.status = "paid";
      await activateLicense(env, order, "webhook");
    }
  } else if (["deny", "cancel", "expire", "failure"].includes(txStatus)) {
    if (order.status === "pending")
      await run(env, "UPDATE orders SET status=?,updated_at=? WHERE id=?",
        txStatus === "expire" ? "expired" : "failed", now, order.id);
    // Gagal/kedaluwarsa tidak mengubah lisensi.
  } else if (["refund", "partial_refund", "chargeback", "partial_chargeback"].includes(txStatus)) {
    // Kebijakan: refund/chargeback penuh mencabut lisensi dari order itu;
    // parsial hanya ditandai untuk ditinjau admin.
    const full = txStatus === "refund" || txStatus === "chargeback";
    await run(env, "UPDATE orders SET status=?,updated_at=? WHERE id=?",
      txStatus.includes("chargeback") ? "chargeback" : "refunded", now, order.id);
    if (full) {
      await run(env, "UPDATE licenses SET status='revoked',updated_at=? WHERE user_id=? AND app=? AND is_owner_demo=0",
        now, order.user_id, order.app);
    }
    await audit(env, { userId: order.user_id, app: order.app, event: "payment." + txStatus,
      detail: { order_id: order.id, full }, actor: "webhook" });
  }
  await run(env, "UPDATE webhook_events SET processed=1 WHERE provider='midtrans' AND order_id=? AND transaction_status=?",
    orderId, txStatus);
  return { ok: true };
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";
    // Laporan bug boleh dikirim dari origin aplikasi mana pun (tanpa login/
    // kredensial); endpoint lain tetap allowlist CORS_ORIGINS.
    const cors = path === "/bug-reports"
      ? { "access-control-allow-origin": "*", "access-control-allow-methods": "POST,OPTIONS",
          "access-control-allow-headers": "content-type" }
      : corsHeaders(req, env);
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    const ip = req.headers.get("cf-connecting-ip") || "local";
    try {
      // ---------- publik ----------
      if (path === "/health") return json({ ok: true, service: "sangid-backend", time: new Date().toISOString() }, 200, cors);
      if (path === "/.well-known/entitlement-keys")
        return json({ keys: [{ kid: "sangid-1", alg: "EdDSA", public_key_raw_b64url: env.ENTITLEMENT_PUBLIC_KEY || null }] }, 200, cors);
      if (path === "/catalog" && req.method === "GET") {
        const rows = await all(env, "SELECT * FROM plans ORDER BY app, plan");
        const now = Date.now();
        const apps = {};
        for (const app of APPS) {
          const f = await founderState(env, app, now);
          apps[app] = { name: CATALOG[app].name, subscription: CATALOG[app].subscription,
            founder: f, plans: {} };
        }
        for (const r of rows) apps[r.app].plans[r.plan] = {
          lifetime_founder: r.lifetime_founder_price, lifetime_normal: r.lifetime_normal_price,
          monthly: r.monthly_price, yearly: r.monthly_price ? r.monthly_price * 10 : null,
          ...(SINGLE_DEVICE_APPS.includes(r.app) ? {} : { device_limit: deviceLimit(r.app, r.plan) }), features: featuresFor(r.app, r.plan),
          free: !!CATALOG[r.app].plans[r.plan]?.free, bundle: !!CATALOG[r.app].plans[r.plan]?.bundle,
          ...(r.app === "gencumasi" ? { quota_per_month: GENCUMASI_QUOTA[r.plan] } : {}),
        };
        return json({ apps }, 200, cors);
      }

      // ---------- laporan bug (publik, tanpa login) ----------
      if (path === "/bug-reports" && req.method === "POST")
        return json(await handleBugReport(req, env, ip), 201, cors);

      // ---------- auth Google ----------
      if (path === "/auth/google" && req.method === "POST") {
        rateLimit(ip, "auth", 20, 60e3, Date.now());
        const { id_token } = await body(req);
        need(id_token, "id_token");
        const clientIds = (env.GOOGLE_CLIENT_IDS || "").split(",").map((s) => s.trim()).filter(Boolean);
        const claims = await verifyGoogleIdToken(id_token, clientIds, async () => {
          const r = await fetch("https://www.googleapis.com/oauth2/v3/certs");
          if (!r.ok) throw err("google_jwks_gagal", "Tidak bisa mengambil kunci Google", 502);
          return r.json();
        }, Math.floor(Date.now() / 1000));
        if (claims.email && claims.email_verified === false)
          throw err("email_belum_terverifikasi", "Email Google belum terverifikasi", 403);
        const now = Date.now();
        let user = await first(env, "SELECT * FROM users WHERE google_sub=?", claims.sub);
        if (!user) {
          const id = newId("usr");
          await run(env, "INSERT INTO users (id,google_sub,email,name,picture,created_at,updated_at) VALUES (?,?,?,?,?,?,?)",
            id, claims.sub, claims.email || "", claims.name || null, claims.picture || null, now, now);
          user = await first(env, "SELECT * FROM users WHERE id=?", id);
        } else {
          await run(env, "UPDATE users SET email=?,name=?,picture=?,updated_at=? WHERE id=?",
            claims.email || user.email, claims.name || user.name, claims.picture || user.picture, now, user.id);
          user = await first(env, "SELECT * FROM users WHERE id=?", user.id);
        }
        await ensureOwnerLicenses(env, user);
        user = await first(env, "SELECT * FROM users WHERE id=?", user.id);
        return json({ user: publicUser(user), ...(await issueSession(env, user)) }, 200, cors);
      }
      if (path === "/auth/refresh" && req.method === "POST") {
        rateLimit(ip, "refresh", 30, 60e3, Date.now());
        const { refresh_token } = await body(req);
        need(refresh_token, "refresh_token");
        const row = await first(env, "SELECT * FROM refresh_tokens WHERE token_hash=?", await sha256Hex(refresh_token));
        if (!row || row.expires_at < Date.now()) throw err("refresh_tidak_valid", "Sesi berakhir, login lagi", 401);
        if (row.revoked_at) {
          // Token lama dipakai lagi = kemungkinan dicuri: cabut satu keluarga.
          await run(env, "UPDATE refresh_tokens SET revoked_at=? WHERE family_id=? AND revoked_at IS NULL", Date.now(), row.family_id);
          throw err("refresh_tidak_valid", "Sesi berakhir, login lagi", 401);
        }
        await run(env, "UPDATE refresh_tokens SET revoked_at=? WHERE id=?", Date.now(), row.id);
        const user = await first(env, "SELECT * FROM users WHERE id=?", row.user_id);
        return json({ user: publicUser(user), ...(await issueSession(env, user, row.family_id)) }, 200, cors);
      }
      if (path === "/auth/logout" && req.method === "POST") {
        const { refresh_token } = await body(req);
        if (refresh_token)
          await run(env, "UPDATE refresh_tokens SET revoked_at=? WHERE token_hash=?", Date.now(), await sha256Hex(refresh_token));
        return json({ ok: true }, 200, cors);
      }

      // ---------- webhook (tanpa sesi, diverifikasi signature) ----------
      if (path === "/webhooks/midtrans" && req.method === "POST")
        return json(await handleMidtransWebhook(req, env), 200, cors);

      // ---------- admin ----------
      if (path.startsWith("/admin/")) {
        const admin = await requireAdmin(req, env);
        if (path === "/admin/summary" && req.method === "GET") {
          const paid = await first(env, "SELECT COUNT(*) n, COALESCE(SUM(amount),0) total FROM orders WHERE status='paid'");
          const subs = await all(env, "SELECT app,plan,billing,COUNT(*) n FROM licenses WHERE status='active' AND is_owner_demo=0 GROUP BY app,plan,billing");
          const slots = await all(env, "SELECT * FROM promo_slots");
          let mrr = 0;
          for (const s of subs) {
            const row = await first(env, "SELECT monthly_price FROM plans WHERE app=? AND plan=?", s.app, s.plan);
            if (row && row.monthly_price && s.billing === "monthly") mrr += row.monthly_price * s.n;
            if (row && row.monthly_price && s.billing === "yearly") mrr += Math.round((row.monthly_price * 10 * s.n) / 12);
          }
          const bugUnread = await first(env, "SELECT COUNT(*) n FROM bug_reports WHERE read_at IS NULL AND resolved_at IS NULL");
          const bugQueued = await first(env, "SELECT COUNT(*) n FROM bug_reports WHERE status='queued_email'");
          return json({ paid_orders: paid.n, revenue_total: paid.total, mrr_estimate: mrr, active_licenses: subs, founder_slots: slots,
            bug_reports_unread: bugUnread ? bugUnread.n : 0,
            bug_reports_queued_email: bugQueued ? bugQueued.n : 0 }, 200, cors);
        }
        if (path === "/admin/customers" && req.method === "GET") {
          const q = "%" + (url.searchParams.get("q") || "") + "%";
          const rows = await all(env, "SELECT id,email,name,picture,is_owner,created_at FROM users WHERE email LIKE ? OR name LIKE ? ORDER BY created_at DESC LIMIT 100", q, q);
          return json({ customers: rows }, 200, cors);
        }
        const custMatch = /^\/admin\/customers\/([^/]+)$/.exec(path);
        if (custMatch && req.method === "GET") {
          const user = await first(env, "SELECT * FROM users WHERE id=?", custMatch[1]);
          if (!user) throw err("customer_tidak_ditemukan", "Customer tidak ditemukan", 404);
          const licenses = await all(env, "SELECT * FROM licenses WHERE user_id=?", user.id);
          const orders = await all(env, "SELECT * FROM orders WHERE user_id=? ORDER BY created_at DESC LIMIT 50", user.id);
          return json({ customer: publicUser(user), licenses, orders }, 200, cors);
        }
        if (path === "/admin/licenses/grant" && req.method === "POST") {
          const b = await body(req);
          need(b.user_id, "user_id"); need(b.app, "app"); need(b.plan, "plan");
          if (!APPS.includes(b.app) || !CATALOG[b.app].plans[b.plan]) throw err("input_tidak_valid", "App/paket tidak dikenal untuk aplikasi ini");
          const billing = b.billing || "lifetime";
          const now = Date.now();
          const period = periodFor(billing, now);
          const id = newId("lic");
          await run(env,
            `INSERT INTO licenses (id,user_id,app,plan,billing,status,is_founder,paid_amount,period_start,period_end,early_access,created_at,updated_at)
             VALUES (?,?,?,?,?,'active',?,0,?,?,?,?,?)
             ON CONFLICT(user_id,app) DO UPDATE SET plan=excluded.plan,billing=excluded.billing,status='active',
               period_start=excluded.period_start,period_end=excluded.period_end,updated_at=excluded.updated_at`,
            id, b.user_id, b.app, b.plan, billing, b.is_founder ? 1 : 0, period.start, period.end,
            billing === "lifetime" && b.app === "vizel" ? 1 : 0, now, now);
          await audit(env, { userId: b.user_id, app: b.app, event: "license.granted_manual",
            detail: { plan: b.plan, billing }, actor: "admin:" + admin.email });
          return json({ ok: true }, 200, cors);
        }
        const revokeMatch = /^\/admin\/licenses\/([^/]+)\/revoke$/.exec(path);
        if (revokeMatch && req.method === "POST") {
          const lic = await first(env, "SELECT * FROM licenses WHERE id=?", revokeMatch[1]);
          if (!lic) throw err("lisensi_tidak_ditemukan", "Lisensi tidak ditemukan", 404);
          await run(env, "UPDATE licenses SET status='revoked',updated_at=? WHERE id=?", Date.now(), lic.id);
          await audit(env, { licenseId: lic.id, userId: lic.user_id, app: lic.app, event: "license.revoked_manual", actor: "admin:" + admin.email });
          return json({ ok: true }, 200, cors);
        }
        const planMatch = /^\/admin\/catalog\/([^/]+)\/([^/]+)$/.exec(path);
        if (planMatch && req.method === "PUT") {
          const b = await body(req);
          if (!CATALOG[planMatch[1]] || !CATALOG[planMatch[1]].plans[planMatch[2]])
            throw err("input_tidak_valid", "App/paket tidak dikenal untuk aplikasi ini");
          await run(env, "UPDATE plans SET lifetime_founder_price=?,lifetime_normal_price=?,monthly_price=? WHERE app=? AND plan=?",
            b.lifetime_founder_price ?? null, b.lifetime_normal_price ?? null,
            b.monthly_price ?? null, planMatch[1], planMatch[2]);
          await audit(env, { app: planMatch[1], event: "catalog.updated", detail: { plan: planMatch[2], ...b }, actor: "admin:" + admin.email });
          return json({ ok: true }, 200, cors);
        }
        if (path === "/admin/promo" && req.method === "PUT") {
          const b = await body(req);
          await run(env, "UPDATE promo SET founder_starts_at=?,founder_ends_at=?,updated_at=? WHERE id=1",
            b.founder_starts_at ?? null, b.founder_ends_at ?? null, Date.now());
          if (b.slots) for (const [app, limit] of Object.entries(b.slots))
            await run(env, "UPDATE promo_slots SET slot_limit=? WHERE app=?", limit, app);
          await audit(env, { event: "promo.updated", detail: b, actor: "admin:" + admin.email });
          return json({ ok: true }, 200, cors);
        }

        if (path === "/admin/settings" && req.method === "GET") {
          const email = await getSetting(env, "bug_report_email");
          return json({ settings: { bug_report_email: email }, bug_report_email: email,
            email_delivery_configured: !!(email && bugSenderConfigured(env)),
            sender_configured: bugSenderConfigured(env) }, 200, cors);
        }
        if (path === "/admin/settings" && req.method === "PUT") {
          const b = await body(req);
          const raw = b.bug_report_email ?? (b.settings && b.settings.bug_report_email);
          if (raw === undefined) throw err("input_kurang", "Field wajib: bug_report_email");
          const email = String(raw).trim();
          if (email && !isValidEmail(email))
            throw err("email_tidak_valid", "Format email laporan bug tidak valid");
          await run(env,
            `INSERT INTO settings (key,value,updated_at,updated_by) VALUES ('bug_report_email',?,?,?)
             ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at,updated_by=excluded.updated_by`,
            email, Date.now(), admin.email);
          // Audit tanpa menyalin alamat emailnya.
          await audit(env, { event: "settings.bug_report_email_updated",
            detail: { has_email: !!email }, actor: "admin:" + admin.email });
          return json({ ok: true, settings: { bug_report_email: email }, bug_report_email: email,
            email_delivery_configured: !!(email && bugSenderConfigured(env)),
            sender_configured: bugSenderConfigured(env) }, 200, cors);
        }
        if (path === "/admin/bug-reports" && req.method === "GET") {
          const limit = Math.min(200, Math.max(1, Number(url.searchParams.get("limit") || 50) || 50));
          const offset = Math.max(0, Number(url.searchParams.get("offset") || 0) || 0);
          const where = [], args = [];
          if (url.searchParams.get("app")) { where.push("app=?"); args.push(url.searchParams.get("app")); }
          if (url.searchParams.get("status")) { where.push("status=?"); args.push(url.searchParams.get("status")); }
          if (url.searchParams.get("unread") === "1") where.push("read_at IS NULL AND resolved_at IS NULL");
          const rows = await all(env,
            "SELECT * FROM bug_reports" + (where.length ? " WHERE " + where.join(" AND ") : "") +
            " ORDER BY created_at DESC LIMIT ? OFFSET ?", ...args, limit, offset);
          return json({ bug_reports: rows.map(bugReportListView) }, 200, cors);
        }
        const bugMatch = /^\/admin\/bug-reports\/([^/]+)$/.exec(path);
        if (bugMatch && req.method === "GET") {
          const r = await first(env, "SELECT * FROM bug_reports WHERE id=?", bugMatch[1]);
          if (!r) throw err("laporan_tidak_ditemukan", "Laporan bug tidak ditemukan", 404);
          let image = null;
          if (r.image_mime) {
            const chunks = await all(env,
              "SELECT data FROM bug_report_image_chunks WHERE report_id=? ORDER BY idx", r.id);
            image = { name: r.image_name, mime: r.image_mime, size: r.image_size,
              data_base64: chunks.map((c) => c.data).join("") };
          }
          return json({ bug_report: { ...bugReportListView(r), error_stack: r.error_stack, image } }, 200, cors);
        }
        const bugAction = /^\/admin\/bug-reports\/([^/]+)\/(read|resolve)$/.exec(path);
        if (bugAction && req.method === "POST") {
          const r = await first(env, "SELECT id FROM bug_reports WHERE id=?", bugAction[1]);
          if (!r) throw err("laporan_tidak_ditemukan", "Laporan bug tidak ditemukan", 404);
          const b = await body(req).catch(() => ({}));
          const nowMs = Date.now();
          if (bugAction[2] === "read") {
            const readAt = b.read === false ? null : nowMs;
            await run(env, "UPDATE bug_reports SET read_at=?,updated_at=? WHERE id=?", readAt, nowMs, r.id);
            return json({ ok: true, read_at: readAt }, 200, cors);
          }
          const resolvedAt = b.resolved === false ? null : nowMs;
          await run(env, "UPDATE bug_reports SET resolved_at=?,read_at=COALESCE(read_at,?),updated_at=? WHERE id=?",
            resolvedAt, resolvedAt, nowMs, r.id);
          return json({ ok: true, resolved_at: resolvedAt }, 200, cors);
        }
        throw err("tidak_ditemukan", "Endpoint admin tidak ditemukan", 404);
      }

      // ---------- customer (perlu login) ----------
      const user = await requireUser(req, env);
      if (path === "/me" && req.method === "GET") return json({ user: publicUser(user) }, 200, cors);
      if (path === "/me/licenses" && req.method === "GET") {
        const rows = await all(env, "SELECT * FROM licenses WHERE user_id=? ORDER BY app", user.id);
        const out = [];
        for (const lic of rows) out.push(await licenseView(env, lic));
        return json({ licenses: out }, 200, cors);
      }
      if (path === "/licenses/activate-device" && req.method === "POST") {
        const b = await body(req);
        need(b.app, "app"); need(b.device_id, "device_id");
        const lic = await first(env, "SELECT * FROM licenses WHERE user_id=? AND app=?", user.id, b.app);
        if (!lic || lic.status !== "active" || (lic.period_end && lic.period_end < Date.now()))
          throw err("lisensi_tidak_aktif", "Lisensi aplikasi ini belum aktif", 403);
        const existing = await first(env, "SELECT * FROM devices WHERE user_id=? AND app=? AND device_id=?", user.id, b.app, b.device_id);
        if (!existing) {
          const count = await first(env, "SELECT COUNT(*) n FROM devices WHERE user_id=? AND app=?", user.id, b.app);
          if (count.n >= deviceLimit(b.app, lic.plan))
            throw err("batas_perangkat", SINGLE_DEVICE_APPS.includes(b.app) ? "Akun ini sudah aktif di perangkat lain. Lepas perangkat lama dulu untuk pindah." : "Batas perangkat paket " + lic.plan + " sudah penuh (" + deviceLimit(b.app, lic.plan) + ")", 403);
          await run(env, "INSERT INTO devices (id,user_id,app,device_id,device_name,last_seen_at,created_at) VALUES (?,?,?,?,?,?,?)",
            newId("dev"), user.id, b.app, b.device_id, b.device_name || null, Date.now(), Date.now());
        } else {
          await run(env, "UPDATE devices SET last_seen_at=?,device_name=? WHERE id=?", Date.now(), b.device_name || existing.device_name, existing.id);
        }
        return json({ license: await licenseView(env, lic, b.device_id) }, 200, cors);
      }
      if (path === "/devices" && req.method === "GET") {
        const rows = await all(env, "SELECT app,device_id,device_name,last_seen_at,created_at FROM devices WHERE user_id=? ORDER BY app,created_at", user.id);
        return json({ devices: rows }, 200, cors);
      }
      if (path === "/devices/remove" && req.method === "POST") {
        const b = await body(req);
        await run(env, "DELETE FROM devices WHERE user_id=? AND app=? AND device_id=?", user.id, need(b.app, "app"), need(b.device_id, "device_id"));
        return json({ ok: true }, 200, cors);
      }

      // ---------- order / checkout Midtrans ----------
      if (path === "/orders" && req.method === "POST") {
        rateLimit(ip, "orders", 20, 60e3, Date.now());
        const b = await body(req);
        const app = need(b.app, "app"), plan = need(b.plan, "plan"), billing = need(b.billing, "billing");
        if (!APPS.includes(app) || !CATALOG[app].plans[plan]) throw err("input_tidak_valid", "App/paket tidak dikenal untuk aplikasi ini");
        const now = Date.now();
        const planRow = await first(env, "SELECT * FROM plans WHERE app=? AND plan=?", app, plan);
        const current = await first(env, "SELECT * FROM licenses WHERE user_id=? AND app=? AND status='active'", user.id, app);
        const founder = (billing === "lifetime" || app === "gencumasi") ? await founderState(env, app, now) : { active: false };
        const price = computePrice({
          app, plan, billing, founderActive: founder.active, now,
          planPrices: { lifetime: planRow.lifetime_founder_price === null ? null
              : [planRow.lifetime_founder_price, planRow.lifetime_normal_price],
              monthly: planRow.monthly_price, free: !!CATALOG[app].plans[plan].free },
          current: current && !current.is_owner_demo ? {
            plan: current.plan, billing: current.billing, paidAmount: current.paid_amount,
            periodStart: current.period_start, periodEnd: current.period_end || now,
          } : null,
        });
        const orderId = "SANGID-" + now.toString(36).toUpperCase() + "-" + randomToken(6).toUpperCase();
        const expires = now + ORDER_TTL_MS;
        await run(env,
          `INSERT INTO orders (id,user_id,app,plan,billing,list_price,credit,amount,is_founder,status,expires_at,created_at,updated_at)
           VALUES (?,?,?,?,?,?,?,?,?,'pending',?,?,?)`,
          orderId, user.id, app, plan, billing, price.listPrice, price.credit, price.amount,
          price.founder ? 1 : 0, expires, now, now);

        if (price.amount === 0) {
          // Kredit menutup penuh: aktifkan tanpa pembayaran.
          await run(env, "UPDATE orders SET status='paid',paid_at=?,updated_at=? WHERE id=?", now, now, orderId);
          const order = await first(env, "SELECT * FROM orders WHERE id=?", orderId);
          await activateLicense(env, order, "credit");
          return json({ order_id: orderId, amount: 0, status: "paid", ...price }, 201, cors);
        }
        if (!env.MIDTRANS_SERVER_KEY)
          throw err("pembayaran_belum_dikonfigurasi", "Pembayaran belum dikonfigurasi di server", 503);
        const isProd = String(env.MIDTRANS_IS_PRODUCTION || "false") === "true";
        const snapUrl = isProd ? "https://app.midtrans.com/snap/v1/transactions"
                               : "https://app.sandbox.midtrans.com/snap/v1/transactions";
        const resp = await fetch(snapUrl, {
          method: "POST",
          headers: {
            "content-type": "application/json", accept: "application/json",
            authorization: "Basic " + btoa(env.MIDTRANS_SERVER_KEY + ":"),
          },
          body: JSON.stringify({
            transaction_details: { order_id: orderId, gross_amount: price.amount },
            item_details: [{ id: app + "-" + plan + "-" + billing, price: price.amount, quantity: 1,
              name: (CATALOG[app].name + " " + plan + " " + billing).slice(0, 50) }],
            customer_details: { first_name: user.name || "Customer", email: user.email },
            expiry: { unit: "hours", duration: 24 },
            callbacks: env.PAYMENT_FINISH_URL ? { finish: env.PAYMENT_FINISH_URL } : undefined,
          }),
        });
        const snap = await resp.json().catch(() => ({}));
        if (!resp.ok || !snap.token) {
          await run(env, "UPDATE orders SET status='failed',updated_at=? WHERE id=?", Date.now(), orderId);
          throw err("midtrans_gagal", "Gagal membuat transaksi pembayaran", 502);
        }
        await run(env, "UPDATE orders SET snap_token=?,redirect_url=?,updated_at=? WHERE id=?",
          snap.token, snap.redirect_url || null, Date.now(), orderId);
        return json({ order_id: orderId, amount: price.amount, list_price: price.listPrice,
          credit: price.credit, founder: price.founder, status: "pending",
          snap_token: snap.token, redirect_url: snap.redirect_url, expires_at: expires }, 201, cors);
      }
      const orderMatch = /^\/orders\/([^/]+)$/.exec(path);
      if (orderMatch && req.method === "GET") {
        const order = await first(env, "SELECT * FROM orders WHERE id=? AND user_id=?", orderMatch[1], user.id);
        if (!order) throw err("order_tidak_ditemukan", "Order tidak ditemukan", 404);
        return json({ order: { id: order.id, app: order.app, plan: order.plan, billing: order.billing,
          amount: order.amount, status: order.status, founder: !!order.is_founder,
          redirect_url: order.redirect_url, expires_at: order.expires_at, paid_at: order.paid_at } }, 200, cors);
      }

      // ---------- kuota Gencumasi ----------
      if (path.startsWith("/usage/gencumasi/")) {
        const lic = await first(env, "SELECT * FROM licenses WHERE user_id=? AND app='gencumasi' AND status='active'", user.id);
        if (!lic || (lic.period_end && lic.period_end < Date.now()))
          throw err("lisensi_tidak_aktif", "Lisensi Gencumasi belum aktif", 403);
        const quota = GENCUMASI_QUOTA[lic.plan];
        const month = monthKey(Date.now());
        if (path === "/usage/gencumasi" && req.method === "GET") {
          const row = await first(env, "SELECT used FROM gencumasi_usage WHERE user_id=? AND month=?", user.id, month);
          const used = row ? row.used : 0;
          return json({ month, plan: lic.plan, quota, used, remaining: Math.max(0, quota - used) }, 200, cors);
        }
        if (path === "/usage/gencumasi/reserve" && req.method === "POST") {
          // Atomik: naikkan used hanya bila masih di bawah kuota.
          await run(env, "INSERT OR IGNORE INTO gencumasi_usage (user_id,month,used) VALUES (?,?,0)", user.id, month);
          const upd = await run(env,
            "UPDATE gencumasi_usage SET used=used+1 WHERE user_id=? AND month=? AND used<?",
            user.id, month, quota);
          if (!(upd && upd.meta && upd.meta.changes > 0))
            throw err("kuota_habis", "Kuota Gencumasi bulan ini habis untuk paket " + lic.plan, 403);
          const id = newId("res");
          const now = Date.now();
          await run(env, "INSERT INTO usage_reservations (id,user_id,month,status,created_at,updated_at) VALUES (?,?,?,'reserved',?,?)",
            id, user.id, month, now, now);
          const row = await first(env, "SELECT used FROM gencumasi_usage WHERE user_id=? AND month=?", user.id, month);
          return json({ reservation_id: id, month, quota, used: row.used, remaining: Math.max(0, quota - row.used) }, 201, cors);
        }
        if ((path === "/usage/gencumasi/commit" || path === "/usage/gencumasi/release") && req.method === "POST") {
          const b = await body(req);
          const res = await first(env, "SELECT * FROM usage_reservations WHERE id=? AND user_id=?", need(b.reservation_id, "reservation_id"), user.id);
          if (!res) throw err("reservasi_tidak_ditemukan", "Reservasi tidak ditemukan", 404);
          if (res.status !== "reserved") return json({ ok: true, status: res.status, duplicate: true }, 200, cors);
          const next = path.endsWith("commit") ? "committed" : "released";
          await run(env, "UPDATE usage_reservations SET status=?,updated_at=? WHERE id=? AND status='reserved'", next, Date.now(), res.id);
          if (next === "released")
            await run(env, "UPDATE gencumasi_usage SET used=MAX(0,used-1) WHERE user_id=? AND month=?", user.id, res.month);
          return json({ ok: true, status: next }, 200, cors);
        }
      }

      throw err("tidak_ditemukan", "Endpoint tidak ditemukan", 404);
    } catch (e) {
      const status = e.status || 500;
      if (status >= 500) console.error("sangid error", e && e.message);
      return json({ error: { code: e.code || "error_server", message: status >= 500 ? "Terjadi kesalahan di server" : e.message } }, status, cors);
    }
  },
};
