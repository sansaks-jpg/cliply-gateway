import { Env, GatewayKey, UsageRecord } from "../types";

export async function validateGatewayKey(
  env: Env,
  apiKey: string
): Promise<{ key: GatewayKey; error?: never } | { key?: never; error: string }> {
  if (!apiKey.startsWith("cly_live_") && !apiKey.startsWith("cly_test_")) {
    return { error: "Invalid API key format (must start with cly_live_ or cly_test_)" };
  }

  const keyHash = await hashKey(apiKey);
  const keyDataStr = await env.API_KEYS.get(`key:${keyHash}`);

  if (!keyDataStr) {
    return { error: "API key not found in database" };
  }

  const keyData: GatewayKey = JSON.parse(keyDataStr);

  if (keyData.isActive === false) {
    return { error: "API key has been deactivated" };
  }

  if (keyData.expiresAt && Date.now() > keyData.expiresAt) {
    return { error: "API key has expired" };
  }

  const rateLimitResult = await checkAndIncrementRateLimit(env, keyData.id, keyData.rateLimit, keyData.dailyLimit);
  if (rateLimitResult) {
    return { error: rateLimitResult };
  }

  return { key: keyData };
}

export function checkPermission(keyData: GatewayKey, permission: string): boolean {
  return keyData.permissions.includes(permission);
}

export async function generateGatewayKey(
  env: Env,
  name: string,
  permissions: string[],
  expiresAt: number | null = null,
  rateLimit: number = 60,
  dailyLimit: number = 10000,
): Promise<{ key: string; keyData: GatewayKey }> {
  const keyId = crypto.randomUUID();
  const randomBytes = crypto.getRandomValues(new Uint8Array(32));
  const randomHex = Array.from(randomBytes).map(b => b.toString(16).padStart(2, '0')).join('');
  const apiKey = `cly_live_${randomHex}`;
  const keyHash = await hashKey(apiKey);

  const keyData: GatewayKey = {
    id: keyId,
    name,
    key: keyHash,
    permissions,
    rateLimit,
    dailyLimit,
    createdAt: Date.now(),
    expiresAt,
    lastUsedAt: null,
    usageTotal: 0,
    isActive: true,
  };

  await env.API_KEYS.put(`key:${keyHash}`, JSON.stringify(keyData));
  await env.API_KEYS.put(`keyid:${keyId}`, keyHash);

  return { key: apiKey, keyData };
}

export async function updateGatewayKey(
  env: Env,
  keyId: string,
  updates: Partial<Pick<GatewayKey, 'name' | 'rateLimit' | 'dailyLimit' | 'expiresAt' | 'isActive'>>
): Promise<GatewayKey | null> {
  const keyHash = await env.API_KEYS.get(`keyid:${keyId}`);
  if (!keyHash) return null;

  const keyDataStr = await env.API_KEYS.get(`key:${keyHash}`);
  if (!keyDataStr) return null;

  const keyData: GatewayKey = JSON.parse(keyDataStr);
  const updatedData = { ...keyData, ...updates };

  await env.API_KEYS.put(`key:${keyHash}`, JSON.stringify(updatedData));
  return updatedData;
}

export async function revokeGatewayKey(env: Env, keyId: string): Promise<boolean> {
  const keyHash = await env.API_KEYS.get(`keyid:${keyId}`);
  if (!keyHash) return false;

  await env.API_KEYS.delete(`key:${keyHash}`);
  await env.API_KEYS.delete(`keyid:${keyId}`);
  return true;
}

export async function listGatewayKeys(env: Env): Promise<GatewayKey[]> {
  const keys: GatewayKey[] = [];
  const listResult = await env.API_KEYS.list({ prefix: "key:" });

  for (const item of listResult.keys) {
    const keyDataStr = await env.API_KEYS.get(item.name);
    if (keyDataStr) {
      const keyData: GatewayKey = JSON.parse(keyDataStr);
      keyData.key = "***";
      if (keyData.isActive === undefined) keyData.isActive = true;
      if (keyData.expiresAt === undefined) keyData.expiresAt = null;
      keys.push(keyData);
    }
  }

  return keys.sort((a, b) => b.createdAt - a.createdAt);
}

export async function recordUsage(env: Env, keyId: string, endpoint: string, provider: string): Promise<void> {
  const timestamp = Date.now();
  const usageId = `${keyId}:${timestamp}:${crypto.randomUUID().slice(0, 8)}`;

  const usage: UsageRecord = {
    keyId,
    timestamp,
    endpoint,
    provider,
    tokensUsed: 0,
  };

  await env.API_KEYS.put(`usage:${usageId}`, JSON.stringify(usage), {
    expirationTtl: 86400,
  });

  const keyHash = await env.API_KEYS.get(`keyid:${keyId}`);
  if (keyHash) {
    const keyDataStr = await env.API_KEYS.get(`key:${keyHash}`);
    if (keyDataStr) {
      const keyData: GatewayKey = JSON.parse(keyDataStr);
      keyData.usageTotal++;
      keyData.lastUsedAt = timestamp;
      await env.API_KEYS.put(`key:${keyHash}`, JSON.stringify(keyData));
    }
  }
}

async function hashKey(key: string): Promise<string> {
  const encoder = new TextEncoder();
  const data = encoder.encode(key);
  const hashBuffer = await crypto.subtle.digest("SHA-256", data);
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  return hashArray.map(b => b.toString(16).padStart(2, '0')).join('');
}

async function checkAndIncrementRateLimit(
  env: Env,
  keyId: string,
  perMinuteLimit: number,
  perDayLimit: number,
): Promise<string | null> {
  const now = Date.now();
  const minuteKey = `ratelimit:${keyId}:${Math.floor(now / 60000)}`;
  const dayKey = `ratelimit:daily:${keyId}:${Math.floor(now / 86400000)}`;

  const [minuteStr, dayStr] = await Promise.all([
    env.API_KEYS.get(minuteKey),
    env.API_KEYS.get(dayKey),
  ]);

  const minuteCount = minuteStr ? parseInt(minuteStr, 10) : 0;
  const dayCount = dayStr ? parseInt(dayStr, 10) : 0;

  if (minuteCount >= perMinuteLimit) {
    return "Rate limit exceeded";
  }
  if (dayCount >= perDayLimit) {
    return "Daily limit exceeded";
  }

  await Promise.all([
    env.API_KEYS.put(minuteKey, String(minuteCount + 1), { expirationTtl: 120 }),
    env.API_KEYS.put(dayKey, String(dayCount + 1), { expirationTtl: 172800 }),
  ]);

  return null;
}

export function parseExpiryDuration(value: string | number | null): number | null {
  if (value === null || value === "never") return null;

  if (typeof value === "number") {
    return Date.now() + value * 1000;
  }

  const match = value.match(/^(\d+)([dhmy])$/);
  if (match) {
    const val = parseInt(match[1]);
    const unit = match[2];
    const multipliers: Record<string, number> = { d: 86400, h: 3600, m: 60, y: 31536000 };
    return Date.now() + val * multipliers[unit] * 1000;
  }

  return null;
}

export function generateRequestId(): string {
  return crypto.randomUUID().slice(0, 12);
}
