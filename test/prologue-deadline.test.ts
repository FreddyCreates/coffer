// Prologue-deadline battery (2026-12-24): the third strike of
// the housekeeping-wedges-the-product family, pinned shut.
//
// THE MECHANISM (measured on production, settle-path profile —
// ~/workspace/coffer-solsend-mainnet-settle/CHECKPOINT.md): the
// judged sign is fully local and warm-fast (218–290ms, at the
// architect's ≤250ms line), but COLD calls missed catastrophi-
// cally (sign 20,476ms; wallet GET outliers 14.8–37.9s). The
// seconds lived in handleApi's prologue: the 347b4dd wedge fix
// had bounded only the two burner sweeps to a shared 3s
// deadline, while sweepEscrowExpiries (a pay-engine refund per
// due escrow), processTriggerRetries (up to 10 SEQUENTIAL
// webhook POSTs, a 5s timeout each), and sweepServiceKeys (not
// even failure-wrapped — a throw failed the request outright)
// ran after it with NO deadline, ahead of every stateful
// request.
//
// THE FIX, pinned here:
//   1. The whole prologue runs through ONE helper
//      (runLazyPrologue) under ONE shared deadline; every step
//      receives the same absolute deadline and stops starting
//      new work past it; a throwing step can no longer fail or
//      hold a request. The cron path still runs every sweep at
//      full length, unbounded (structural pins below).
//   2. Trigger retries are CRON-ONLY: the request path never
//      attempts a due retry — proven with the receiver HANGING
//      (a fetch that never resolves and ignores abort signals,
//      the strongest adversary): the request answers in bounded
//      time and the delivery sits untouched; the cron entry
//      point then delivers it. The guarantee was never the lazy
//      pass — it is the durable record (status + nextAttemptAt
//      + the bounded ladder + dead-letter chaining), backoff
//      1m/5m/15m against a 1-minute cron.
//   3. A slow prologue step (a backlog of due escrow refunds on
//      a slow chain) cannot hold a stateful request past the
//      budget: the request answers with the backlog only partly
//      settled, and the unbounded cron form settles the rest.
//   4. THE FOURTH STRIKE (the wedge fix, later still): the
//      shared deadline is checked between steps and between
//      items, but a stall INSIDE one item — a chain read that
//      never returns at all — held a step's await past any
//      budget, and the post-2ad974c production wedge was
//      exactly that (wallet doors silent past 280s while the
//      edge doors answered; the burner verdict path takes no
//      deadline, its sync running on the read layer's own 20s
//      clock). Every step now races a hard per-step deadline
//      (runPrologueStep): a stalled step is abandoned at its
//      cap, the abandonment lands on prologueStats, the burner
//      stays due for the cron pass, and the request answers
//      inside the shared budget. Pinned below with the
//      strongest adversary: a fetch that never resolves.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  handleApi,
  initSchema,
  processTriggerRetries,
  sweepEscrowExpiries,
  resetRpcPool,
  clearBalanceCache,
  LAZY_PROLOGUE_BUDGET_MS,
  LAZY_PROLOGUE_STEP_BUDGET_MS,
  prologueStats,
  resetPrologueStats,
  type ApiRequest,
  type HandlerContext,
} from '../src/handler.js';
import { base58Encode } from '../src/crypto.js';

const OPERATOR = 'prologue-test-operator';
const BOUND_MS = 2_500;

function makeSql(db: DatabaseSync): HandlerContext['sql'] {
  return {
    exec: (query: string, ...params: unknown[]) => {
      const stmt = db.prepare(query);
      const isRead = /^\s*(SELECT|WITH|PRAGMA)/i.test(query);
      const rows = isRead || /\bRETURNING\b/i.test(query)
        ? stmt.all(...(params as never[]))
        : (stmt.run(...(params as never[])), []);
      return { toArray: () => rows as Record<string, unknown>[] };
    },
  } as unknown as HandlerContext['sql'];
}

let ipCounter = 0;
async function call(ctx: HandlerContext, method: string, path: string, opts: { body?: unknown; bearer?: string | null } = {}) {
  const req: ApiRequest = {
    method, segments: path.split('/').filter(Boolean),
    body: opts.body ?? null,
    bearer: opts.bearer === undefined ? OPERATOR : opts.bearer,
    ip: `10.9.0.${(ipCounter++ % 200) + 1}`, query: {}, idempotencyKey: null,
  };
  return handleApi(ctx, req);
}

// ---------------- trigger retries: cron-only ----------------

const HOOK_URL = 'https://agent.example/coffer-prologue';
const SIG_B = 'trigDepB22222222222222222222222222222222222222222222222222222222222222';

const hookState = {
  watched: '',
  receiverMode: 'ok' as 'ok' | 'fail500',
  calls: 0,
};

function jsonRes(status: number, obj: unknown): Response {
  return new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json' } });
}

function rpcFor(method: string, params: unknown[]): unknown {
  switch (method) {
    case 'getBalance': return { context: { slot: 1 }, value: 5_000_000 };
    case 'getTokenAccountsByOwner': return { context: { slot: 1 }, value: [] };
    case 'getSignaturesForAddress': {
      if (String(params[0]) !== hookState.watched) return [];
      return [{ signature: SIG_B, err: null, blockTime: 1_700_000_060 }];
    }
    case 'getTransaction': {
      if (String(params[0]) !== SIG_B) return null;
      return {
        meta: {
          preBalances: [10_000_000_000, 0],
          postBalances: [9_995_000_000, 5_000_000],
          preTokenBalances: [], postTokenBalances: [],
        },
        transaction: { message: { accountKeys: [{ pubkey: 'SenderAddr1111111111111111111111111111111111' }, { pubkey: hookState.watched }] } },
      };
    }
    default: return null;
  }
}

const stubFetch = (async (input: unknown, init?: { body?: unknown; headers?: Record<string, string> }) => {
  const url = String(input);
  if (url === HOOK_URL) {
    hookState.calls++;
    if (hookState.receiverMode === 'fail500') return jsonRes(500, { error: 'receiver down' });
    return jsonRes(200, { ok: true });
  }
  const bodyText = typeof init?.body === 'string' ? init.body : '';
  let parsed: { method?: string; params?: unknown[]; id?: unknown } | Array<{ method: string; params?: unknown[]; id?: unknown }> | null = null;
  try { parsed = JSON.parse(bodyText); } catch { /* not json */ }
  if (Array.isArray(parsed)) {
    return jsonRes(200, parsed.map((r) => ({ jsonrpc: '2.0', id: r.id ?? 1, result: rpcFor(r.method, r.params ?? []) })));
  }
  if (parsed && typeof parsed === 'object' && parsed.method) {
    return jsonRes(200, { jsonrpc: '2.0', id: parsed.id ?? 1, result: rpcFor(String(parsed.method), parsed.params ?? []) });
  }
  return jsonRes(200, {});
}) as unknown as typeof fetch;

test('prologue: a due trigger retry NEVER rides a request — the receiver hangs, the request answers, the cron pass delivers', async () => {
  hookState.calls = 0; hookState.receiverMode = 'fail500';
  resetRpcPool(); clearBalanceCache();
  const db = new DatabaseSync(':memory:');
  const sql = makeSql(db);
  initSchema(sql);
  const ctx: HandlerContext = {
    sql, masterSecret: 'prologue-test-master', operatorKey: OPERATOR,
    fetchFn: stubFetch, dekCache: new Map(), purseSecret: '', relayUrl: 'https://relay.test',
  };

  const acct = await call(ctx, 'POST', 'keys', { body: { account: 'Prologue Test' } });
  assert.equal(acct.status, 201, JSON.stringify(acct.value));
  const key = (acct.value as { api_key: string }).api_key;
  const wRes = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'trading', network: 'devnet' } });
  assert.equal(wRes.status, 201, JSON.stringify(wRes.value));
  const w = wRes.value as { id: string; address: string };
  const trg = await call(ctx, 'POST', 'triggers', { bearer: key, body: { url: HOOK_URL, wallet_id: w.id } });
  assert.equal(trg.status, 201, JSON.stringify(trg.value));

  // A detected deposit fires the first attempt inline (the
  // event's own act); the receiver is down, so the delivery
  // lands in 'retrying' with a scheduled next attempt.
  hookState.watched = w.address;
  const sync = await call(ctx, 'POST', `wallets/${w.id}/deposits/sync`, { bearer: key, body: {} });
  assert.equal(sync.status, 200, JSON.stringify(sync.value));
  assert.equal(hookState.calls, 1, 'the first attempt happened at detection');
  const before = db.prepare(`SELECT status, attempts FROM trigger_deliveries`).all() as Array<{ status: string; attempts: number }>;
  assert.equal(before.length, 1);
  assert.equal(before[0].status, 'retrying');
  assert.equal(before[0].attempts, 1);

  // The retry comes due. Now the receiver HANGS — a fetch that
  // never resolves and ignores the abort signal entirely (the
  // pricing-hang adversary). Pre-fix, this request's prologue
  // ran the retry pass and awaited this fetch ahead of the
  // route; the measured production shape of that stall was a
  // 20,476ms judged sign.
  db.prepare(`UPDATE trigger_deliveries SET nextAttemptAt = ?`).run(Date.now() - 1000);
  let hookCalls = 0;
  ctx.fetchFn = (async (input: unknown, init?: { body?: unknown; headers?: Record<string, string> }) => {
    if (String(input) === HOOK_URL) {
      hookCalls++;
      return new Promise<Response>(() => {});
    }
    return (stubFetch as (i: unknown, o?: { body?: unknown; headers?: Record<string, string> }) => Promise<Response>)(input, init);
  }) as unknown as typeof fetch;

  const started = Date.now();
  const res = await Promise.race([
    call(ctx, 'GET', `wallets/${w.id}`, { bearer: key }),
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`stateful request held past ${BOUND_MS}ms by the prologue`)), BOUND_MS)),
  ]);
  const elapsed = Date.now() - started;
  assert.equal(res.status, 200, JSON.stringify(res.value));
  assert.ok(elapsed < BOUND_MS, `answered in ${elapsed}ms`);
  assert.equal(hookCalls, 0, 'the request path never attempted the due retry');
  const during = db.prepare(`SELECT status, attempts FROM trigger_deliveries`).all() as Array<{ status: string; attempts: number }>;
  assert.equal(during[0].status, 'retrying', 'the delivery record is untouched by the request');
  assert.equal(during[0].attempts, 1, 'no attempt was spent by the request path');

  // The guarantee's other half: the cron entry point (the exact
  // call index.ts __sweep makes) still delivers it.
  ctx.fetchFn = stubFetch;
  hookState.receiverMode = 'ok';
  const processed = await processTriggerRetries(ctx, Date.now(), 25);
  assert.equal(processed, 1, 'the cron pass picked the due retry up');
  const after = db.prepare(`SELECT status, attempts FROM trigger_deliveries`).all() as Array<{ status: string; attempts: number }>;
  assert.equal(after[0].status, 'delivered');
  assert.equal(after[0].attempts, 2);
});

// ---------------- escrow backlog: the shared deadline ----------------

const SIG_PAY = base58Encode(new Uint8Array(64).fill(0xab));
const BLOCKHASH = '11111111111111111111111111111111';
const ESCROWS = 15;

interface StubState { balances: Map<string, number>; sends: string[]; }

function makeStub(state: StubState) {
  return (async (input: unknown, init?: { body?: unknown }) => {
    const url = String(input);
    if (url.includes('lite-api.jup.ag')) {
      return new Response(JSON.stringify({ error: 'no jupiter in this battery' }), { status: 500 });
    }
    const bodyText = typeof init?.body === 'string' ? init.body : '';
    let parsed: unknown = null;
    try { parsed = JSON.parse(bodyText); } catch { /* not json */ }
    const resultFor = (method: string, params: unknown[]): unknown => {
      switch (method) {
        case 'getBalance': return { context: { slot: 1 }, value: state.balances.get(String(params[0])) ?? 0 };
        case 'getTokenAccountsByOwner': return { context: { slot: 1 }, value: [] };
        case 'getLatestBlockhash': return { context: { slot: 1 }, value: { blockhash: BLOCKHASH, lastValidBlockHeight: 9999 } };
        case 'getMinimumBalanceForRentExemption': return 2039280;
        case 'sendTransaction': state.sends.push(String(params[0])); return SIG_PAY;
        case 'getAccountInfo': return { context: { slot: 1 }, value: null };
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

function seedKeptState(ctx: HandlerContext, db: DatabaseSync, walletId: string, lamports: number): void {
  const rows = ctx.sql.exec(`SELECT accountId FROM wallets WHERE id = ?`, walletId).toArray();
  const accountId = String(rows[0].accountId);
  const t = Date.now();
  db.prepare(`INSERT INTO wallet_chain_state(walletId, accountId, network, lamports, tokensJson, coverageMode, chainState, slot, syncedAt, lastAttemptAt, lastError, attemptsJson, updatedAt)
    VALUES (?, ?, 'devnet', ?, '[]', 'full', 'has_history', 1, ?, ?, NULL, '[]', ?)
    ON CONFLICT(walletId) DO UPDATE SET lamports = excluded.lamports, syncedAt = excluded.syncedAt, updatedAt = excluded.updatedAt`)
    .run(walletId, accountId, lamports, t, t, t);
}

function refundedCount(db: DatabaseSync): number {
  const rows = db.prepare(
    `SELECT COUNT(*) AS c FROM wallets WHERE type = 'escrow' AND json_extract(meta, '$.escrow.state') = 'refunded'`,
  ).all() as Array<{ c: number }>;
  return Number(rows[0].c);
}

test('prologue: a backlog of due escrow refunds on a slow chain cannot hold a stateful request past the shared budget', async () => {
  const state: StubState = { balances: new Map(), sends: [] };
  resetRpcPool(); clearBalanceCache();
  const db = new DatabaseSync(':memory:');
  const sql = makeSql(db);
  initSchema(sql);
  const ctx: HandlerContext = {
    sql, masterSecret: 'prologue-test-master', operatorKey: OPERATOR,
    fetchFn: makeStub(state), dekCache: new Map(), purseSecret: '', relayUrl: 'https://relay.test',
  };

  const acct = await call(ctx, 'POST', 'keys', { body: { account: 'Prologue Escrow Test' } });
  assert.equal(acct.status, 201, JSON.stringify(acct.value));
  const key = (acct.value as { api_key: string }).api_key;
  const mkWallet = async (spec: Record<string, unknown>) => {
    const res = await call(ctx, 'POST', 'wallets', { bearer: key, body: { acknowledge_unprotected: true, ...spec } });
    assert.equal(res.status, 201, JSON.stringify(res.value));
    return res.value as { id: string; address: string };
  };
  const dep = await mkWallet({ type: 'transfer', network: 'devnet', label: 'depositor' });
  const ben = await mkWallet({ type: 'transfer', network: 'devnet', label: 'beneficiary' });
  seedKeptState(ctx, db, dep.id, 0);

  // Seed the backlog UNARMED (no expiry), then arm every escrow
  // at once via SQL — otherwise each seeding request's own
  // prologue would start settling the earlier ones.
  const escrowIds: string[] = [];
  for (let i = 0; i < ESCROWS; i++) {
    const esc = await mkWallet({
      type: 'escrow', network: 'devnet', label: `backlog escrow ${i}`,
      policy: { spend_cap_raw: '100000000' },
      escrow: {
        depositor: { kind: 'wallet', value: dep.id },
        beneficiary: { kind: 'wallet', value: ben.id },
        asset: 'SOL', amount_raw: '5000000',
      },
    });
    escrowIds.push(esc.id);
    seedKeptState(ctx, db, esc.id, 5_500_000);
    state.balances.set(esc.address, 5_500_000);
  }
  const past = Date.now() - 1000;
  for (const id of escrowIds) {
    db.prepare(`UPDATE wallets SET meta = json_set(meta, '$.escrow.expires_at', ?) WHERE id = ?`).run(past, id);
  }

  // The chain turns slow: every RPC call costs half a second.
  // One refund rides several calls, so a single escrow costs
  // well over a second and the unbounded pass would hold the
  // request for the whole backlog (≥ ESCROWS seconds); the
  // shared 3s budget must cut it after a few items.
  const fastFetch = ctx.fetchFn;
  ctx.fetchFn = (async (input: unknown, init?: { body?: unknown }) => {
    await new Promise((r) => setTimeout(r, 500));
    return (fastFetch as (i: unknown, o?: { body?: unknown }) => Promise<Response>)(input, init);
  }) as unknown as typeof fetch;

  const started = Date.now();
  const res = await Promise.race([
    call(ctx, 'GET', `wallets/${dep.id}`, { bearer: key }),
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error('stateful request held past 30s by the prologue')), 30_000)),
  ]);
  const elapsed = Date.now() - started;
  assert.equal(res.status, 200, JSON.stringify(res.value));
  assert.ok(elapsed < 12_000, `answered in ${elapsed}ms — the backlog did not ride the request`);
  // The fourth strike (the per-step race) refines what "settled
  // inside one request" means: the refund the pass started may
  // land just AFTER the response — the race cut the step at its
  // cap and let the in-flight item finish in the background
  // rather than holding the request for it. The guarantee this
  // pin exists for is unchanged: the lazy pass does real work
  // (the refund it started lands), it does NOT settle the whole
  // backlog, and the cron form settles the rest. Count the
  // in-flight refund when it lands, bounded — never wait on the
  // backlog itself.
  let duringRequest = refundedCount(db);
  for (let waited = 0; duringRequest < 1 && waited < 10_000; waited += 100) {
    await new Promise((r) => setTimeout(r, 100));
    duringRequest = refundedCount(db);
  }
  assert.ok(duringRequest >= 1, `the lazy pass did real work before the budget cut it (${duringRequest} settled)`);
  assert.ok(duringRequest <= 6, `the shared deadline stopped the pass (${duringRequest}/${ESCROWS} settled inside one request)`);

  // The cron form — no deadline — settles the entire remainder.
  ctx.fetchFn = fastFetch;
  await sweepEscrowExpiries(ctx, Date.now());
  assert.equal(refundedCount(db), ESCROWS, 'the unbounded scheduled pass settles the whole backlog');
});

// ---------------- a stalled step: the per-step race ----------------

test('prologue: a chain read that NEVER returns inside a prologue step cannot hold a stateful request — the step is abandoned at its cap', async () => {
  resetRpcPool(); clearBalanceCache(); resetPrologueStats();
  const db = new DatabaseSync(':memory:');
  const sql = makeSql(db);
  initSchema(sql);
  const ctx: HandlerContext = {
    sql, masterSecret: 'prologue-test-master', operatorKey: OPERATOR,
    fetchFn: stubFetch, dekCache: new Map(), purseSecret: '', relayUrl: 'https://relay.test',
  };

  const acct = await call(ctx, 'POST', 'keys', { body: { account: 'Prologue Stall Test' } });
  assert.equal(acct.status, 201, JSON.stringify(acct.value));
  const key = (acct.value as { api_key: string }).api_key;
  const target = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'trading', network: 'devnet', label: 'read target' } });
  assert.equal(target.status, 201, JSON.stringify(target.value));
  const targetId = (target.value as { id: string }).id;
  seedKeptState(ctx, db, targetId, 5_000_000);

  // The wedge's precondition, seeded unarmed and armed by SQL
  // (the escrow test's trick): an expired v1 burner whose settle
  // verdict rides a live chain read — and the verdict path
  // (burnerSettleVerdict) takes no deadline at all, so nothing
  // inside the step can save the request if that read stalls.
  const burner = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'burner', network: 'devnet', ttl_seconds: 300, label: 'stall seed' } });
  assert.equal(burner.status, 201, JSON.stringify(burner.value));
  const burnerId = (burner.value as { id: string }).id;
  db.prepare(`UPDATE wallets SET expiresAt = ? WHERE id = ?`).run(Date.now() - 1000, burnerId);

  // The read path dies the production way: every fetch hangs
  // forever and ignores the abort signal entirely (the pricing-
  // hang adversary, aimed at a STATEFUL door this time). The
  // shared deadline alone cannot help — it is only checked
  // between steps, and the burner step never comes back.
  resetRpcPool(); clearBalanceCache();
  ctx.fetchFn = (async () => new Promise<Response>(() => {})) as unknown as typeof fetch;

  const started = Date.now();
  const res = await Promise.race([
    call(ctx, 'GET', `wallets/${targetId}`, { bearer: key }),
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error('stateful request held past 15s by a stalled prologue step')), 15_000)),
  ]);
  const elapsed = Date.now() - started;
  assert.equal(res.status, 200, JSON.stringify(res.value));
  assert.ok(elapsed < LAZY_PROLOGUE_BUDGET_MS + 2_000, `answered in ${elapsed}ms — inside the shared budget despite the stall`);
  assert.ok(elapsed >= LAZY_PROLOGUE_STEP_BUDGET_MS - 100, `the request waited out the step cap (${elapsed}ms) — the step really stalled and was cut, not silently skipped`);
  assert.equal(prologueStats.stepsAbandoned, 1, 'exactly the stalled step was abandoned');
  assert.equal(prologueStats.lastAbandonedStep, 'burner-expiry', 'the abandonment is recorded against the burner step');
  // Nothing was settled silently: the burner is still there,
  // still due — the cron pass owns it now.
  const rows = db.prepare(`SELECT deletedAt FROM wallets WHERE id = ?`).all(burnerId) as Array<{ deletedAt: unknown }>;
  assert.equal(rows[0].deletedAt, null, 'the abandoned verdict settled nothing behind the request\u2019s back');
});

// ---------------- structural pins ----------------

test('structural pins: one helper, one shared deadline, no unbounded step left in the prologue; the cron forms stay unbounded', () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const srcDir = [join(here, '..', '..', 'src'), join(here, '..', 'src')]
    .find((p) => { try { return readFileSync(join(p, 'index.ts'), 'utf8').length > 0; } catch { return false; } }) as string;
  const handlerSrc = readFileSync(join(srcDir, 'handler.ts'), 'utf8');
  const indexSrc = readFileSync(join(srcDir, 'index.ts'), 'utf8');

  // The prologue is the helper call, and the helper carries the
  // one shared deadline every step receives in the same shape —
  // a future step joins by taking the (deadlineAt) parameter or
  // it does not join at all.
  assert.ok(handlerSrc.includes('await runLazyPrologue(ctx, now);'), 'handleApi runs the prologue through the one helper');
  assert.ok(handlerSrc.includes('const deadlineAt = now + LAZY_PROLOGUE_BUDGET_MS;'), 'one shared deadline construction');
  for (const step of [
    '(d) => sweepExpiredBurners(ctx, now, d)',
    '(d) => sweepEscrowExpiries(ctx, now, d)',
    '(d) => sweepOneShotBurns(ctx, now, d)',
    '(d) => sweepServiceKeys(ctx, now, false, d)',
  ]) {
    assert.ok(handlerSrc.includes(step), `prologue step rides the shared deadline: ${step}`);
  }
  // The wedge fix: steps no longer run under a bare await — each
  // one races its own hard deadline through the race helper, so
  // a stall INSIDE a step (a read that never returns) is cut at
  // the per-step cap instead of holding the request.
  assert.ok(handlerSrc.includes('await runPrologueStep(name, step, deadlineAt);'), 'every prologue step runs through the race helper');
  assert.ok(handlerSrc.includes('Promise.race([settled, expired])'), 'the step races its deadline');
  assert.ok(handlerSrc.includes('const stepDeadlineAt = Math.min(deadlineAt, Date.now() + LAZY_PROLOGUE_STEP_BUDGET_MS);'), 'the step deadline is the earlier of the shared deadline and the per-step cap');
  assert.ok(!handlerSrc.includes('try { await step(deadlineAt); } catch'), 'the bare-await prologue loop is gone');
  assert.ok(handlerSrc.includes('sweepEscrowExpiries(ctx: HandlerContext, now: number, deadlineAt?: number)'), 'the escrow sweep takes the deadline');
  assert.ok(handlerSrc.includes('sweepServiceKeys(ctx: HandlerContext, now: number, providerActions: boolean, deadlineAt?: number)'), 'the keys sweep takes the deadline');

  // The old unbounded forms are gone from the handler — the
  // class, not just today's instances.
  assert.ok(!handlerSrc.includes('lazyDeadline'), 'no per-step deadline survives');
  assert.ok(!handlerSrc.includes('processTriggerRetries(ctx, now'), 'no lazy trigger-retry call remains in the handler');
  assert.ok(!handlerSrc.includes('await sweepEscrowExpiries(ctx, now);'), 'no unbounded escrow call remains');
  assert.ok(!handlerSrc.includes('await sweepServiceKeys(ctx, now, false);'), 'no unbounded keys call remains');

  // The scheduled path keeps the full, unbounded forms — the
  // guarantee's other half.
  for (const cronForm of [
    'sweepExpiredBurners(this.ctx, Date.now())',
    'sweepOneShotBurns(this.ctx, Date.now())',
    'sweepServiceKeys(this.ctx, Date.now(), true)',
    'sweepEscrowExpiries(this.ctx, Date.now())',
    'processTriggerRetries(this.ctx, Date.now(), 25)',
  ]) {
    assert.ok(indexSrc.includes(cronForm), `the cron pass keeps its unbounded form: ${cronForm}`);
  }
});
