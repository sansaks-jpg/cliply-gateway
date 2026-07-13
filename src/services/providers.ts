import { Env, ProviderConfig } from "../types";

const PROVIDER_KEY_PREFIX = "provider:";
const ACTIVE_PROVIDER_KEY = "config:active_provider_id";
const CACHE_CHAT_PROVIDER = "cache:active_chat_provider";
const CACHE_TRANSCRIPTION_PROVIDER = "cache:active_transcription_provider";

export async function saveProvider(env: Env, config: ProviderConfig): Promise<void> {
  config.updatedAt = Date.now();
  await env.API_KEYS.put(PROVIDER_KEY_PREFIX + config.id, JSON.stringify(config));
  
  // Sync index
  try {
    const providers = await listProviders(env);
    const existingIdx = providers.findIndex(p => p.id === config.id);
    if (existingIdx !== -1) {
      providers[existingIdx] = config;
    } else {
      providers.push(config);
    }
    const sorted = providers.sort((a, b) => b.updatedAt - a.updatedAt);
    await env.API_KEYS.put("index:providers", JSON.stringify(sorted));
  } catch (e) {
    console.error("Failed to update providers index on save:", e);
  }

  await refreshProviderCache(env);
}

export async function getProvider(env: Env, id: string): Promise<ProviderConfig | null> {
  const data = await env.API_KEYS.get(PROVIDER_KEY_PREFIX + id);
  return data ? JSON.parse(data) : null;
}

export async function listProviders(env: Env): Promise<ProviderConfig[]> {
  try {
    const indexStr = await env.API_KEYS.get("index:providers");
    if (indexStr) {
      return JSON.parse(indexStr);
    }
  } catch (e) {
    console.error("Failed to read providers index:", e);
  }

  try {
    const list = await env.API_KEYS.list({ prefix: PROVIDER_KEY_PREFIX });
    const providers: ProviderConfig[] = [];
    for (const item of list.keys) {
      const data = await env.API_KEYS.get(item.name);
      if (data) providers.push(JSON.parse(data));
    }
    const sorted = providers.sort((a, b) => b.updatedAt - a.updatedAt);
    
    try {
      await env.API_KEYS.put("index:providers", JSON.stringify(sorted));
    } catch {}
    
    return sorted;
  } catch (e) {
    console.error("List providers fallback failed:", e);
    return [];
  }
}

export async function deleteProvider(env: Env, id: string): Promise<boolean> {
  const exists = await env.API_KEYS.get(PROVIDER_KEY_PREFIX + id);
  if (!exists) return false;
  await env.API_KEYS.delete(PROVIDER_KEY_PREFIX + id);
  
  // Sync index
  try {
    const providers = await listProviders(env);
    const filtered = providers.filter(p => p.id !== id);
    await env.API_KEYS.put("index:providers", JSON.stringify(filtered));
  } catch (e) {
    console.error("Failed to update providers index on delete:", e);
  }

  const activeId = await getActiveProviderId(env);
  if (activeId === id) {
    await env.API_KEYS.delete(ACTIVE_PROVIDER_KEY);
  }
  await refreshProviderCache(env);
  return true;
}

export async function getActiveProviderId(env: Env): Promise<string | null> {
  return await env.API_KEYS.get(ACTIVE_PROVIDER_KEY);
}

export async function setActiveProvider(env: Env, id: string): Promise<void> {
  const config = await getProvider(env, id);
  if (!config) throw new Error("Provider not found");
  await env.API_KEYS.put(ACTIVE_PROVIDER_KEY, id);
  await refreshProviderCache(env);
}

export async function getActiveProvider(env: Env): Promise<ProviderConfig | null> {
  const id = await getActiveProviderId(env);
  if (!id) return null;
  return await getProvider(env, id);
}

export async function getActiveProviderForChat(env: Env): Promise<ProviderConfig | null> {
  const providers = await listProviders(env);
  const activeChatProviders = providers.filter(p => p.isActive && (p.useFor === "chat" || p.useFor === "both"));
  
  if (activeChatProviders.length === 0) {
    const fallback = await getActiveProvider(env);
    return fallback && fallback.useFor !== "transcription" ? fallback : null;
  }
  
  if (activeChatProviders.length === 1) {
    return activeChatProviders[0];
  }
  
  // Multiple active providers -> Round-robin!
  try {
    const counterStr = await env.API_KEYS.get("rr:chat:counter");
    let counter = counterStr ? parseInt(counterStr, 10) : 0;
    
    const selected = activeChatProviders[counter % activeChatProviders.length];
    
    // Increment and write counter (modulo to avoid overflow)
    await env.API_KEYS.put("rr:chat:counter", String((counter + 1) % activeChatProviders.length));
    
    return selected;
  } catch (e) {
    console.error("Round-robin selection failed, falling back to first active:", e);
    return activeChatProviders[0];
  }
}

export async function getActiveProviderForTranscription(env: Env): Promise<ProviderConfig | null> {
  const providers = await listProviders(env);
  const activeTranscriptionProviders = providers.filter(p => p.isActive && (p.useFor === "transcription" || p.useFor === "both"));
  
  if (activeTranscriptionProviders.length === 0) {
    return null;
  }
  
  if (activeTranscriptionProviders.length === 1) {
    return activeTranscriptionProviders[0];
  }
  
  // Multiple active transcription providers -> Round-robin!
  try {
    const counterStr = await env.API_KEYS.get("rr:transcribe:counter");
    let counter = counterStr ? parseInt(counterStr, 10) : 0;
    
    const selected = activeTranscriptionProviders[counter % activeTranscriptionProviders.length];
    
    // Increment and write counter
    await env.API_KEYS.put("rr:transcribe:counter", String((counter + 1) % activeTranscriptionProviders.length));
    
    return selected;
  } catch (e) {
    console.error("Round-robin selection failed, falling back to first active:", e);
    return activeTranscriptionProviders[0];
  }
}

export async function refreshProviderCache(env: Env): Promise<void> {
  // Deprecated: Round-robin selection evaluates dynamically from providers index list
}

export async function testProviderConnection(
  env: Env,
  config: ProviderConfig,
): Promise<{
  success: boolean;
  responseTimeMs: number;
  model?: string;
  error?: string;
}> {
  const start = Date.now();
  try {
    const { url, headers, body } = buildTestRequest(config);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), (config.timeout || 15) * 1000);

    const resp = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    clearTimeout(timeout);

    const responseTimeMs = Date.now() - start;

    if (!resp.ok) {
      const errText = await resp.text();
      return {
        success: false,
        responseTimeMs,
        error: resp.status + ": " + errText.slice(0, 300),
      };
    }

    const text = await resp.text();
    let data: Record<string, unknown>;
    try {
      data = JSON.parse(text);
    } catch (e) {
      // If it contains multiple JSONs or trailing garbage, try to extract the first JSON object
      const match = text.match(/\{[\s\S]*\}/);
      if (match) {
        try {
          data = JSON.parse(match[0]);
        } catch (innerE) {
          throw new Error(`Invalid JSON response: ${text.slice(0, 300)}`);
        }
      } else {
        throw new Error(`Invalid JSON response: ${text.slice(0, 300)}`);
      }
    }
    const returnedModel = extractModelFromResponse(config.provider, data);

    return { success: true, responseTimeMs, model: returnedModel };
  } catch (e) {
    return {
      success: false,
      responseTimeMs: Date.now() - start,
      error: e instanceof Error ? e.message : String(e),
    };
  }
}

function buildTestRequest(config: ProviderConfig): {
  url: string;
  headers: Record<string, string>;
  body: unknown;
} {
  const testMessages = [{ role: "user" as const, content: "Say 'ok' and nothing else." }];
  
  // If this is a transcription provider, the model won't support chat completions.
  // Use a fallback chat model just to verify the API key works.
  let testModel = config.model;
  if (config.useFor === "transcription") {
    if (config.provider === "groq") testModel = "llama-3.1-8b-instant";
    else if (config.provider === "openai") testModel = "gpt-4o-mini";
    else if (config.provider === "gemini") testModel = "gemini-1.5-flash";
    else if (config.provider === "anthropic") testModel = "claude-3-haiku-20240307";
  }

  switch (config.provider) {
    case "anthropic":
      return {
        url: "https://api.anthropic.com/v1/messages",
        headers: {
          "Content-Type": "application/json",
          "x-api-key": config.apiKey,
          "anthropic-version": "2024-10-22",
        },
        body: {
          model: testModel,
          max_tokens: 10,
          temperature: 0,
          messages: [{ role: "user", content: testMessages[0].content }],
          stream: false,
        },
      };
    case "gemini":
      return {
        url: "https://generativelanguage.googleapis.com/v1beta/models/" + testModel + ":generateContent?key=" + config.apiKey,
        headers: { "Content-Type": "application/json" },
        body: {
          contents: [{ role: "user", parts: [{ text: testMessages[0].content }] }],
          generationConfig: { temperature: 0, maxOutputTokens: 10 },
        },
      };
    case "groq":
      return {
        url: "https://api.groq.com/openai/v1/chat/completions",
        headers: {
          "Content-Type": "application/json",
          "Authorization": "Bearer " + config.apiKey,
        },
        body: {
          model: testModel,
          messages: testMessages,
          temperature: 0,
          max_tokens: 10,
          stream: false,
        },
      };
    case "openai":
    case "openrouter":
    case "custom":
    default: {
      const baseUrl = (config.baseUrl || "https://api.openai.com").replace(/\/+$/, "").replace(/\/v1$/, "");
      return {
        url: baseUrl + "/v1/chat/completions",
        headers: {
          "Content-Type": "application/json",
          "Authorization": "Bearer " + config.apiKey,
        },
        body: {
          model: testModel,
          messages: testMessages,
          temperature: 0,
          max_tokens: 10,
          stream: false,
        },
      };
    }
  }
}

function extractModelFromResponse(provider: string, data: Record<string, unknown>): string | undefined {
  switch (provider) {
    case "anthropic":
      return data.model as string | undefined;
    case "gemini":
      return data.modelVersion as string | undefined;
    case "openai":
    case "openrouter":
    case "groq":
    case "custom":
    default:
      return data.model as string | undefined;
  }
}
