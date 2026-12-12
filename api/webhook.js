
function supabaseBase() {
  let u = (process.env.SUPABASE_URL || "").trim().replace(/\/+$/, "");
  if (u && !/^https?:\/\//i.test(u)) u = "https://" + u;
  return u;
}
function errDetail(e) {
  const c = e && e.cause;
  return String(e && e.message || e) + (c ? ` [cause: ${c.code || ""} ${c.message || c}]` : "");
}
// JAVASTORE backend — penerima webhook NexaPayz (notifikasi saat transaksi lunas)
// Env: NEXAPAYZ_WEBHOOK_SECRET (Secret Webhook dari Profil NexaPayz, diisi di dashboard Vercel)
// NexaPayz mengirim POST dengan header:
//   X-Event     — nama event, mis. payment.success
//   X-Event-Id  — ID event unik (sama untuk semua percobaan kirim ulang)
//   X-Timestamp — waktu kirim (detik Unix, dibuat baru di setiap percobaan)
//   X-Signature — HMAC-SHA256 hex dari timestamp + "." + body mentah,
//                 memakai Secret Webhook (bukan API Key)
// Saat payment.success: verifikasi signature, lalu klaim 1 key stok dari
// Supabase untuk invoice itu (claim_license_for_transaction). Pembeli
// mengambil key-nya lewat api/get-key.js. Kalau stok habis, order tetap
// lunas dan admin kirim manual. Event lain diabaikan dan tetap dibalas 2xx.
const crypto = require("crypto");

function readRaw(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

// Supabase (opsional — kalau env var belum diisi, webhook tetap balas 200).
async function sbRpc(fn, args) {
  const r = await fetch(`${supabaseBase()}/rest/v1/rpc/${fn}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      apikey: process.env.SUPABASE_SERVICE_ROLE_KEY,
      Authorization: `Bearer ${process.env.SUPABASE_SERVICE_ROLE_KEY}`,
    },
    body: JSON.stringify(args),
  });
  const data = await r.json().catch(() => null);
  if (!r.ok) throw new Error(JSON.stringify(data).slice(0, 200));
  return data;
}

module.exports = async (req, res) => {
  if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });

  try {
    const raw = await readRaw(req);
    const timestamp = String(req.headers["x-timestamp"] || "");
    const signature = String(req.headers["x-signature"] || "").trim();
    const secret = process.env.NEXAPAYZ_WEBHOOK_SECRET || "";

    if (!secret) return res.status(500).json({ error: "Webhook belum dikonfigurasi" });
    if (!timestamp || !signature) return res.status(401).json({ error: "Invalid signature" });

    // Anti-replay: tolak bila X-Timestamp lebih dari 5 menit dari waktu server.
    const ts = Number(timestamp);
    if (!Number.isFinite(ts) || Math.abs(Date.now() / 1000 - ts) > 5 * 60) {
      return res.status(401).json({ error: "Timestamp kedaluwarsa" });
    }

    // Body mentah persis seperti diterima — jangan di-parse lalu di-stringify ulang.
    const expected = crypto
      .createHmac("sha256", secret)
      .update(`${timestamp}.${raw.toString("utf8")}`)
      .digest("hex");
    let valid = false;
    try {
      valid =
        signature.length === expected.length &&
        crypto.timingSafeEqual(Buffer.from(signature, "hex"), Buffer.from(expected, "hex"));
    } catch (_) {
      valid = false;
    }
    if (!valid) return res.status(401).json({ error: "Invalid signature" });

    const payload = JSON.parse(raw.toString("utf8"));
    const event = payload.event || req.headers["x-event"] || "";
    const d = payload.data || payload;
    const invoiceId = d.invoice_id || payload.invoice_id || "";
    const status = d.status || payload.status || "";

    if (event === "payment.success" && status === "paid" && invoiceId) {
      console.log("PAID:", invoiceId, "amount:", d.amount, "total:", d.total, "completed_at:", d.completed_at);
      // Klaim 1 key stok untuk invoice ini (atomik, idempotent — retry
      // webhook dengan event yang sama tidak mengambil key kedua).
      // Kalau Supabase belum dikonfigurasi / stok habis, order tetap
      // tercatat lunas di log dan admin mengirim key manual.
      if (process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY) {
        try {
          const code = await sbRpc("claim_license_for_transaction", { p_transaction_id: invoiceId });
          console.log("KEY CLAIMED:", invoiceId, "->", code || "(stok habis / order tidak ditemukan)");
        } catch (e) {
          console.warn("Klaim key gagal:", errDetail(e).slice(0, 300));
        }
      }
    } else {
      // payment.expired, withdraw.*, dan event tak dikenal: catat saja.
      // Invoice yang sempat expired masih bisa jadi payment.success;
      // payment.success adalah penentunya.
      console.log("WEBHOOK:", event, invoiceId, status);
    }

    // Balas 200 secepatnya (NexaPayz retry bertahap 1, 5, 30, 120, 360
    // menit, maksimal 5 percobaan, timeout 10 detik per kiriman).
    return res.status(200).json({ ok: true });
  } catch (e) {
    return res.status(500).json({ error: "Gagal proses webhook", detail: String(e && e.message || e) });
  }
};

module.exports.config = { api: { bodyParser: false } };
