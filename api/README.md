# JAVASTORE — Backend Otomatis NexaPayz (Vercel)

Backend kecil ini yang bikin pembayaran JAVASTORE jadi otomatis:
pembeli checkout → invoice QRIS NexaPayz dibuat per order → halaman
pembayaran menampilkan gambar QRIS dan ngecek status tiap 5 detik →
kalau lunas, status berubah jadi LUNAS tanpa kamu cek manual, dan key
stok diklaim otomatis lewat webhook.

## File

- `api/create-payment.js` — POST: validasi produk/nominal, panggil
  NexaPayz `POST /api/invoice` (header `x-api-key`, `order_id` = nomor
  invoice JAVASTORE, `Idempotency-Key` = nomor invoice yang sama),
  balas `transactionId`, `qris_image`, `payment_url`, `totalAmount`, `fee`.
- `api/check-status.js` — POST `{transactionId}`: tanya NexaPayz
  `GET /api/invoice/status?id=...`, balas status
  `pending | paid | cancel | expired` (`cancelled` dari NexaPayz
  diterjemahkan jadi `cancel` untuk frontend).
- `api/webhook.js` — POST dari NexaPayz saat invoice lunas
  (`payment.success`). Verifikasi `X-Signature` =
  HMAC-SHA256(`X-Timestamp` + "." + body mentah) memakai
  `NEXAPAYZ_WEBHOOK_SECRET`, tolak timestamp lebih dari 5 menit.
  Saat paid, klaim 1 key stok dari Supabase. Event lain diabaikan
  dan tetap dibalas 200.

Total yang dibayar pembeli adalah `total` dari NexaPayz
(amount + fee). Frontend menampilkan angka itu apa adanya, jadi
berapa pun fee yang berlaku, yang ditagihkan selalu cocok dengan QRIS.

## Env vars (WAJIB diisi di dashboard Vercel, jangan di repo/chat)

| Nama | Dari mana |
|---|---|
| `NEXAPAYZ_API_KEY` | Dashboard NexaPayz → API Key |
| `NEXAPAYZ_WEBHOOK_SECRET` | Dashboard NexaPayz → Profil → Secret Webhook |
| `SUPABASE_URL` | Supabase → Project Settings → API |
| `SUPABASE_SERVICE_ROLE_KEY` | Supabase → Project Settings → API (service_role) |

Env lama Casaku (`CASAKU_LICENSE_KEY`, `CASAKU_QR_ID`,
`CASAKU_WEBHOOK_SECRET`) sudah tidak dipakai dan boleh dihapus dari
Vercel setelah NexaPayz jalan.

## Deploy

1. Di Vercel, project yang sudah ada (`javastore-two`) → **Settings →
   Environment Variables**, isi `NEXAPAYZ_API_KEY` dan
   `NEXAPAYZ_WEBHOOK_SECRET`, lalu **Redeploy**.
2. Di `index.html`, `BACKEND_URL` tetap URL Vercel yang sama
   (`https://javastore-two.vercel.app`, tanpa `/` di akhir).
3. Urutan penting: isi env vars dulu, baru merge/push kode NexaPayz.
   Kalau kode naik sebelum env vars diisi, checkout QRIS dinamis
   gagal dan website jatuh ke QRIS statis + konfirmasi manual WA.

## Webhook URL (di dashboard NexaPayz → Profil / Webhook)

`https://javastore-two.vercel.app/api/webhook`

Satu URL menerima semua event. Secret Webhook bisa disalin di Profil
dan diganti dengan tombol Regenerate (wajib kata sandi); setelah
regenerate, secret lama langsung tidak berlaku, jadi update juga
`NEXAPAYZ_WEBHOOK_SECRET` di Vercel.

## Yang HARUS dilakukan Javas dulu di NexaPayz (tidak bisa diwakilkan)

1. **Rotate API Key** kalau key lama pernah kelihatan di screenshot,
   video, atau chat. Key yang bocor bisa dipakai orang lain untuk
   membuat invoice dan withdraw atas nama akunmu.
2. Salin API Key dan Secret Webhook, isi langsung di dashboard Vercel.
   Jangan pernah kirim keduanya lewat chat atau taruh di repo.
3. Pasang Webhook URL di atas di dashboard NexaPayz.
4. Tes satu order nominal kecil sampai lunas, pastikan status berubah
   LUNAS dan key/download muncul otomatis.

## Batasan yang masih berlaku

- Kalau stok key habis, order tetap lunas dan pembeli diarahkan
  menghubungi admin lewat WA untuk pengiriman manual.
- Invoice yang sempat `expired` masih bisa menjadi `payment.success`
  bila pembayaran terdeteksi terlambat; `payment.success` adalah
  penentunya.
