// Operating minimums (2026-12-24, the architect's order): the
// pre-flight panel that states — before a wallet goes to work —
// the minimum it needs to actually operate, computed by the
// house MATH ENGINE (Python) from live chain reads, never by
// inline constants in the product. The battery proves: the
// panel carries the engine's figures VERBATIM (the shortfall
// the flip test needed: 329,600 held vs the with-token-account
// operating minimum), Coffer passes only the facts it owns
// (balance, token-account need, sponsor caps), the panel rides
// the creation response, the MCP door mirrors it, and with the
// engine unstaged or unreachable the panel names the state and
// shows NO figures — a fabricated minimum is the stale-rent
// defect in a new coat. All RPC + the engine ride stubs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import {
  handleApi,
  initSchema,
  resetRpcPool,
  clearBalanceCache,
  type ApiRequest,
  type HandlerContext,
} from '../src/handler.js';

const OPERATOR = 'test-operator-token';
const BLOCKHASH = '11111111111111111111111111111111';
const ENGINE_URL = 'https://math.test';

const ENGINE_ANSWER = {
  engine: 'coffer-math/1',
  runtime: 'python',
  network: 'mainnet',
  slot: 485_482_881,
  reads: {
    rent_exempt_0_bytes: 329_600,
    rent_exempt_165_bytes: 754_475,
    base_fee_1_signature: 5_000,
    prioritization_median_micro_lamports_per_cu: 25_000,
    reference_compute_units: 200_000,
  },
  minimums: {
    wallet_rent_exempt_lamports: 329_600,
    token_account_rent_lamports: 754_475,
    per_tx_base_fee_lamports: 5_000,
    per_tx_priority_typical_lamports: 5_000,
    per_tx_typical_fee_lamports: 10_000,
    operating_minimum_lamports: 1_094_075,
    needs_token_account: true,
  },
  evaluation: {
    balance_lamports: 329_600,
    operating_minimum_lamports: 1_094_075,
    shortfall_lamports: 764_475,
    state: 'below_minimum',
  },
  sponsor: {
    provisioned: true,
    per_tx_cap_lamports: 10_000_000,
    covers_network_fee: true,
    covers_token_account_rent: true,
    note: 'engine note',
  },
  provenance: {
    rent_exempt_0_bytes: { slot: 485_482_881, source: 'house-rpc-door', read_at_ms: 1_766_000_000_000, age_seconds: 3.25, stale: false },
    rent_exempt_165_bytes: { slot: 485_482_881, source: 'house-rpc-door', read_at_ms: 1_766_000_000_000, age_seconds: 3.25, stale: false },
  },
};

interface StubState {
  balances: Map<string, number>;
  engineMode: 'live' | 'down';
  engineFacts: Record<string, unknown> | null;
}

function makeStub(state: StubState) {
  return (async (input: unknown, init?: { body?: unknown }) => {
    const url = String(input);
    if (url.startsWith(ENGINE_URL)) {
      if (state.engineMode === 'down') throw new Error('engine window closed');
      state.engineFacts = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      return new Response(JSON.stringify(ENGINE_ANSWER), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    const bodyText = typeof init?.body === 'string' ? init.body : '';
    let parsed: unknown = null;
    try { parsed = JSON.parse(bodyText); } catch { /* not json */ }
    const resultFor = (method: string, params: unknown[]): unknown => {
      switch (method) {
        case 'getBalance': return { context: { slot: 1 }, value: state.balances.get(String(params[0])) ?? 0 };
        case 'getTokenAccountsByOwner': return { context: { slot: 1 }, value: [] };
        case 'getLatestBlockhash': return { context: { slot: 1 }, value: { blockhash: BLOCKHASH, lastValidBlockHeight: 9999 } };
        default: return null;
      }
    };
    const one = (req: { method?: string; params?: unknown[]; id?: unknown }) => ({
      jsonrpc: '2.0', id: req.id ?? 1, result: resultFor(String(req.method ?? ''), (req.params ?? []) as unknown[]),
    });
    const payload = Array.isArray(parsed) ? parsed.map(one) : one((parsed ?? {}) as { method?: string });
    return new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
}

function makeCtx(state: StubState, engineUrl: string | undefined): { ctx: HandlerContext } {
  resetRpcPool();
  clearBalanceCache();
  const db = new DatabaseSync(':memory:');
  const sql = {
    exec: (query: string, ...params: unknown[]) => {
      const stmt = db.prepare(query);
      const isRead = /^\s*(SELECT|WITH|PRAGMA)/i.test(query);
      const rows = isRead || /\bRETURNING\b/i.test(query)
        ? stmt.all(...(params as never[]))
        : (stmt.run(...(params as never[])), []);
      return { toArray: () => rows as Record<string, unknown>[] };
    },
  } as unknown as HandlerContext['sql'];
  initSchema(sql);
  const ctx: HandlerContext = {
    sql,
    masterSecret: 'minimums-test-master',
    operatorKey: OPERATOR,
    fetchFn: makeStub(state),
    dekCache: new Map(),
    purseSecret: '',
    relayUrl: 'https://relay.test',
    ...(engineUrl !== undefined ? { mathEngineUrl: engineUrl } : {}),
  };
  return { ctx };
}

async function call(ctx: HandlerContext, method: string, path: string, opts: { body?: unknown; bearer?: string | null } = {}) {
  const segments = path.split('/').filter(Boolean);
  const req: ApiRequest = {
    method, segments,
    body: opts.body ?? null,
    bearer: opts.bearer === undefined ? OPERATOR : opts.bearer,
    ip: '203.0.113.9', query: {}, idempotencyKey: null,
  };
  return handleApi(ctx, req);
}

async function mintAccount(ctx: HandlerContext): Promise<string> {
  const res = await call(ctx, 'POST', 'keys', { body: { account: 'Minimums Test' } });
  assert.equal(res.status, 201, JSON.stringify(res.value));
  return (res.value as { api_key: string }).api_key;
}

test('minimums: the panel carries the engine figures verbatim — the flip-test shortfall, named', async () => {
  const state: StubState = { balances: new Map(), engineMode: 'live', engineFacts: null };
  const { ctx } = makeCtx(state, ENGINE_URL);
  const key = await mintAccount(ctx);
  const w = await call(ctx, 'POST', 'wallets', {
    bearer: key,
    body: { type: 'trading', acknowledge_unprotected: true, policy: { spend_cap_raw: '25000000' } },
  });
  assert.equal(w.status, 201, JSON.stringify(w.value));
  const created = w.value as { id: string; address: string; operating_minimums?: Record<string, unknown> };
  state.balances.set(created.address, 329_600);

  // The panel rides the creation response (the onboarding step).
  const birth = created.operating_minimums;
  assert.ok(birth, 'the creation response carries operating_minimums');
  assert.equal(birth.chain, 'solana');
  assert.equal((birth.engine as { state: string }).state, 'live');

  // The standalone door recomputes against the funded balance.
  const res = await call(ctx, 'GET', `wallets/${created.id}/minimums`, { bearer: key });
  assert.equal(res.status, 200, JSON.stringify(res.value));
  const panel = res.value as Record<string, unknown>;
  assert.equal(panel.deployed_and_funded, true);
  assert.equal(panel.balance_lamports, 329_600);
  assert.deepEqual(panel.minimums, ENGINE_ANSWER.minimums, 'the figures are the engine\'s, verbatim — no arithmetic in the product');
  assert.deepEqual(panel.evaluation, ENGINE_ANSWER.evaluation, 'the shortfall is the engine\'s computation: 764,475 named, state below_minimum');
  assert.equal((panel.engine as { slot: number }).slot, 485_482_881, 'the reads the figures came from ride the panel');
  assert.deepEqual((panel.engine as { provenance: unknown }).provenance, ENGINE_ANSWER.provenance, 'per-figure provenance (slot, source, age, stale) rides the panel — the console shows a stale figure as one');
  // The facts Coffer passed were its own: the live balance, the
  // fresh-wallet token need, no sponsor provisioned yet.
  assert.ok(state.engineFacts);
  assert.equal(state.engineFacts.balance_lamports, 329_600);
  assert.equal(state.engineFacts.needs_token_account, true);
  assert.deepEqual(state.engineFacts.sponsor, { provisioned: false });
});

test('minimums: sponsor caps ride to the engine and its comparison rides back', async () => {
  const state: StubState = { balances: new Map(), engineMode: 'live', engineFacts: null };
  const { ctx } = makeCtx(state, ENGINE_URL);
  const key = await mintAccount(ctx);
  const sp = await call(ctx, 'POST', 'account/fee-sponsor', { bearer: key, body: { acknowledge_unprotected: true } });
  assert.equal(sp.status, 201, JSON.stringify(sp.value));
  const w = await call(ctx, 'POST', 'wallets', {
    bearer: key,
    body: { type: 'trading', acknowledge_unprotected: true, policy: { spend_cap_raw: '25000000' } },
  });
  const created = w.value as { id: string };
  const res = await call(ctx, 'GET', `wallets/${created.id}/minimums`, { bearer: key });
  assert.equal(res.status, 200, JSON.stringify(res.value));
  const panel = res.value as { sponsor_coverage: { provisioned: boolean; engine_comparison: Record<string, unknown> } };
  assert.equal(panel.sponsor_coverage.provisioned, true);
  assert.deepEqual(panel.sponsor_coverage.engine_comparison, ENGINE_ANSWER.sponsor);
  const facts = state.engineFacts as { sponsor: { provisioned: boolean; per_tx_cap_lamports: string } };
  assert.equal(facts.sponsor.provisioned, true);
  assert.equal(typeof facts.sponsor.per_tx_cap_lamports, 'string');
});

test('minimums: engine unstaged or unreachable — the panel names the state and shows NO figures', async () => {
  const state: StubState = { balances: new Map(), engineMode: 'live', engineFacts: null };
  const unstaged = makeCtx(state, undefined);
  const key1 = await mintAccount(unstaged.ctx);
  const w1 = await call(unstaged.ctx, 'POST', 'wallets', {
    bearer: key1,
    body: { type: 'trading', acknowledge_unprotected: true, policy: { spend_cap_raw: '25000000' } },
  });
  const id1 = (w1.value as { id: string }).id;
  const p1 = (await call(unstaged.ctx, 'GET', `wallets/${id1}/minimums`, { bearer: key1 })).value as Record<string, unknown>;
  assert.equal((p1.engine as { state: string }).state, 'not_staged');
  assert.equal(p1.minimums, null);
  assert.equal(p1.evaluation, null);

  const down = makeCtx({ ...state, engineMode: 'down' }, ENGINE_URL);
  const key2 = await mintAccount(down.ctx);
  const w2 = await call(down.ctx, 'POST', 'wallets', {
    bearer: key2,
    body: { type: 'trading', acknowledge_unprotected: true, policy: { spend_cap_raw: '25000000' } },
  });
  const id2 = (w2.value as { id: string }).id;
  const p2 = (await call(down.ctx, 'GET', `wallets/${id2}/minimums`, { bearer: key2 })).value as Record<string, unknown>;
  assert.equal((p2.engine as { state: string }).state, 'unreachable');
  assert.equal(p2.minimums, null, 'no invented figures while the engine is down');
});

test('minimums: the MCP door mirrors the panel', async () => {
  const state: StubState = { balances: new Map(), engineMode: 'live', engineFacts: null };
  const { ctx } = makeCtx(state, ENGINE_URL);
  const key = await mintAccount(ctx);
  const w = await call(ctx, 'POST', 'wallets', {
    bearer: key,
    body: { type: 'trading', acknowledge_unprotected: true, policy: { spend_cap_raw: '25000000' } },
  });
  const created = w.value as { id: string };
  const rpc = await call(ctx, 'POST', 'mcp', {
    bearer: key,
    body: { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'coffer_wallet_minimums', arguments: { wallet_id: created.id } } },
  });
  assert.equal(rpc.status, 200, JSON.stringify(rpc.value));
  const text = JSON.stringify(rpc.value);
  assert.ok(text.includes('operating_minimum_lamports') || text.includes('1094075'), 'the MCP answer carries the engine panel');
});
