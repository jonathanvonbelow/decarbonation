/**
 * api/llm.ts — server-side LLM proxy (Vercel Edge Function).
 *
 * Why: the Gemini key used to be injected into the public JS bundle through vite.config.ts's
 * `define` block, so anyone could read it and bill image generation to it. Now the browser never
 * sees a key: it POSTs OpenAI-style messages here and this function adds the key server-side.
 *
 * Provider cascade (free tiers only, all OpenAI-compatible): Groq → Cerebras → Mistral → OpenRouter
 * (":free" model). A provider whose key env var is missing is skipped; if none is configured the
 * route answers 503 { error: 'ai_unavailable' } and the UI shows "IA temporalmente no disponible".
 *
 * Server env vars (Vercel → Settings → Environment Variables, never VITE_*):
 *   GROQ_API_KEY, CEREBRAS_API_KEY, MISTRAL_API_KEY, OPENROUTER_API_KEY   (any subset)
 *   optional: GROQ_MODEL, CEREBRAS_MODEL, MISTRAL_MODEL, OPENROUTER_MODEL, LLM_CASCADE_ORDER,
 *             ALLOWED_ORIGINS (comma-separated, extra origins), LLM_RATE_LIMIT_PER_MIN,
 *             LLM_MAX_INPUT_CHARS, LLM_MAX_TOKENS_CAP
 *
 * Abuse protection (basic, by design):
 *   - Origin allowlist (production domain + this deployment's own URLs + ALLOWED_ORIGINS).
 *     Stops other websites from using the proxy from a browser; a scripted client can still forge
 *     the header, which is why the other limits exist.
 *   - Per-IP rate limit, in memory. Each Edge isolate/region keeps its own counters and they reset
 *     on cold start, so this is a speed bump, not a hard quota. For a hard quota use Vercel KV /
 *     Upstash or the Vercel Firewall rate-limit rules.
 *   - Max request size / total input characters, max messages, capped max_tokens, and the
 *     client cannot choose the model or the provider.
 */
export const config = { runtime: 'edge' };

type Role = 'system' | 'user' | 'assistant' | 'tool';
interface WireToolCall { id: string; type: 'function'; function: { name: string; arguments: string } }
interface WireMessage { role: Role; content: string | null; tool_calls?: WireToolCall[]; tool_call_id?: string }
interface WireTool { type: 'function'; function: { name: string; description?: string; parameters?: unknown } }

interface Provider { id: string; baseURL: string; keyEnv: string; modelEnv: string; defaultModel: string }

const PROVIDERS: Record<string, Provider> = {
  groq: { id: 'groq', baseURL: 'https://api.groq.com/openai/v1', keyEnv: 'GROQ_API_KEY', modelEnv: 'GROQ_MODEL', defaultModel: 'openai/gpt-oss-120b' },
  cerebras: { id: 'cerebras', baseURL: 'https://api.cerebras.ai/v1', keyEnv: 'CEREBRAS_API_KEY', modelEnv: 'CEREBRAS_MODEL', defaultModel: 'gpt-oss-120b' },
  mistral: { id: 'mistral', baseURL: 'https://api.mistral.ai/v1', keyEnv: 'MISTRAL_API_KEY', modelEnv: 'MISTRAL_MODEL', defaultModel: 'mistral-small-latest' },
  openrouter: { id: 'openrouter', baseURL: 'https://openrouter.ai/api/v1', keyEnv: 'OPENROUTER_API_KEY', modelEnv: 'OPENROUTER_MODEL', defaultModel: 'google/gemma-4-31b-it:free' },
};
const DEFAULT_ORDER = ['groq', 'cerebras', 'mistral', 'openrouter'];

// Production origin(s) of this app. Preview/branch URLs of the same deployment are added at
// runtime from Vercel's system env vars (VERCEL_URL, VERCEL_BRANCH_URL, VERCEL_PROJECT_PRODUCTION_URL).
const DEFAULT_ALLOWED_ORIGINS = ["https://decarbonation.vercel.app"];
const APP_TITLE = 'DecarboNation';

const env = (name: string): string | undefined => {
  const v = process.env[name];
  return v && v.trim() ? v.trim() : undefined;
};
const numEnv = (name: string, fallback: number): number => {
  const n = Number(env(name));
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

const RATE_LIMIT_PER_MIN = numEnv('LLM_RATE_LIMIT_PER_MIN', 20);
const MAX_INPUT_CHARS = numEnv('LLM_MAX_INPUT_CHARS', 60000);
const MAX_TOKENS_CAP = numEnv('LLM_MAX_TOKENS_CAP', 2048);
const MAX_MESSAGES = 60;
const MAX_TOOLS = 32;
const PROVIDER_TIMEOUT_MS = 15_000;
const TOTAL_BUDGET_MS = 23_000; // Edge functions must start answering within 25 s

const UNAVAILABLE = { error: 'ai_unavailable', message: 'IA temporalmente no disponible' };

function json(status: number, body: unknown, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...extra },
  });
}

// ── Origin check ────────────────────────────────────────────────────────────────────────────
function allowedOrigins(): Set<string> {
  const set = new Set<string>(DEFAULT_ALLOWED_ORIGINS);
  for (const o of (env('ALLOWED_ORIGINS') ?? '').split(',')) if (o.trim()) set.add(o.trim().replace(/\/$/, ''));
  for (const name of ['VERCEL_URL', 'VERCEL_BRANCH_URL', 'VERCEL_PROJECT_PRODUCTION_URL']) {
    const host = env(name);
    if (host) set.add('https://' + host);
  }
  return set;
}

function originOf(req: Request): string | null {
  const origin = req.headers.get('origin');
  if (origin && origin !== 'null') return origin;
  const referer = req.headers.get('referer');
  if (!referer) return null;
  try { return new URL(referer).origin; } catch { return null; }
}

function isOriginAllowed(origin: string | null): boolean {
  if (!origin) return false;
  if (allowedOrigins().has(origin)) return true;
  // Local development (`vercel dev`) only, never in production.
  if (env('VERCEL_ENV') !== 'production' && /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) return true;
  return false;
}

// ── Rate limit (in-memory, per isolate) ─────────────────────────────────────────────────────
const WINDOW_MS = 60_000;
const buckets = new Map<string, { count: number; reset: number }>();

function clientIp(req: Request): string {
  return req.headers.get('x-real-ip')
    ?? req.headers.get('x-forwarded-for')?.split(',')[0]?.trim()
    ?? 'unknown';
}

function rateLimited(ip: string): boolean {
  const now = Date.now();
  if (buckets.size > 5000) for (const [k, b] of buckets) if (now > b.reset) buckets.delete(k);
  const b = buckets.get(ip);
  if (!b || now > b.reset) { buckets.set(ip, { count: 1, reset: now + WINDOW_MS }); return false; }
  b.count += 1;
  return b.count > RATE_LIMIT_PER_MIN;
}

// ── Input validation ────────────────────────────────────────────────────────────────────────
const ROLES: Role[] = ['system', 'user', 'assistant', 'tool'];

function sanitizeMessages(raw: unknown): WireMessage[] | string {
  if (!Array.isArray(raw) || raw.length === 0) return 'messages must be a non-empty array';
  if (raw.length > MAX_MESSAGES) return 'too many messages';
  const out: WireMessage[] = [];
  for (const m of raw as Record<string, unknown>[]) {
    if (!m || typeof m !== 'object' || !ROLES.includes(m.role as Role)) return 'invalid message role';
    const role = m.role as Role;
    const content = typeof m.content === 'string' ? m.content : null;
    const msg: WireMessage = { role, content };
    if (role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length > 0) {
      msg.tool_calls = (m.tool_calls as Record<string, any>[]).slice(0, 16).map((tc) => ({
        id: String(tc?.id ?? ''),
        type: 'function' as const,
        function: { name: String(tc?.function?.name ?? ''), arguments: String(tc?.function?.arguments ?? '{}') },
      }));
    }
    if (role === 'tool') {
      if (typeof m.tool_call_id !== 'string') return 'tool message without tool_call_id';
      msg.tool_call_id = m.tool_call_id;
      msg.content = content ?? '';
    }
    if (msg.content === null && !msg.tool_calls) msg.content = '';
    out.push(msg);
  }
  return out;
}

function sanitizeTools(raw: unknown): WireTool[] | undefined | string {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw)) return 'tools must be an array';
  if (raw.length > MAX_TOOLS) return 'too many tools';
  return (raw as Record<string, any>[]).map((t) => ({
    type: 'function' as const,
    function: {
      name: String(t?.function?.name ?? ''),
      description: typeof t?.function?.description === 'string' ? t.function.description : undefined,
      parameters: t?.function?.parameters ?? { type: 'object', properties: {} },
    },
  }));
}

function inputChars(messages: WireMessage[], tools?: WireTool[]): number {
  let n = 0;
  for (const m of messages) {
    n += m.content?.length ?? 0;
    for (const tc of m.tool_calls ?? []) n += tc.function.arguments.length + tc.function.name.length;
  }
  if (tools) n += JSON.stringify(tools).length;
  return n;
}

// Mistral only accepts 9-char alphanumeric tool-call ids; ids coming from another provider earlier
// in the same conversation are mapped deterministically so the cascade can still fall back to it.
function mistralId(id: string): string {
  if (/^[a-zA-Z0-9]{9}$/.test(id)) return id;
  let h = 2166136261;
  for (let i = 0; i < id.length; i++) { h ^= id.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
  return (h.toString(36) + 'abcdefghi').slice(0, 9);
}

// ── Cascade ─────────────────────────────────────────────────────────────────────────────────
function configuredProviders(): Provider[] {
  const order = (env('LLM_CASCADE_ORDER') ?? DEFAULT_ORDER.join(','))
    .split(',').map((s) => s.trim().toLowerCase()).filter((id) => PROVIDERS[id]);
  return order.map((id) => PROVIDERS[id]).filter((p) => !!env(p.keyEnv));
}

interface CallInput { messages: WireMessage[]; tools?: WireTool[]; json: boolean; temperature?: number; maxTokens: number }

async function callProvider(p: Provider, input: CallInput, timeoutMs: number) {
  const model = env(p.modelEnv) ?? p.defaultModel;
  const messages = p.id === 'mistral'
    ? input.messages.map((m) => ({
        ...m,
        tool_call_id: m.tool_call_id ? mistralId(m.tool_call_id) : undefined,
        tool_calls: m.tool_calls?.map((tc) => ({ ...tc, id: mistralId(tc.id) })),
      }))
    : input.messages;
  const body: Record<string, unknown> = { model, messages, max_tokens: input.maxTokens };
  if (input.temperature !== undefined) body.temperature = input.temperature;
  if (input.tools?.length) { body.tools = input.tools; body.tool_choice = 'auto'; }
  if (input.json) body.response_format = { type: 'json_object' };
  if (/gpt-oss/.test(model)) body.reasoning_effort = 'low';

  const headers: Record<string, string> = {
    Authorization: 'Bearer ' + env(p.keyEnv),
    'Content-Type': 'application/json',
  };
  if (p.id === 'openrouter') {
    headers['HTTP-Referer'] = DEFAULT_ALLOWED_ORIGINS[0] ?? 'https://vercel.app';
    headers['X-Title'] = APP_TITLE;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(p.baseURL + '/chat/completions', {
      method: 'POST', headers, body: JSON.stringify(body), signal: controller.signal,
    });
    if (!res.ok) {
      const detail = (await res.text().catch(() => '')).slice(0, 200);
      throw new Error(p.id + ' HTTP ' + res.status + ' ' + detail);
    }
    const data = await res.json() as { choices?: { message?: { content?: string | null; tool_calls?: WireToolCall[] } }[] };
    const msg = data.choices?.[0]?.message;
    const text = (msg?.content ?? '').trim();
    const toolCalls = (msg?.tool_calls ?? []).map((tc) => ({
      id: tc.id, name: tc.function?.name ?? '', arguments: tc.function?.arguments ?? '{}',
    }));
    if (!text && toolCalls.length === 0) throw new Error(p.id + ': empty completion');
    return { text, toolCalls, provider: p.id, model };
  } finally {
    clearTimeout(timer);
  }
}

export default async function handler(req: Request): Promise<Response> {
  if (req.method !== 'POST') return json(405, { error: 'method_not_allowed' }, { Allow: 'POST' });

  if (!isOriginAllowed(originOf(req))) return json(403, { error: 'forbidden_origin' });

  if (rateLimited(clientIp(req))) {
    return json(429, { error: 'rate_limited', message: 'Demasiadas consultas seguidas. Esperá un minuto.' }, { 'Retry-After': '60' });
  }

  const maxBodyBytes = MAX_INPUT_CHARS * 4 + 16_384;
  const declared = Number(req.headers.get('content-length') ?? '0');
  if (declared > maxBodyBytes) return json(413, { error: 'payload_too_large' });
  const raw = await req.text();
  if (raw.length > maxBodyBytes) return json(413, { error: 'payload_too_large' });

  let body: Record<string, unknown>;
  try { body = JSON.parse(raw); } catch { return json(400, { error: 'invalid_json' }); }

  const messages = sanitizeMessages(body.messages);
  if (typeof messages === 'string') return json(400, { error: 'bad_request', message: messages });
  const tools = sanitizeTools(body.tools);
  if (typeof tools === 'string') return json(400, { error: 'bad_request', message: tools });
  if (inputChars(messages, tools) > MAX_INPUT_CHARS) return json(413, { error: 'input_too_large' });

  const requested = Number(body.max_tokens);
  const maxTokens = Math.min(Number.isFinite(requested) && requested > 0 ? requested : MAX_TOKENS_CAP, MAX_TOKENS_CAP);
  const t = Number(body.temperature);
  const temperature = Number.isFinite(t) ? Math.min(Math.max(t, 0), 1.5) : undefined;

  const providers = configuredProviders();
  if (providers.length === 0) return json(503, UNAVAILABLE);

  const started = Date.now();
  for (const p of providers) {
    const left = TOTAL_BUDGET_MS - (Date.now() - started);
    if (left < 2_000) break;
    try {
      const result = await callProvider(p, { messages, tools, json: body.json === true, temperature, maxTokens }, Math.min(PROVIDER_TIMEOUT_MS, left));
      return json(200, result);
    } catch (err) {
      console.warn('[api/llm] provider failed:', p.id, err instanceof Error ? err.message : String(err));
    }
  }
  return json(503, UNAVAILABLE);
}
