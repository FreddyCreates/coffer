// Deposit-sync retry (2026-12-06): the $1 regression. The first
// shape of syncWalletDeposits marked every fresh signature seen
// and advanced the cursor BEFORE fetching its transaction — and
// solanaRpc answers null whenever every endpoint refuses, which
// on the keyless public layer is routine. One null therefore
// erased a deposit from every later pass, permanently and
// silently: the architect's $1 USDC sat ten hours with zero
// detections and no error chained anywhere. This battery pins the
// fixed semantics: a signature is processed only once its
// transaction has been fetched and parsed; a failed fetch stops
// the pass with the signature unseen, the cursor behind it, and
// the count reported as `deferred`; the next pass retries it.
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
const USDC_SOL = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const SIG_SOL = 'solDep1111111111111111111111111111111111111111111111111111111111111111';
const SIG_TOK = 'tokDep2222222222222222222222222222222222222222222222222222222222222222';
const HOOK_URL = 'https://notify.example/coffer-deposits';

const state = {
  watched: '',
  txDown: new Set<string>(),
  webhookCalls: [] as Array<{ body: string }>,
};

function jsonRes(status: number, obj: unknown): Response {
  return new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json' } });
}

function rpcFor(method: string, params: unknown[]): unknown {
  switch (method) {
    case 'getSignaturesForAddress': {
      if (String(params[0]) !== state.watched) return [];
      const until = (params[1] as { until?: string } | undefined)?.until;
      const all = [
        { signature: SIG_TOK, err: null, blockTime: 1_700_000_100 },
        { signature: SIG_SOL, err: null, blockTime: 1_700_000_050 },
      ];
      // `until` is exclusive: the pass resumes AFTER the cursor.
      return until ? all.filter((s) => s.signature !== until && (until === SIG_SOL ? s.signature === SIG_TOK : true)) : all;
    }
    case 'getTransaction': {
      const sig = String(params[0]);
      if (state.txDown.has(sig)) return null; // the rationed/lagging node answer
      if (sig === SIG_SOL) {
        return {
          meta: {
            preBalances: [10_000_000_000, 0],
            postBalances: [9_995_000_000, 5_000_000],
            preTokenBalances: [], postTokenBalances: [],
          },
          transaction: { message: { accountKeys: [{ pubkey: 'SenderAddr1111111111111111111111111111111111' }, { pubkey: state.watched }] } },
        };
      }
      if (sig === SIG_TOK) {
        return {
          meta: {
            preBalances: [1_000_000, 0],
            postBalances: [1_000_000, 0],
            preTokenBalances: [],
            postTokenBalances: [{ accountIndex: 1, mint: USDC_SOL, owner: state.watched, uiTokenAmount: { amount: '1000000', decimals: 6 } }],
          },
          transaction: { message: { accountKeys: [{ pubkey: 'SenderAddr1111111111111111111111111111111111' }, { pubkey: 'TokenAcct111111111111111111111111111111111111' }] } },
        };
      }
      return null;
    }
    default: return null;
  }
}

const stubFetch = (async (input: unknown, init?: { body?: unknown; headers?: Record<string, string> }) => {
  const url = String(input);
  if (url === HOOK_URL) {
    state.webhookCalls.push({ body: typeof init?.body === 'string' ? init.body : '' });
    return jsonRes(200, { ok: true });
  }
  const bodyText = typeof init?.body === 'string' ? init.body : '';
  let parsed: { method?: string; params?: unknown[]; id?: unknown } | Array<{ method: string; params?: unknown[]; id?: unknown }> | null = null;
  try { parsed = JSON.parse(bodyText); } catch { /* not json */ }
  if (Array.isArray(parsed)) {
    return jsonRes(200, parsed.map((r) => ({ jsonrpc: '2.0', id: r.id ?? 1, result: rpcFor(r.method, r.params ?? []) })));
  }
  if (parsed && typeof parsed === 'object') {
    return jsonRes(200, { jsonrpc: '2.0', id: parsed.id ?? 1, result: rpcFor(String(parsed.method ?? ''), parsed.params ?? []) });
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
    sql, masterSecret: 'retry-test-master', operatorKey: OPERATOR,
    fetchFn: stubFetch, dekCache: new Map(), purseSecret: '', relayUrl: 'https://relay.test',
  };
  return { ctx, db };
}

async function call(ctx: HandlerContext, method: string, path: string, opts: { body?: unknown; bearer?: string | null } = {}) {
  const req: ApiRequest = {
    method, segments: path.split('/').filter(Boolean),
    body: opts.body ?? null,
    bearer: opts.bearer === undefined ? OPERATOR : opts.bearer,
    ip: '203.0.113.9', query: {}, idempotencyKey: null,
  };
  return handleApi(ctx, req);
}

function walletMeta(db: DatabaseSync, id: string): { deposit_cursor?: string; deposit_seen?: string[] } {
  const row = (db.prepare(`SELECT meta FROM wallets WHERE id = ?`).all(id) as unknown as { meta: string }[])[0];
  return JSON.parse(row.meta) as { deposit_cursor?: string; deposit_seen?: string[] };
}

function detectedSigs(db: DatabaseSync): string[] {
  const rows = db.prepare(`SELECT detail FROM audit WHERE event = 'deposit.detected' ORDER BY id`).all() as unknown as { detail: string }[];
  return rows.map((r) => String((JSON.parse(r.detail) as { signature?: string }).signature));
}

test('deposit-sync retry: a null getTransaction defers the deposit — unseen, cursor held — and the next pass lands it', async () => {
  state.txDown = new Set([SIG_TOK]);
  state.webhookCalls = [];
  const { ctx, db } = makeCtx();
  const acct = await call(ctx, 'POST', 'keys', { body: { account: 'Retry Test' } });
  assert.equal(acct.status, 201, JSON.stringify(acct.value));
  const key = (acct.value as { api_key: string }).api_key;
  await call(ctx, 'POST', 'account/notifications', { bearer: key, body: { url: HOOK_URL } });
  const created = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'trading', network: 'devnet' } });
  assert.equal(created.status, 201, JSON.stringify(created.value));
  const w = created.value as { id: string; address: string };
  state.watched = w.address;

  // Pass 1: the SOL deposit's tx answers; the USDC deposit's tx
  // comes back null (the rationed-node case that ate the $1).
  const s1 = await call(ctx, 'POST', `wallets/${w.id}/deposits/sync`, { bearer: key, body: {} });
  assert.equal(s1.status, 200, JSON.stringify(s1.value));
  const v1 = s1.value as { detected: number; deferred?: number; cursor: string | null };
  assert.equal(v1.detected, 1, 'the SOL deposit still lands');
  assert.equal(v1.deferred, 1, 'the unfetchable signature is reported deferred, not dropped');
  assert.equal(v1.cursor, SIG_SOL, 'the cursor stops at the last fully processed signature');
  const m1 = walletMeta(db, w.id);
  assert.equal(m1.deposit_cursor, SIG_SOL);
  assert.ok(m1.deposit_seen?.includes(SIG_SOL), 'processed signature is seen');
  assert.ok(!m1.deposit_seen?.includes(SIG_TOK), 'deferred signature is NOT marked seen');
  assert.deepEqual(detectedSigs(db), [SIG_SOL]);
  assert.equal(state.webhookCalls.length, 1, 'webhook fired for the landed deposit only');

  // Pass 2: the tx answers now — the deferred deposit lands,
  // exactly once, and the owner is told.
  state.txDown.clear();
  const s2 = await call(ctx, 'POST', `wallets/${w.id}/deposits/sync`, { bearer: key, body: {} });
  const v2 = s2.value as { detected: number; deferred?: number; cursor: string | null; deposits: Array<{ asset: string; amount: string }> };
  assert.equal(v2.detected, 1, 'the deferred USDC deposit lands on the retry');
  assert.equal(v2.deferred, undefined);
  assert.equal(v2.cursor, SIG_TOK);
  assert.equal(v2.deposits[0].asset, USDC_SOL);
  assert.equal(v2.deposits[0].amount, '1000000', 'the $1, in USDC raw units');
  assert.deepEqual(detectedSigs(db), [SIG_SOL, SIG_TOK], 'each deposit chained exactly once');
  assert.equal(state.webhookCalls.length, 2, 'the owner is told about the retried deposit too');
  const tokPayload = JSON.parse(state.webhookCalls[1].body) as Record<string, unknown>;
  assert.equal(tokPayload.signature, SIG_TOK);
  assert.equal(tokPayload.amount, '1000000');

  // Pass 3: steady state — nothing refires, nothing re-chains.
  const s3 = await call(ctx, 'POST', `wallets/${w.id}/deposits/sync`, { bearer: key, body: {} });
  assert.equal((s3.value as { detected: number }).detected, 0);
  assert.equal(state.webhookCalls.length, 2);
  assert.deepEqual(detectedSigs(db), [SIG_SOL, SIG_TOK]);
});

test('deposit-sync retry: when the OLDEST fresh tx is unfetchable the whole pass defers — order is never violated', async () => {
  state.txDown = new Set([SIG_SOL, SIG_TOK]);
  state.webhookCalls = [];
  const { ctx, db } = makeCtx();
  const acct = await call(ctx, 'POST', 'keys', { body: { account: 'Retry Order Test' } });
  const key = (acct.value as { api_key: string }).api_key;
  const created = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'trading', network: 'devnet' } });
  const w = created.value as { id: string; address: string };
  state.watched = w.address;

  const s1 = await call(ctx, 'POST', `wallets/${w.id}/deposits/sync`, { bearer: key, body: {} });
  const v1 = s1.value as { detected: number; deferred?: number; cursor: string | null };
  assert.equal(v1.detected, 0);
  assert.equal(v1.deferred, 2, 'both signatures deferred behind the failed oldest');
  assert.equal(v1.cursor, null, 'the cursor never advances past an unprocessed signature');
  assert.deepEqual(walletMeta(db, w.id).deposit_seen ?? [], [], 'nothing was marked seen');
  assert.deepEqual(detectedSigs(db), []);

  state.txDown.clear();
  const s2 = await call(ctx, 'POST', `wallets/${w.id}/deposits/sync`, { bearer: key, body: {} });
  assert.equal((s2.value as { detected: number }).detected, 2, 'both land once the RPC answers');
  assert.deepEqual(detectedSigs(db), [SIG_SOL, SIG_TOK], 'oldest-first order preserved');
});
