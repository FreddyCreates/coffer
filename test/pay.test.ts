// Coffer Pay (2026-12-13, the architect's repositioning: "Pay
// anything in the world" — Coffer MAKES the payment). The battery
// proves the unified door end to end on stubbed chains:
//  - an in-policy devnet payment executes with a witnessed receipt
//    (plan-vs-actual, full signature, Solscan named not_configured),
//    the payment.executed chain event, and the recipient's balance
//    read back through Coffer's own read path;
//  - quote mode returns the plan and records nothing;
//  - an over-cap payment refuses with a reason, recorded as
//    payment.refused, and nothing is submitted;
//  - the conversion path runs BOTH legs (Jupiter swap, then the
//    payment) with both signatures on the receipt, and a quoted
//    shortfall refuses rather than paying less than asked;
//  - a Sendapay link records the intent, labeled intent-level —
//    settlement is Sendapay's confirmation, never asserted;
//  - a Solana Pay link pays the link's own terms and the reference
//    rides a signer-less memo instruction (the 2026-12-06 lesson);
//  - standing mandates execute without an approval round-trip,
//    a near-miss falls to approvals with the breach named, and the
//    wallet policy still judges mandate-authorized payments;
//  - fee sponsorship engages on a pay build and the gap is named
//    when no sponsor stands;
//  - parity: the MCP tools and the shipped agent kit finish real
//    payments through the same door.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  handleApi,
  initSchema,
  resetRpcPool,
  clearBalanceCache,
  type ApiRequest,
  type HandlerContext,
} from '../src/handler.js';
import {
  buildSolanaNativeTransferTx,
  parseSolanaTransaction,
  base58Decode,
  base58Encode,
  MEMO_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
} from '../src/crypto.js';

const OPERATOR = 'test-operator-token';
const BLOCKHASH = '11111111111111111111111111111111';
// Full signatures: base58 of exactly 64 bytes (87–88 chars) — the
// shape receiptFields treats as verifiable. (An 80-char string is
// NOT a full signature and is labeled unverifiable, correctly.)
const SIG_PAY = base58Encode(new Uint8Array(64).fill(0xab));
const SIG_SWAP = base58Encode(new Uint8Array(64).fill(0xcd));
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const DEST = '6Wjb53hymTb13o9egqoHajV2vtRaYDnaojtKUtzEMAK9';

interface StubState {
  balances: Map<string, number>;
  destAtaExists: boolean;
  sends: string[];
  sendSigs: string[];
  swapTx: string | null;
  jupOut: string;
}

function freshState(): StubState {
  return { balances: new Map(), destAtaExists: true, sends: [], sendSigs: [], swapTx: null, jupOut: '7128318' };
}

function makeStub(state: StubState) {
  return (async (input: unknown, init?: { body?: unknown; method?: string }) => {
    const url = String(input);
    if (url.includes('lite-api.jup.ag/swap/v1/quote')) {
      const amount = new URL(url).searchParams.get('amount') ?? '0';
      return new Response(JSON.stringify({
        inputMint: 'So11111111111111111111111111111111111111112', outputMint: USDC,
        inAmount: amount, outAmount: state.jupOut, otherAmountThreshold: state.jupOut,
        swapMode: 'ExactIn', slippageBps: 50, priceImpactPct: '0.01', routePlan: [],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (url.includes('lite-api.jup.ag/swap/v1/swap')) {
      return new Response(JSON.stringify({ swapTransaction: state.swapTx, lastValidBlockHeight: 9999 }),
        { status: 200, headers: { 'content-type': 'application/json' } });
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
        case 'sendTransaction': {
          state.sends.push(String(params[0]));
          return state.sendSigs.length ? state.sendSigs.shift() : SIG_PAY;
        }
        case 'getAccountInfo': {
          if (String(params[0]) === USDC) {
            return { context: { slot: 1 }, value: { owner: TOKEN_PROGRAM_ID, data: { parsed: { info: { decimals: 6 } } } } };
          }
          return { context: { slot: 1 }, value: state.destAtaExists ? { lamports: 2039280, owner: TOKEN_PROGRAM_ID } : null };
        }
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
    masterSecret: 'pay-test-master',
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
  const res = await call(ctx, 'POST', 'keys', { body: { account: 'Pay Test' } });
  assert.equal(res.status, 201, JSON.stringify(res.value));
  return (res.value as { api_key: string }).api_key;
}

async function makeWallet(
  ctx: HandlerContext, key: string,
  spec: Record<string, unknown>,
): Promise<{ id: string; address: string }> {
  const res = await call(ctx, 'POST', 'wallets', { bearer: key, body: { acknowledge_unprotected: true, ...spec } });
  assert.equal(res.status, 201, JSON.stringify(res.value));
  return res.value as { id: string; address: string };
}

async function auditEvents(ctx: HandlerContext, key: string, walletId: string): Promise<Array<Record<string, unknown>>> {
  const res = await call(ctx, 'GET', `wallets/${walletId}/audit`, { bearer: key });
  assert.equal(res.status, 200, JSON.stringify(res.value));
  return (res.value as { trail: Array<Record<string, unknown>> }).trail;
}

interface Payment {
  payment_id: string; status: string; rail: string; rail_label: string;
  mandate_id: string | null;
  plan: Record<string, any> | null; // eslint-disable-line @typescript-eslint/no-explicit-any
  receipt: Record<string, any> | null; // eslint-disable-line @typescript-eslint/no-explicit-any
}

test('pay: in-policy devnet execution — plan, witnessed receipt, chained event, recipient read-back', async () => {
  const state = freshState();
  const { ctx } = makeCtx(state);
  const key = await mintAccount(ctx);
  const a = await makeWallet(ctx, key, { type: 'transfer', network: 'devnet', label: 'payer', policy: { spend_cap_raw: '100000000' } });
  const b = await makeWallet(ctx, key, { type: 'transfer', network: 'devnet', label: 'payee' });
  state.balances.set(a.address, 50_000_000);
  state.balances.set(b.address, 7_000_000);

  const res = await call(ctx, 'POST', 'pay', {
    bearer: key,
    body: { from: a.id, to: { kind: 'wallet', wallet_id: b.id }, amount: '5000000', asset: 'SOL' },
  });
  assert.equal(res.status, 201, JSON.stringify(res.value));
  const p = (res.value as { payment: Payment }).payment;
  assert.equal(p.status, 'executed');
  assert.equal(p.rail, 'solana-transfer');
  assert.equal(p.rail_label, 'settled');
  // Plan-vs-actual: the plan priced exactly what the receipt reports.
  assert.equal(p.plan!.payment.amount, '5000000');
  assert.equal(p.plan!.payment.ui_amount, 0.005);
  assert.equal(p.plan!.destination.address, b.address);
  const actual = p.receipt!.actual;
  assert.equal(actual.payment.signature, SIG_PAY);
  assert.equal(actual.payment.amount, '5000000');
  assert.equal(actual.payment.to, b.address);
  assert.equal(actual.payment.explorer_tx, `https://solscan.io/tx/${SIG_PAY}?cluster=devnet`);
  assert.deepEqual(p.receipt!.signatures, [SIG_PAY]);
  assert.equal(p.receipt!.sources.solscan, 'not_configured');
  assert.equal(p.receipt!.sources.coffer_rpc, 'submitted');
  assert.equal(state.sends.length, 1, 'exactly one transaction submitted');

  const trail = await auditEvents(ctx, key, a.id);
  const executed = trail.find((e) => e.event === 'payment.executed');
  assert.ok(executed, 'payment.executed is chained on the source wallet');
  assert.equal((executed!.detail as { signature: string }).signature, SIG_PAY);

  const list = await call(ctx, 'GET', 'payments', { bearer: key });
  assert.equal((list.value as { total: number }).total, 1);
  const one = await call(ctx, 'GET', `payments/${p.payment_id}`, { bearer: key });
  assert.equal((one.value as { payment: Payment }).payment.status, 'executed');

  // The recipient's balance reads back through Coffer's own read path.
  const bal = await call(ctx, 'GET', `wallets/${b.id}/balance`, { bearer: key, query: { refresh: '1' } });
  assert.equal(bal.status, 200, JSON.stringify(bal.value));
  assert.equal((bal.value as { lamports: number }).lamports, 7_000_000);
});

test('pay: quote mode returns the plan and records nothing', async () => {
  const state = freshState();
  const { ctx } = makeCtx(state);
  const key = await mintAccount(ctx);
  const a = await makeWallet(ctx, key, { type: 'transfer', network: 'devnet', label: 'payer', policy: { spend_cap_raw: '100000000' } });
  state.balances.set(a.address, 50_000_000);
  const res = await call(ctx, 'POST', 'pay', {
    bearer: key,
    body: { from: a.id, to: { kind: 'address', chain: 'solana', address: DEST, network: 'devnet' }, amount: '5000000', asset: 'SOL', mode: 'quote' },
  });
  assert.equal(res.status, 200, JSON.stringify(res.value));
  const plan = (res.value as { plan: Record<string, any> }).plan; // eslint-disable-line @typescript-eslint/no-explicit-any
  assert.equal(plan.rail, 'solana-transfer');
  assert.equal(plan.payment.ui_amount, 0.005);
  assert.equal(plan.policy_preview.state, 'ok');
  assert.equal(plan.fees.fee_sponsored, false);
  const list = await call(ctx, 'GET', 'payments', { bearer: key });
  assert.equal((list.value as { total: number }).total, 0, 'a quote records no payment');
  assert.equal(state.sends.length, 0);
});

test('pay: over-cap refusal is reasoned, recorded, and submits nothing', async () => {
  const state = freshState();
  const { ctx } = makeCtx(state);
  const key = await mintAccount(ctx);
  const a = await makeWallet(ctx, key, { type: 'transfer', network: 'devnet', label: 'capped', policy: { spend_cap_raw: '1000000' } });
  state.balances.set(a.address, 50_000_000);
  const res = await call(ctx, 'POST', 'pay', {
    bearer: key,
    body: { from: a.id, to: { kind: 'address', chain: 'solana', address: DEST, network: 'devnet' }, amount: '2000000', asset: 'SOL' },
  });
  assert.equal(res.status, 403, JSON.stringify(res.value));
  assert.equal((res.value as { code: string }).code, 'WALLET_POLICY_CAP');
  const paymentId = (res.value as { payment_id: string }).payment_id;
  assert.ok(paymentId, 'the refusal carries its payment record id');
  const rec = await call(ctx, 'GET', `payments/${paymentId}`, { bearer: key });
  const p = (rec.value as { payment: Payment }).payment;
  assert.equal(p.status, 'refused');
  assert.equal(p.receipt!.rule, 'wallet_policy');
  const trail = await auditEvents(ctx, key, a.id);
  assert.ok(trail.some((e) => e.event === 'payment.refused'), 'payment.refused is chained');
  assert.equal(state.sends.length, 0, 'nothing was submitted');
});

test('pay: conversion leg — swap then payment, both signatures; a shortfall refuses', async () => {
  const state = freshState();
  const { ctx } = makeCtx(state);
  const key = await mintAccount(ctx);
  const m = await makeWallet(ctx, key, { type: 'trading', label: 'converter', policy: { spend_cap_raw: '100000000000' } });
  state.balances.set(m.address, 200_000_000);
  state.swapTx = buildSolanaNativeTransferTx({ from: m.address, to: DEST, lamports: 1n, blockhash: BLOCKHASH });
  state.sendSigs = [SIG_SWAP, SIG_PAY];

  const res = await call(ctx, 'POST', 'pay', {
    bearer: key,
    body: {
      from: m.id, to: { kind: 'address', chain: 'solana', address: DEST },
      pay_amount: '7000000', pay_asset: 'USDC', from_asset: 'SOL', from_amount: '100000000',
    },
  });
  assert.equal(res.status, 201, JSON.stringify(res.value));
  const p = (res.value as { payment: Payment }).payment;
  assert.equal(p.status, 'executed');
  assert.equal(p.receipt!.actual.conversion.signature, SIG_SWAP);
  assert.equal(p.receipt!.actual.payment.signature, SIG_PAY);
  assert.deepEqual(p.receipt!.signatures, [SIG_SWAP, SIG_PAY]);
  assert.equal(state.sends.length, 2, 'both legs submitted');

  const short = await call(ctx, 'POST', 'pay', {
    bearer: key,
    body: {
      from: m.id, to: { kind: 'address', chain: 'solana', address: DEST },
      pay_amount: '8000000', pay_asset: 'USDC', from_asset: 'SOL', from_amount: '100000000',
    },
  });
  assert.equal(short.status, 409, JSON.stringify(short.value));
  assert.equal((short.value as { code: string }).code, 'CONVERSION_SHORTFALL');
  assert.equal(state.sends.length, 2, 'the shortfall refused before any leg ran');
});

test('pay: Sendapay link records the intent — labeled intent-level, nothing moves', async () => {
  const state = freshState();
  const { ctx } = makeCtx(state);
  const key = await mintAccount(ctx);
  const a = await makeWallet(ctx, key, { type: 'transfer', network: 'devnet', label: 'payer', policy: { spend_cap_raw: '100000000' } });
  const res = await call(ctx, 'POST', 'pay', {
    bearer: key,
    body: { from: a.id, to: { kind: 'sendapay', link: 'https://sendapay.pocketnova.app/pay/abc123' }, amount: '5000000', asset: 'USDC' },
  });
  assert.equal(res.status, 201, JSON.stringify(res.value));
  const p = (res.value as { payment: Payment }).payment;
  assert.equal(p.status, 'intent_recorded');
  assert.equal(p.rail, 'sendapay-intent');
  assert.equal(p.rail_label, 'intent-level');
  assert.match(String(p.receipt!.settlement), /Sendapay confirms settlement/);
  const trail = await auditEvents(ctx, key, a.id);
  assert.ok(trail.some((e) => e.event === 'payment.intent_recorded'));
  assert.equal(state.sends.length, 0, 'an intent moves nothing onchain');
});

test('pay: Solana Pay link pays the link terms; the reference rides a signer-less memo', async () => {
  const state = freshState();
  const { ctx } = makeCtx(state);
  const key = await mintAccount(ctx);
  const a = await makeWallet(ctx, key, { type: 'transfer', network: 'devnet', label: 'payer', policy: { spend_cap_raw: '100000000' } });
  state.balances.set(a.address, 50_000_000);
  const link = `solana:${DEST}?amount=0.005&label=Invoice%2042&reference=${DEST}`;
  const res = await call(ctx, 'POST', 'pay', {
    bearer: key,
    body: { from: a.id, to: { kind: 'solana_pay', url: link } },
  });
  assert.equal(res.status, 201, JSON.stringify(res.value));
  const p = (res.value as { payment: Payment }).payment;
  assert.equal(p.status, 'executed');
  assert.equal(p.plan!.payment.amount, '5000000', 'the link amount (0.005 SOL) became the payment');
  assert.equal(state.sends.length, 1);
  const wire = Buffer.from(state.sends[0], 'base64');
  assert.ok(wire.includes(`ref:${DEST}`), 'the reference rides the memo text');
  // The memo is a Memo-program instruction: the program is among the
  // transaction's account keys, and — the 2026-12-06 lesson — the
  // instruction names NO signer account, so it cannot fail the
  // transfer the way a memo naming a non-signing account did.
  const parts = parseSolanaTransaction(state.sends[0]);
  const memoKey = Buffer.from(base58Decode(MEMO_PROGRAM_ID)).toString('hex');
  assert.ok(
    parts.accountKeys.some((k) => Buffer.from(k).toString('hex') === memoKey),
    'the submitted transaction carries a Memo-program instruction',
  );
});

test('pay mandates: standing execution, breach falls to approvals, policy still judges', async () => {
  const state = freshState();
  const { ctx } = makeCtx(state);
  const key = await mintAccount(ctx);
  const w = await makeWallet(ctx, key, {
    type: 'transfer', network: 'devnet', label: 'mandated',
    policy: { spend_cap_raw: '100000000', require_approval: true },
  });
  state.balances.set(w.address, 100_000_000);

  // A scoped pair key (sign + read, not master).
  const pairRes = await call(ctx, 'POST', 'api-keys', {
    bearer: key, body: { name: 'pay pair', kind: 'secret', mode: 'live', scopes: ['sign', 'read'] },
  });
  assert.equal(pairRes.status, 201, JSON.stringify(pairRes.value));
  const pair = (pairRes.value as { api_key: string }).api_key;

  // No mandate yet: require_approval files a sign request; the
  // payment waits as a pending record.
  const p0 = await call(ctx, 'POST', 'pay', {
    bearer: pair,
    body: { from: w.id, to: { kind: 'address', chain: 'solana', address: DEST }, amount: '1000000', asset: 'SOL' },
  });
  assert.equal(p0.status, 202, JSON.stringify(p0.value));
  const p0v = p0.value as { request_id: string; payment: Payment };
  assert.equal(p0v.payment.status, 'pending_approval');
  // The owner refuses it: the payment record flips to refused.
  const refuseRes = await call(ctx, 'POST', `sign-requests/${p0v.request_id}/refuse`, { bearer: key, body: {} });
  assert.equal(refuseRes.status, 200, JSON.stringify(refuseRes.value));
  const p0rec = await call(ctx, 'GET', `payments/${p0v.payment.payment_id}`, { bearer: key });
  assert.equal((p0rec.value as { payment: Payment }).payment.status, 'refused');
  assert.equal((p0rec.value as { payment: Payment }).payment.receipt!.rule, 'owner_refusal');
  assert.equal(state.sends.length, 0);

  // The standing mandate: DEST only, SOL only, 10M per payment, 15M a day.
  const md = await call(ctx, 'POST', 'pay-mandates', {
    bearer: key,
    body: {
      wallet_id: w.id, label: 'rent to DEST',
      rule: { destination: { kind: 'address', value: DEST }, assets: ['SOL'], per_payment_cap: '10000000', daily_cap: '15000000', expires_at: null },
    },
  });
  assert.equal(md.status, 201, JSON.stringify(md.value));
  const mandateId = (md.value as { mandate_id: string }).mandate_id;

  // In-mandate: executes under the pair key with NO approval
  // round-trip, receipted with the mandate id.
  const p1 = await call(ctx, 'POST', 'pay', {
    bearer: pair,
    body: { from: w.id, to: { kind: 'address', chain: 'solana', address: DEST }, amount: '5000000', asset: 'SOL' },
  });
  assert.equal(p1.status, 201, JSON.stringify(p1.value));
  const p1v = (p1.value as { payment: Payment }).payment;
  assert.equal(p1v.status, 'executed');
  assert.equal(p1v.mandate_id, mandateId);
  assert.equal(p1v.receipt!.mandate_id, mandateId);
  const p2 = await call(ctx, 'POST', 'pay', {
    bearer: pair,
    body: { from: w.id, to: { kind: 'address', chain: 'solana', address: DEST }, amount: '6000000', asset: 'SOL' },
  });
  assert.equal(p2.status, 201, JSON.stringify(p2.value));
  assert.equal(state.sends.length, 2);

  // Near-miss: 5M more breaches the 15M daily cap (11M already
  // spent) — it does NOT refuse; it falls to approvals with the
  // breach named.
  const p3 = await call(ctx, 'POST', 'pay', {
    bearer: pair,
    body: { from: w.id, to: { kind: 'address', chain: 'solana', address: DEST }, amount: '5000000', asset: 'SOL' },
  });
  assert.equal(p3.status, 202, JSON.stringify(p3.value));
  const p3v = p3.value as { request_id: string; payment: Payment };
  assert.equal(p3v.payment.status, 'pending_approval');
  assert.equal(p3v.payment.receipt!.mandate_breach, 'daily_cap');
  const queue = await call(ctx, 'GET', 'sign-requests', { bearer: key, query: { status: 'pending' } });
  const pending = (queue.value as { requests: Array<Record<string, any>> }).requests; // eslint-disable-line @typescript-eslint/no-explicit-any
  const filed = pending.find((r) => r.id === p3v.request_id);
  assert.ok(filed, 'the breach payment is filed in the approvals queue');
  assert.equal(filed!.payload.mandate_breach, 'daily_cap');
  assert.equal(state.sends.length, 2, 'the breaching payment did not execute');

  // Mandate ∩ wallet policy: a mandate never widens the policy cap.
  const w2 = await makeWallet(ctx, key, {
    type: 'transfer', network: 'devnet', label: 'tight policy',
    policy: { spend_cap_raw: '4000000' },
  });
  state.balances.set(w2.address, 100_000_000);
  const md2 = await call(ctx, 'POST', 'pay-mandates', {
    bearer: key,
    body: {
      wallet_id: w2.id,
      rule: { destination: { kind: 'address', value: DEST }, assets: ['SOL'], per_payment_cap: '10000000', daily_cap: null, expires_at: null },
    },
  });
  assert.equal(md2.status, 201, JSON.stringify(md2.value));
  const p4 = await call(ctx, 'POST', 'pay', {
    bearer: key,
    body: { from: w2.id, to: { kind: 'address', chain: 'solana', address: DEST }, amount: '5000000', asset: 'SOL' },
  });
  assert.equal(p4.status, 403, JSON.stringify(p4.value));
  assert.equal((p4.value as { code: string }).code, 'WALLET_POLICY_CAP');
  assert.equal((p4.value as { payment: Payment }).payment.receipt!.rule, 'wallet_policy');

  // Revocation is immediate: the mandate authorizes nothing after.
  const rv = await call(ctx, 'DELETE', `pay-mandates/${mandateId}`, { bearer: key });
  assert.equal(rv.status, 200, JSON.stringify(rv.value));
  assert.equal((rv.value as { status: string }).status, 'revoked');
  const rv2 = await call(ctx, 'DELETE', `pay-mandates/${mandateId}`, { bearer: key });
  assert.equal(rv2.status, 409, 'a second revoke refuses by name');
});

test('pay: fee sponsorship engages on a pay build; the gap is named when no sponsor stands', async () => {
  const state = freshState();
  const { ctx } = makeCtx(state);
  const key = await mintAccount(ctx);
  const w = await makeWallet(ctx, key, { type: 'trading', network: 'devnet', label: 'token holder', policy: { spend_cap_raw: '25000000' } });
  const sp = await call(ctx, 'POST', 'account/fee-sponsor', { bearer: key, body: { acknowledge_unprotected: true, network: 'devnet' } });
  assert.equal(sp.status, 201, JSON.stringify(sp.value));
  const sponsor = sp.value as unknown as { id: string; address: string };
  state.balances.set(w.address, 0); // tokens, no SOL — the $1 shape
  state.balances.set(sponsor.address, 1_000_000_000);

  const res = await call(ctx, 'POST', 'pay', {
    bearer: key,
    body: { from: w.id, to: { kind: 'address', chain: 'solana', address: DEST }, amount: '1000000', asset: 'USDC' },
  });
  assert.equal(res.status, 201, JSON.stringify(res.value));
  const p = (res.value as { payment: Payment }).payment;
  assert.equal(p.status, 'executed');
  assert.equal(p.receipt!.actual.fees.fee_sponsored, true);
  assert.equal(p.receipt!.actual.fees.fee_payer, sponsor.address);
  const trail = await auditEvents(ctx, key, w.id);
  assert.ok(trail.some((e) => e.event === 'fee.sponsored'), 'the sponsorship is chained');
  assert.ok(trail.some((e) => e.event === 'payment.executed'));

  // No sponsor anywhere: the plan names the gap instead of
  // pretending the fee is covered.
  const state2 = freshState();
  const { ctx: ctx2 } = makeCtx(state2);
  const key2 = await mintAccount(ctx2);
  const u = await makeWallet(ctx2, key2, { type: 'trading', network: 'devnet', label: 'bare', policy: { spend_cap_raw: '25000000' } });
  state2.balances.set(u.address, 0);
  const quote = await call(ctx2, 'POST', 'pay', {
    bearer: key2,
    body: { from: u.id, to: { kind: 'address', chain: 'solana', address: DEST }, amount: '1000000', asset: 'USDC', mode: 'quote' },
  });
  assert.equal(quote.status, 200, JSON.stringify(quote.value));
  const plan = (quote.value as { plan: Record<string, any> }).plan; // eslint-disable-line @typescript-eslint/no-explicit-any
  assert.equal(plan.fees.fee_sponsored, false);
  assert.equal(plan.fees.fee_sponsorship_gap.state, 'no_sponsor');
});

test('pay: unsupported destinations refuse by name at resolve time', async () => {
  const state = freshState();
  const { ctx } = makeCtx(state);
  const key = await mintAccount(ctx);
  const a = await makeWallet(ctx, key, { type: 'transfer', network: 'devnet', label: 'payer', policy: { spend_cap_raw: '100000000' } });
  const bad = await call(ctx, 'POST', 'pay', {
    bearer: key,
    body: { from: a.id, to: { kind: 'address', chain: 'bitcoin', address: DEST }, amount: '1000', asset: 'SOL' },
  });
  assert.equal(bad.status, 400, JSON.stringify(bad.value));
  assert.equal((bad.value as { code: string }).code, 'UNSUPPORTED_DESTINATION');
  const offCatalog = await call(ctx, 'POST', 'pay', {
    bearer: key,
    body: { from: a.id, to: { kind: 'address', chain: 'evm', address: '0x1234567890abcdef1234567890abcdef12345678', network: 'fantom' }, amount: '1000', asset: 'SOL' },
  });
  assert.equal(offCatalog.status, 400, JSON.stringify(offCatalog.value));
  assert.equal((offCatalog.value as { code: string }).code, 'UNSUPPORTED_DESTINATION');
  const list = await call(ctx, 'GET', 'payments', { bearer: key });
  assert.equal((list.value as { total: number }).total, 0, 'resolve-time refusals record no payment');
});

test('pay parity: MCP tools execute, and the shipped kit finishes a payment', async () => {
  const state = freshState();
  const { ctx } = makeCtx(state);
  const key = await mintAccount(ctx);
  const a = await makeWallet(ctx, key, { type: 'transfer', network: 'devnet', label: 'payer', policy: { spend_cap_raw: '100000000' } });
  state.balances.set(a.address, 50_000_000);

  const rpc = async (method: string, params: unknown) => {
    const res = await call(ctx, 'POST', 'mcp', { bearer: key, body: { jsonrpc: '2.0', id: 1, method, params } });
    assert.equal(res.status, 200, JSON.stringify(res.value));
    return (res.value as { result: Record<string, unknown> }).result;
  };
  const list = await rpc('tools/list', {});
  const names = (list.tools as { name: string }[]).map((t) => t.name);
  for (const name of ['coffer_pay_quote', 'coffer_pay_execute', 'coffer_list_payments', 'coffer_pay_mandates', 'coffer_pay_mandate_create', 'coffer_pay_mandate_revoke']) {
    assert.ok(names.includes(name), `MCP tool ${name} present`);
  }
  const callTool = async (name: string, args: Record<string, unknown>) => {
    const r = await rpc('tools/call', { name, arguments: args });
    const content = r.content as { type: string; text?: string }[];
    return JSON.parse(content.find((c) => c.type === 'text')?.text ?? '{}') as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
  };
  const mcpPay = await callTool('coffer_pay_execute', {
    from: a.id, to: { kind: 'address', chain: 'solana', address: DEST, network: 'devnet' }, amount: '3000000', asset: 'SOL',
  });
  assert.equal(mcpPay.payment.status, 'executed', JSON.stringify(mcpPay));
  const mcpMandate = await callTool('coffer_pay_mandate_create', {
    wallet_id: a.id, rule: { destination: { kind: 'any', value: null }, assets: null, per_payment_cap: null, daily_cap: null, expires_at: null },
  });
  assert.ok(String(mcpMandate.mandate_id).startsWith('mdt_'), JSON.stringify(mcpMandate));
  const mcpList = await callTool('coffer_pay_mandates', {});
  assert.ok((mcpList.mandates as unknown[]).length >= 1);

  // The shipped agent kit, loaded from the served source, finishes
  // a payment through the same door (fetch shimmed onto the
  // handler — the kit's own HTTP client code runs unmodified).
  const kitSource = readFileSync(new URL('../../src/coffer-kit.txt', import.meta.url), 'utf8');
  const kitDir = mkdtempSync(join(tmpdir(), 'coffer-kit-'));
  const kitPath = join(kitDir, 'coffer.mjs');
  writeFileSync(kitPath, kitSource);
  const { Coffer } = await import(pathToFileURL(kitPath).href) as {
    Coffer: new (apiKey: string, baseUrl: string) => {
      pay(body: Record<string, unknown>): Promise<{ payment: Payment }>;
      payQuote(body: Record<string, unknown>): Promise<{ plan: Record<string, unknown> }>;
      listPayments(): Promise<{ payments: Payment[]; total: number }>;
      payMandates(): Promise<{ mandates: unknown[] }>;
    };
  };
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: unknown, init?: { method?: string; headers?: Record<string, string>; body?: string }) => {
    const url = new URL(String(input));
    const segments = url.pathname.split('/').filter(Boolean).slice(1); // drop the v1 head — handleApi paths start after it in this harness
    const req: ApiRequest = {
      method: init?.method ?? 'GET',
      segments,
      body: init?.body ? JSON.parse(init.body) : null,
      bearer: init?.headers?.authorization?.replace(/^Bearer /, '') ?? null,
      ip: '203.0.113.9',
      query: Object.fromEntries(url.searchParams.entries()),
      idempotencyKey: null,
    };
    const res = await handleApi(ctx, req);
    return new Response(JSON.stringify(res.value), { status: res.status, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  try {
    const coffer = new Coffer(key, 'http://coffer.test');
    const quote = await coffer.payQuote({ from: a.id, to: { kind: 'address', chain: 'solana', address: DEST }, amount: '2000000', asset: 'SOL' });
    assert.equal((quote.plan as { rail: string }).rail, 'solana-transfer');
    const paid = await coffer.pay({ from: a.id, to: { kind: 'address', chain: 'solana', address: DEST }, amount: '2000000', asset: 'SOL' });
    assert.equal(paid.payment.status, 'executed', JSON.stringify(paid));
    const history = await coffer.listPayments();
    assert.ok(history.total >= 2, 'kit history sees the MCP payment and its own');
    const mandates = await coffer.payMandates();
    assert.ok(mandates.mandates.length >= 1);
  } finally {
    globalThis.fetch = realFetch;
  }
});
