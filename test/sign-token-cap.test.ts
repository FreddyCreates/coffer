// Sign-transaction token-cap (money-path audit, 2026-12-06):
// the raw sign door judged ONLY the wallet's native SOL outflow
// (solanaNativeOutflow sums System Program transfers). A caller-
// supplied transaction that moves SPL tokens out of the wallet —
// the wallet signing as token authority — carried a native
// outflow of ~0, so the policy judge was handed null ("existence
// only") and the wallet's spend_cap_raw never applied: a capped
// production wallet could sign away its entire token balance
// through POST /v1/wallets/:id/sign-transaction while the same
// spend through the transfer door was refused. This battery pins
// the judged behavior: token outflows the wallet authorizes are
// cap-judged like native ones.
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
import {
  buildSolanaTokenTransferTx,
  associatedTokenAddress,
  TOKEN_PROGRAM_ID,
} from '../src/crypto.js';

const OPERATOR = 'test-operator-token';
const BLOCKHASH = '11111111111111111111111111111111';
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const DEST = '11111111111111111111111111111111';

function rpcResult(body: unknown): unknown {
  const resultFor = (method: string): unknown => {
    switch (method) {
      case 'getBalance': return { context: { slot: 1 }, value: 0 };
      case 'getTokenAccountsByOwner': return { context: { slot: 1 }, value: [] };
      case 'getLatestBlockhash': return { context: { slot: 1 }, value: { blockhash: BLOCKHASH, lastValidBlockHeight: 9999 } };
      default: return null;
    }
  };
  if (Array.isArray(body)) {
    return (body as Array<{ method: string; id?: unknown }>).map((r) => ({ jsonrpc: '2.0', id: r.id ?? 1, result: resultFor(r.method) }));
  }
  const req = body as { method?: string; id?: unknown };
  return { jsonrpc: '2.0', id: req.id ?? 1, result: resultFor(String(req.method ?? '')) };
}

const stubFetch = (async (_input: unknown, init?: { body?: unknown }) => {
  const bodyText = typeof init?.body === 'string' ? init.body : '';
  let parsed: unknown = null;
  try { parsed = JSON.parse(bodyText); } catch { /* not json */ }
  return new Response(JSON.stringify(rpcResult(parsed)), { status: 200, headers: { 'content-type': 'application/json' } });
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
    sql, masterSecret: 'tokencap-test-master', operatorKey: OPERATOR,
    fetchFn: stubFetch, dekCache: new Map(), purseSecret: '', relayUrl: '',
  };
  return { ctx, db };
}

async function call(ctx: HandlerContext, method: string, path: string, opts: { body?: unknown; bearer?: string | null } = {}) {
  const req: ApiRequest = {
    method, segments: path.split('/').filter(Boolean),
    body: opts.body ?? null,
    bearer: opts.bearer === undefined ? OPERATOR : opts.bearer,
    ip: '203.0.113.11', query: {}, idempotencyKey: null,
  };
  return handleApi(ctx, req);
}

function tokenTx(from: string, amount: bigint): string {
  const sourceAta = associatedTokenAddress(from, USDC, TOKEN_PROGRAM_ID);
  const destAta = associatedTokenAddress(DEST, USDC, TOKEN_PROGRAM_ID);
  return buildSolanaTokenTransferTx({
    from, mint: USDC, sourceAta, destAta, destOwner: DEST,
    amount, decimals: 6, tokenProgramId: TOKEN_PROGRAM_ID, destAtaExists: true, blockhash: BLOCKHASH,
  });
}

test('sign-transaction: a token spend above the wallet cap is refused, at or under it signs', async () => {
  const { ctx, db } = makeCtx();
  const acct = await call(ctx, 'POST', 'keys', { body: { account: 'Token Cap Test' } });
  assert.equal(acct.status, 201, JSON.stringify(acct.value));
  const key = (acct.value as { api_key: string }).api_key;
  const created = await call(ctx, 'POST', 'wallets', {
    bearer: key,
    body: { type: 'trading', network: 'devnet', policy: { spend_cap_raw: '1000000' } },
  });
  assert.equal(created.status, 201, JSON.stringify(created.value));
  const w = created.value as { id: string; address: string };

  // 2,000,000 raw USDC against a 1,000,000 cap, native outflow 0:
  // before the fix this signed; the cap must refuse it, chained.
  const over = await call(ctx, 'POST', `wallets/${w.id}/sign-transaction`, { bearer: key, body: { transaction: tokenTx(w.address, 2_000_000n) } });
  assert.equal(over.status, 403, `over-cap token spend must be refused: ${JSON.stringify(over.value)}`);
  assert.equal((over.value as { code?: string }).code, 'WALLET_POLICY_CAP');
  const refusals = db.prepare(`SELECT COUNT(*) AS c FROM audit WHERE event = 'wallet.sign_refused'`).all() as unknown as { c: number }[];
  assert.equal(Number(refusals[0].c), 1, 'the refusal is on the audit trail');

  // 500,000 raw — under the cap — signs.
  const under = await call(ctx, 'POST', `wallets/${w.id}/sign-transaction`, { bearer: key, body: { transaction: tokenTx(w.address, 500_000n) } });
  assert.equal(under.status, 200, `under-cap token spend must sign: ${JSON.stringify(under.value)}`);
  assert.ok((under.value as { signed_transaction?: string }).signed_transaction);
});
