/**
 * Browser-side client for the server LLM proxy (api/llm.ts).
 *
 * No API key ever lives in the browser: this only POSTs OpenAI-style messages to /api/llm, which
 * adds the key server-side and runs the free-provider cascade. When no provider is configured
 * (or all fail) the proxy answers 503 and this throws LlmUnavailableError, so each caller can
 * show "IA temporalmente no disponible" instead of crashing.
 */
export type LlmRole = 'system' | 'user' | 'assistant' | 'tool';

export interface LlmWireToolCall { id: string; type: 'function'; function: { name: string; arguments: string } }

export interface LlmMessage {
  role: LlmRole;
  content: string | null;
  tool_calls?: LlmWireToolCall[];
  tool_call_id?: string;
}

export interface LlmTool { type: 'function'; function: { name: string; description?: string; parameters: unknown } }

export interface LlmToolCall { id: string; name: string; arguments: string }

export interface LlmResult { text: string; toolCalls: LlmToolCall[]; provider?: string; model?: string }

export interface LlmRequest {
  messages: LlmMessage[];
  tools?: LlmTool[];
  /** Ask for a JSON object (response_format json_object). The prompt must describe the shape. */
  json?: boolean;
  temperature?: number;
  maxTokens?: number;
  signal?: AbortSignal;
}

export const AI_UNAVAILABLE_MESSAGE = {
  es: 'IA temporalmente no disponible',
  en: 'AI temporarily unavailable',
} as const;

export class LlmUnavailableError extends Error {
  constructor(message: string = AI_UNAVAILABLE_MESSAGE.es) {
    super(message);
    this.name = 'LlmUnavailableError';
  }
}

export const isLlmUnavailable = (e: unknown): e is LlmUnavailableError =>
  e instanceof Error && e.name === 'LlmUnavailableError';

const ENDPOINT = '/api/llm';

export async function callLlm(req: LlmRequest): Promise<LlmResult> {
  let res: Response;
  try {
    res = await fetch(ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        messages: req.messages,
        tools: req.tools,
        json: req.json === true,
        temperature: req.temperature,
        max_tokens: req.maxTokens,
      }),
      signal: req.signal,
    });
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') throw err;
    throw new LlmUnavailableError();
  }

  // 503: no provider configured / all failed. 404: route missing (e.g. plain `vite` dev server).
  if (res.status === 503 || res.status === 404) throw new LlmUnavailableError();
  const data = await res.json().catch(() => null) as (Partial<LlmResult> & { message?: string; error?: string }) | null;
  if (!res.ok) {
    if (res.status === 429) throw new Error(data?.message ?? 'Demasiadas consultas seguidas. Esperá un minuto.');
    throw new Error(data?.message ?? data?.error ?? 'HTTP ' + res.status);
  }
  if (!data || typeof data.text !== 'string') throw new LlmUnavailableError();
  return { text: data.text, toolCalls: data.toolCalls ?? [], provider: data.provider, model: data.model };
}

/** Parses a JSON object from a model reply, tolerating ```json fences or surrounding prose. */
export function parseJsonObject(text: string): any {
  const cleaned = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
  try { return JSON.parse(cleaned); } catch { /* fall through */ }
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start >= 0 && end > start) return JSON.parse(cleaned.slice(start, end + 1));
  throw new Error('Model reply is not valid JSON');
}
