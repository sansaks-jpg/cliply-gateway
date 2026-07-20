import { Env, GatewayKey, UsageRecord } from "../types";

export async function validateGatewayKey(
  env: Env,
  apiKey: string
): Promise<{ key: GatewayKey; error?: never } | { key?: never; error: string }> {
  if (!apiKey.startsWith("cly_live_") && !apiKey.startsWith("cly_test_")) {
    return { error: "Invalid API key format (must start with cly_live_ or cly_test_)" };
  }

  const keyHash = await hashKey(apiKey);
  let keyDataStr = await env.API_KEYS.get(`key:${keyHash}`);

  // Backwards compat: older builds stored raw keys instead of hashes.
  if (!keyDataStr) {
    keyDataStr = await env.API_KEYS.get(`key:${apiKey}`);
  }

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
  credits: number | null = null,
  creditPerClip: number = 5,
  creditPerMinute: number = 1,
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
    rawKey: apiKey,
    permissions,
    rateLimit,
    dailyLimit,
    createdAt: Date.now(),
    expiresAt,
    lastUsedAt: null,
    usageTotal: 0,
    isActive: true,
    credits,
    creditsUsed: 0,
    creditPerClip: typeof creditPerClip === "number" ? creditPerClip : 5,
    creditPerMinute: typeof creditPerMinute === "number" ? creditPerMinute : 1,
  };

  await env.API_KEYS.put(`key:${keyHash}`, JSON.stringify(keyData));
  await env.API_KEYS.put(`keyid:${keyId}`, keyHash);

  // Sync index
  try {
    const keys = await listGatewayKeys(env);
    const listData = { ...keyData, key: "***" };
    keys.push(listData);
    const sorted = keys.sort((a, b) => b.createdAt - a.createdAt);
    await env.API_KEYS.put("index:keys", JSON.stringify(sorted));
  } catch (e) {
    console.error("Failed to update keys index on generate:", e);
  }

  return { key: apiKey, keyData };
}

export async function updateGatewayKey(
  env: Env,
  keyId: string,
  updates: Partial<Pick<GatewayKey, 'name' | 'rateLimit' | 'dailyLimit' | 'expiresAt' | 'isActive' | 'credits' | 'creditsUsed' | 'creditPerClip' | 'creditPerMinute'>>
): Promise<GatewayKey | null> {
  const keyHash = await env.API_KEYS.get(`keyid:${keyId}`);
  if (!keyHash) return null;

  const keyDataStr = await env.API_KEYS.get(`key:${keyHash}`);
  if (!keyDataStr) return null;

  const keyData: GatewayKey = JSON.parse(keyDataStr);
  const updatedData = { ...keyData, ...updates };

  await env.API_KEYS.put(`key:${keyHash}`, JSON.stringify(updatedData));

  // Sync index
  try {
    const keys = await listGatewayKeys(env);
    const idx = keys.findIndex(k => k.id === keyId);
    if (idx !== -1) {
      keys[idx] = { ...updatedData, key: "***" };
    }
    const sorted = keys.sort((a, b) => b.createdAt - a.createdAt);
    await env.API_KEYS.put("index:keys", JSON.stringify(sorted));
  } catch (e) {
    console.error("Failed to update keys index on update:", e);
  }

  return updatedData;
}

export async function checkGatewayCredits(
  env: Env,
  keyId: string,
  requiredAmount: number,
): Promise<{ valid: boolean; creditsRemaining: number | null; message?: string }> {
  const keyHash = await env.API_KEYS.get(`keyid:${keyId}`);
  if (!keyHash) return { valid: false, creditsRemaining: 0, message: "Key ID tidak ditemukan" };

  const keyDataStr = await env.API_KEYS.get(`key:${keyHash}`);
  if (!keyDataStr) return { valid: false, creditsRemaining: 0, message: "Key Data tidak ditemukan" };

  const keyData: GatewayKey = JSON.parse(keyDataStr);
  const currentUsed = keyData.creditsUsed || 0;
  if (keyData.credits !== null && keyData.credits !== undefined) {
    const remaining = keyData.credits - currentUsed;
    if (remaining < requiredAmount) {
      return {
        valid: false,
        creditsRemaining: remaining,
        message: `Kredit API Key tidak mencukupi (Dibutuhkan ${requiredAmount} kredit, tersisa ${remaining} kredit).`,
      };
    }
    return { valid: true, creditsRemaining: remaining - requiredAmount };
  }
  return { valid: true, creditsRemaining: null };
}

const _keyLocks = new Map<string, Promise<void>>();

async function _withKeyLock<T>(keyId: string, fn: () => Promise<T>): Promise<T> {
  const currentLock = _keyLocks.get(keyId) || Promise.resolve();
  let release: () => void = () => {};
  const nextLock = new Promise<void>((resolve) => { release = resolve; });
  _keyLocks.set(keyId, currentLock.then(() => nextLock));

  try {
    await currentLock;
    return await fn();
  } finally {
    release();
    if (_keyLocks.get(keyId) === nextLock) {
      _keyLocks.delete(keyId);
    }
  }
}

export async function deductGatewayCredits(
  env: Env,
  keyId: string,
  amount: number,
  taskId?: string,
): Promise<{ success: boolean; creditsRemaining: number | null; creditsUsed: number; message?: string }> {
  return _withKeyLock(keyId, async () => {
    const keyHash = await env.API_KEYS.get(`keyid:${keyId}`);
    if (!keyHash) return { success: false, creditsRemaining: 0, creditsUsed: 0, message: "Key ID tidak ditemukan" };

    const keyDataStr = await env.API_KEYS.get(`key:${keyHash}`);
    if (!keyDataStr) return { success: false, creditsRemaining: 0, creditsUsed: 0, message: "Key Data tidak ditemukan" };

    const keyData: GatewayKey = JSON.parse(keyDataStr);
    const currentUsed = keyData.creditsUsed || 0;
    const newUsed = currentUsed + amount;

    if (keyData.credits !== null && keyData.credits !== undefined) {
      const remaining = keyData.credits - currentUsed;
      if (remaining < amount) {
        return {
          success: false,
          creditsRemaining: remaining,
          creditsUsed: currentUsed,
          message: `Kredit API Key tidak mencukupi (Dibutuhkan ${amount} kredit, tersisa ${remaining} kredit)`,
        };
      }
    }

    keyData.creditsUsed = newUsed;
    await env.API_KEYS.put(`key:${keyHash}`, JSON.stringify(keyData));

    // Store transaction record if taskId is provided for double-refund prevention
    if (taskId && typeof taskId === "string" && taskId.trim()) {
      const txData = { keyId, amount, refunded: false, createdAt: Date.now() };
      await env.API_KEYS.put(`tx:${taskId.trim()}`, JSON.stringify(txData));
    }

    // Sync index:keys so admin dashboard updates immediately
    try {
      const keys = await listGatewayKeys(env);
      const idx = keys.findIndex(k => k.id === keyId);
      if (idx !== -1) {
        keys[idx] = { ...keyData, key: "***" };
      }
      const sorted = keys.sort((a, b) => b.createdAt - a.createdAt);
      await env.API_KEYS.put("index:keys", JSON.stringify(sorted));
    } catch (e) {
      console.error("Failed to update keys index on deduct:", e);
    }

    const creditsRemaining = keyData.credits !== null && keyData.credits !== undefined ? Math.max(0, keyData.credits - newUsed) : null;
    return { success: true, creditsRemaining, creditsUsed: newUsed };
  });
}

export async function refundGatewayCredits(
  env: Env,
  keyId: string,
  amount: number,
  taskId?: string,
): Promise<{ success: boolean; creditsRemaining: number | null; creditsUsed: number; message?: string }> {
  return _withKeyLock(keyId, async () => {
    let refundAmount = amount;

    // Direct Task Verification & Double-Refund Protection
    if (taskId && typeof taskId === "string" && taskId.trim()) {
      const cleanTaskId = taskId.trim();
      const txStr = await env.API_KEYS.get(`tx:${cleanTaskId}`);
      if (!txStr) {
        return { success: false, creditsRemaining: 0, creditsUsed: 0, message: "Transaksi task tidak ditemukan untuk refund." };
      }
      const txData = JSON.parse(txStr);
      if (txData.keyId !== keyId) {
        return { success: false, creditsRemaining: 0, creditsUsed: 0, message: "Otorisasi transaksi task tidak cocok." };
      }
      if (txData.refunded) {
        return { success: false, creditsRemaining: 0, creditsUsed: 0, message: "Kredit untuk task ini sudah pernah di-refund sebelumnya." };
      }

      refundAmount = typeof txData.amount === "number" ? txData.amount : amount;

      // Mark transaction as refunded
      txData.refunded = true;
      txData.refundedAt = Date.now();
      await env.API_KEYS.put(`tx:${cleanTaskId}`, JSON.stringify(txData));
    }

    const keyHash = await env.API_KEYS.get(`keyid:${keyId}`);
    if (!keyHash) return { success: false, creditsRemaining: 0, creditsUsed: 0, message: "Key ID tidak ditemukan" };

    const keyDataStr = await env.API_KEYS.get(`key:${keyHash}`);
    if (!keyDataStr) return { success: false, creditsRemaining: 0, creditsUsed: 0, message: "Key Data tidak ditemukan" };

    const keyData: GatewayKey = JSON.parse(keyDataStr);
    const currentUsed = keyData.creditsUsed || 0;
    const newUsed = Math.max(0, currentUsed - refundAmount);

    keyData.creditsUsed = newUsed;
    await env.API_KEYS.put(`key:${keyHash}`, JSON.stringify(keyData));

    // Sync index:keys so admin dashboard updates immediately
    try {
      const keys = await listGatewayKeys(env);
      const idx = keys.findIndex(k => k.id === keyId);
      if (idx !== -1) {
        keys[idx] = { ...keyData, key: "***" };
      }
      const sorted = keys.sort((a, b) => b.createdAt - a.createdAt);
      await env.API_KEYS.put("index:keys", JSON.stringify(sorted));
    } catch (e) {
      console.error("Failed to update keys index on refund:", e);
    }

    const creditsRemaining = keyData.credits !== null && keyData.credits !== undefined ? Math.max(0, keyData.credits - newUsed) : null;
    return { success: true, creditsRemaining, creditsUsed: newUsed };
  });
}

export async function revokeGatewayKey(env: Env, keyId: string): Promise<boolean> {
  const keyHash = await env.API_KEYS.get(`keyid:${keyId}`);
  if (!keyHash) return false;

  await env.API_KEYS.delete(`key:${keyHash}`);
  await env.API_KEYS.delete(`keyid:${keyId}`);

  // Sync index
  try {
    const keys = await listGatewayKeys(env);
    const filtered = keys.filter(k => k.id !== keyId);
    await env.API_KEYS.put("index:keys", JSON.stringify(filtered));
  } catch (e) {
    console.error("Failed to update keys index on revoke:", e);
  }

  return true;
}

export async function listGatewayKeys(env: Env): Promise<GatewayKey[]> {
  try {
    const keys: GatewayKey[] = [];
    const listResult = await env.API_KEYS.list({ prefix: "key:" });

    for (const item of listResult.keys) {
      if (item.name.startsWith("keyid:")) continue;
      const keyDataStr = await env.API_KEYS.get(item.name);
      if (keyDataStr) {
        try {
          const keyData: GatewayKey = JSON.parse(keyDataStr);
          if (keyData.isActive === undefined) keyData.isActive = true;
          if (keyData.expiresAt === undefined) keyData.expiresAt = null;
          keys.push(keyData);
        } catch (e) {
          console.warn("Failed to parse keyData for item:", item.name, e);
        }
      }
    }

    const sorted = keys.sort((a, b) => b.createdAt - a.createdAt);
    
    try {
      await env.API_KEYS.put("index:keys", JSON.stringify(sorted));
    } catch {}
    
    return sorted;
  } catch (e) {
    console.error("List keys scan failed:", e);
    return [];
  }
}

export async function recordUsage(env: Env, keyId: string, endpoint: string, provider: string): Promise<void> {
  console.log(`[usage] keyId=${keyId} endpoint=${endpoint} provider=${provider}`);
  try {
    const keyHash = await env.API_KEYS.get(`keyid:${keyId}`);
    if (!keyHash) return;

    const keyDataStr = await env.API_KEYS.get(`key:${keyHash}`);
    if (!keyDataStr) return;

    const keyData: GatewayKey = JSON.parse(keyDataStr);
    keyData.usageTotal = (keyData.usageTotal || 0) + 1;
    keyData.lastUsedAt = Date.now();

    // Save updated individual key
    await env.API_KEYS.put(`key:${keyHash}`, JSON.stringify(keyData));

    // Update keys index list
    const keysStr = await env.API_KEYS.get("index:keys");
    if (keysStr) {
      const keys: GatewayKey[] = JSON.parse(keysStr);
      const idx = keys.findIndex(k => k.id === keyId);
      if (idx !== -1) {
        keys[idx].usageTotal = keyData.usageTotal;
        keys[idx].lastUsedAt = keyData.lastUsedAt;
        await env.API_KEYS.put("index:keys", JSON.stringify(keys));
      }
    }
  } catch (e) {
    console.error("Failed to record usage in database:", e);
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
  // If limits are 0, it means unlimited
  if (perMinuteLimit === 0 && perDayLimit === 0) {
    return null;
  }

  const now = Date.now();
  
  // 1. Minute Limit (Rate Limit)
  if (perMinuteLimit > 0) {
    const minuteKey = `rl:min:${keyId}:${Math.floor(now / 60000)}`;
    const currentMinStr = await env.API_KEYS.get(minuteKey);
    const currentMin = currentMinStr ? parseInt(currentMinStr, 10) : 0;
    
    if (currentMin >= perMinuteLimit) {
      return "Rate limit exceeded (max " + perMinuteLimit + " req/min)";
    }
    
    // Increment and set 60 seconds expiration
    await env.API_KEYS.put(minuteKey, String(currentMin + 1), { expirationTtl: 60 });
  }

  // 2. Daily Limit (Quota)
  if (perDayLimit > 0) {
    const dayKey = `rl:day:${keyId}:${Math.floor(now / 86400000)}`;
    const currentDayStr = await env.API_KEYS.get(dayKey);
    const currentDay = currentDayStr ? parseInt(currentDayStr, 10) : 0;
    
    if (currentDay >= perDayLimit) {
      return "Daily limit exceeded (max " + perDayLimit + " req/day)";
    }
    
    // Increment and set 24 hours expiration
    await env.API_KEYS.put(dayKey, String(currentDay + 1), { expirationTtl: 86400 });
  }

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
