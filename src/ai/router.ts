import { Env, ProviderConfig, ChatMessage, TranscriptionResult } from "../types";
import { getActiveProvider, getActiveProviderForChat, getActiveProviderForTranscription } from "../services/providers";

export interface RouteResult {
  response: Response;
  provider: string;
  model: string;
  promptTokens?: number;
  completionTokens?: number;
}

export async function routeChatCompletion(
  env: Env,
  messages: ChatMessage[],
  stream: boolean,
  responseFormat?: unknown,
): Promise<RouteResult> {
  const config = await getActiveProviderForChat(env);
  if (!config) {
    throw new Error("No active provider configured. Configure one in the admin dashboard.");
  }

  if (!config.isActive) {
    throw new Error("Active provider is disabled.");
  }

  const makeRequest = async (payload: { url: string; headers: Record<string, string>; body: unknown }) => {
    const controller = new AbortController();
    const timeoutMs = stream
      ? Math.max((config.timeout || 60) * 1000, 300_000)
      : (config.timeout || 120) * 1000; // Default 120s untuk non-stream agar model reasoning tidak timeout
    const timeout = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const resp = await fetch(payload.url, {
        method: "POST",
        headers: payload.headers,
        body: JSON.stringify(payload.body),
        signal: controller.signal,
      });
      clearTimeout(timeout);
      return resp;
    } catch (e) {
      clearTimeout(timeout);
      throw e;
    }
  };

  const initialPayload = buildProviderRequest(config, messages, stream, responseFormat);
  let resp = await makeRequest(initialPayload);

  // Fallback: If failed because model does not support response_format/json_object, retry without response_format
  if (!resp.ok && resp.status === 400 && responseFormat) {
    const errText = await resp.clone().text();
    const errLower = errText.toLowerCase();
    if (
      errLower.includes("response_format") ||
      errLower.includes("json_object") ||
      errLower.includes("compatible") ||
      errLower.includes("structured") ||
      errLower.includes("schema")
    ) {
      console.warn(`[gateway] Provider rejected response_format: ${errText.slice(0, 200)}. Retrying without response_format...`);
      const fallbackPayload = buildProviderRequest(config, messages, stream, undefined);
      resp = await makeRequest(fallbackPayload);
    }
  }

  if (!resp.ok) {
    const errText = await resp.text();
    throw new Error(config.provider + " returned " + resp.status + ": " + errText.slice(0, 500));
  }

  const promptText = messages.map(m => m.content || "").join(" ");
  const estimatedPromptTokens = Math.max(1, Math.ceil(promptText.length / 4));

  const responseContentType = resp.headers.get("content-type") || "";

  if (stream) {
    if (responseContentType.includes("text/event-stream")) {
      if (!resp.body) {
        throw new Error("Response body is empty or null for event-stream");
      }
      const normalizedStream = normalizeStreamResponse(
        config.provider,
        resp.body,
        responseContentType,
        config.model,
      );
      return {
        response: new Response(normalizedStream, {
          headers: {
            "Content-Type": "text/event-stream",
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
          },
        }),
        provider: config.provider,
        model: config.model,
        promptTokens: estimatedPromptTokens,
        completionTokens: 0,
      };
    }

    const text = await resp.text();
    let content = "";
    try {
      const data = JSON.parse(text) as Record<string, unknown>;
      content = extractContentFromResponse(config.provider, data);
    } catch {
      content = text;
    }
    const sseStream = jsonToSseStream(content, config.model);
    return {
      response: new Response(sseStream, {
        headers: {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          "Connection": "keep-alive",
        },
      }),
      provider: config.provider,
      model: config.model,
      promptTokens: estimatedPromptTokens,
      completionTokens: Math.max(1, Math.ceil(content.length / 4)),
    };
  }

  const data = await resp.json() as Record<string, unknown>;
  const content = extractContentFromResponse(config.provider, data);
  const usage = (data.usage as Record<string, number> | undefined) || (data.usageMetadata as Record<string, number> | undefined);
  const promptTokens = usage?.prompt_tokens || usage?.promptTokenCount || usage?.input_tokens || estimatedPromptTokens;
  const completionTokens = usage?.completion_tokens || usage?.candidatesTokenCount || usage?.output_tokens || Math.max(1, Math.ceil(content.length / 4));

  const normalized = {
    id: "chatcmpl-" + crypto.randomUUID().slice(0, 12),
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: config.model,
    choices: [{
      index: 0,
      message: { role: "assistant", content },
      finish_reason: "stop",
    }],
    usage: {
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      total_tokens: promptTokens + completionTokens,
    },
  };

  return {
    response: new Response(JSON.stringify(normalized), {
      headers: { "Content-Type": "application/json" },
    }),
    provider: config.provider,
    model: config.model,
    promptTokens,
    completionTokens,
  };
}

function buildProviderRequest(
  config: ProviderConfig,
  messages: ChatMessage[],
  stream: boolean,
  responseFormat?: any,
): { url: string; headers: Record<string, string>; body: unknown } {
  const temp = config.temperature ?? 0.7;
  let maxTok = config.maxTokens ?? 4096;
  // Reasoning models (DeepSeek R1, etc.) need large token headroom because the
  // internal reasoning chain can consume 8K+ tokens before any visible content.
  // Bumping from 8192 to 16384 ensures the JSON answer finishes reliably.
  if (config.model.includes("deepseek") || config.model.includes("r1") || config.provider === "custom" || config.provider === "openrouter") {
    maxTok = 16384;
  }

  switch (config.provider) {
    case "anthropic": {
      const systemMsgs = messages.filter(m => m.role === "system");
      const nonSystem = messages.filter(m => m.role !== "system");
      const body: Record<string, unknown> = {
        model: config.model,
        max_tokens: maxTok,
        temperature: temp,
        messages: nonSystem.map(m => ({
          role: m.role === "assistant" ? "assistant" : "user",
          content: m.content,
        })),
        stream,
      };
      if (systemMsgs.length > 0) {
        body.system = systemMsgs.map(m => m.content).join("\n\n");
      }
      return {
        url: "https://api.anthropic.com/v1/messages",
        headers: {
          "Content-Type": "application/json",
          "x-api-key": config.apiKey,
          "anthropic-version": "2024-10-22",
        },
        body,
      };
    }

    case "gemini": {
      const systemMsgs = messages.filter(m => m.role === "system");
      const nonSystem = messages.filter(m => m.role !== "system");
      const contents = nonSystem.map(m => ({
        role: m.role === "assistant" ? "model" : "user",
        parts: [{ text: m.content }],
      }));
      const body: Record<string, unknown> = { contents };
      if (systemMsgs.length > 0) {
        body.systemInstruction = { parts: [{ text: systemMsgs.map(m => m.content).join("\n\n") }] };
      }
      body.generationConfig = {
        temperature: temp,
        maxOutputTokens: maxTok,
        ...(responseFormat?.type === "json_object" ? { responseMimeType: "application/json" } : {}),
      };
      const endpoint = stream ? "streamGenerateContent" : "generateContent";
      return {
        url: "https://generativelanguage.googleapis.com/v1beta/models/" + config.model + ":" + endpoint + "?key=" + config.apiKey + (stream ? "&alt=sse" : ""),
        headers: { "Content-Type": "application/json" },
        body,
      };
    }

    case "groq":
      return {
        url: "https://api.groq.com/openai/v1/chat/completions",
        headers: {
          "Content-Type": "application/json",
          "Authorization": "Bearer " + config.apiKey,
        },
        body: {
          model: config.model,
          messages,
          temperature: temp,
          max_tokens: maxTok,
          stream,
          ...(responseFormat ? { response_format: responseFormat } : {}),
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
          model: config.model,
          messages,
          temperature: temp,
          max_tokens: maxTok,
          stream,
          ...(responseFormat ? { response_format: responseFormat } : {}),
        },
      };
    }
  }
}

function extractContentFromResponse(provider: string, data: Record<string, unknown>): string {
  switch (provider) {
    case "anthropic": {
      const content = data.content as Array<Record<string, string>> | undefined;
      return content?.[0]?.text || "";
    }
    case "gemini": {
      const candidates = data.candidates as Array<Record<string, unknown>> | undefined;
      const content = candidates?.[0]?.content as Record<string, unknown> | undefined;
      const parts = content?.parts as Array<Record<string, string>> | undefined;
      return parts?.[0]?.text || "";
    }
    case "openai":
    case "openrouter":
    case "groq":
    case "custom":
    default: {
      const choices = data.choices as Array<Record<string, unknown>> | undefined;
      const message = choices?.[0]?.message as Record<string, string> | undefined;
      return message?.content || "";
    }
  }
}

function normalizeStreamResponse(
  provider: string,
  body: ReadableStream<Uint8Array>,
  contentType: string,
  model: string,
): ReadableStream<Uint8Array> {
  if (provider === "anthropic") {
    return normalizeAnthropicStream(body, model);
  }
  if (provider === "gemini") {
    return normalizeGeminiStream(body, model);
  }
  // For custom/OpenRouter providers that send reasoning_content instead of content,
  // normalize the stream so the client always sees a clean SSE with content.
  if (provider === "custom" || provider === "openrouter") {
    return normalizeCustomStream(body, model);
  }
  return body;
}

/**
 * Normalize streams where the provider sends reasoning_content but no content
 * (e.g. DeepSeek via 9router). Moves reasoning_content → content so the client
 * gets a regular SSE it can parse without falling back to non-streaming JSON.
 */
function normalizeCustomStream(body: ReadableStream<Uint8Array>, model: string): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let buffer = "";
  let chatId = "chatcmpl-" + crypto.randomUUID().slice(0, 12);
  let created = Math.floor(Date.now() / 1000);

  return new ReadableStream({
    async start(controller) {
      controller.enqueue(encoder.encode("data: " + JSON.stringify({
        id: chatId, object: "chat.completion.chunk", created, model,
        choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }],
      }) + "\n\n"));

      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split("\n");
          buffer = lines.pop() || "";

          for (const line of lines) {
            if (!line.startsWith("data: ")) continue;
            const payload = line.slice(6).trim();
            if (payload === "[DONE]") continue;
            try {
              const evt = JSON.parse(payload);
              const choice = evt.choices?.[0];
              if (!choice) continue;

              const delta = choice.delta || {};
              // Move reasoning_content to content so the client gets a regular SSE
              // it can parse without falling back to non-streaming JSON.
              let text = delta.content || delta.reasoning_content || "";
              if (text) {
                controller.enqueue(encoder.encode("data: " + JSON.stringify({
                  id: chatId, object: "chat.completion.chunk", created, model,
                  choices: [{ index: 0, delta: { content: text }, finish_reason: null }],
                }) + "\n\n"));
              }
            } catch { /* skip malformed */ }
          }
        }
      } catch { /* stream ended */ }

      controller.enqueue(encoder.encode("data: " + JSON.stringify({
        id: chatId, object: "chat.completion.chunk", created, model,
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      }) + "\n\n"));
      controller.enqueue(encoder.encode("data: [DONE]\n\n"));
      controller.close();
    },
  });
}

function normalizeAnthropicStream(body: ReadableStream<Uint8Array>, model: string): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let buffer = "";
  let chatId = "chatcmpl-" + crypto.randomUUID().slice(0, 12);
  let created = Math.floor(Date.now() / 1000);

  return new ReadableStream({
    async start(controller) {
      controller.enqueue(encoder.encode("data: " + JSON.stringify({
        id: chatId, object: "chat.completion.chunk", created, model,
        choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }],
      }) + "\n\n"));

      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split("\n");
          buffer = lines.pop() || "";

          for (const line of lines) {
            if (!line.startsWith("data: ")) continue;
            const payload = line.slice(6).trim();
            if (payload === "[DONE]") continue;
            try {
              const evt = JSON.parse(payload);
              if (evt.type === "content_block_delta" && evt.delta?.text) {
                controller.enqueue(encoder.encode("data: " + JSON.stringify({
                  id: chatId, object: "chat.completion.chunk", created, model,
                  choices: [{ index: 0, delta: { content: evt.delta.text }, finish_reason: null }],
                }) + "\n\n"));
              }
            } catch { /* skip malformed */ }
          }
        }
      } catch { /* stream ended */ }

      controller.enqueue(encoder.encode("data: " + JSON.stringify({
        id: chatId, object: "chat.completion.chunk", created, model,
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      }) + "\n\n"));
      controller.enqueue(encoder.encode("data: [DONE]\n\n"));
      controller.close();
    },
  });
}

function normalizeGeminiStream(body: ReadableStream<Uint8Array>, model: string): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let buffer = "";
  let chatId = "chatcmpl-" + crypto.randomUUID().slice(0, 12);
  let created = Math.floor(Date.now() / 1000);

  return new ReadableStream({
    async start(controller) {
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split("\n");
          buffer = lines.pop() || "";

          for (const line of lines) {
            if (!line.startsWith("data: ")) continue;
            const payload = line.slice(6).trim();
            try {
              const evt = JSON.parse(payload);
              const text = evt.candidates?.[0]?.content?.parts?.[0]?.text;
              if (text) {
                controller.enqueue(encoder.encode("data: " + JSON.stringify({
                  id: chatId, object: "chat.completion.chunk", created, model,
                  choices: [{ index: 0, delta: { content: text }, finish_reason: null }],
                }) + "\n\n"));
              }
            } catch { /* skip malformed */ }
          }
        }
      } catch { /* stream ended */ }

      controller.enqueue(encoder.encode("data: " + JSON.stringify({
        id: chatId, object: "chat.completion.chunk", created, model,
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      }) + "\n\n"));
      controller.enqueue(encoder.encode("data: [DONE]\n\n"));
      controller.close();
    },
  });
}

/** Convert a plain text response to SSE stream (for providers that ignore stream=true). */
function jsonToSseStream(content: string, model: string): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  const chatId = "chatcmpl-" + crypto.randomUUID().slice(0, 12);
  const created = Math.floor(Date.now() / 1000);

  return new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode("data: " + JSON.stringify({
        id: chatId, object: "chat.completion.chunk", created, model,
        choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }],
      }) + "\n\n"));

      controller.enqueue(encoder.encode("data: " + JSON.stringify({
        id: chatId, object: "chat.completion.chunk", created, model,
        choices: [{ index: 0, delta: { content }, finish_reason: null }],
      }) + "\n\n"));

      controller.enqueue(encoder.encode("data: " + JSON.stringify({
        id: chatId, object: "chat.completion.chunk", created, model,
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      }) + "\n\n"));
      controller.enqueue(encoder.encode("data: [DONE]\n\n"));
      controller.close();
    },
  });
}

export async function routeTranscription(
  env: Env,
  file: File,
  language?: string,
): Promise<{ response: Response; provider: string }> {
  const config = await getActiveProviderForTranscription(env);
  if (!config) {
    throw new Error("No active provider configured. Configure one in the admin dashboard.");
  }
  if (!config.isActive) {
    throw new Error("Active provider is disabled.");
  }

  const req = buildTranscriptionRequest(config, file, language);

  // Gemini needs async base64 encoding of the file
  if (config.provider === "gemini") {
    const arrayBuffer = await file.arrayBuffer();
    const bytes = new Uint8Array(arrayBuffer);
    let binary = "";
    for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
    const base64 = btoa(binary);
    const mimeType = file.type || "audio/webm";
    req.jsonBody = {
      contents: [{
        parts: [
          { inlineData: { mimeType, data: base64 } },
          { text: "Transcribe this audio. Return ONLY valid JSON with this exact structure: {\"segments\": [{\"start\": 0.0, \"end\": 1.0, \"text\": \"...\"}], \"duration\": 0.0}. Times are in seconds. Do not include any other text or markdown formatting." },
        ],
      }],
    };
  }

  const controller = new AbortController();
  const timeoutMs = (config.timeout || 120) * 1000;
  const timeout = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const fetchBody = req.jsonBody !== undefined && req.jsonBody !== null
      ? JSON.stringify(req.jsonBody)
      : req.body;

    const resp = await fetch(req.url, {
      method: "POST",
      headers: req.headers,
      body: fetchBody,
      signal: controller.signal,
    });
    clearTimeout(timeout);

    if (!resp.ok) {
      const errText = await resp.text();
      throw new Error(config.provider + " transcription returned " + resp.status + ": " + errText.slice(0, 500));
    }

    const data = await resp.json() as Record<string, unknown>;
    const normalized = normalizeTranscriptionResponse(config.provider, data, config.model);

    const promptTokens = Math.max(1, Math.ceil((file.size || 100000) / 250));
    const transcriptText = normalized.segments.map(s => s.text).join(" ");
    const completionTokens = Math.max(1, Math.ceil(transcriptText.length / 4));

    return {
      response: new Response(JSON.stringify(normalized), {
        headers: { "Content-Type": "application/json" },
      }),
      provider: config.provider,
      model: config.model,
      promptTokens,
      completionTokens,
    };
  } catch (e) {
    clearTimeout(timeout);
    throw e;
  }
}

function buildTranscriptionRequest(
  config: ProviderConfig,
  file: File,
  language?: string,
): { url: string; headers: Record<string, string>; body: FormData | null; jsonBody?: unknown } {
  const form = new FormData();
  form.append("file", file);

  switch (config.provider) {
    case "groq": {
      // Groq requires timestamp_granularities[] as array bracket notation in multipart.
      // FormData.append doesn't encode this correctly, so build body manually.
      form.append("model", "whisper-large-v3-turbo");
      form.append("response_format", "verbose_json");
      form.append("timestamp_granularities[]", "word");
      form.append("timestamp_granularities[]", "segment");
      if (language) form.append("language", language);
      return {
        url: "https://api.groq.com/openai/v1/audio/transcriptions",
        headers: { "Authorization": "Bearer " + config.apiKey },
        body: form,
      };
    }

    case "openai":
    case "openrouter":
    case "custom":
    default: {
      const baseUrl = (config.baseUrl || "https://api.openai.com").replace(/\/+$/, "").replace(/\/v1$/, "");
      form.append("model", "whisper-1");
      form.append("response_format", "verbose_json");
      form.append("timestamp_granularities", "word");
      if (language) form.append("language", language);
      return {
        url: baseUrl + "/v1/audio/transcriptions",
        headers: { "Authorization": "Bearer " + config.apiKey },
        body: form,
      };
    }

    case "gemini": {
      // Will be populated asynchronously in routeTranscription
      return {
        url: "https://generativelanguage.googleapis.com/v1beta/models/" + config.model + ":generateContent?key=" + config.apiKey,
        headers: { "Content-Type": "application/json" },
        body: null,
        jsonBody: null, // populated after base64 encoding
      };
    }

    case "anthropic": {
      throw new Error("Anthropic does not provide a transcription API. Use Groq or OpenAI.");
    }
  }
}

function normalizeTranscriptionResponse(
  provider: string,
  data: Record<string, unknown>,
  _model: string,
): TranscriptionResult {
  // Gemini returns structured text inside candidates[0].content.parts[0].text
  if (provider === "gemini") {
    const candidates = data.candidates as Array<Record<string, unknown>> | undefined;
    const content = candidates?.[0]?.content as Record<string, unknown> | undefined;
    const parts = content?.parts as Array<Record<string, unknown>> | undefined;
    const text = String(parts?.[0]?.text || "{}");

    let parsed: Record<string, unknown>;
    try {
      // Strip markdown code fences if Gemini wraps the JSON
      const cleaned = text.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
      parsed = JSON.parse(cleaned);
    } catch {
      throw new Error("Gemini returned unparseable transcription response: " + text.slice(0, 200));
    }

    const rawSegments = parsed.segments as Array<Record<string, unknown>> || [];
    const segments = rawSegments.map((seg) => ({
      start: Number(seg.start) || 0,
      end: Number(seg.end) || 0,
      text: String(seg.text || "").trim(),
    }));

    const duration = Number(parsed.duration) || (segments.length > 0 ? Math.max(...segments.map(s => s.end)) : 0);

    return { segments, duration, provider };
  }

  const segments = (data.segments as Array<Record<string, unknown>> || []).map((seg) => ({
    start: Number(seg.start) || 0,
    end: Number(seg.end) || 0,
    text: String(seg.text || "").trim(),
    ...(seg.speaker ? { speaker: String(seg.speaker) } : {}),
  }));

  const words = data.words
    ? (data.words as Array<Record<string, unknown>>).map((w) => ({
        word: String(w.word || "").trim(),
        start: Number(w.start) || 0,
        end: Number(w.end) || 0,
      }))
    : undefined;

  const duration = Number(data.duration) || 0;

  return { segments, words, duration, provider };
}
