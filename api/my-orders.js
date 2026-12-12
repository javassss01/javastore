// JAVASTORE backend — riwayat pesanan saya.
// Pembeli yang login Google bisa melihat semua order milik akunnya
// (google_sub dari token yang terverifikasi server), termasuk key
// lisensi untuk order yang sudah lunas. Tanpa token valid: 401.
const ALLOWED_ORIGINS = ["https://javassss01.github.io", "https://javascheat.my.id", "https://www.javascheat.my.id"];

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

const RATE_LIMIT = { max: 30, windowMs: 10 * 60 * 1000 };
const hits = new Map();
function rateLimited(req) {
  const ip = String(req.headers["x-forwarded-for"] || req.socket?.remoteAddress || "unknown").split(",")[0].trim();
  const now = Date.now();
  const list = (hits.get(ip) || []).filter((t) => now - t < RATE_LIMIT.windowMs);
  list.push(now);
  hits.set(ip, list);
  return list.length > RATE_LIMIT.max;
}

const DIGITAL_FILES = { promptbypass: "files/prompt-bypass-ai.zip" };

module.exports = async (req, res) => {
  cors(req, res);
  if (req.method === "OPTIONS") return res.status(200).end();
  if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });
  if (rateLimited(req)) return res.status(429).json({ error: "Terlalu banyak percobaan, coba lagi beberapa menit lagi" });

  try {
    const { idToken } = await readJson(req);
    let googleUser = null;
    try { googleUser = await verifyGoogleUser(idToken); }
    catch (e) { return res.status(e.status || 401).json({ error: e.message }); }
    if (!googleUser) return res.status(401).json({ error: "Login Google wajib untuk melihat pesanan" });
    if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) {
      return res.status(500).json({ error: "Backend belum dikonfigurasi" });
    }

    const base = (process.env.SUPABASE_URL || "").trim().replace(/\/+$/, "").replace(/^(?!https?:\/\/)/, "https://");
    const url = `${base}/rest/v1/orders?google_sub=eq.${encodeURIComponent(googleUser.sub)}&select=invoice,product,duration,amount,status,license_code,created_at,paid_at&order=created_at.desc&limit=50`;
    const r = await fetch(url, {
      headers: {
        apikey: process.env.SUPABASE_SERVICE_ROLE_KEY,
        Authorization: `Bearer ${process.env.SUPABASE_SERVICE_ROLE_KEY}`,
      },
    });
    const rows = await r.json().catch(() => []);
    if (!r.ok) throw new Error(JSON.stringify(rows).slice(0, 200));

    const orders = (Array.isArray(rows) ? rows : []).map((o) => ({
      invoice: o.invoice,
      product: o.product,
      duration: o.duration,
      amount: o.amount,
      status: o.status,
      created_at: o.created_at,
      paid_at: o.paid_at,
      license_code: o.status === "paid" ? (o.license_code || null) : null,
      download_url: o.status === "paid" && DIGITAL_FILES[o.product] ? DIGITAL_FILES[o.product] : null,
    }));
    return res.status(200).json({ email: googleUser.email, orders });
  } catch (e) {
    console.warn("my-orders gagal:", String(e && e.message || e).slice(0, 300));
    return res.status(500).json({ error: "Gagal memuat riwayat pesanan" });
  }
};
