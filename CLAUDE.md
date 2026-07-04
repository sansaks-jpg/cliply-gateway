# CLAUDE.md — Cliply API Gateway Guide

## Overview

Cliply API Gateway adalah reverse proxy dan router API berbasis **Hono** yang menjembatani Cliply Client dengan berbagai provider LLM/AI (9router, Groq, Gemini, OpenAI). Gateway menangani verifikasi API key, load-balancing provider, tracking usage, dan rate-limiting.

Gateway memiliki arsitektur **Dual-Platform**: kode yang sama bisa di-deploy ke Cloudflare Workers (`main`) maupun VPS Linux Node.js/PM2 (`feat/vps-node-deployment`).

---

## Branch Strategy — JANGAN SAMPAI SALAH

| Branch | Target | Entry Point | Build Output |
|--------|--------|-------------|--------------|
| **`main`** | **Cloudflare Workers** (serverless) | `src/index.ts` | `wrangler deploy` langsung |
| **`feat/vps-node-deployment`** | **VPS Linux / Node.js PM2** | `src/node.ts` | `dist/node.js` (via esbuild) |

**Aturan:**
- JANGAN commit perubahan VPS ke `main` — ntar error Cloudflare.
- JANGAN commit perubahan Workers ke `feat/vps-node-deployment` — ntar error Node.js.
- Kode sumber (`src/`) sama di kedua branch, bedanya cuma entry point dan build step.

---

## Command Reference

### 1. Cloudflare Workers — branch `main`
```bash
git checkout main
npm run dev          # Wrangler dev server lokal
npm run deploy       # Deploy ke Cloudflare Workers
npm run deploy:staging
npm run tail         # Stream log dari Cloudflare Workers
```

### 2. VPS Node.js (AZURE VM) — branch `feat/vps-node-deployment`

**Build locally (Windows):**
```bash
git checkout feat/vps-node-deployment
npx esbuild src/node.ts --bundle --platform=node --outfile=dist/node.js --loader:.html=text
```

**Deploy ke VPS:**
```bash
scp -i <key.pem> dist/node.js azureuser@10.0.0.1:/home/azureuser/cliply-gateway/node.js

ssh -i <key.pem> azureuser@10.0.0.1
# lalu di VPS:
cd /home/azureuser/cliply-gateway
pm2 restart cliply-gateway --update-env
```

**Atau rebuild langsung di VPS (kalau ada git & npm):**
```bash
ssh azureuser@10.0.0.1
cd /home/azureuser/cliply-gateway
git fetch origin && git checkout feat/vps-node-deployment && git pull
npm install
npx esbuild src/node.ts --bundle --platform=node --outfile=dist/node.js --loader:.html=text
pm2 restart cliply-gateway --update-env
```

**PM2 di VPS:**
```bash
pm2 status                          # Cek status
pm2 start node.js --name cliply-gateway --node-args="--env-file=.env"
pm2 restart cliply-gateway
pm2 stop cliply-gateway
pm2 logs cliply-gateway --lines 20  # Lihat error terbaru
```

### 3. Quality & Types
```bash
npm run typecheck   # tsc validation
npm run test        # Vitest unit tests
```

---

## Directory Structure

```
cliply-api-gateway/
├── dist/
│   └── node.js             # Bundle hasil build VPS (ignore di main)
├── src/
│   ├── index.ts            # Entrypoint Hono untuk Cloudflare Workers
│   ├── node.ts             # Entrypoint server untuk VPS Node.js (pake @hono/node-server)
│   ├── admin.html          # Admin dashboard (auto-detect base path utk nginx sub-path)
│   ├── types.ts            # TypeScript interfaces
│   ├── ai/
│   │   └── router.ts       # Proxy handler AI request (streaming, maxTok, model fallback)
│   ├── routes/
│   │   └── admin.ts        # API rute administrasi (keys, providers, testing)
│   └── services/
│       ├── auth.ts         # Otentikasi API Key & rate limiting
│       ├── providers.ts    # Pengelolaan provider AI & caching
│       └── local-kv.ts     # Emulator KV untuk Node.js (file `kv.json`)
├── wrangler.toml           # Konfigurasi Cloudflare Workers
├── package.json
└── tsconfig.json
```

---

## Dual-Platform Architecture

### Injeksi KV Dinamis
Middleware di `src/index.ts` mendeteksi runtime:
- **Cloudflare Workers**: Binding `API_KEYS` dari Cloudflare KV langsung.
- **Node.js VPS**: `LocalKV` di-inject otomatis, baca/tulis ke `kv.json`.

### Catatan Build
- Entry point berbeda: `index.ts` (CF Workers) vs `node.ts` (VPS).
- `node.ts` cuma 9 baris — import app + serve di port 8081.
- Build VPS perlu `--loader:.html=text` biar admin.html kebundle.

### Nginx Reverse Proxy (VPS)
Gateway jalan di `127.0.0.1:8081`. Nginx expose via sub-path `/gateway/`:
```nginx
location /gateway/ {
    proxy_pass http://127.0.0.1:8081/;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_buffering off;
    proxy_cache off;
}
```
*Trailing slash di `proxy_pass` penting — Nginx potong prefix `/gateway`.*

---

## Key Configurations

### 1. max_tokens untuk Reasoning Models
Di `src/ai/router.ts`, model DeepSeek R1 / custom / OpenRouter dinaikkan `max_tokens`-nya ke **16384** (naik dari 8192) karena reasoning chain-nya makan 8K+ token sebelum output JSON.

### 2. Rate Limiting Bypass
Mode produksi: operasi tulis KV untuk rate-limit per menit di-bypass biar 0 kuota KV writes.

---

## Environment Variables

| Variable | Default | Keterangan |
|----------|---------|------------|
| `ADMIN_API_KEY` | — | Key untuk dashboard admin (header: `X-Admin-Key`) |
| `ENVIRONMENT` | `production` | `production` atau `staging` |
