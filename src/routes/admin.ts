import { Hono } from "hono";
import { Env, ProviderConfig } from "../types";
import {
  generateGatewayKey,
  listGatewayKeys,
  revokeGatewayKey,
  updateGatewayKey,
  parseExpiryDuration,
} from "../services/auth";
import {
  saveProvider,
  getProvider,
  listProviders,
  deleteProvider,
  setActiveProvider,
  getActiveProvider,
  getActiveProviderId,
  testProviderConnection,
} from "../services/providers";

const admin = new Hono<{ Bindings: Env }>();

async function constantTimeEqual(a: string, b: string): Promise<boolean> {
  if (a.length !== b.length) {
    return false;
  }
  let result = 0;
  for (let i = 0; i < a.length; i++) {
    result |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return result === 0;
}

admin.use("*", async (c, next) => {
  const adminKey = c.req.header("X-Admin-Key");
  if (!adminKey || !c.env.ADMIN_API_KEY) {
    return c.json({ error: "Unauthorized" }, 401);
  }

  const equal = await constantTimeEqual(adminKey, c.env.ADMIN_API_KEY);
  if (!equal) {
    return c.json({ error: "Unauthorized" }, 401);
  }

  await next();
});

admin.get("/health", (c) => {
  return c.json({ status: "ok", service: "admin" });
});

// ── Provider Management ──

admin.get("/providers", async (c) => {
  const providers = await listProviders(c.env);
  const activeId = await getActiveProviderId(c.env);
  const safe = providers.map(p => ({
    ...p,
    apiKey: p.apiKey ? p.apiKey.slice(0, 4) + "..." + p.apiKey.slice(-4) : "",
  }));
  return c.json({ providers: safe, activeId });
});

admin.get("/providers/:id", async (c) => {
  const p = await getProvider(c.env, c.req.param("id"));
  if (!p) return c.json({ error: "Provider not found" }, 404);
  const activeId = await getActiveProviderId(c.env);
  return c.json({
    ...p,
    apiKey: p.apiKey ? p.apiKey.slice(0, 4) + "..." + p.apiKey.slice(-4) : "",
    isActiveProvider: activeId === p.id,
  });
});

admin.post("/providers", async (c) => {
  const body = await c.req.json();
  const { name, provider, apiKey, model, baseUrl, temperature, maxTokens, stream, streamTranscribe, timeout, retries, useFor } = body;

  if (!name || !provider || !apiKey || !model) {
    return c.json({ error: "name, provider, apiKey, and model are required" }, 400);
  }

  const validProviders = ["openai", "anthropic", "gemini", "groq", "openrouter", "custom"];
  if (!validProviders.includes(provider)) {
    return c.json({ error: "Invalid provider. Must be one of: " + validProviders.join(", ") }, 400);
  }

  const validUseFor = ["chat", "transcription", "both"];
  const useForValue = validUseFor.includes(useFor) ? useFor : "both";

  const config: ProviderConfig = {
    id: crypto.randomUUID(),
    name: String(name).trim(),
    provider,
    apiKey: String(apiKey).trim(),
    model: String(model).trim(),
    baseUrl: String(baseUrl || "").trim(),
    temperature: typeof temperature === "number" ? temperature : 0.7,
    maxTokens: typeof maxTokens === "number" ? maxTokens : 4096,
    stream: stream !== false,
    streamTranscribe: streamTranscribe !== false,
    timeout: typeof timeout === "number" ? timeout : 30,
    retries: typeof retries === "number" ? retries : 2,
    isActive: true,
    useFor: useForValue,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };

  await saveProvider(c.env, config);

  const existing = await listProviders(c.env);
  if (existing.length === 1) {
    await setActiveProvider(c.env, config.id);
  }

  return c.json({ id: config.id, message: "Provider created" }, 201);
});

admin.put("/providers/:id", async (c) => {
  const id = c.req.param("id");
  const existing = await getProvider(c.env, id);
  if (!existing) return c.json({ error: "Provider not found" }, 404);

  const body = await c.req.json();
  const validUseFor = ["chat", "transcription", "both"];
  const updated: ProviderConfig = {
    ...existing,
    name: body.name !== undefined ? String(body.name).trim() : existing.name,
    provider: body.provider || existing.provider,
    apiKey: body.apiKey !== undefined ? String(body.apiKey).trim() : existing.apiKey,
    model: body.model !== undefined ? String(body.model).trim() : existing.model,
    baseUrl: body.baseUrl !== undefined ? String(body.baseUrl).trim() : existing.baseUrl,
    temperature: body.temperature !== undefined ? body.temperature : existing.temperature,
    maxTokens: body.maxTokens !== undefined ? body.maxTokens : existing.maxTokens,
    stream: body.stream !== undefined ? body.stream : existing.stream,
    streamTranscribe: body.streamTranscribe !== undefined ? body.streamTranscribe : existing.streamTranscribe,
    timeout: body.timeout !== undefined ? body.timeout : existing.timeout,
    retries: body.retries !== undefined ? body.retries : existing.retries,
    isActive: body.isActive !== undefined ? body.isActive : existing.isActive,
    useFor: body.useFor !== undefined && validUseFor.includes(body.useFor) ? body.useFor : existing.useFor || "both",
  };

  await saveProvider(c.env, updated);
  return c.json({ message: "Provider updated" });
});

admin.delete("/providers/:id", async (c) => {
  const id = c.req.param("id");
  const deleted = await deleteProvider(c.env, id);
  if (!deleted) return c.json({ error: "Provider not found" }, 404);
  return c.json({ message: "Provider deleted" });
});

admin.post("/providers/:id/toggle", async (c) => {
  const id = c.req.param("id");
  try {
    const config = await getProvider(c.env, id);
    if (!config) return c.json({ error: "Provider not found" }, 404);
    
    // Toggle isActive
    config.isActive = !config.isActive;
    await saveProvider(c.env, config);
    
    return c.json({ message: `Provider ${config.isActive ? 'activated' : 'deactivated'}`, isActive: config.isActive });
  } catch (e) {
    return c.json({ error: e instanceof Error ? e.message : "Failed to toggle" }, 400);
  }
});

admin.post("/providers/:id/test", async (c) => {
  const id = c.req.param("id");
  const config = await getProvider(c.env, id);
  if (!config) return c.json({ error: "Provider not found" }, 404);

  const result = await testProviderConnection(c.env, config);
  return c.json(result);
});

admin.post("/providers/test", async (c) => {
  const body = await c.req.json();
  const { provider, apiKey, model, baseUrl, timeout, useFor } = body;

  if (!provider || !apiKey || !model) {
    return c.json({ error: "provider, apiKey, and model are required" }, 400);
  }
  
  const validUseFor = ["chat", "transcription", "both"];
  const useForValue = validUseFor.includes(useFor) ? useFor : "both";

  const config: ProviderConfig = {
    id: "test",
    name: "test",
    provider,
    apiKey: String(apiKey).trim(),
    model: String(model).trim(),
    baseUrl: String(baseUrl || "").trim(),
    temperature: 0,
    maxTokens: 10,
    stream: false,
    timeout: typeof timeout === "number" ? timeout : 15,
    retries: 0,
    isActive: true,
    useFor: useForValue as "chat" | "transcription" | "both",
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };

  const result = await testProviderConnection(c.env, config);
  return c.json(result);
});

// ── API Key Management ──

admin.get("/keys", async (c) => {
  const keys = await listGatewayKeys(c.env);
  return c.json({ keys });
});

admin.post("/keys", async (c) => {
  try {
    const body = await c.req.json();
    const { name, permissions, expiresIn, rateLimit, dailyLimit, credits, creditPerClip, creditPerMinute } = body;

    if (!name || typeof name !== "string" || !name.trim()) {
      return c.json({ error: "Key name is required" }, 400);
    }

    const defaultPermissions = Array.isArray(permissions) ? permissions : ["chat", "models", "transcribe"];
    const expiresAt = parseExpiryDuration(expiresIn ?? "30d");

    const parsedRateLimit = typeof rateLimit === "number" && rateLimit > 0 ? Math.min(rateLimit, 10000) : 60;
    const parsedDailyLimit = typeof dailyLimit === "number" && dailyLimit > 0 ? Math.min(dailyLimit, 1000000) : 10000;
    const parsedCredits = typeof credits === "number" && credits >= 0 ? credits : (credits === null || credits === "unlimited" ? null : null);
    const parsedCreditPerClip = typeof creditPerClip === "number" && creditPerClip >= 0 ? creditPerClip : 5;
    const parsedCreditPerMinute = typeof creditPerMinute === "number" && creditPerMinute >= 0 ? creditPerMinute : 1;

    const { key, keyData } = await generateGatewayKey(
      c.env,
      name.trim(),
      defaultPermissions,
      expiresAt,
      parsedRateLimit,
      parsedDailyLimit,
      parsedCredits,
      parsedCreditPerClip,
      parsedCreditPerMinute,
    );

    return c.json({
      message: "API key created. Save this key - it won't be shown again.",
      key,
      id: keyData.id,
      name: keyData.name,
      permissions: keyData.permissions,
      rateLimit: keyData.rateLimit,
      dailyLimit: keyData.dailyLimit,
      expiresAt: keyData.expiresAt,
      credits: keyData.credits,
      creditsUsed: keyData.creditsUsed,
      creditPerClip: keyData.creditPerClip,
      creditPerMinute: keyData.creditPerMinute,
    }, 201);
  } catch (e) {
    console.error("[admin/keys] Error creating key:", e);
    return c.json({ error: e instanceof Error ? e.message : "Failed to create key" }, 500);
  }
});

admin.patch("/keys/:keyId", async (c) => {
  const keyId = c.req.param("keyId");
  const body = await c.req.json();

  const updates: Record<string, unknown> = {};
  if (body.name !== undefined) {
    if (typeof body.name !== "string" || !body.name.trim()) {
      return c.json({ error: "Invalid name" }, 400);
    }
    updates.name = body.name.trim();
  }
  if (body.rateLimit !== undefined) {
    if (typeof body.rateLimit !== "number" || body.rateLimit < 1) {
      return c.json({ error: "Invalid rateLimit" }, 400);
    }
    updates.rateLimit = Math.min(body.rateLimit, 10000);
  }
  if (body.dailyLimit !== undefined) {
    if (typeof body.dailyLimit !== "number" || body.dailyLimit < 1) {
      return c.json({ error: "Invalid dailyLimit" }, 400);
    }
    updates.dailyLimit = Math.min(body.dailyLimit, 1000000);
  }
  if (body.isActive !== undefined) updates.isActive = !!body.isActive;
  if (body.credits !== undefined) {
    updates.credits = typeof body.credits === "number" && body.credits >= 0 ? body.credits : null;
  }
  if (body.creditsUsed !== undefined && typeof body.creditsUsed === "number") {
    updates.creditsUsed = Math.max(0, body.creditsUsed);
  }
  if (body.creditPerClip !== undefined && typeof body.creditPerClip === "number") {
    updates.creditPerClip = Math.max(0, body.creditPerClip);
  }
  if (body.creditPerMinute !== undefined && typeof body.creditPerMinute === "number") {
    updates.creditPerMinute = Math.max(0, body.creditPerMinute);
  }

  if (body.expiresIn !== undefined) {
    updates.expiresAt = parseExpiryDuration(body.expiresIn);
  }

  const updated = await updateGatewayKey(c.env, keyId, updates);
  if (!updated) {
    return c.json({ error: "Key not found" }, 404);
  }

  updated.key = "***";
  return c.json({ key: updated });
});

admin.delete("/keys/:keyId", async (c) => {
  const keyId = c.req.param("keyId");
  const revoked = await revokeGatewayKey(c.env, keyId);
  if (!revoked) {
    return c.json({ error: "Key not found" }, 404);
  }
  return c.json({ message: "API key revoked successfully" });
});

admin.get("/keys/:keyId/usage", async (c) => {
  const keyId = c.req.param("keyId");
  const records: unknown[] = [];

  try {
    const usageList = await c.env.API_KEYS.list({ prefix: "usage:" + keyId + ":" });
    for (const item of usageList.keys.slice(0, 100)) {
      const usageStr = await c.env.API_KEYS.get(item.name);
      if (usageStr) {
        records.push(JSON.parse(usageStr));
      }
    }
  } catch (e) {
    console.error("Failed to list usage records from KV:", e);
  }

  return c.json({
    keyId,
    totalRequests: records.length,
    records: records.sort((a: any, b: any) => b.timestamp - a.timestamp),
  });
});

// ── Request Logs ──

admin.get("/logs", async (c) => {
  const limit = Math.min(parseInt(c.req.query("limit") || "20", 10), 50);
  const logs: Array<Record<string, unknown>> = [];

  try {
    const list = await c.env.API_KEYS.list({ prefix: "log:", limit: Math.min(limit * 2, 100) });

    // Parallel KV reads instead of sequential
    const entries = await Promise.all(
      list.keys.map(async (item) => {
        const data = await c.env.API_KEYS.get(item.name);
        if (!data) return null;
        try {
          const entry = JSON.parse(data);
          if (entry.keyId || (entry.path && entry.path.startsWith("/v1/"))) {
            return entry;
          }
        } catch {}
        return null;
      })
    );
    
    logs.push(...(entries.filter(Boolean) as Array<Record<string, unknown>>));
  } catch (e) {
    console.error("Failed to list request logs from KV:", e);
  }

  logs.sort((a, b) => (b.timestamp as number) - (a.timestamp as number));
  return c.json({ logs: logs.slice(0, limit) });
});

export { admin as adminRoutes };
