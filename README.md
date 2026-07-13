# Cliply API Gateway

API Gateway untuk Cliply yang berfungsi sebagai proxy ke berbagai provider AI (OpenAI, Anthropic, Gemini, Groq, OpenRouter, Custom). Deploy ke Cloudflare Workers using Hono framework.

Provider API keys dikelola secara dinamis melalui admin dashboard / admin API dan disimpan di **Cloudflare KV** -- tidak perlu redeploy saat mengganti provider atau key.

## Arsitektur

```
User (Cliply Web/App)
    │
    ▼
┌───────────────────────────────────────┐
│  Cloudflare Workers (Gateway)         │
│  Framework: Hono                      │
│  - Auth: API Key + rate limit (KV)    │
│  - Proxy chat ke active provider      │
│  - Proxy transcribe ke AI provider    │
│  - Usage tracking (KV)                │
│  - Admin dashboard & API              │
│  - Request logging (TTL 1 jam)        │
│  - Provider routing per use case      │
└───────────────────────────────────────┘
    │
    ├──► OpenAI API
    ├──► Anthropic API
    ├──► Google Gemini API
    ├──► Groq API
    ├──► OpenRouter
    └──► Custom (any OpenAI-compatible)
```

## Fitur

- **Provider routing** — setiap provider bisa dikonfigurasi untuk `chat`, `transcription`, atau `both`
- **Request logging** — log request dari cliply client (TTL 1 jam, auto-refresh di admin UI)
- **Admin dashboard** — manage providers, API keys, dan view logs secara real-time
- **Rate limiting** — per-key rate limit dan daily limit
- **Usage tracking** — track penggunaan per API key

## Tech Stack

- **Runtime:** Cloudflare Workers / Node.js (VPS)
- **Framework:** Hono (v4)
- **Storage:** 
  - **Cloudflare KV** (Default pada Cloudflare Workers)
  - **Supabase KV** (Alternatif universal yang berjalan di Workers & VPS)
  - **Local JSON File** (`kv.json` sebagai emulator lokal di VPS)
- **Language:** TypeScript

## Setup

### 1. Install Dependencies

```bash
cd cliply-api-gateway
npm install
```

### 2. Configure Wrangler

```bash
# Login ke Cloudflare
npx wrangler login

# Buat KV namespace
npx wrangler kv namespace create API_KEYS
# Copy ID yang muncul ke wrangler.toml

# Buat KV namespace untuk staging
npx wrangler kv namespace create API_KEYS --env staging
```

### 3. Set Secrets

```bash
# Admin API key untuk manage gateway keys dan provider config
npx wrangler secret put ADMIN_API_KEY
```

Hanya `ADMIN_API_KEY` yang diperlukan sebagai secret. Provider API keys dikelola secara dinamis melalui admin API setelah deploy.

### 4. Update wrangler.toml

Ganti `id = "placeholder_create_with_wrangler"` dengan ID KV namespace yang sudah dibuat.

### 5. Deploy

```bash
# Development
npm run dev

# Deploy ke staging
npm run deploy:staging

# Deploy ke production
npm run deploy:prod
```

Setelah deploy, akses `/admin` untuk dashboard admin, lalu tambahkan provider dan buat API key.

### Setup Supabase KV (Opsional)

Gateway mendukung penyimpanan berbasis Supabase sebagai database layer alternatif (menggantikan Cloudflare KV atau LocalKV lokal). Ini sangat berguna untuk sinkronisasi data secara terpusat antara Cloudflare Workers dan VPS Node.js.

#### 1. Jalankan Skema SQL di Supabase
Jalankan isi dari file `supabase_schema.sql` di SQL Editor dashboard Supabase Anda untuk membuat tabel `cliply_kv` beserta index dan policy RLS-nya.

#### 2. Set Environment Variables
Cukup tambahkan variabel lingkungan berikut (di Secrets Cloudflare Workers atau berkas `.env` di VPS):
```env
SUPABASE_URL=https://your-project-id.supabase.co
SUPABASE_ANON_KEY=your-anon-public-key
```
Jika kedua variabel ini terdeteksi pada saat startup, gateway akan secara otomatis menggunakannya sebagai database layer.

## API Endpoints

### Public Endpoints

| Endpoint | Method | Description |
|----------|--------|-------------|
| `/health` | GET | Health check |
| `/v1/models` | GET | List available models from active provider |
| `/v1/chat/completions` | POST | Chat completion (OpenAI-compatible) |
| `/v1/transcribe` | POST | Audio transcription (multipart form-data) |

#### `POST /v1/transcribe`

Menerima file audio sebagai multipart form-data. Mendukung provider:

| Provider | Model | Method |
|----------|-------|--------|
| Groq | `whisper-large-v3-turbo` | Multipart form |
| OpenAI / Custom | `whisper-1` | Multipart form |
| Gemini | model dari config | inlineData (base64) |

**Request:**

```bash
curl -X POST https://your-gateway.workers.dev/v1/transcribe \
  -H "X-API-Key: cly_live_..." \
  -F "file=@audio.webm" \
  -F "language=en"
```

**Response:**

```json
{
  "segments": [
    { "start": 0.0, "end": 2.5, "text": "Hello world" }
  ],
  "words": [
    { "word": "Hello", "start": 0.0, "end": 1.0 },
    { "word": "world", "start": 1.0, "end": 2.5 }
  ],
  "duration": 2.5,
  "provider": "groq"
}
```

Field `words` hanya tersedia dari provider OpenAI-compatible (Groq, OpenAI). Gemini mengembalikan `segments` saja.

### Admin Endpoints (Requires `X-Admin-Key` header)

#### Provider Management

| Endpoint | Method | Description |
|----------|--------|-------------|
| `/admin/providers` | GET | List all provider configs (keys masked) |
| `/admin/providers` | POST | Create new provider config |
| `/admin/providers/:id` | GET | Get provider details |
| `/admin/providers/:id` | PUT | Update provider config |
| `/admin/providers/:id` | DELETE | Delete provider config |
| `/admin/providers/:id/activate` | POST | Set provider as active |
| `/admin/providers/:id/test` | POST | Test provider connection |
| `/admin/providers/test` | POST | Test arbitrary provider connection |

**Supported providers:** `openai`, `anthropic`, `gemini`, `groq`, `openrouter`, `custom`

#### API Key Management

| Endpoint | Method | Description |
|----------|--------|-------------|
| `/admin/keys` | GET | List all API keys |
| `/admin/keys` | POST | Create new API key |
| `/admin/keys/:keyId` | PATCH | Update key (name, rateLimit, dailyLimit, etc.) |
| `/admin/keys/:keyId` | DELETE | Revoke API key |
| `/admin/keys/:keyId/usage` | GET | Get key usage stats |

#### Admin Dashboard & Logs

| Endpoint | Method | Description |
|----------|--------|-------------|
| `/admin` | GET | HTML admin dashboard UI |
| `/admin/logs` | GET | Request logs from cliply clients (TTL 1 jam) |

### Provider `useFor` Field

Setiap provider bisa dikonfigurasi untuk use case tertentu:

| Value | Description |
|-------|-------------|
| `chat` | Hanya untuk LLM (chat completions) |
| `transcription` | Hanya untuk transkripsi audio |
| `both` | Untuk keduanya (default) |

Gateway akan routing request ke provider yang sesuai dengan use case.

### Create API Key

```bash
curl -X POST https://your-gateway.workers.dev/admin/keys \
  -H "X-Admin-Key: YOUR_ADMIN_KEY" \
  -H "Content-Type: application/json" \
  -d '{"name": "User 1", "permissions": ["chat", "models", "transcribe"], "expiresIn": "30d"}'
```

### Add Provider

```bash
curl -X POST https://your-gateway.workers.dev/admin/providers \
  -H "X-Admin-Key: YOUR_ADMIN_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "name": "My Groq",
    "provider": "groq",
    "apiKey": "gsk_...",
    "model": "llama-3.3-70b-versatile",
    "temperature": 0.7,
    "maxTokens": 4096,
    "useFor": "transcription"
  }'
```

Provider pertama yang dibuat akan otomatis menjadi active provider. Field `useFor` menentukan routing: `chat`, `transcription`, atau `both` (default).

## Usage

### Dari Cliply Backend

```python
import requests

GATEWAY_URL = "https://cliply-api-gateway.your-subdomain.workers.dev"
GATEWAY_KEY = "cly_live_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"

# Chat completion
response = requests.post(
    f"{GATEWAY_URL}/v1/chat/completions",
    headers={
        "X-API-Key": GATEWAY_KEY,
        "Content-Type": "application/json",
    },
    json={
        "model": "gpt-4o-mini",
        "messages": [{"role": "user", "content": "Hello!"}],
    }
)
```

## API Key Format

Gateway API keys menggunakan format: `cly_live_<64 hex chars>`

- `cly_live_` = production key
- `cly_test_` = test key

## Provider Configuration

Provider API keys dan konfigurasi disimpan di **Cloudflare KV** (bukan environment variables). Ini berarti:

- Tidak perlu redeploy untuk mengganti provider atau API key
- Multiple provider configs bisa disimpan dan di-switch aktifnya kapan saja
- Setiap key aman (tidak terekspos di source code atau env)

## Rate Limiting

- Default: 60 requests/minute per key
- Daily limit: 10,000 requests/day per key
- Bisa dikustomisasi per key melalui admin API (`rateLimit`, `dailyLimit`)
- Body request dibatasi maksimal 10MB

## Environment Variables (Secrets)

| Variable | Description |
|----------|-------------|
| `ADMIN_API_KEY` | Admin key untuk manage gateway keys, providers, dan akses dashboard |

> Provider API keys tidak disimpan sebagai secret env var. Gunakan admin API `/admin/providers` untuk mengelolanya di KV.
