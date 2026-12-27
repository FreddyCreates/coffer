// EVM bad-contract reads (money-path audit, 2026-12-06): naming
// a contract that does not answer as an ERC-20 (an EOA, a dead
// address — eth_call returns '0x') crashed both EVM money reads
// with a bare 500: fetchErc20Balance and the EVM transfer build
// feed the empty result straight into BigInt(), which throws a
// SyntaxError the catch-all maps to 'internal error'. A
// user-supplied token reference deserves the same guided refusal
// the Solana side gives an unreadable mint (UNKNOWN_TOKEN /
// BAD_TOKEN), not a server error. This battery pins the guided
// shape on both doors.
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
const BOGUS = '0x000000000000000000000000000000000000dEaD';
const DEST = '0x1111111111111111111111111111111111111111';

function rpcFor(method: string): unknown {
  switch (method) {
    case 'eth_getBalance': return '0x0';
    case 'eth_call': return '0x'; // the address holds no ERC-20 code
    case 'eth_gasPrice': return '0x3b9aca00';
    case 'eth_estimateGas': return '0x5208';
    case 'eth_getTransactionCount': return '0x0';
    default: return null;
  }
}

const stubFetch = (async (_input: unknown, init?: { body?: unknown }) => {
  const bodyText = typeof init?.body === 'string' ? init.body : '';
  let parsed: { method?: string; id?: unknown } | Array<{ method: string; id?: unknown }> | null = null;
  try { parsed = JSON.parse(bodyText); } catch { /* not json */ }
  if (Array.isArray(parsed)) {
    return new Response(JSON.stringify(parsed.map((r) => ({ jsonrpc: '2.0', id: r.id ?? 1, result: rpcFor(r.method) }))), { status: 200, headers: { 'content-type': 'application/json' } });
  }
  if (parsed && typeof parsed === 'object') {
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: parsed.id ?? 1, result: rpcFor(String(parsed.method ?? '')) }), { status: 200, headers: { 'content-type': 'application/json' } });
  }
  return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
}) as unknown as typeof fetch;

function makeCtx(): { ctx: HandlerContext } {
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
    sql, masterSecret: 'evm-bad-token-master', operatorKey: OPERATOR,
    fetchFn: stubFetch, dekCache: new Map(), purseSecret: '', relayUrl: '',
  };
  return { ctx };
}

async function call(ctx: HandlerContext, method: string, path: string, opts: { body?: unknown; bearer?: string | null; query?: Record<string, string> } = {}) {
  const req: ApiRequest = {
    method, segments: path.split('/').filter(Boolean),
    body: opts.body ?? null,
    bearer: opts.bearer === undefined ? OPERATOR : opts.bearer,
    ip: '203.0.113.13', query: opts.query ?? {}, idempotencyKey: null,
  };
  return handleApi(ctx, req);
}

test('evm bad token: a non-ERC20 contract named by the user is a guided 400 on the balance and transfer doors, never a 500', async () => {
  const { ctx } = makeCtx();
  const acct = await call(ctx, 'POST', 'keys', { body: { account: 'EVM Bad Token Test' } });
  assert.equal(acct.status, 201, JSON.stringify(acct.value));
  const key = (acct.value as { api_key: string }).api_key;
  const created = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'evm' } });
  assert.equal(created.status, 201, JSON.stringify(created.value));
  const w = created.value as { id: string };

  const bal = await call(ctx, 'GET', `wallets/${w.id}/balance`, { bearer: key, query: { tokens: BOGUS } });
  assert.equal(bal.status, 400, `balance read must refuse guided, got ${bal.status}: ${JSON.stringify(bal.value)}`);
  assert.equal((bal.value as { code?: string }).code, 'BAD_TOKEN');

  const build = await call(ctx, 'POST', `wallets/${w.id}/transfer/build`, { bearer: key, body: { to: DEST, amount: '1000', token: BOGUS } });
  assert.equal(build.status, 400, `transfer build must refuse guided, got ${build.status}: ${JSON.stringify(build.value)}`);
  assert.equal((build.value as { code?: string }).code, 'BAD_TOKEN');
});
