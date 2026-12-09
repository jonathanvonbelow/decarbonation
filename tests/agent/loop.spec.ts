import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ActionContext, GameHandlers } from '../../src/game/uiActionRegistry';
import { freshState } from '../sim/testHelpers';
import type { DnApi } from '../../src/components/decarbonito/DecarboNitoProvider';

// decarbonitoAgent.ts talks to the model only through llmClient.callLlm (POST /api/llm), so the
// proxy client is mocked; the module is still imported dynamically in beforeAll so the mock is
// guaranteed to be in place first.
const callLlm = vi.hoisted(() => vi.fn());

vi.mock('../../src/services/llmClient', () => ({ callLlm }));

let agentTurn: typeof import('../../src/services/decarbonitoAgent')['agentTurn'];
let executeCall: typeof import('../../src/services/decarbonitoAgent')['executeCall'];

beforeAll(async () => {
  const mod = await import('../../src/services/decarbonitoAgent');
  agentTurn = mod.agentTurn;
  executeCall = mod.executeCall;
});

// `callLlm` is a module-level mock shared across every test in this file — without
// resetting it, one test's queued mockResolvedValueOnce()s and accumulated `.mock.calls` bleed
// into the next.
beforeEach(() => { callLlm.mockReset(); });

function fakeDn(overrides: Partial<DnApi> = {}): DnApi {
  return {
    say: vi.fn(() => 'id'),
    notify: vi.fn(() => 'id'),
    play: vi.fn(),
    moveTo: vi.fn(async () => {}),
    focusOn: vi.fn(async () => {}),
    release: vi.fn(),
    openConversation: vi.fn(),
    closeConversation: vi.fn(),
    dismiss: vi.fn(),
    setBusy: vi.fn(),
    resetProactiveBudget: vi.fn(),
    setNotifyMode: vi.fn(),
    setHidden: vi.fn(),
    setCorner: vi.fn(),
    confirm: vi.fn(async () => true),
    ...overrides,
  };
}

function fakeHandlers(overrides: Partial<GameHandlers> = {}): GameHandlers {
  return {
    togglePolicy: vi.fn(),
    handleInstrumentEffortChange: vi.fn(),
    togglePact: vi.fn(),
    handleAdditionalTaxPressureChange: vi.fn(),
    requestLoan: vi.fn(),
    runSimulationRound: vi.fn(async () => {}),
    ...overrides,
  };
}

function ctxFor(dn = fakeDn(), handlers = fakeHandlers()): ActionContext {
  return { state: freshState(1), locale: 'es', handlers, dn, sessionId: null };
}

describe('agentTurn (mocked model)', () => {
  it('stops after MAX_STEPS and returns a graceful message instead of looping forever', async () => {
    // Every call returns a function call for a harmless read action — the model "never" converges.
    callLlm.mockResolvedValue({
      text: '',
      toolCalls: [{ id: '1', name: 'list_policies', arguments: '{}' }],
    });

    const result = await agentTurn('activá todo lo posible', ctxFor(), 'assist', []);
    expect(result.text.length).toBeGreaterThan(0); // the tooManySteps message, not empty
    expect(callLlm).toHaveBeenCalledTimes(5); // MAX_STEPS
  });

  it('feeds validation errors back as a functionResponse instead of throwing', async () => {
    callLlm
      .mockResolvedValueOnce({
        text: '',
        toolCalls: [{ id: '1', name: 'activate_policy', arguments: JSON.stringify({ policyId: 'not-a-real-policy' }) }],
      })
      .mockResolvedValueOnce({ text: 'listo', toolCalls: [] });

    const result = await agentTurn('activá una política inventada', ctxFor(), 'assist', []);
    expect(result.text).toBe('listo');
    // The final history must contain the validation error as a tool result message, not a thrown
    // exception, answering the model's tool call by id.
    const toolEntry = result.history.find((h) => h.role === 'tool');
    expect(toolEntry).toBeDefined();
    expect(toolEntry!.tool_call_id).toBe('1');
    expect(JSON.parse(toolEntry!.content as string).error).toBeTruthy();
  });
});

describe('executeCall (direct, no model)', () => {
  it('never calls simulate_year without confirmation, even in tutorial mode', async () => {
    const handlers = fakeHandlers();
    const confirm = vi.fn(async () => true);
    const dn = fakeDn({ confirm });
    const ctx = ctxFor(dn, handlers);

    await executeCall({ id: '1', name: 'simulate_year', args: {} }, ctx, 'tutorial');

    expect(confirm).toHaveBeenCalledTimes(1);
    expect(handlers.runSimulationRound).toHaveBeenCalledTimes(1);
  });

  it('does not execute simulate_year if the player cancels the confirmation', async () => {
    const handlers = fakeHandlers();
    const dn = fakeDn({ confirm: vi.fn(async () => false) });
    const ctx = ctxFor(dn, handlers);

    const result = await executeCall({ id: '1', name: 'simulate_year', args: {} }, ctx, 'assist');

    expect(handlers.runSimulationRound).not.toHaveBeenCalled();
    expect((result.data as { cancelledByUser?: boolean }).cancelledByUser).toBe(true);
  });

  it('read actions never prompt for confirmation', async () => {
    const confirm = vi.fn(async () => true);
    const ctx = ctxFor(fakeDn({ confirm }));

    await executeCall({ id: '1', name: 'list_policies', args: {} }, ctx, 'assist');

    expect(confirm).not.toHaveBeenCalled();
  });
});
