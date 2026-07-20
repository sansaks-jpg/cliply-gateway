import { Hono } from "hono";
import { cors } from "hono/cors";
import { Env, GatewayKey, OpenAIChatRequest } from "./types";
import { validateGatewayKey, recordUsage, checkPermission, generateRequestId } from "./services/auth";
import { routeChatCompletion, routeTranscription } from "./ai/router";
import { adminRoutes } from "./routes/admin";
import adminHtml from "./admin.html";

type Variables = { keyData: GatewayKey; requestId: string; loggedModel?: string; promptTokens?: number; completionTokens?: number };

const app = new Hono<{ Bindings: Env; Variables: Variables }>();

// Load process.env and inject LocalKV / SupabaseKV (must run first)
app.use("*", async (c, next) => {
  if (!c.env) c.env = {} as any;
  if (typeof process !== "undefined" && process.env) {
    Object.assign(c.env, process.env);
  }

  // If Supabase credentials are provided, use SupabaseKV as the database layer (works on both Workers & Node.js)
  if (c.env.SUPABASE_URL && c.env.SUPABASE_ANON_KEY) {
    const { SupabaseKV } = await import("./services/supabase-kv");
    c.env.API_KEYS = new SupabaseKV(c.env.SUPABASE_URL, c.env.SUPABASE_ANON_KEY) as any;
  } else if (typeof process !== "undefined" && process.env && !c.env.API_KEYS) {
    // Fallback to LocalKV in Node.js/VPS if Supabase is not configured
    const { LocalKV } = await import("./services/local-kv");
    c.env.API_KEYS = new LocalKV("./kv.json") as any;
  }

  await next();
});

// Request logging middleware — log all /v1/* client requests
app.use("/v1/*", async (c, next) => {
  const requestId = c.req.header("X-Request-Id") || generateRequestId();
  c.set("requestId", requestId);
  c.header("X-Request-Id", requestId);

  const apiKey = c.req.header("X-API-Key") || c.req.header("Authorization")?.replace("Bearer ", "");
  const start = Date.now();

  await next();

  const duration = Date.now() - start;
  const keyData = c.get("keyData");

  const apiKeyDisplay = apiKey 
    ? (apiKey.length > 12 ? `${apiKey.slice(0, 8)}...${apiKey.slice(-4)}` : apiKey) 
    : "-";

  const logEntry = {
    id: requestId,
    timestamp: start,
    method: c.req.method,
    path: c.req.path,
    status: c.res.status,
    duration,
    keyId: keyData?.id || null,
    keyName: keyData?.name || (apiKey ? "Key Tidak Valid" : "Tanpa Key"),
    apiKeyDisplay,
    rawApiKey: apiKey || null,
    model: c.get("loggedModel") || null,
    promptTokens: c.get("promptTokens") || 0,
    completionTokens: c.get("completionTokens") || 0,
  };

  const key = "log:" + String(start).padStart(13, "0") + ":" + requestId;
  console.log("[request_log]", JSON.stringify(logEntry));

  try {
    // Expiration time set to 24 hours (86400 seconds) to prevent infinite growth
    await c.env.API_KEYS.put(key, JSON.stringify(logEntry), { expirationTtl: 86400 });
  } catch (e) {
    console.error("Failed to save request log to KV:", e);
  }
});

app.use("*", cors({
  origin: "*",
  allowMethods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
  allowHeaders: ["Content-Type", "Authorization", "X-API-Key", "X-Admin-Key"],
}));

app.get("/health", (c) => {
  return c.json({ status: "ok", environment: c.env.ENVIRONMENT });
});

app.get("/", (c) => c.html(adminHtml));
app.get("/admin", (c) => c.html(adminHtml));

app.route("/admin", adminRoutes);

const MAX_BODY_BYTES = 50 * 1024 * 1024; // 50MB — audio file transcription via multipart

app.use("/v1/*", async (c, next) => {
  const contentLength = c.req.header("Content-Length");
  if (contentLength && parseInt(contentLength, 10) > MAX_BODY_BYTES) {
    return c.json({ error: "Request body too large (max 25MB)" }, 413);
  }

  const apiKey = c.req.header("X-API-Key") || c.req.header("Authorization")?.replace("Bearer ", "");

  if (!apiKey) {
    const reqId = c.get("requestId");
    console.error("[auth/%s] Missing API key — path: %s", reqId, c.req.path);
    return c.json({ error: "API key required. Pass X-API-Key header or Authorization: Bearer <key>" }, 401);
  }

  const result = await validateGatewayKey(c.env, apiKey);

  if (result.error) {
    const reqId = c.get("requestId");
    const keyPrefix = apiKey.slice(0, 8) + "..." + apiKey.slice(-4);
    const isRateLimit = result.error === "Rate limit exceeded" || result.error === "Daily limit exceeded";
    const status = isRateLimit ? 429 : 401;
    const headers: Record<string, string> = {};
    if (isRateLimit) {
      headers["Retry-After"] = "60";
    }
    console.error("[auth/%s] Rejected key=%s path=%s reason=%s", reqId, keyPrefix, c.req.path, result.error);
    return c.json({ error: result.error }, status, headers);
  }

  c.set("keyData", result.key!);
  await next();
});

app.post("/v1/chat/completions", async (c) => {
  const keyData = c.get("keyData");

  if (!checkPermission(keyData, "chat")) {
    return c.json({ error: "Key does not have chat permission" }, 403);
  }

  let body: OpenAIChatRequest;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "Invalid JSON body" }, 400);
  }

  if (!body.messages || !Array.isArray(body.messages) || body.messages.length === 0) {
    return c.json({ error: "messages array is required and must not be empty" }, 400);
  }

  c.set("loggedModel", body.model || "default");
  const stream = !!body.stream;

  try {
    const result = await routeChatCompletion(c.env, body.messages, stream, body.response_format);
    if (result.promptTokens) c.set("promptTokens", result.promptTokens);
    if (result.completionTokens) c.set("completionTokens", result.completionTokens);

    try {
      await recordUsage(c.env, keyData.id, "/v1/chat/completions", result.provider);
    } catch (e) {
      console.error("Usage recording failed:", e);
    }

    return result.response;
  } catch (e) {
    const message = e instanceof Error ? e.message : "Chat completion failed";
    console.error(message, e);
    return c.json({ error: message }, 502);
  }
});

app.post("/v1/transcribe", async (c) => {
  const keyData = c.get("keyData");

  if (!checkPermission(keyData, "transcribe") && !checkPermission(keyData, "chat")) {
    return c.json({ error: "Key does not have transcribe permission" }, 403);
  }

  let formData: FormData;
  try {
    formData = await c.req.formData();
  } catch {
    return c.json({ error: "Invalid multipart form data. Send audio file as 'file' field." }, 400);
  }

  const file = formData.get("file");
  if (!file || typeof file === "string") {
    return c.json({ error: "Missing 'file' field in multipart form data" }, 400);
  }

  const language = formData.get("language")?.toString() || undefined;
  c.set("loggedModel", "Whisper Audio");

  try {
    const result = await routeTranscription(c.env, file, language);
    if (result.promptTokens) c.set("promptTokens", result.promptTokens);
    if (result.completionTokens) c.set("completionTokens", result.completionTokens);

    try {
      await recordUsage(c.env, keyData.id, "/v1/transcribe", result.provider);
    } catch (e) {
      console.error("Usage recording failed:", e);
    }

    return result.response;
  } catch (e) {
    const message = e instanceof Error ? e.message : "Transcription failed";
    console.error("[transcribe] " + message, e);
    return c.json({ error: message }, 502);
  }
});

app.get("/v1/credits", async (c) => {
  const keyData = c.get("keyData");
  if (!keyData) return c.json({ error: "Unauthorized" }, 401);

  const credits = keyData.credits ?? null;
  const creditsUsed = keyData.creditsUsed || 0;
  const creditsRemaining = credits !== null ? Math.max(0, credits - creditsUsed) : null;
  const creditPerClip = typeof keyData.creditPerClip === "number" ? keyData.creditPerClip : 5;
  const creditPerMinute = typeof keyData.creditPerMinute === "number" ? keyData.creditPerMinute : 1;

  return c.json({
    keyId: keyData.id,
    keyName: keyData.name,
    credits,
    creditsUsed,
    creditsRemaining,
    creditPerClip,
    creditPerMinute,
    isUnlimited: credits === null,
  });
});

app.post("/v1/credits/check", async (c) => {
  const keyData = c.get("keyData");
  if (!keyData) return c.json({ error: "Unauthorized" }, 401);

  const body = await c.req.json().catch(() => ({}));
  const rawAmount = Number(body.amount);
  const requiredAmount = Number.isInteger(rawAmount) && rawAmount > 0 ? rawAmount : 0;
  if (requiredAmount <= 0) return c.json({ error: "Jumlah kredit yang diperiksa tidak valid" }, 400);

  const { checkGatewayCredits } = await import("./services/auth");
  const res = await checkGatewayCredits(c.env, keyData.id, requiredAmount);
  if (!res.valid) {
    return c.json({ valid: false, message: res.message, creditsRemaining: res.creditsRemaining }, 400);
  }

  return c.json({ valid: true, creditsRemaining: res.creditsRemaining });
});

app.post("/v1/credits/deduct", async (c) => {
  const keyData = c.get("keyData");
  if (!keyData) return c.json({ error: "Unauthorized" }, 401);

  const body = await c.req.json().catch(() => ({}));
  const rawAmount = Number(body.amount);
  const amount = Number.isInteger(rawAmount) && rawAmount > 0 && rawAmount <= 10000 ? rawAmount : 0;
  if (amount <= 0) return c.json({ error: "Jumlah pemotongan kredit tidak valid" }, 400);

  const taskId = typeof body.taskId === "string" && body.taskId.trim() ? body.taskId.trim() : undefined;

  const { deductGatewayCredits } = await import("./services/auth");
  const res = await deductGatewayCredits(c.env, keyData.id, amount, taskId);
  if (!res.success) {
    return c.json({ error: res.message || "Gagal memotong kredit" }, 400);
  }

  return c.json({
    success: true,
    amountDeducted: amount,
    taskId: taskId || null,
    creditsRemaining: res.creditsRemaining,
    creditsUsed: res.creditsUsed,
  });
});

app.post("/v1/credits/refund", async (c) => {
  const keyData = c.get("keyData");
  if (!keyData) return c.json({ error: "Unauthorized" }, 401);

  const body = await c.req.json().catch(() => ({}));
  const rawAmount = Number(body.amount);
  const amount = Number.isInteger(rawAmount) && rawAmount > 0 && rawAmount <= 10000 ? rawAmount : 0;
  const taskId = typeof body.taskId === "string" && body.taskId.trim() ? body.taskId.trim() : undefined;

  if (amount <= 0 && !taskId) return c.json({ error: "Jumlah atau taskId refund kredit tidak valid" }, 400);

  const { refundGatewayCredits } = await import("./services/auth");
  const res = await refundGatewayCredits(c.env, keyData.id, amount, taskId);
  if (!res.success) {
    return c.json({ error: res.message || "Gagal mengembalikan kredit" }, 400);
  }

  return c.json({
    success: true,
    amountRefunded: amount,
    taskId: taskId || null,
    creditsRemaining: res.creditsRemaining,
    creditsUsed: res.creditsUsed,
  });
});

app.get("/v1/providers/status", async (c) => {
  const keyData = c.get("keyData");

  if (!checkPermission(keyData, "chat") && !checkPermission(keyData, "transcribe")) {
    return c.json({ error: "Insufficient permissions" }, 403);
  }

  const { getActiveProviderForChat, getActiveProviderForTranscription } = await import("./services/providers");
  const [chatProvider, transcribeProvider] = await Promise.all([
    getActiveProviderForChat(c.env),
    getActiveProviderForTranscription(c.env),
  ]);

  return c.json({
    chat: chatProvider
      ? { provider: chatProvider.provider, model: chatProvider.model, name: chatProvider.name, isActive: chatProvider.isActive }
      : null,
    transcription: transcribeProvider
      ? { provider: transcribeProvider.provider, model: transcribeProvider.model, name: transcribeProvider.name, isActive: transcribeProvider.isActive }
      : null,
    hasChat: !!chatProvider,
    hasTranscription: !!transcribeProvider,
  });
});

app.get("/v1/models", async (c) => {
  const keyData = c.get("keyData");

  if (!checkPermission(keyData, "models")) {
    return c.json({ error: "Key does not have models permission" }, 403);
  }

  try {
    await recordUsage(c.env, keyData.id, "/v1/models", "gateway");
  } catch (e) {
    console.error("Usage recording failed:", e);
  }

  // Return the active chat provider's model info
  const { getActiveProviderForChat } = await import("./services/providers");
  const provider = await getActiveProviderForChat(c.env);

  const models = provider ? [{
    id: provider.model,
    object: "model",
    created: Math.floor(provider.createdAt / 1000),
    owned_by: provider.provider,
    permission: [],
    root: provider.model,
    parent: null,
  }] : [];

  return c.json({ object: "list", data: models });
});

app.notFound((c) => {
  return c.json({ error: "Not found" }, 404);
});

app.onError((err: Error, c) => {
  console.error("Unhandled error:", err);
  return c.json({ error: "Internal server error" }, 500);
});

export default app;
