// Utility expansion (2026-12-19, the architect: "more utility
// vaults and wallets and stuff for the trading world, finance
// world, and all that money movement — and deeper; add onto the
// ones we've already made where it's smart"). The slate, from the
// census in ~/workspace/coffer-utility-expansion/CHECKPOINT.md:
//   1. NEW TYPE escrow — two-party conditional custody; funds
//      leave only via release-to-beneficiary / refund-to-depositor,
//      proven against the recorded terms inside the pay engine.
//   2. EXTENSION batch pay — POST /v1/pay/batch over the pay door.
//   3. EXTENSION sweep rules — the standing auto-move (mandates
//      family), evaluated off kept state by the standing sweep.
//   4. EXTENSION time-locked policy — policy.locked_until, the
//      vesting cliff, enforced inside judgeWalletPolicy.
// This battery proves each piece end to end on stubbed chains, in
// the house style: witnessed receipts, chained events, refusals
// that name themselves, and nothing dressed that is not built.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import {
  handleApi,
  initSchema,
  resetRpcPool,
  clearBalanceCache,
  sweepEscrowExpiries,
  sweepAutoSweeps,
  type ApiRequest,
  type HandlerContext,
} from '../src/handler.js';
import { base58Encode } from '../src/crypto.js';

const OPERATOR = 'test-operator-token';
const BLOCKHASH = '11111111111111111111111111111111';
const SIG_PAY = base58Encode(new Uint8Array(64).fill(0xab));
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const DEST = '6Wjb53hymTb13o9egqoHajV2vtRaYDnaojtKUtzEMAK9';

interface StubState { balances: Map<string, number>; sends: string[]; }
function freshState(): StubState { return { balances: new Map(), sends: [] }; }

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

function makeCtx(state: StubState): { ctx: HandlerContext; db: DatabaseSync } {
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
    masterSecret: 'utility-test-master',
    operatorKey: OPERATOR,
    fetchFn: makeStub(state),
    dekCache: new Map(),
    purseSecret: '',
    relayUrl: 'https://relay.test',
  };
  return { ctx, db };
}

async function call(ctx: HandlerContext, method: string, path: string, opts: { body?: unknown; bearer?: string | null; query?: Record<string, string> } = {}) {
  const segments = path.split('/').filter(Boolean);
  const req: ApiRequest = {
    method, segments,
    body: opts.body ?? null,
    bearer: opts.bearer === undefined ? OPERATOR : opts.bearer,
    ip: '203.0.113.9', query: opts.query ?? {}, idempotencyKey: null,
  };
  return handleApi(ctx, req);
}

async function mintAccount(ctx: HandlerContext): Promise<string> {
  const res = await call(ctx, 'POST', 'keys', { body: { account: 'Utility Test' } });
  assert.equal(res.status, 201, JSON.stringify(res.value));
  return (res.value as { api_key: string }).api_key;
}

async function makeWallet(ctx: HandlerContext, key: string, spec: Record<string, unknown>): Promise<{ id: string; address: string }> {
  const res = await call(ctx, 'POST', 'wallets', { bearer: key, body: { acknowledge_unprotected: true, ...spec } });
  assert.equal(res.status, 201, JSON.stringify(res.value));
  return res.value as { id: string; address: string };
}

/** Seed Coffer's KEPT chain state for a wallet — the store the
 *  escrow doors and sweep rules read (never a live hunt). */
function seedKeptState(ctx: HandlerContext, db: DatabaseSync, walletId: string, lamports: number, syncedAt: number = Date.now()): void {
  const rows = ctx.sql.exec(`SELECT accountId FROM wallets WHERE id = ?`, walletId).toArray();
  const accountId = String(rows[0].accountId);
  db.prepare(`INSERT INTO wallet_chain_state(walletId, accountId, network, lamports, tokensJson, coverageMode, chainState, slot, syncedAt, lastAttemptAt, lastError, attemptsJson, updatedAt)
    VALUES (?, ?, 'devnet', ?, '[]', 'full', 'has_history', 1, ?, ?, NULL, '[]', ?)
    ON CONFLICT(walletId) DO UPDATE SET lamports = excluded.lamports, syncedAt = excluded.syncedAt, updatedAt = excluded.updatedAt`)
    .run(walletId, accountId, lamports, syncedAt, syncedAt, syncedAt);
}

async function auditEvents(ctx: HandlerContext, key: string, walletId: string): Promise<Array<Record<string, unknown>>> {
  const res = await call(ctx, 'GET', `wallets/${walletId}/audit`, { bearer: key });
  assert.equal(res.status, 200, JSON.stringify(res.value));
  return (res.value as { trail: Array<Record<string, unknown>> }).trail;
}

interface EscrowView {
  state: string; effective_state: string; asset: string; amount_raw: string;
  kept_balance_raw: string | null; settled_payment_id: string | null;
  depositor: { kind: string; value: string }; beneficiary: { kind: string; value: string };
}

async function makeEscrow(ctx: HandlerContext, key: string, dep: { id: string }, ben: { id: string }, extra: Record<string, unknown> = {}) {
  return makeWallet(ctx, key, {
    type: 'escrow', network: 'devnet', label: 'deal escrow',
    policy: { spend_cap_raw: '100000000' },
    escrow: {
      depositor: { kind: 'wallet', value: dep.id },
      beneficiary: { kind: 'wallet', value: ben.id },
      asset: 'SOL', amount_raw: '5000000',
      ...extra,
    },
  });
}

// ---------------- time-locked policy (the vesting cliff) ----------------

test('time-lock: a locked wallet refuses spends (WALLET_TIME_LOCKED) on the pay door; message signing is not a spend', async () => {
  const state = freshState();
  const { ctx } = makeCtx(state);
  const key = await mintAccount(ctx);
  const w = await makeWallet(ctx, key, {
    type: 'transfer', network: 'devnet', label: 'vesting',
    policy: { spend_cap_raw: '100000000', locked_until: Date.now() + 3_600_000 },
  });
  state.balances.set(w.address, 50_000_000);
  const res = await call(ctx, 'POST', 'pay', {
    bearer: key,
    body: { from: w.id, to: { kind: 'address', chain: 'solana', address: DEST, network: 'devnet' }, amount: '1000000', asset: 'SOL' },
  });
  assert.equal(res.status, 403, JSON.stringify(res.value));
  assert.equal((res.value as { code: string }).code, 'WALLET_TIME_LOCKED');
  assert.equal(state.sends.length, 0, 'nothing was submitted');
  const trail = await auditEvents(ctx, key, w.id);
  assert.ok(trail.some((e) => JSON.stringify(e.detail ?? {}).includes('WALLET_TIME_LOCKED')), 'the refusal is chained with its code');
  // Message signing moves nothing — the lock does not cover it.
  const msg = await call(ctx, 'POST', `wallets/${w.id}/sign-message`, { bearer: key, body: { message: 'still me' } });
  assert.equal(msg.status, 200, JSON.stringify(msg.value));
});

test('time-lock: past the cliff the wallet is ordinary; PATCH can set the lock', async () => {
  const state = freshState();
  const { ctx } = makeCtx(state);
  const key = await mintAccount(ctx);
  const w = await makeWallet(ctx, key, {
    type: 'transfer', network: 'devnet', label: 'vested',
    policy: { spend_cap_raw: '100000000', locked_until: Date.now() - 1000 },
  });
  state.balances.set(w.address, 50_000_000);
  const res = await call(ctx, 'POST', 'pay', {
    bearer: key,
    body: { from: w.id, to: { kind: 'address', chain: 'solana', address: DEST, network: 'devnet' }, amount: '1000000', asset: 'SOL' },
  });
  assert.equal(res.status, 201, JSON.stringify(res.value));
  assert.equal((res.value as { payment: { status: string } }).payment.status, 'executed');
  // And the PATCH door carries locked_until into the stored policy.
  const w2 = await makeWallet(ctx, key, { type: 'transfer', network: 'devnet', label: 'to-lock', policy: { spend_cap_raw: '100000000' } });
  const patch = await call(ctx, 'PATCH', `wallets/${w2.id}/policy`, {
    bearer: key, body: { policy: { spend_cap_raw: '100000000', locked_until: Date.now() + 3_600_000 } },
  });
  assert.equal(patch.status, 200, JSON.stringify(patch.value));
  state.balances.set(w2.address, 50_000_000);
  const refused = await call(ctx, 'POST', 'pay', {
    bearer: key,
    body: { from: w2.id, to: { kind: 'address', chain: 'solana', address: DEST, network: 'devnet' }, amount: '1000000', asset: 'SOL' },
  });
  assert.equal((refused.value as { code: string }).code, 'WALLET_TIME_LOCKED');
});

// ---------------- escrow ----------------

test('escrow: birth records the terms; every generic spend door refuses the type by name', async () => {
  const state = freshState();
  const { ctx } = makeCtx(state);
  const key = await mintAccount(ctx);
  const dep = await makeWallet(ctx, key, { type: 'transfer', network: 'devnet', label: 'depositor' });
  const ben = await makeWallet(ctx, key, { type: 'transfer', network: 'devnet', label: 'beneficiary' });
  const esc = await makeEscrow(ctx, key, dep, ben);
  const got = await call(ctx, 'GET', `wallets/${esc.id}`, { bearer: key });
  const view = (got.value as { escrow: EscrowView }).escrow;
  assert.ok(view, 'the wallet view carries the escrow block');
  assert.equal(view.state, 'open');
  assert.equal(view.effective_state, 'open', 'unread kept state reads open, never funded');
  assert.equal(view.amount_raw, '5000000');
  assert.equal(view.depositor.value, dep.id);
  assert.equal(view.beneficiary.value, ben.id);

  state.balances.set(esc.address, 50_000_000);
  const attempts: Array<[string, string, Record<string, unknown>]> = [
    ['POST', 'pay', { from: esc.id, to: { kind: 'address', chain: 'solana', address: DEST, network: 'devnet' }, amount: '1000000', asset: 'SOL' }],
    ['POST', `wallets/${esc.id}/sign-transaction`, { transaction: 'AAAA' }],
    ['POST', `wallets/${esc.id}/transfer/build`, { to: DEST, amount: '1000000' }],
  ];
  for (const [m, p, body] of attempts) {
    const r = await call(ctx, m, p, { bearer: key, body });
    assert.equal((r.value as { code?: string }).code, 'ESCROW_CONDITIONAL_CUSTODY', `${p} refuses escrow by name: ${JSON.stringify(r.value)}`);
  }
  // Export is refused while the escrow is open — the key is the lock.
  const exp = await call(ctx, 'POST', `wallets/${esc.id}/export`, { bearer: key, body: { confirm: 'EXPORT' } });
  assert.equal((exp.value as { code?: string }).code, 'ESCROW_EXPORT_REFUSED', JSON.stringify(exp.value));
});

test('escrow: release is gated on kept state — unread, then underfunded, then funded and it settles to the beneficiary', async () => {
  const state = freshState();
  const { ctx, db } = makeCtx(state);
  const key = await mintAccount(ctx);
  const dep = await makeWallet(ctx, key, { type: 'transfer', network: 'devnet', label: 'depositor' });
  const ben = await makeWallet(ctx, key, { type: 'transfer', network: 'devnet', label: 'beneficiary' });
  const esc = await makeEscrow(ctx, key, dep, ben);

  // No kept reading yet: the door refuses rather than guess.
  const unread = await call(ctx, 'POST', `wallets/${esc.id}/escrow/release`, { bearer: key, body: {} });
  assert.equal(unread.status, 503, JSON.stringify(unread.value));
  assert.equal((unread.value as { code: string }).code, 'ESCROW_STATE_UNREAD');

  // A kept reading below the terms: named, not settled.
  seedKeptState(ctx, db, esc.id, 4_000_000);
  const short = await call(ctx, 'POST', `wallets/${esc.id}/escrow/release`, { bearer: key, body: {} });
  assert.equal(short.status, 409, JSON.stringify(short.value));
  assert.equal((short.value as { code: string }).code, 'ESCROW_NOT_FUNDED');

  // Funded: release executes exactly the terms amount to the
  // beneficiary, the state flips, the event chains, the receipt
  // is witnessed.
  seedKeptState(ctx, db, esc.id, 6_000_000);
  state.balances.set(esc.address, 6_000_000);
  const rel = await call(ctx, 'POST', `wallets/${esc.id}/escrow/release`, { bearer: key, body: {} });
  assert.equal(rel.status, 201, JSON.stringify(rel.value));
  const out = rel.value as { escrow: EscrowView; payment: { status: string; receipt: { actual: { payment: { to: string; amount: string; signature: string } } } | null } };
  assert.equal(out.escrow.state, 'released');
  assert.equal(out.escrow.effective_state, 'released');
  assert.equal(out.payment.status, 'executed');
  assert.equal(out.payment.receipt!.actual.payment.to, ben.address);
  assert.equal(out.payment.receipt!.actual.payment.amount, '5000000');
  assert.equal(out.payment.receipt!.actual.payment.signature, SIG_PAY);
  const trail = await auditEvents(ctx, key, esc.id);
  assert.ok(trail.some((e) => e.event === 'escrow.released'), 'escrow.released is chained');
  // A settled escrow cannot settle again.
  const again = await call(ctx, 'POST', `wallets/${esc.id}/escrow/release`, { bearer: key, body: {} });
  assert.equal((again.value as { code?: string }).code, 'ESCROW_SETTLED');
  // And export opens once settled.
  const exp = await call(ctx, 'POST', `wallets/${esc.id}/export`, { bearer: key, body: { confirm: 'EXPORT' } });
  assert.equal(exp.status, 200, JSON.stringify(exp.value));
});

test('escrow: the pay engine re-proves settlement — a hand-crafted escrow_action to the wrong party is refused', async () => {
  const state = freshState();
  const { ctx, db } = makeCtx(state);
  const key = await mintAccount(ctx);
  const dep = await makeWallet(ctx, key, { type: 'transfer', network: 'devnet', label: 'depositor' });
  const ben = await makeWallet(ctx, key, { type: 'transfer', network: 'devnet', label: 'beneficiary' });
  const esc = await makeEscrow(ctx, key, dep, ben);
  seedKeptState(ctx, db, esc.id, 6_000_000);
  state.balances.set(esc.address, 6_000_000);
  // The marker claims a release, but the destination is a stranger
  // and the amount is wrong: the engine proves against the terms.
  const forged = await call(ctx, 'POST', 'pay', {
    bearer: key,
    body: { from: esc.id, escrow_action: 'release', to: { kind: 'address', chain: 'solana', address: DEST, network: 'devnet' }, amount: '4000000', asset: 'SOL' },
  });
  assert.equal((forged.value as { code?: string }).code, 'ESCROW_TERMS_MISMATCH', JSON.stringify(forged.value));
  assert.equal(state.sends.length, 0, 'nothing was submitted');
  const got = await call(ctx, 'GET', `wallets/${esc.id}`, { bearer: key });
  assert.equal((got.value as { escrow: EscrowView }).escrow.state, 'open', 'the escrow stands unsettled');
});

test('escrow: refund returns the whole kept balance to the depositor; an expired funded escrow auto-refunds in the sweep', async () => {
  const state = freshState();
  const { ctx, db } = makeCtx(state);
  const key = await mintAccount(ctx);
  const dep = await makeWallet(ctx, key, { type: 'transfer', network: 'devnet', label: 'depositor' });
  const ben = await makeWallet(ctx, key, { type: 'transfer', network: 'devnet', label: 'beneficiary' });

  const esc = await makeEscrow(ctx, key, dep, ben);
  seedKeptState(ctx, db, esc.id, 6_500_000);
  state.balances.set(esc.address, 6_500_000);
  const ref = await call(ctx, 'POST', `wallets/${esc.id}/escrow/refund`, { bearer: key, body: {} });
  assert.equal(ref.status, 201, JSON.stringify(ref.value));
  const out = ref.value as { escrow: EscrowView; payment: { receipt: { actual: { payment: { to: string; amount: string } } } | null } };
  assert.equal(out.escrow.state, 'refunded');
  assert.equal(out.payment.receipt!.actual.payment.to, dep.address);
  assert.equal(out.payment.receipt!.actual.payment.amount, '6500000', 'the refund is the whole kept balance, not the terms amount');

  // Expired + funded: the standing sweep (which also rides API
  // calls) refunds it on its own off fresh kept state — by the
  // time the release door is asked, the escrow has already
  // settled as a refund, and the door says so by name.
  const esc2 = await makeEscrow(ctx, key, dep, ben, { expires_at: Date.now() - 1000 });
  seedKeptState(ctx, db, esc2.id, 5_500_000);
  state.balances.set(esc2.address, 5_500_000);
  const rel = await call(ctx, 'POST', `wallets/${esc2.id}/escrow/release`, { bearer: key, body: {} });
  assert.equal((rel.value as { code?: string }).code, 'ESCROW_SETTLED', JSON.stringify(rel.value));
  await sweepEscrowExpiries(ctx, Date.now());
  const got = await call(ctx, 'GET', `wallets/${esc2.id}`, { bearer: key });
  assert.equal((got.value as { escrow: EscrowView }).escrow.state, 'refunded');
  const trail = await auditEvents(ctx, key, esc2.id);
  const ev = trail.find((e) => e.event === 'escrow.refunded');
  assert.ok(ev && JSON.stringify(ev.detail ?? {}).includes('expiry'), 'the auto-refund chains with its via');
});

// ---------------- batch pay ----------------

test('batch pay: an empty items array is a guided 400, never a throw (production 1101 probe, 2026-12-24)', async () => {
  const state = freshState();
  const { ctx } = makeCtx(state);
  const key = await mintAccount(ctx);
  const empty = await call(ctx, 'POST', 'pay/batch', { bearer: key, body: { items: [] } });
  assert.equal(empty.status, 400, JSON.stringify(empty.value));
  assert.equal((empty.value as { code: string }).code, 'BAD_BATCH');
  const missing = await call(ctx, 'POST', 'pay/batch', { bearer: key, body: {} });
  assert.equal(missing.status, 400);
  assert.equal((missing.value as { code: string }).code, 'BAD_BATCH');
});

test('batch pay: quote plans and totals, records nothing; execute runs a mixed batch item by item under one batch_id', async () => {
  const state = freshState();
  const { ctx } = makeCtx(state);
  const key = await mintAccount(ctx);
  const a = await makeWallet(ctx, key, { type: 'transfer', network: 'devnet', label: 'payroll', policy: { spend_cap_raw: '100000000' } });
  state.balances.set(a.address, 90_000_000);
  const items = [
    { to: { kind: 'address', chain: 'solana', address: DEST, network: 'devnet' }, amount: '1000000', asset: 'SOL' },
    { to: { kind: 'address', chain: 'solana', address: DEST, network: 'devnet' }, amount: '2000000', asset: 'SOL' },
  ];
  const quote = await call(ctx, 'POST', 'pay/batch', { bearer: key, body: { from: a.id, mode: 'quote', items } });
  assert.equal(quote.status, 200, JSON.stringify(quote.value));
  const q = quote.value as { totals_raw: Record<string, string>; plans: Array<{ ok: boolean }> };
  assert.equal(q.totals_raw.SOL, '3000000');
  assert.ok(q.plans.every((p) => p.ok));
  const none = await call(ctx, 'GET', 'payments', { bearer: key });
  assert.equal((none.value as { total: number }).total, 0, 'a batch quote records nothing');

  const run = await call(ctx, 'POST', 'pay/batch', {
    bearer: key,
    body: {
      from: a.id,
      items: [
        items[0],
        { to: { kind: 'address', chain: 'solana', address: 'not-a-real-address', network: 'devnet' }, amount: '1000000', asset: 'SOL' },
        items[1],
      ],
    },
  });
  assert.equal(run.status, 201, JSON.stringify(run.value));
  const r = run.value as { batch_id: string; counts: Record<string, number>; payments: Array<{ status: string }> };
  assert.equal(r.counts.executed, 2, JSON.stringify(r.counts));
  assert.equal(r.counts.refused, 1, 'the bad destination is its own refused record; the run continues');
  assert.equal(r.payments.length, 3);
  const listed = await call(ctx, 'GET', 'payments', { bearer: key, query: { batch_id: r.batch_id } });
  assert.equal((listed.value as { total: number }).total, 3, 'the whole run reads back by batch_id');
  assert.equal(state.sends.length, 2, 'exactly the two good items were submitted');
});

// ---------------- sweep rules ----------------

test('sweep rules: create validation names its refusals', async () => {
  const state = freshState();
  const { ctx } = makeCtx(state);
  const key = await mintAccount(ctx);
  const src = await makeWallet(ctx, key, { type: 'transfer', network: 'devnet', label: 'trading', policy: { spend_cap_raw: '100000000' } });
  const same = await call(ctx, 'POST', 'sweep-rules', {
    bearer: key,
    body: { source_wallet_id: src.id, destination: { kind: 'wallet', wallet_id: src.id }, asset: 'SOL', threshold_raw: '10000000', keep_raw: '5000000' },
  });
  assert.equal((same.value as { code?: string }).code, 'BAD_SWEEP_RULE', JSON.stringify(same.value));
  assert.match((same.value as { error: string }).error, /destination cannot be its source/);
  const keepOver = await call(ctx, 'POST', 'sweep-rules', {
    bearer: key,
    body: { source_wallet_id: src.id, destination: { kind: 'address', address: DEST }, asset: 'SOL', threshold_raw: '10000000', keep_raw: '20000000' },
  });
  assert.equal((keepOver.value as { code?: string }).code, 'BAD_SWEEP_RULE');
});

test('sweep rules: the standing sweep moves the excess over the keep line, capped; stale state waits; a revoked rule never fires', async () => {
  const state = freshState();
  const { ctx, db } = makeCtx(state);
  const key = await mintAccount(ctx);
  const src = await makeWallet(ctx, key, { type: 'trading', network: 'devnet', label: 'desk', policy: { spend_cap_raw: '100000000' } });
  const dst = await makeWallet(ctx, key, { type: 'treasury', network: 'devnet', label: 'treasury', policy: { spend_cap_raw: '100000000' } });
  const created = await call(ctx, 'POST', 'sweep-rules', {
    bearer: key,
    body: {
      source_wallet_id: src.id, destination: { kind: 'wallet', wallet_id: dst.id },
      asset: 'SOL', threshold_raw: '10000000', keep_raw: '5000000', per_sweep_cap_raw: '3000000',
    },
  });
  assert.equal(created.status, 201, JSON.stringify(created.value));
  const ruleId = (created.value as { rule: { rule_id: string } }).rule.rule_id;

  // Balance 50M, threshold 10M, keep 5M, per-sweep cap 3M → 3M moves.
  seedKeptState(ctx, db, src.id, 50_000_000);
  state.balances.set(src.address, 50_000_000);
  const moved = await sweepAutoSweeps(ctx, Date.now());
  assert.equal(moved, 1, 'one rule fired');
  const pays = await call(ctx, 'GET', 'payments', { bearer: key });
  const sweepPay = (pays.value as { payments: Array<{ status: string; plan: { payment: { amount: string } }; sweep_rule_id?: string }> }).payments
    .find((p) => p.status === 'executed');
  assert.ok(sweepPay, 'the sweep produced an executed payment');
  assert.equal(sweepPay!.plan.payment.amount, '3000000', 'the per-sweep cap bound the move');
  const trail = await auditEvents(ctx, key, src.id);
  assert.ok(trail.some((e) => e.event === 'sweep.executed'), 'sweep.executed is chained on the source');

  // Stale kept state: the rule waits, named on its last_note.
  seedKeptState(ctx, db, src.id, 50_000_000, Date.now() - 900_000);
  const moved2 = await sweepAutoSweeps(ctx, Date.now());
  assert.equal(moved2, 0, 'stale state moves nothing');
  const list = await call(ctx, 'GET', 'sweep-rules', { bearer: key });
  const rule = (list.value as { rules: Array<{ rule_id: string; last_note: string | null }> }).rules.find((x) => x.rule_id === ruleId);
  assert.ok(rule && rule.last_note && /stale|kept/i.test(rule.last_note), `the wait is named: ${rule?.last_note}`);

  // Revoked: never evaluated again.
  const del = await call(ctx, 'DELETE', `sweep-rules/${ruleId}`, { bearer: key });
  assert.equal(del.status, 200, JSON.stringify(del.value));
  seedKeptState(ctx, db, src.id, 50_000_000);
  const sendsBefore = state.sends.length;
  const moved3 = await sweepAutoSweeps(ctx, Date.now());
  assert.equal(moved3, 0);
  assert.equal(state.sends.length, sendsBefore, 'a revoked rule submits nothing');
});
