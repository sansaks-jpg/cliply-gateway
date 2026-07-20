# Cliply API Gateway

Gateway proxy AI — dual-platform: **Cloudflare Workers** (branch `main`) dan **VPS Node.js** (branch `feat/vps-node-deployment`).

> **⚠️ PENTING:** Kedua platform punya **branch terpisah**. Jangan commit perubahan VPS ke `main` atau sebaliknya.
>
> **🤖 PANDUAN KONTEKS UNTUK AI (MANDATORI):**
> * **Struktur Multi-Infrastruktur**: Jangan sekali-kali menggabungkan (*merge*) branch `feat/vps-node-deployment` (VPS) dengan branch `main` (Cloudflare Workers) karena akan merusak pustaka emulator database/KV lokal dan memicu kegagalan build/routing.
> * **Identifikasi Branch Kerja**: Selalu jalankan `git branch` sebelum bekerja untuk mengetahui platform mana yang sedang Anda kembangkan (Cloudflare vs VPS).
> * **Mekanisme Deployment VPS**: Pemuatan versi di VPS (`feat/vps-node-deployment`) dikelola secara manual via SSH ke Azure VM menggunakan kunci `.pem` dan perintah PM2, bukan otomatisasi GitHub Actions yang dipicu tag rilis `v*`.

---

## 🔵 Cloudflare Workers — Branch: `main`

| Item | Detail |
|------|--------|
| Entry point | `src/index.ts` |
| Deploy | `wrangler deploy` |
| Database | Cloudflare KV (built-in) |

### Command
```bash
git checkout main
npm run dev                  # Wrangler dev server lokal
npm run deploy               # Deploy ke Cloudflare Workers
npm run deploy:staging       # Deploy ke staging
npm run tail                 # Stream log workers
```

### File penting
```
src/index.ts       ← entry point (Hono app)
wrangler.toml      ← config Cloudflare
```

---

## 🟢 VPS Node.js (Azure VM) — Branch: `feat/vps-node-deployment`

| Item | Detail |
|------|--------|
| Entry point | `src/node.ts` (import + serve port 8081) |
| Build | `esbuild src/node.ts ...` → `dist/node.js` |
| Database | `kv.json` (file lokal, emulasi Cloudflare KV) |
| Nginx | `https://insightradio.duckdns.org/gateway/` → `127.0.0.1:8081` |

### Build & Deploy — Step by Step

#### A. Build di lokal (Windows)
```bash
git checkout feat/vps-node-deployment
git pull origin feat/vps-node-deployment   # pastikan latest
npx esbuild src/node.ts --bundle --platform=node --outfile=dist/node.js --loader:.html=text
```

#### B. Upload ke VPS & Restart
```powershell
# Upload file build
scp -i icecast-server_key.pem dist/node.js azureuser@10.0.0.1:/home/azureuser/cliply-gateway/node.js

# SSH ke VPS & restart
ssh -i icecast-server_key.pem azureuser@10.0.0.1

# Di dalam sesi SSH:
cd /home/azureuser/cliply-gateway
pm2 restart cliply-gateway --update-env
pm2 logs cliply-gateway --lines 5   # cek apakah error
exit
```

#### C. Satu baris penuh (copy-paste aja):
```powershell
# Build + upload + restart + test health
npx esbuild src/node.ts --bundle --platform=node --outfile=dist/node.js --loader:.html=text && scp -i icecast-server_key.pem dist/node.js azureuser@10.0.0.1:/home/azureuser/cliply-gateway/node.js && ssh -i icecast-server_key.pem azureuser@10.0.0.1 "pm2 restart cliply-gateway --update-env && sleep 2 && curl -s http://127.0.0.1:8081/health"
```

### PM2 di VPS
```bash
# Start (pertama kali)
cd /home/azureuser/cliply-gateway
pm2 start node.js --name cliply-gateway --node-args="--env-file=.env"

# Restart setelah deploy
pm2 restart cliply-gateway --update-env

# Logs
pm2 logs cliply-gateway --lines 20

# Status
pm2 status

# Stop
pm2 stop cliply-gateway

# Hapus dari PM2
pm2 delete cliply-gateway
```

### Nginx Config (sudah di VPS, tinggal referensi)
```nginx
location /gateway/ {
    proxy_pass http://127.0.0.1:8081/;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_buffering off;
    proxy_cache off;
    client_max_body_size 50m;  # untuk audio transcription
}
```
*Trailing slash di `proxy_pass` penting — Nginx potong prefix `/gateway`.*

### File penting
```
src/node.ts               ← entry point VPS (pake @hono/node-server)
src/index.ts              ← Hono app (sama untuk kedua platform)
src/services/local-kv.ts  ← emulator KV file json
dist/node.js              ← hasil build (gaboleh di-commit, via .gitignore)
kv.json                   ← database lokal (di VPS)
```

---

## ⚙️ Semua Platform — Code Sama

`src/` isinya sama di kedua branch. Yang beda cuma:

| Aspek | `main` (CF Workers) | `feat/vps-node-deployment` (VPS) |
|-------|--------------------|----------------------------------|
| Entry point | `src/index.ts` | `src/node.ts` |
| Build step | `wrangler deploy` | `esbuild src/node.ts ...` |
| Database | Cloudflare KV | `kv.json` (LocalKV) |
| API prefix | `/` | `/gateway/` (via nginx) |

Cara maintain: coding di branch `feat/vps-node-deployment` dan `main` masing-masing, jangan merge antar branch.

---

## 🔌 API Routes

| Method | Path | Auth | Keterangan |
|--------|------|------|------------|
| GET | `/health` | — | Health check |
| GET | `/` | — | Admin dashboard (HTML) |
| GET | `/admin` | `X-Admin-Key` | Admin dashboard |
| GET | `/admin/health` | `X-Admin-Key` | Admin health |
| GET | `/admin/providers` | `X-Admin-Key` | List providers |
| POST | `/admin/providers` | `X-Admin-Key` | Tambah provider |
| POST | `/admin/providers/:id/toggle` | `X-Admin-Key` | Aktif/nonaktif provider |
| GET | `/admin/keys` | `X-Admin-Key` | List API keys |
| POST | `/admin/keys` | `X-Admin-Key` | Buat API key |
| GET | `/v1/providers/status` | `X-API-Key` | Cek status active provider |
| POST | `/v1/chat/completions` | `X-API-Key` | LLM chat (streaming & non) |
| POST | `/v1/transcribe` | `X-API-Key` | Audio transcription |
| GET | `/v1/models` | `X-API-Key` | Model info |
| GET | `/v1/credits` | `X-API-Key` | Info saldo kredit API key |
| POST | `/v1/credits/check` | `X-API-Key` | Validasi cukup tidaknya kredit |
| POST | `/v1/credits/deduct` | `X-API-Key` | Potong kredit (deduct) |
| POST | `/v1/credits/refund` | `X-API-Key` | Kembalikan kredit (refund) |
| POST | `/admin/keys/:id/credits` | `X-Admin-Key` | Set/update kredit API key |

---

## 🔋 Sistem Kredit (Credit System)

Setiap API Key dapat dikonfigurasi dengan **kredit** yang digunakan sesuai pemakaian:

| Template | Biaya per Menit | Biaya per Klip |
|----------|----------------|----------------|
| Podcast | 1 kredit/menit | 5 kredit/klip |
| Gaming ML | 1 kredit/menit | 5 kredit/klip |
| Split Video | 1 kredit/menit | 2 kredit/klip |

### Mekanisme Pemotongan & Refund
- **Deduct saat generate dimulai**: Kredit dipotong sebelum pipeline berjalan (bukan setelah selesai).
- **Refund otomatis saat cancel/error**: Jika user membatalkan atau pipeline gagal, kredit dikembalikan penuh.
- **Proteksi double-refund**: Setiap transaksi task disimpan sebagai `tx:{taskId}` di KV. Refund kedua untuk task yang sama akan ditolak (`409 Conflict`).
- **Muteks per-keyId**: Operasi deduct/refund dijamin serial (tidak ada race condition) per API key.
- **Validasi integer**: Jumlah kredit harus bilangan bulat positif, maksimum 10.000 per request.
- **API Key unlimited**: Jika field `credits` di key adalah `null`, key tersebut dianggap unlimited dan tidak pernah diblokir.

### Request Format
```json
// POST /v1/credits/deduct
{ "amount": 8, "taskId": "abc123" }

// POST /v1/credits/refund
{ "amount": 8, "taskId": "abc123" }   // taskId dipakai verifikasi anti double-refund
```

---

## 🧠 Provider Config

Setiap provider punya field:
- `name`, `provider`, `apiKey`, `model`
- `useFor`: `chat` | `transcription` | `both`
- `isActive`: aktif/nonaktif (bisa toggle via admin)
- `stream`: true/false

Gateway otomatis normalize stream dari provider:
- **Anthropic** → SSE OpenAI-format
- **Gemini** → SSE OpenAI-format  
- **Custom/OpenRouter** → `reasoning_content` di-fwd jadi `content`

Kalau provider transcription gak ada yang aktif, `GET /v1/providers/status` balikin `hasTranscription: false` — client bisa skip gateway transcription.

---

## 🔐 Environment Variables

| Variable | Required | Keterangan |
|----------|----------|------------|
| `ADMIN_API_KEY` | ✅ | Key admin dashboard (header: `X-Admin-Key`) |
| `ENVIRONMENT` | ❌ | `production` / `staging` (default: production) |

---

## 📁 Directory Structure

```
cliply-api-gateway/
├── dist/
│   └── node.js             # Build VPS (ignore di main, ada di feat/vps-node-deployment)
├── src/
│   ├── index.ts            # Hono app — sama untuk kedua platform
│   ├── node.ts             # Entry VPS: serve port 8081 (cuma di feat/vps-node-deployment)
│   ├── admin.html          # Admin dashboard
│   ├── types.ts            # TypeScript interfaces
│   ├── ai/
│   │   └── router.ts       # Proxy AI (streaming, maxTok, normalisasi provider)
│   ├── routes/
│   │   └── admin.ts        # Admin routes (providers, keys)
│   └── services/
│       ├── auth.ts         # API key auth & rate limiting
│       ├── providers.ts    # Provider management & caching
│       └── local-kv.ts     # Emulator KV file json (cuma dipake di VPS)
├── wrangler.toml           # Config Cloudflare Workers
├── package.json
└── tsconfig.json
```

---

## 🧪 Quality

```bash
npm run typecheck   # tsc validation
npm run test        # Vitest unit tests
```

## ⚙️ Versioning Policy

Proyek Cliply API Gateway menggunakan **Semantic Versioning (SemVer)** dengan format `MAJOR.MINOR.PATCH` (saat ini Cliply API Gateway berada di versi `1.0.1`).

### Aturan Kenaikan Versi:
1. **PATCH (Digit ke-3)**: Naik untuk perbaikan bug (bug fix) kecil yang bersifat backward-compatible.
   * Contoh: `1.0.0` → `1.0.1`
2. **MINOR (Digit ke-2)**: Naik untuk penambahan fitur baru yang bersifat backward-compatible. Saat digit ke-2 naik, digit ke-3 (PATCH) **direset ke 0**.
   * Contoh: `1.0.0` → `1.1.0`
3. **MAJOR (Digit ke-1)**: Naik untuk perubahan besar yang tidak kompatibel ke belakang (breaking changes / API breaking). Saat digit ke-1 naik, digit ke-2 (MINOR) dan ke-3 (PATCH) **direset ke 0**.
   * Contoh: `1.0.0` → `2.0.0`

### Aturan Tambahan & Kasus Khusus:
* **Urutan Skala**: `PATCH < MINOR < MAJOR`. Kenaikan digit di sebelah kiri akan selalu mereset semua digit di sebelah kanannya ke `0`. 
  * *Penting*: Tidak boleh ada lompatan versi yang tidak logis seperti `1.0.1` → `2.1.12` (loncat MAJOR tetapi digit PATCH diisi angka acak selain 0).
* **Development Phase (0.y.z)**: Selama versi MAJOR masih `0` (`0.x.y`), proyek dianggap dalam fase pengembangan (unstable). API dan perilakunya dapat berubah kapan saja tanpa dianggap breaking change resmi. Rilis publik/stabil pertama kali wajib disetel ke versi `1.0.0`.
* **Version**: Saat ini `1.2.0`. Versi ini tercantum di: `package.json`. Saat menaikkan versi, pastikan untuk memperbaruinya di berkas tersebut sebelum melakukan commit sesuai dengan ketentuan di bagian **Versioning Policy**.

