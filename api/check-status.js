// JAVASTORE backend — cek status pembayaran NexaPayz (dipakai polling halaman pembayaran)
// Env: NEXAPAYZ_API_KEY (diisi di dashboard Vercel)
const NEXAPAYZ_API = "https://nexapayz.alluffystore.my.id";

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

// Cadangan klaim key: webhook adalah jalur utama, tapi kalau webhook
// belum terpasang / secret belum diisi, polling yang melihat status
// paid tetap menandai order lunas dan mengklaim 1 key stok.
// claim_license_for_transaction atomik + idempotent, jadi aman
// dipanggil webhook dan polling sekaligus.
async function claimIfPaid(transactionId) {
  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) return;
  try {
    await fetch(`${supabaseBase()}/rest/v1/rpc/claim_license_for_transaction`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        apikey: process.env.SUPABASE_SERVICE_ROLE_KEY,
        Authorization: `Bearer ${process.env.SUPABASE_SERVICE_ROLE_KEY}`,
      },
      body: JSON.stringify({ p_transaction_id: transactionId }),
    });
  } catch (e) {
    console.warn("Klaim key via polling gagal:", errDetail(e).slice(0, 300));
  }
}

module.exports = async (req, res) => {
  cors(req, res);
  if (req.method === "OPTIONS") return res.status(200).end();
  if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });

  try {
    const { transactionId } = await readJson(req);
    if (!transactionId) return res.status(400).json({ error: "transactionId wajib diisi" });
    if (!process.env.NEXAPAYZ_API_KEY) {
      return res.status(500).json({ error: "Backend belum dikonfigurasi (NEXAPAYZ_API_KEY)" });
    }

    // GET /api/invoice/status?id=<invoice_id>
    // API key lewat header x-api-key, bukan query apikey, supaya tidak
    // ikut tercatat di URL/log.
    const r = await fetch(`${NEXAPAYZ_API}/api/invoice/status?id=${encodeURIComponent(transactionId)}`, {
      method: "GET",
      headers: {
        "x-api-key": process.env.NEXAPAYZ_API_KEY,
      },
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) {
      return res.status(r.status).json({ error: "NexaPayz menolak request", detail: data.error || data.message || data.code || data });
    }

    const d = data.data || data;
    const rawStatus = d.status || "pending"; // pending | paid | expired | cancelled
    // Frontend lama mengenal "cancel", NexaPayz memakai "cancelled".
    const status = rawStatus === "cancelled" ? "cancel" : rawStatus;
    if (status === "paid") await claimIfPaid(transactionId);
    return res.status(200).json({
      transactionId,
      status,
      amount: d.amount || null,
      total: d.total || null,
      fee: d.fee ?? null,
      paidAt: d.completed_at || null,
    });
  } catch (e) {
    return res.status(500).json({ error: "Gagal cek status", detail: String(e && e.message || e) });
  }
};
