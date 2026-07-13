-- CLUPLY API GATEWAY - SUPABASE DATABASE SCHEMA
-- Jalankan perintah SQL ini di SQL Editor dashboard Supabase Anda.

-- 1. Buat tabel Key-Value untuk menyimpan konfigurasi, keys, dan logs
CREATE TABLE IF NOT EXISTS public.cliply_kv (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    expires_at TIMESTAMP WITH TIME ZONE DEFAULT NULL,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

-- 2. Buat index pencarian untuk optimasi filter prefix dan pencarian cepat
CREATE INDEX IF NOT EXISTS idx_cliply_kv_key_prefix ON public.cliply_kv (key text_pattern_ops);
CREATE INDEX IF NOT EXISTS idx_cliply_kv_expires_at ON public.cliply_kv (expires_at);

-- 3. Aktifkan Row Level Security (RLS) demi keamanan
ALTER TABLE public.cliply_kv ENABLE ROW LEVEL SECURITY;

-- 4. Buat policy akses publik sederhana untuk API key anonim kita
-- Karena gateway berjalan di sisi server (VPS/Workers), kita mengizinkan baca/tulis penuh via API Key anonim yang dikirim oleh server.
CREATE POLICY "Allow full access for authenticated key" 
ON public.cliply_kv 
FOR ALL 
TO anon, authenticated
USING (true)
WITH CHECK (true);
