-- CLUPLY API GATEWAY - SUPABASE DATABASE SCHEMA
-- Migration file created manually to avoid CLI interactive prompt hangs

CREATE TABLE IF NOT EXISTS public.cliply_kv (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    expires_at TIMESTAMP WITH TIME ZONE DEFAULT NULL,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

-- Index pencarian cepat text pattern dan tanggal kadaluarsa
CREATE INDEX IF NOT EXISTS idx_cliply_kv_key_prefix ON public.cliply_kv (key text_pattern_ops);
CREATE INDEX IF NOT EXISTS idx_cliply_kv_expires_at ON public.cliply_kv (expires_at);

-- Aktifkan keamanan baris (RLS)
ALTER TABLE public.cliply_kv ENABLE ROW LEVEL SECURITY;

-- Izinkan akses CRUD penuh untuk API Key anonim dari server gateway Anda
CREATE POLICY "Allow full access for authenticated key" 
ON public.cliply_kv 
FOR ALL 
TO anon, authenticated
USING (true)
WITH CHECK (true);
