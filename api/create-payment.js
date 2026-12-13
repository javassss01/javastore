// JAVASTORE backend — NexaPayz QRIS proxy (Vercel Serverless Functions, Node, no deps)
// Env vars (diisi di dashboard Vercel, JANGAN taruh di repo / chat):
//   NEXAPAYZ_API_KEY        — API Key dari dashboard NexaPayz
//   NEXAPAYZ_WEBHOOK_SECRET — Secret Webhook dari Profil NexaPayz (untuk api/webhook.js)
// Harga resmi JAVASTORE — dipakai untuk validasi nominal supaya tidak bisa diubah dari browser.
const PRICES = {
  xreg: [5000, 8000, 12000, 15000, 20000, 40000, 70000, 130000],
  phantom: [4000, 6000, 10000, 12000, 18000, 25000, 40000, 80000],
  ch3atgpt: [14000, 36000, 70000, 80000, 200000],
  drip: [4000, 7000, 10000, 15000, 50000, 130000],
  dripclient: [10000, 20000, 45000, 70000, 80000],
  aimhack: [4500, 7000, 12000, 18000, 23000, 35000, 70000, 140000],
  promptbypass: [10000],
  testproduk: [1000],
};

const NEXAPAYZ_API = "https://nexapayz.alluffystore.my.id";

// MAINTENANCE: isi id produk yang lagi maintenance, misal new Set(["xreg"]) —
// request untuk produk itu ditolak supaya tidak bisa beli lewat API langsung.
// Samakan dengan maintenance:true di index.html.
const MAINTENANCE = new Set(["xreg"]);

// DIGITAL: produk file sekali beli (tanpa stok key) — link download muncul
// setelah lunas, bukan key lisensi. Samakan dengan digital:true di index.html.
const DIGITAL = new Set(["promptbypass"]);

const ALLOWED_ORIGINS = ["https://javassss01.github.io", "https://javascheat.my.id", "https://www.javascheat.my.id"];

function supabaseBase() {
  let u = (process.env.SUPABASE_URL || "").trim().replace(/\/+$/, "");
  if (u && !/^https?:\/\//i.test(u)) u = "https://" + u;
  return u;
}
function errDetail(e) {
  const c = e && e.cause;
  return String(e && e.message || e) + (c ? ` [cause: ${c.code || ""} ${c.message || c}]` : "");
}


// Login Google wajib checkout: verifikasi ID token Google di server.
// Aktif hanya kalau env GOOGLE_CLIENT_ID terisi di Vercel. Client ID itu
// publik (juga tampil di frontend), bukan secret.
const crypto = require("crypto");
let googleCertsCache = { at: 0, keys: [] };
async function verifyGoogleUser(idToken) {
  const clientId = (process.env.GOOGLE_CLIENT_ID || "").trim();
  if (!clientId) return null; // login Google belum diaktifkan
  if (!idToken) throw Object.assign(new Error("Login Google wajib sebelum checkout"), { status: 401 });
  const parts = String(idToken).split(".");
  if (parts.length !== 3) throw Object.assign(new Error("Token Google tidak valid"), { status: 401 });
  const decode = (s) => JSON.parse(Buffer.from(s.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8"));
  let header, payload;
  try { header = decode(parts[0]); payload = decode(parts[1]); }
  catch (_) { throw Object.assign(new Error("Token Google tidak valid"), { status: 401 }); }
  if (header.alg !== "RS256" || !header.kid) throw Object.assign(new Error("Token Google tidak valid"), { status: 401 });
  if (payload.aud !== clientId) throw Object.assign(new Error("Token Google bukan untuk website ini"), { status: 401 });
  if (!["accounts.google.com", "https://accounts.google.com"].includes(payload.iss)) throw Object.assign(new Error("Token Google tidak valid"), { status: 401 });
  if (!payload.exp || payload.exp * 1000 <= Date.now()) throw Object.assign(new Error("Sesi login Google kedaluwarsa, login lagi ya"), { status: 401 });
  if (!payload.sub || !(payload.email_verified === true || payload.email_verified === "true")) throw Object.assign(new Error("Email Google belum terverifikasi"), { status: 401 });
  if (Date.now() - googleCertsCache.at > 3600000 || !googleCertsCache.keys.length) {
    const r = await fetch("https://www.googleapis.com/oauth2/v3/certs");
    if (!r.ok) throw new Error("Gagal mengambil sertifikat Google");
    const j = await r.json();
    googleCertsCache = { at: Date.now(), keys: j.keys || [] };
  }
  const jwk = googleCertsCache.keys.find((k) => k.kid === header.kid);
  if (!jwk) throw Object.assign(new Error("Token Google tidak valid"), { status: 401 });
  const key = crypto.createPublicKey({ key: jwk, format: "jwk" });
  const sig = Buffer.from(parts[2].replace(/-/g, "+").replace(/_/g, "/"), "base64");
  const ok = crypto.verify("sha256", Buffer.from(parts[0] + "." + parts[1]), key, sig);
  if (!ok) throw Object.assign(new Error("Token Google tidak valid"), { status: 401 });
  return { sub: payload.sub, email: payload.email || "", name: payload.name || "" };
}

function cors(req, res) {
  if (ALLOWED_ORIGINS.includes(req.headers.origin)) {
    res.setHeader("Access-Control-Allow-Origin", req.headers.origin);
  }
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      try { resolve(body ? JSON.parse(body) : {}); } catch (e) { reject(e); }
    });
    req.on("error", reject);
  });
}

// Anti-spam order: batasi 10x buat QRIS per IP tiap 10 menit.
// Pengaman dasar — tiap instance serverless punya hitungannya sendiri,
// jadi rate limiting Cloudflare tetap jadi lapisan utamanya.
const RATE_LIMIT = { max: 10, windowMs: 10 * 60 * 1000 };
const hits = new Map();
function rateLimited(req) {
  const ip = String(req.headers["x-forwarded-for"] || req.socket?.remoteAddress || "unknown").split(",")[0].trim();
  const now = Date.now();
  const list = (hits.get(ip) || []).filter((t) => now - t < RATE_LIMIT.windowMs);
  list.push(now);
  hits.set(ip, list);
  return list.length > RATE_LIMIT.max;
}

// Supabase (opsional — kalau env var belum diisi, toko tetap jalan manual).
// Dipakai untuk mencatat order + mengecek stok key. Server-side saja.
async function sbCall(path, method, body) {
  const r = await fetch(`${supabaseBase()}/rest/v1/${path}`, {
    method,
    headers: {
      "Content-Type": "application/json",
      apikey: process.env.SUPABASE_SERVICE_ROLE_KEY,
      Authorization: `Bearer ${process.env.SUPABASE_SERVICE_ROLE_KEY}`,
      Prefer: "return=representation",
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(JSON.stringify(data).slice(0, 200));
  return data;
}

// qris_image dari NexaPayz bisa berupa URL absolut atau path relatif
// ("/uploads/qris/..."). Samakan jadi URL absolut untuk frontend.
function absoluteUrl(value) {
  if (!value) return "";
  return value.startsWith("http") ? value : `${NEXAPAYZ_API}${value.startsWith("/") ? "" : "/"}${value}`;
}

module.exports = async (req, res) => {
  cors(req, res);
  if (req.method === "OPTIONS") return res.status(200).end();
  if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });
  if (rateLimited(req)) return res.status(429).json({ error: "Terlalu banyak percobaan, coba lagi beberapa menit lagi" });

  try {
    const { invoice, product, duration, amount, name, wa, idToken } = await readJson(req);
    // Login Google wajib: token diverifikasi server, bukan cuma tombol di browser.
    let googleUser = null;
    try { googleUser = await verifyGoogleUser(idToken); }
    catch (e) { return res.status(e.status || 401).json({ error: e.message }); }

    // Validasi: produk + nominal harus cocok dengan price list resmi.
    const allowed = PRICES[product];
    if (!allowed || !allowed.includes(Number(amount))) {
      return res.status(400).json({ error: "Produk atau nominal tidak valid" });
    }
    if (MAINTENANCE.has(product)) {
      return res.status(503).json({ error: "Produk sedang maintenance" });
    }
    if (!invoice || !name || !wa) {
      return res.status(400).json({ error: "Data pesanan tidak lengkap" });
    }
    if (!process.env.NEXAPAYZ_API_KEY) {
      return res.status(500).json({ error: "Backend belum dikonfigurasi (NEXAPAYZ_API_KEY)" });
    }

    // Stok kosong tidak boleh checkout: cek key AVAILABLE untuk
    // produk+durasi ini SEBELUM bikin invoice NexaPayz, jadi pembeli
    // tidak pernah membayar produk yang key-nya tidak ada. Produk
    // digital (download) tidak pakai stok key.
    if (!DIGITAL.has(product)) {
      let stockRows;
      try {
        stockRows = await sbCall(`licenses?product=eq.${encodeURIComponent(product)}&duration=eq.${encodeURIComponent(duration)}&status=eq.AVAILABLE&select=id&limit=1`, "GET");
      } catch (e) {
        console.warn("Cek stok sebelum invoice gagal:", errDetail(e).slice(0, 300));
        return res.status(503).json({ error: "Stok belum bisa dicek, coba lagi sebentar lagi" });
      }
      if (!Array.isArray(stockRows) || stockRows.length === 0) {
        return res.status(409).json({ error: "Oops! Stok belum ready!" });
      }
    }

    // POST /api/invoice — cara yang direkomendasikan NexaPayz.
    // order_id = nomor invoice JAVASTORE (unik per akun NexaPayz), jadi
    // request ulang dengan invoice yang sama mengembalikan invoice yang
    // sama, bukan bikin QRIS baru. Idempotency-Key memakai invoice yang
    // sama supaya retry jaringan juga aman.
    const r = await fetch(`${NEXAPAYZ_API}/api/invoice`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": process.env.NEXAPAYZ_API_KEY,
        "Idempotency-Key": String(invoice).slice(0, 64),
      },
      body: JSON.stringify({
        amount: Number(amount),
        order_id: String(invoice).slice(0, 64),
        customer_name: String(name).slice(0, 60),
        ...(googleUser && googleUser.email ? { customer_email: googleUser.email.slice(0, 100) } : {}),
        description: `JAVASTORE ${product} ${duration}`.slice(0, 200),
        metadata: { product, duration },
        expiry_minutes: 20, // sama dengan countdown di halaman pembayaran
      }),
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) {
      console.warn("NexaPayz menolak invoice:", r.status, JSON.stringify(data).slice(0, 300));
      return res.status(r.status).json({ error: "NexaPayz menolak request", detail: data.error || data.message || data.code || data });
    }

    const d = data.data || data;
    const transactionId = d.id || d.invoice_id || "";
    const qrisImage = absoluteUrl(d.qris_image || "");
    const paymentUrl = d.payment_url || d.payment_link || "";
    // Total yang dibayar pembeli = amount + fee NexaPayz. Angka dari API
    // yang jadi patokan, bukan hitungan frontend.
    const totalAmount = d.total || Number(amount);
    if (!transactionId || !qrisImage) {
      return res.status(502).json({ error: "Respons NexaPayz tidak lengkap", detail: data });
    }

    // Stok: catat order + cek apakah ada key tersedia untuk produk+durasi ini.
    // Gagal ke Supabase tidak boleh menggagalkan pembayaran — fallback ke manual.
    let hasStock = false;
    if (process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY) {
      try {
        const orderRow = { invoice, transaction_id: transactionId, product, duration, amount: totalAmount, name, wa, status: "pending" };
        try {
          await sbCall("orders", "POST", googleUser ? { ...orderRow, google_sub: googleUser.sub, google_email: googleUser.email } : orderRow);
        } catch (e1) {
          // Kolom google_sub/google_email belum ada (migrasi SQL belum jalan):
          // catat order tanpa kolom itu supaya pembayaran tetap tercatat.
          if (!googleUser) throw e1;
          console.warn("Order insert dengan google_sub gagal, coba tanpa:", errDetail(e1).slice(0, 200));
          await sbCall("orders", "POST", orderRow);
        }
      } catch (e) { console.warn("Supabase order insert gagal:", errDetail(e).slice(0, 300)); }
      if (DIGITAL.has(product)) {
        hasStock = true; // produk digital selalu tersedia, tidak pakai stok key
      } else {
        try {
          const stock = await sbCall(`licenses?product=eq.${encodeURIComponent(product)}&duration=eq.${encodeURIComponent(duration)}&status=eq.AVAILABLE&select=id&limit=1`, "GET");
          hasStock = Array.isArray(stock) && stock.length > 0;
        } catch (e) { console.warn("Supabase stock check gagal:", errDetail(e).slice(0, 300)); }
      }
    }

    return res.status(200).json({
      transactionId,
      qris_image: qrisImage,
      payment_url: paymentUrl,
      totalAmount,
      fee: d.fee ?? null,
      invoice,
      product,
      duration,
      hasStock,
      expiresAt: d.expired_at || new Date(Date.now() + 20 * 60 * 1000).toISOString(),
    });
  } catch (e) {
    return res.status(500).json({ error: "Gagal membuat pembayaran", detail: String(e && e.message || e) });
  }
};
