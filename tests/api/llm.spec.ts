import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// api/llm.ts reads its env at call time (keys, origins) but its limits at module load, so each
// test re-imports a fresh copy after setting the env it needs.
async function load() {
  vi.resetModules();
  return (await import('../../api/llm')).default;
}

const ORIGIN = 'https://decarbonation.vercel.app';
const KEYS = ['GROQ_API_KEY', 'CEREBRAS_API_KEY', 'MISTRAL_API_KEY', 'OPENROUTER_API_KEY', 'LLM_CASCADE_ORDER', 'VERCEL_ENV'];
let ipSeq = 0;

function post(body: unknown, headers: Record<string, string> = {}) {
  return new Request('https://decarbonation.vercel.app/api/llm', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: ORIGIN, 'x-real-ip': '10.0.0.' + (++ipSeq), ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

const okBody = { messages: [{ role: 'user', content: 'hola' }] };
const completion = (content: string) => new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status: 200 });

beforeEach(() => { for (const k of KEYS) delete process.env[k]; });
afterEach(() => { vi.unstubAllGlobals(); });

describe('api/llm proxy', () => {
  it('answers 503 ai_unavailable when no provider key is configured', async () => {
    const handler = await load();
    const res = await handler(post(okBody));
    expect(res.status).toBe(503);
    expect((await res.json()).message).toBe('IA temporalmente no disponible');
  });

  it('rejects other origins and requests without origin', async () => {
    process.env.GROQ_API_KEY = 'test';
    const handler = await load();
    expect((await handler(post(okBody, { Origin: 'https://evil.example' }))).status).toBe(403);
    const noOrigin = new Request('https://x/api/llm', { method: 'POST', body: JSON.stringify(okBody) });
    expect((await handler(noOrigin)).status).toBe(403);
  });

  it('only accepts POST', async () => {
    const handler = await load();
    expect((await handler(new Request('https://x/api/llm'))).status).toBe(405);
  });

  it('skips providers without key and falls back on errors, never sending the client model', async () => {
    process.env.GROQ_API_KEY = 'g';
    process.env.MISTRAL_API_KEY = 'm';
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response('rate limited', { status: 429 }))
      .mockResolvedValueOnce(completion('respuesta'));
    vi.stubGlobal('fetch', fetchMock);
    const handler = await load();
    const res = await handler(post({ ...okBody, model: 'gemini-3-pro-image', max_tokens: 999999 }));
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data).toMatchObject({ text: 'respuesta', provider: 'mistral' });
    expect(fetchMock).toHaveBeenCalledTimes(2); // groq, then mistral; cerebras skipped (no key)
    expect(fetchMock.mock.calls[0][0]).toContain('api.groq.com');
    expect(fetchMock.mock.calls[1][0]).toContain('api.mistral.ai');
    const sent = JSON.parse(fetchMock.mock.calls[1][1].body);
    expect(sent.model).not.toContain('gemini');
    expect(sent.max_tokens).toBeLessThanOrEqual(2048);
    expect(fetchMock.mock.calls[1][1].headers.Authorization).toBe('Bearer m');
  });

  it('returns tool calls in a provider-neutral shape', async () => {
    process.env.GROQ_API_KEY = 'g';
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({
      choices: [{ message: { content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'list_policies', arguments: '{}' } }] } }],
    }), { status: 200 })));
    const handler = await load();
    const res = await handler(post({ ...okBody, tools: [{ type: 'function', function: { name: 'list_policies', parameters: { type: 'object', properties: {} } } }] }));
    expect(await res.json()).toMatchObject({ text: '', toolCalls: [{ id: 'c1', name: 'list_policies', arguments: '{}' }] });
  });

  it('answers 503 when every configured provider fails', async () => {
    process.env.GROQ_API_KEY = 'g';
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('boom', { status: 500 })));
    const handler = await load();
    expect((await handler(post(okBody))).status).toBe(503);
  });

  it('rejects oversized input and malformed messages', async () => {
    process.env.GROQ_API_KEY = 'g';
    const handler = await load();
    expect((await handler(post({ messages: [{ role: 'user', content: 'x'.repeat(70_000) }] }))).status).toBe(413);
    expect((await handler(post({ messages: [{ role: 'hacker', content: 'x' }] }))).status).toBe(400);
    expect((await handler(post('not json'))).status).toBe(400);
  });

  it('rate-limits a single IP', async () => {
    const handler = await load();
    const statuses: number[] = [];
    for (let i = 0; i < 22; i++) statuses.push((await handler(post(okBody, { 'x-real-ip': '192.0.2.1' }))).status);
    expect(statuses.slice(0, 20).every((s) => s === 503)).toBe(true); // no keys: 503, but counted
    expect(statuses.slice(20)).toEqual([429, 429]);
  });
});
