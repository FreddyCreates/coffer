// Deposit-sync throw path (money-path audit, 2026-12-06): the
// sibling of the $1 cursor-skip that the null-based regression
// battery could not see. solanaRpc does NOT answer null when the
// read layer is exhausted — it THROWS 'rpc unavailable' (handler
// source, end of solanaRpc). The deposit-sync fix treated a failed
// getTransaction as a null result and deferred; a THROW escaped
// the pass entirely: deposits already chained in that pass stayed
// chained, but meta (deposit_seen / deposit_cursor) was never
// persisted, so the next pass re-detected the SAME deposits —
// duplicate deposit.detected audit entries and duplicate webhook
// deliveries, exactly in the flaky-RPC conditions the fix was
// written for. This battery pins the throw semantics: a throw is
// a deferral, progress made before it is persisted, and every
// deposit is chained and notified exactly once.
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
  hardDown: new Set<string>(),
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
      return until ? all.filter((s) => s.signature !== until && (until === SIG_SOL ? s.signature === SIG_TOK : true)) : all;
    }
    case 'getTransaction': {
      const sig = String(params[0]);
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
    // The hard-down case: every endpoint answers 500 for this
    // getTransaction, so solanaRpc exhausts its rounds and THROWS
    // 'rpc unavailable' — the production failure shape.
    if (parsed.method === 'getTransaction' && state.hardDown.has(String((parsed.params ?? [])[0]))) {
      return jsonRes(500, { error: 'node is behind' });
    }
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
    sql, masterSecret: 'throw-test-master', operatorKey: OPERATOR,
    fetchFn: stubFetch, dekCache: new Map(), purseSecret: '', relayUrl: 'https://relay.test',
  };
  return { ctx, db };
}

async function call(ctx: HandlerContext, method: string, path: string, opts: { body?: unknown; bearer?: string | null } = {}) {
  const req: ApiRequest = {
    method, segments: path.split('/').filter(Boolean),
    body: opts.body ?? null,
    bearer: opts.bearer === undefined ? OPERATOR : opts.bearer,
    ip: '203.0.113.10', query: {}, idempotencyKey: null,
  };
  return handleApi(ctx, req);
}

function detectedSigs(db: DatabaseSync): string[] {
  const rows = db.prepare(`SELECT detail FROM audit WHERE event = 'deposit.detected' ORDER BY id`).all() as unknown as { detail: string }[];
  return rows.map((r) => String((JSON.parse(r.detail) as { signature?: string }).signature));
}

test('deposit-sync throw: an exhausted getTransaction defers like a null — progress persists, nothing double-chains', async () => {
  state.hardDown = new Set([SIG_TOK]);
  state.webhookCalls = [];
  const { ctx, db } = makeCtx();
  const acct = await call(ctx, 'POST', 'keys', { body: { account: 'Throw Test' } });
  assert.equal(acct.status, 201, JSON.stringify(acct.value));
  const key = (acct.value as { api_key: string }).api_key;
  await call(ctx, 'POST', 'account/notifications', { bearer: key, body: { url: HOOK_URL } });
  const created = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'trading', network: 'devnet' } });
  assert.equal(created.status, 201, JSON.stringify(created.value));
  const w = created.value as { id: string; address: string };
  state.watched = w.address;

  // Pass 1: SOL deposit's tx answers; the USDC deposit's tx makes
  // every endpoint refuse until solanaRpc throws.
  const s1 = await call(ctx, 'POST', `wallets/${w.id}/deposits/sync`, { bearer: key, body: {} });
  assert.equal(s1.status, 200, `a thrown RPC read must defer, not 500: ${JSON.stringify(s1.value)}`);
  const v1 = s1.value as { detected: number; deferred?: number; cursor: string | null };
  assert.equal(v1.detected, 1, 'the SOL deposit still lands');
  assert.equal(v1.deferred, 1, 'the thrown signature is reported deferred');
  assert.equal(v1.cursor, SIG_SOL);
  assert.deepEqual(detectedSigs(db), [SIG_SOL]);
  assert.equal(state.webhookCalls.length, 1);

  // Pass 2: RPC healthy again — the deferred deposit lands, and
  // the pass-1 deposit is NOT re-chained or re-notified.
  state.hardDown.clear();
  const s2 = await call(ctx, 'POST', `wallets/${w.id}/deposits/sync`, { bearer: key, body: {} });
  assert.equal(s2.status, 200, JSON.stringify(s2.value));
  const v2 = s2.value as { detected: number; deposits: Array<{ asset: string; amount: string }> };
  assert.equal(v2.detected, 1, 'only the deferred deposit is new');
  assert.equal(v2.deposits[0].asset, USDC_SOL);
  assert.deepEqual(detectedSigs(db), [SIG_SOL, SIG_TOK], 'each deposit chained exactly once across the throw');
  assert.equal(state.webhookCalls.length, 2, 'no duplicate webhook for the pass-1 deposit');
});
