// Fund-convert truthfulness (money-path audit, 2026-12-06): when
// a wallet's policy requires approval and a non-master key calls
// fund-convert, the signed swap mode files a sign request and
// returns 202 pending — nothing was signed. fundConvertRoute
// nevertheless stamped fund_convert { signed: true } onto that
// response and chained a wallet.fund_convert audit entry with a
// null signature: the response and the audit trail both claimed
// a conversion that never happened. This battery pins the honest
// shape: a pending convert says pending, signs nothing, and
// chains no conversion event (the sign_requested event already
// records the filing).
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
import { buildSolanaNativeTransferTx } from '../src/crypto.js';

const OPERATOR = 'test-operator-token';
const USDC_SOL = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const BLOCKHASH = '11111111111111111111111111111111';

const state = { swapTx: '' };

function jsonRes(status: number, obj: unknown): Response {
  return new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json' } });
}

function rpcFor(method: string): unknown {
  switch (method) {
    case 'getBalance': return { context: { slot: 1 }, value: 0 };
    case 'getTokenAccountsByOwner': return { context: { slot: 1 }, value: [] };
    case 'getLatestBlockhash': return { context: { slot: 1 }, value: { blockhash: BLOCKHASH, lastValidBlockHeight: 9999 } };
    default: return null;
  }
}

const stubFetch = (async (input: unknown, init?: { body?: unknown }) => {
  const url = String(input);
  if (url.includes('lite-api.jup.ag/swap/v1/quote')) {
    return jsonRes(200, {
      inputMint: 'So11111111111111111111111111111111111111112', inAmount: '5000000',
      outputMint: USDC_SOL, outAmount: '600000', otherAmountThreshold: '597000',
      swapMode: 'ExactIn', slippageBps: 50, platformFee: null, priceImpactPct: '0.001',
      routePlan: [{ swapInfo: { label: 'TestRoute' }, percent: 100 }],
    });
  }
  if (url.includes('lite-api.jup.ag/swap/v1/swap')) {
    return jsonRes(200, { swapTransaction: state.swapTx, lastValidBlockHeight: 123456 });
  }
  const bodyText = typeof init?.body === 'string' ? init.body : '';
  let parsed: { method?: string; id?: unknown } | Array<{ method: string; id?: unknown }> | null = null;
  try { parsed = JSON.parse(bodyText); } catch { /* not json */ }
  if (Array.isArray(parsed)) {
    return jsonRes(200, parsed.map((r) => ({ jsonrpc: '2.0', id: r.id ?? 1, result: rpcFor(r.method) })));
  }
  if (parsed && typeof parsed === 'object') {
    return jsonRes(200, { jsonrpc: '2.0', id: parsed.id ?? 1, result: rpcFor(String(parsed.method ?? '')) });
  }
  return jsonRes(200, {});
}) as unknown as typeof fetch;

function makeCtx(): { ctx: HandlerContext; db: DatabaseSync } {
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
    sql, masterSecret: 'fc-pending-master', operatorKey: OPERATOR,
    fetchFn: stubFetch, dekCache: new Map(), purseSecret: '', relayUrl: '',
  };
  return { ctx, db };
}

async function call(ctx: HandlerContext, method: string, path: string, opts: { body?: unknown; bearer?: string | null } = {}) {
  const req: ApiRequest = {
    method, segments: path.split('/').filter(Boolean),
    body: opts.body ?? null,
    bearer: opts.bearer === undefined ? OPERATOR : opts.bearer,
    ip: '203.0.113.12', query: {}, idempotencyKey: null,
  };
  return handleApi(ctx, req);
}

function auditCount(db: DatabaseSync, event: string): number {
  const rows = db.prepare(`SELECT COUNT(*) AS c FROM audit WHERE event = ?`).all(event) as unknown as { c: number }[];
  return Number(rows[0].c);
}

test('fund-convert: a pending-approval convert says pending — not signed — and chains no conversion', async () => {
  const { ctx, db } = makeCtx();
  const acct = await call(ctx, 'POST', 'keys', { body: { account: 'FC Pending Test' } });
  assert.equal(acct.status, 201, JSON.stringify(acct.value));
  const master = (acct.value as { api_key: string }).api_key;

  const created = await call(ctx, 'POST', 'wallets', {
    bearer: master,
    body: { type: 'trading', network: 'devnet', policy: { require_approval: true }, target_asset: 'USDC' },
  });
  assert.equal(created.status, 201, JSON.stringify(created.value));
  const w = created.value as { id: string; address: string };
  state.swapTx = buildSolanaNativeTransferTx({ from: w.address, to: '9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin', lamports: 1000n, blockhash: BLOCKHASH });

  const pairRes = await call(ctx, 'POST', 'api-keys', { bearer: master, body: { name: 'proposer', kind: 'secret', mode: 'live', scopes: ['sign', 'read'] } });
  assert.equal(pairRes.status, 201, JSON.stringify(pairRes.value));
  const scoped = (pairRes.value as { api_key: string }).api_key;

  const res = await call(ctx, 'POST', `wallets/${w.id}/fund-convert`, { bearer: scoped, body: { amount: '5000000', from_token: 'SOL' } });
  assert.equal(res.status, 202, `expected the pending-approval 202: ${JSON.stringify(res.value)}`);
  const v = res.value as { status?: string; signed_transaction?: string; fund_convert?: { signed: boolean; submitted?: boolean } };
  assert.equal(v.status, 'pending');
  assert.equal(v.signed_transaction, undefined, 'nothing was signed');
  assert.ok(v.fund_convert, 'the fund_convert block still describes the request');
  assert.equal(v.fund_convert!.signed, false, 'a pending convert must not claim signed: true');
  assert.equal(auditCount(db, 'wallet.sign_requested'), 1, 'the filing is chained');
  assert.equal(auditCount(db, 'wallet.fund_convert'), 0, 'no conversion event is chained for a conversion that never happened');
});
