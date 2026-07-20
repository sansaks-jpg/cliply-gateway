export interface Env {
  API_KEYS: KVNamespace;
  ENVIRONMENT: string;
  ADMIN_API_KEY: string;
  SUPABASE_URL?: string;
  SUPABASE_ANON_KEY?: string;
}

export interface GatewayKey {
  id: string;
  name: string;
  key: string;
  rawKey?: string;
  permissions: string[];
  rateLimit: number;
  dailyLimit: number;
  createdAt: number;
  expiresAt: number | null;
  lastUsedAt: number | null;
  usageTotal: number;
  isActive: boolean;
  credits: number | null;
  creditsUsed: number;
  creditPerClip: number;
  creditPerMinute: number;
}

export interface UsageRecord {
  keyId: string;
  timestamp: number;
  endpoint: string;
  provider: string;
  tokensUsed: number;
}

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface OpenAIChatRequest {
  model?: string;
  messages: ChatMessage[];
  temperature?: number;
  max_tokens?: number;
  top_p?: number;
  stream?: boolean;
  [key: string]: unknown;
}

export type ApiProviderType = "openai" | "anthropic" | "gemini" | "groq" | "openrouter" | "custom";

export interface ProviderConfig {
  id: string;
  name: string;
  provider: ApiProviderType;
  apiKey: string;
  model: string;
  baseUrl: string;
  temperature: number;
  maxTokens: number;
  stream: boolean;
  streamTranscribe?: boolean;
  timeout: number;
  retries: number;
  isActive: boolean;
  useFor: "chat" | "transcription" | "both";
  createdAt: number;
  updatedAt: number;
}

export interface TranscriptionSegment {
  start: number;
  end: number;
  text: string;
  speaker?: string;
}

export interface TranscriptionWord {
  word: string;
  start: number;
  end: number;
}

export interface TranscriptionResult {
  segments: TranscriptionSegment[];
  words?: TranscriptionWord[];
  duration: number;
  provider: string;
}
