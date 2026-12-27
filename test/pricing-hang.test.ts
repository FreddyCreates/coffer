// Pricing-hang battery (2026-12-22): the run-down of the live
// /v1/pricing hang, pinned so the door can never hang again.
//
// THE MECHANISM (live build, Dec-9/00e lineage — commit 9840248):
// the pricing RESPONSE was always pure (the PRICING module
// constant), but handleApi awaited the lazy burner sweep BEFORE
// dispatching any route, and that sweep's per-burner settle rode a
// live chain read (walletFunding -> fetchBalances, a hard 20s
// READ_DEADLINE_MS per unsettled burner, sequential, up to 200
// rows). Any expired burner whose balance could not be verified —
// the Dec-9 field agent's devnet burner is the standing example —
// re-armed the stall every 600s hold expiry, and every fresh
// expiry armed a new one. /health answered 200 throughout because
// the edge serves it without entering the Durable Object; pricing
// had no edge door, so it queued behind housekeeping inside the
// single global DO.
//
// THE FIX, pinned here:
//   1. GET /v1/pricing is served AT THE EDGE (src/index.ts) from
//      the pure pricingPayload builder — it never enters the DO.
//   2. handleApi answers the pricing branch BEFORE the lazy
//      sweeps, from the same builder (in-process parity).
//   3. pricingPayload is module constants only — the network is
//      never even attempted, proven below with the fetch stub
//      HANGING (a promise that never resolves and ignores abort
//      signals — stronger than any real endpoint) and with it
//      DEAD (throws on every call), an unsettled expired burner
//      sitting in the store the whole time.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  handleApi,
  initSchema,
  resetRpcPool,
  resetRpcStats,
  clearBalanceCache,
  pricingPayload,
  type HandlerContext,
  type ApiRequest,
} from '../src/handler.js';

const MASTER = 'pricing-hang-test-master';
const OPERATOR = 'pricing-hang-test-operator';
const SLOT = 777_001;
const BLOCKHASH = '11111111111111111111111111111111';
const BOUND_MS = 2_500;

// ---- a working host-routed Solana RPC stub (seed phase) ----
function rpcAnswer(method: string, params: unknown[]): unknown {
  if (method === 'getBalance') return { context: { slot: SLOT }, value: 0 };
  if (method === 'getTokenAccountsByOwner') return { context: { slot: SLOT }, value: [] };
  if (method === 'getMultipleAccounts') return { context: { slot: SLOT }, value: (params[0] as unknown[]).map(() => null) };
  if (method === 'getLatestBlockhash') return { context: { slot: SLOT }, value: { blockhash: BLOCKHASH, lastValidBlockHeight: 9999 } };
  if (method === 'getSignaturesForAddress') return [];
  return null;
}

const workingFetch = (async (input: unknown, init?: { body?: unknown }) => {
  void input;
  const body = JSON.parse(String(init?.body ?? '{}')) as
    | { id?: unknown; method: string; params: unknown[] }
    | Array<{ id?: unknown; method: string; params: unknown[] }>;
  if (Array.isArray(body)) {
    return new Response(JSON.stringify(body.map((c) => ({ jsonrpc: '2.0', id: c.id, result: rpcAnswer(c.method, c.params) }))), {
      status: 200, headers: { 'content-type': 'application/json' },
    });
  }
  return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: rpcAnswer(body.method, body.params) }), {
    status: 200, headers: { 'content-type': 'application/json' },
  });
}) as unknown as typeof fetch;

function makeCtx(): { ctx: HandlerContext; db: DatabaseSync } {
  resetRpcPool();
  resetRpcStats();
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
    sql, masterSecret: MASTER, operatorKey: OPERATOR,
    fetchFn: workingFetch, dekCache: new Map(), purseSecret: '', relayUrl: '',
    openRouterKey: '',
  };
  return { ctx, db };
}

let ipCounter = 0;
async function call(ctx: HandlerContext, method: string, path: string, opts: { bearer?: string | null; body?: unknown } = {}) {
  const segments = path.split('/').filter((s) => s !== '');
  const req: ApiRequest = {
    method,
    segments,
    body: opts.body ?? null,
    bearer: opts.bearer === undefined ? null : opts.bearer,
    ip: `10.7.0.${(ipCounter++ % 200) + 1}`,
    query: {},
  };
  return handleApi(ctx, req);
}

/** Seed the exact live-hang precondition: an expired burner whose
 *  settle has never landed (no chain state, never held). */
async function seedExpiredBurner(ctx: HandlerContext, db: DatabaseSync): Promise<void> {
  const signup = await call(ctx, 'POST', 'signup', { body: { name: 'Pricing Hang' } });
  assert.equal(signup.status, 201, JSON.stringify(signup.value));
  const key = (signup.value as { api_key: string }).api_key;
  const created = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'burner', network: 'devnet', ttl_seconds: 300, label: 'hang seed' } });
  assert.equal(created.status, 201, JSON.stringify(created.value));
  const id = (created.value as { id: string }).id;
  db.prepare(`UPDATE wallets SET expiresAt = ? WHERE id = ?`).run(Date.now() - 1000, id);
}

async function pricingInBoundedTime(ctx: HandlerContext) {
  const started = Date.now();
  const res = await Promise.race([
    call(ctx, 'GET', 'pricing'),
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`pricing did not answer within ${BOUND_MS}ms`)), BOUND_MS)),
  ]);
  return { res, elapsed: Date.now() - started };
}

function assertLockedPricing(value: unknown) {
  const v = value as { pricing: { usdcPer1000Requests: number; freeRequestsPerMonth: number; liveCharging: boolean } };
  assert.equal(v.pricing.usdcPer1000Requests, 0.25);
  assert.equal(v.pricing.freeRequestsPerMonth, 10000);
  assert.equal(v.pricing.liveCharging, false);
}

test('pricing answers 200 in bounded time with the network HANGING and an unsettled expired burner in the store', async () => {
  const { ctx, db } = makeCtx();
  await seedExpiredBurner(ctx, db);
  let fetchCalls = 0;
  // The strongest adversary: a fetch that never resolves and
  // ignores the abort signal entirely. Pre-fix, the pre-dispatch
  // burner sweep awaited this forever inside the settle's sync.
  ctx.fetchFn = (async () => {
    fetchCalls++;
    return new Promise<Response>(() => {});
  }) as unknown as typeof fetch;
  const { res, elapsed } = await pricingInBoundedTime(ctx);
  assert.equal(res.status, 200, JSON.stringify(res.value));
  assert.ok(elapsed < BOUND_MS, `answered in ${elapsed}ms`);
  assert.equal(fetchCalls, 0, 'pricing never attempts the network');
  assertLockedPricing(res.value);
});

test('pricing answers 200 in bounded time with the network DEAD and an unsettled expired burner in the store', async () => {
  const { ctx, db } = makeCtx();
  await seedExpiredBurner(ctx, db);
  let fetchCalls = 0;
  ctx.fetchFn = (async () => {
    fetchCalls++;
    throw new Error('network dead');
  }) as unknown as typeof fetch;
  const { res, elapsed } = await pricingInBoundedTime(ctx);
  assert.equal(res.status, 200, JSON.stringify(res.value));
  assert.ok(elapsed < BOUND_MS, `answered in ${elapsed}ms`);
  assert.equal(fetchCalls, 0, 'pricing never attempts the network');
  assertLockedPricing(res.value);
});

test('pricingPayload parity: the edge builder IS the handleApi answer; the configured flag is its only variable', async () => {
  const { ctx } = makeCtx();
  const res = await call(ctx, 'GET', 'pricing');
  assert.equal(res.status, 200, JSON.stringify(res.value));
  assert.deepEqual(res.value, pricingPayload(''));
  const configured = pricingPayload('sk-test-key') as { models: { configured: boolean } };
  assert.equal(configured.models.configured, true);
  const unconfigured = pricingPayload('') as { models: { configured: boolean } };
  assert.equal(unconfigured.models.configured, false);
  assertLockedPricing(pricingPayload(''));
});

test('structural pins: the edge serves /v1/pricing before the DO forwarding; handleApi answers pricing before the sweeps', () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const srcDir = [join(here, '..', '..', 'src'), join(here, '..', 'src')]
    .find((p) => { try { return readFileSync(join(p, 'index.ts'), 'utf8').length > 0; } catch { return false; } }) as string;
  const indexSrc = readFileSync(join(srcDir, 'index.ts'), 'utf8');
  const edgeAt = indexSrc.indexOf("url.pathname === '/v1/pricing'");
  const forwardAt = indexSrc.indexOf("url.pathname.startsWith('/v1/')");
  assert.ok(edgeAt > -1, 'index.ts carries the /v1/pricing edge door');
  assert.ok(forwardAt > -1 && edgeAt < forwardAt, 'the edge door sits before the /v1 Durable Object forwarding');
  const handlerSrc = readFileSync(join(srcDir, 'handler.ts'), 'utf8');
  const pricingAt = handlerSrc.indexOf("req.segments[0] === 'pricing'");
  const sweepAt = handlerSrc.indexOf('await runLazyPrologue(ctx, now)');
  assert.ok(pricingAt > -1 && sweepAt > -1 && pricingAt < sweepAt, 'handleApi answers pricing before the lazy prologue');
  // Ship fix (2026-12-24): the lazy pass is budget-bounded and
  // failure-wrapped — the unbounded unwrapped sweep wedged every
  // stateful door in production behind held-burner verdict storms.
  // Prologue fix (2026-12-24, later the same day): the pass is now
  // ONE helper under a single shared deadline — the steps that
  // joined the prologue after the wedge fix (escrow settle,
  // trigger retries, the keys sweep) had re-created the stall as
  // cold-call outliers; test/prologue-deadline.test.ts pins the
  // helper's shape and behavior.
  assert.ok(handlerSrc.includes('const deadlineAt = now + LAZY_PROLOGUE_BUDGET_MS;'), 'the prologue carries one shared deadline');
  assert.ok(handlerSrc.includes('(d) => sweepExpiredBurners(ctx, now, d)'), 'the burner sweep rides the shared deadline through the helper');
  // Wedge fix (2026-12-24, the fourth strike): a bare await left
  // a stall INSIDE a step — a chain read that never returns —
  // holding every stateful request past any budget. Each step
  // now races a hard per-step deadline through runPrologueStep;
  // test/prologue-deadline.test.ts pins the behavior.
  assert.ok(handlerSrc.includes('await runPrologueStep(name, step, deadlineAt);'), 'every prologue step races its own deadline through the race helper');
  assert.ok(!handlerSrc.includes('try { await step(deadlineAt); } catch'), 'the bare-await prologue loop is gone');
});
