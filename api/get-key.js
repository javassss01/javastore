// JAVASTORE backend — ambil key lisensi untuk sebuah transaksi yang sudah lunas.
// Dipanggil halaman pembayaran setelah status berubah LUNAS.
// Env: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY (diisi di dashboard Vercel).
// PENGAMAN (anti-IDOR): key hanya diberikan kalau nomor WA yang dikirim cocok
// dengan nomor WA yang dipakai saat checkout DAN order berstatus paid.
// transactionId saja tidak cukup — tanpa WA yang cocok, server menolak (403).
// Key yang sama tidak keluar 2x karena claim_license_for_transaction sudah
// menandainya SOLD.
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

// Produk digital: bukan key, tapi file yang bisa di-download setelah lunas.
// Samakan dengan digital:true di index.html dan DIGITAL di create-payment.js.
const DIGITAL_FILES = { promptbypass: "files/prompt-bypass-ai.zip" };

// Samakan format nomor WA: buang spasi/tanda, ubah awalan 62 jadi 0.
// "0819...", "+62819..." dan "62819..." semuanya jadi "0819...".
function normalizeWa(wa) {
  const d = String(wa || "").replace(/\D/g, "");
  if (d.startsWith("62")) return "0" + d.slice(2);
  return d;
}

// Anti-spam: batasi 20x minta key per IP tiap 10 menit. Pemakaian normal
// cuma ~4x per order lunas, jadi batas ini longgar buat buyer asli.
const RATE_LIMIT = { max: 20, windowMs: 10 * 60 * 1000 };
const hits = new Map();
function rateLimited(req) {
  const ip = String(req.headers["x-forwarded-for"] || req.socket?.remoteAddress || "unknown").split(",")[0].trim();
  const now = Date.now();
  const list = (hits.get(ip) || []).filter((t) => now - t < RATE_LIMIT.windowMs);
  list.push(now);
  hits.set(ip, list);
  return list.length > RATE_LIMIT.max;
}

module.exports = async (req, res) => {
  cors(req, res);
  if (req.method === "OPTIONS") return res.status(200).end();
  if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });
  if (rateLimited(req)) return res.status(429).json({ error: "Terlalu banyak percobaan, coba lagi beberapa menit lagi" });

  try {
    const { transactionId, wa, idToken } = await readJson(req);
    if (!transactionId) return res.status(400).json({ error: "transactionId wajib diisi" });
    if (!wa) return res.status(400).json({ error: "wa wajib diisi" });
    if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) {
      return res.status(500).json({ error: "Stok belum dikonfigurasi" });
    }

    const baseUrl = `${(process.env.SUPABASE_URL || "").trim().replace(/\/+$/, "")}/rest/v1/orders?transaction_id=eq.${encodeURIComponent(transactionId)}`;
    let url = `${baseUrl}&select=status,license_code,product,duration,wa,google_sub`;
    const r = await fetch(url, {
      headers: {
        apikey: process.env.SUPABASE_SERVICE_ROLE_KEY,
        Authorization: `Bearer ${process.env.SUPABASE_SERVICE_ROLE_KEY}`,
      },
    });
    let rows = await r.json().catch(() => []);
    if (!r.ok) {
      // Kolom google_sub belum ada: ulangi tanpa kolom itu.
      const r2 = await fetch(`${baseUrl}&select=status,license_code,product,duration,wa`, {
        headers: {
          apikey: process.env.SUPABASE_SERVICE_ROLE_KEY,
          Authorization: `Bearer ${process.env.SUPABASE_SERVICE_ROLE_KEY}`,
        },
      });
      rows = await r2.json().catch(() => []);
      if (!r2.ok) throw new Error(JSON.stringify(rows).slice(0, 200));
    }
    if (!Array.isArray(rows) || rows.length === 0) {
      return res.status(404).json({ error: "Order tidak ditemukan" });
    }

    const o = rows[0];
    // Cek pemilik: WA yang dikirim harus sama dengan WA di order.
    if (!o.wa || normalizeWa(wa) !== normalizeWa(o.wa)) {
      return res.status(403).json({ error: "Akses ditolak" });
    }
    // Order yang dibuat setelah login Google wajib: key hanya untuk akun
    // Google yang sama. Order lama tanpa google_sub tetap cukup pakai WA.
    if (o.google_sub) {
      let gu = null;
      try { gu = await verifyGoogleUser(idToken); } catch (_) { gu = null; }
      if (!gu || gu.sub !== o.google_sub) {
        return res.status(403).json({ error: "Login dengan akun Google yang dipakai saat checkout" });
      }
    }
    // Key hanya keluar kalau order sudah paid. Order pending/expired/cancel
    // selalu mengembalikan license_code null (key belum di-claim webhook).
    const isPaid = o.status === "paid";
    return res.status(200).json({
      transactionId,
      status: o.status,
      license_code: isPaid ? (o.license_code || null) : null,
      download_url: isPaid && DIGITAL_FILES[o.product] ? DIGITAL_FILES[o.product] : null,
      product: o.product,
      duration: o.duration,
    });
  } catch (e) {
    return res.status(500).json({ error: "Gagal mengambil key", detail: String(e && e.message || e) });
  }
};
