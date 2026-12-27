// Kept-state read doors battery (2026-12-09): GET
// /v1/wallets/:id/state and GET /v1/reads/wallet answer ONLY
// from Coffer's maintained chain state — verified inside the
// freshness window, stale served with its age past it, pending
// (balances null, never zero) before the first sync lands, and
// the Solscan witness riding every answer. The doctrine under
// test: NO RPC call ever runs on these read paths — freshness
// is the standing sweep's job, and the stub's call log is the
// witness for that.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import {
  handleApi,
  initSchema,
  resetRpcPool,
  resetRpcStats,
  clearBalanceCache,
  sweepWalletStateRoundRobin,
  WALLET_STATE_FRESH_MAX_AGE_MS,
  type HandlerContext,
  type ApiRequest,
} from '../src/handler.js';

const MASTER = 'kept-state-test-master';
const OPERATOR = 'kept-state-test-operator';
const SLOT = 424_242;

// ---- a Solana RPC stub routed by host, with failure knobs ----
const stubState = {
  allDown: false,
  balances: new Map<string, number>(),
  calls: [] as string[],
};

function stubReset(): void {
  stubState.allDown = false;
  stubState.balances.clear();
  stubState.calls.length = 0;
}

function rpcAnswer(method: string, params: unknown[]): unknown {
  if (method === 'getBalance') {
    const addr = String(params[0]);
    return { context: { slot: SLOT }, value: stubState.balances.get(addr) ?? 0 };
  }
  if (method === 'getTokenAccountsByOwner') return { context: { slot: SLOT }, value: [] };
  if (method === 'getMultipleAccounts') {
    const addrs = params[0] as unknown[];
    return { context: { slot: SLOT }, value: addrs.map(() => null) };
  }
  if (method === 'getSignaturesForAddress') return [];
  return null;
}

const stubFetch = (async (input: unknown, init?: { body?: unknown }) => {
  const url = new URL(String(input));
  stubState.calls.push(url.hostname);
  if (stubState.allDown) {
    return new Response('rate limited', { status: 429 });
  }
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
  stubReset();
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
    fetchFn: stubFetch, dekCache: new Map(), purseSecret: '', relayUrl: '',
  };
  return { ctx, db };
}

let ipCounter = 0;
async function call(ctx: HandlerContext, method: string, path: string, opts: { bearer?: string | null; body?: unknown } = {}) {
  const [pathPart, queryPart] = path.split('?');
  const segments = pathPart.split('/').filter((s) => s !== '');
  const query: Record<string, string> = {};
  if (queryPart) for (const [k, v] of new URLSearchParams(queryPart)) query[k] = v;
  const req: ApiRequest = {
    method, segments, body: opts.body ?? null,
    bearer: opts.bearer ?? null,
    ip: `10.2.0.${(ipCounter++ % 200) + 1}`, query,
  };
  return handleApi(ctx, req);
}

async function mintAccount(ctx: HandlerContext, name = 'Kept State Test'): Promise<string> {
  const res = await call(ctx, 'POST', 'keys', { bearer: OPERATOR, body: { account: name } });
  assert.equal(res.status, 201, JSON.stringify(res.value));
  return (res.value as { api_key: string }).api_key;
}

async function createBurner(ctx: HandlerContext, key: string, network = 'devnet'): Promise<{ id: string; address: string }> {
  const res = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'burner', network, ttl_seconds: 300, label: 'kept-state proof' } });
  assert.equal(res.status, 201, JSON.stringify(res.value));
  const v = res.value as { id: string; address: string };
  return { id: v.id, address: v.address };
}

interface StateAnswer {
  status: string; source: string; sol: number | null; lamports: number | null;
  tokens: unknown[] | null; slot: number | null; verified_at: number | null;
  synced_at: number | null; age_seconds: number | null; stale: boolean;
  chain_state: string; last_error: string | null; last_attempt_at: number | null;
  wallet_id?: string; address: string;
  witness: { provider: string; explorer: string | null; agreement: string; flag?: string };
}

// ---------- the kept-state hit ----------

test('kept-state hit: a swept wallet answers verified from the store, freshness on its face, zero RPC on the path', async () => {
  const { ctx } = makeCtx();
  const key = await mintAccount(ctx);
  const w = await createBurner(ctx, key);
  stubState.balances.set(w.address, 2_750_000_000);
  const swept = await sweepWalletStateRoundRobin(ctx, Date.now());
  assert.equal(swept, 1, 'the sweep synced the new wallet first');
  const callsBefore = stubState.calls.length;
  const res = await call(ctx, 'GET', `wallets/${w.id}/state`, { bearer: key });
  assert.equal(res.status, 200, JSON.stringify(res.value));
  const v = res.value as unknown as StateAnswer;
  assert.equal(v.status, 'verified');
  assert.equal(v.source, 'coffer-state');
  assert.equal(v.lamports, 2_750_000_000);
  assert.equal(v.sol, 2.75);
  assert.deepEqual(v.tokens, [], 'a verified empty token set is an empty array, not null');
  assert.equal(v.slot, SLOT);
  assert.ok(v.verified_at !== null && v.verified_at > 0, 'verified_at is stamped');
  assert.equal(v.synced_at, v.verified_at);
  assert.ok(v.age_seconds !== null && v.age_seconds >= 0 && v.age_seconds <= 60, `fresh age, got ${v.age_seconds}`);
  assert.equal(v.stale, false);
  assert.equal(v.chain_state, 'has_history', 'a funded read is history');
  assert.equal(stubState.calls.length, callsBefore, 'NO RPC ran on the state read path');
  // The witness rides the answer: public wallet → its Solscan page.
  assert.equal(v.witness.provider, 'solscan');
  assert.ok(v.witness.explorer?.includes(`solscan.io/account/${w.address}`), `explorer names the wallet: ${v.witness.explorer}`);
  assert.ok(v.witness.explorer?.includes('cluster=devnet'), 'devnet wallets carry the devnet cluster link');
  assert.equal(v.witness.agreement, 'not_checked', 'no audit verdict exists yet — stated, not invented');
});

// ---------- stale serving ----------

test('stale serving: past the freshness window the same verified values are served, labeled stale with their age', async () => {
  const { ctx, db } = makeCtx();
  const key = await mintAccount(ctx);
  const w = await createBurner(ctx, key);
  stubState.balances.set(w.address, 1_500_000_000);
  await sweepWalletStateRoundRobin(ctx, Date.now());
  // Age the recorded sync past the window — the value must still
  // be served (a dead upstream never leaves Coffer speechless),
  // but it may not dress as fresh.
  const aged = Date.now() - (WALLET_STATE_FRESH_MAX_AGE_MS + 60_000);
  db.prepare(`UPDATE wallet_chain_state SET syncedAt = ? WHERE walletId = ?`).run(aged, w.id);
  stubState.allDown = true;
  const callsBefore = stubState.calls.length;
  const res = await call(ctx, 'GET', `wallets/${w.id}/state`, { bearer: key });
  assert.equal(res.status, 200, JSON.stringify(res.value));
  const v = res.value as unknown as StateAnswer;
  assert.equal(v.status, 'stale');
  assert.equal(v.stale, true);
  assert.equal(v.lamports, 1_500_000_000, 'the last verified value, not a replacement');
  assert.equal(v.verified_at, aged, 'verified_at names the old read it rests on');
  assert.ok(v.age_seconds !== null && v.age_seconds >= 660, `age on the face, got ${v.age_seconds}`);
  assert.equal(stubState.calls.length, callsBefore, 'a stale answer still runs no RPC');
});

// ---------- pending / unknown ----------

test('pending: a never-synced wallet answers pending with NULL balances — never zero — and the failed attempt is named', async () => {
  const { ctx } = makeCtx();
  const key = await mintAccount(ctx);
  stubState.allDown = true;
  const w = await createBurner(ctx, key);
  // A balance attempt fails and records its reason on the state row.
  const bal = await call(ctx, 'GET', `wallets/${w.id}/balance`, { bearer: key });
  assert.equal(bal.status, 503, JSON.stringify(bal.value));
  const callsBefore = stubState.calls.length;
  const res = await call(ctx, 'GET', `wallets/${w.id}/state`, { bearer: key });
  assert.equal(res.status, 200, JSON.stringify(res.value));
  const v = res.value as unknown as StateAnswer;
  assert.equal(v.status, 'pending');
  assert.equal(v.sol, null, 'pending sol is null — a fabricated 0 is the one answer this door never gives');
  assert.equal(v.lamports, null);
  assert.equal(v.tokens, null, 'pending tokens are null, distinct from a verified empty set');
  assert.equal(v.verified_at, null);
  assert.equal(v.last_error, 'rpc unavailable', 'the failed sync\'s reason lives on the answer');
  assert.ok(v.last_attempt_at !== null && v.last_attempt_at > 0, 'the last attempt is stamped');
  assert.equal(stubState.calls.length, callsBefore, 'the pending answer ran no RPC hunt of its own');
});

// ---------- the address form ----------

test('address form: reads/wallet finds the account\'s wallet by address; strangers and other accounts get not_tracked', async () => {
  const { ctx } = makeCtx();
  const key = await mintAccount(ctx);
  const otherKey = await mintAccount(ctx, 'Other Account');
  const w = await createBurner(ctx, key);
  stubState.balances.set(w.address, 750_000_000);
  await sweepWalletStateRoundRobin(ctx, Date.now());
  const res = await call(ctx, 'GET', `reads/wallet?address=${w.address}&network=devnet`, { bearer: key });
  assert.equal(res.status, 200, JSON.stringify(res.value));
  const v = res.value as unknown as StateAnswer;
  assert.equal(v.status, 'verified');
  assert.equal(v.wallet_id, w.id, 'the address read names the wallet it found');
  assert.equal(v.lamports, 750_000_000);
  // An address the account does not hold: not_tracked, no state invented.
  const stranger = await call(ctx, 'GET', `reads/wallet?address=SomeOtherAddress111111111111111111111111111&network=devnet`, { bearer: key });
  assert.equal(stranger.status, 200, JSON.stringify(stranger.value));
  assert.equal((stranger.value as { status: string }).status, 'not_tracked');
  // Account scoping: another account's key cannot see this wallet's state by address.
  const foreign = await call(ctx, 'GET', `reads/wallet?address=${w.address}&network=devnet`, { bearer: otherKey });
  assert.equal(foreign.status, 200, JSON.stringify(foreign.value));
  assert.equal((foreign.value as { status: string }).status, 'not_tracked', 'state is the owning account\'s, by address as by id');
  // The network must be named and supported.
  const noNet = await call(ctx, 'GET', `reads/wallet?address=${w.address}`, { bearer: key });
  assert.equal(noNet.status, 400, JSON.stringify(noNet.value));
  const badNet = await call(ctx, 'GET', `reads/wallet?address=${w.address}&network=testnet`, { bearer: key });
  assert.equal(badNet.status, 400, JSON.stringify(badNet.value));
});

// ---------- the witness ----------

test('witness: a recorded Solscan disagreement rides the state answer as a flag, never silently carried', async () => {
  const { ctx, db } = makeCtx();
  const key = await mintAccount(ctx);
  const w = await createBurner(ctx, key);
  stubState.balances.set(w.address, 100_000_000);
  await sweepWalletStateRoundRobin(ctx, Date.now());
  // The fleet audit's verdict, written the way witnessWalletVerification writes it.
  const meta = JSON.stringify({
    verification: {
      witness: { provider: 'solscan', state: 'new_empty', agreement: 'disagree', checked_at: 1_767_000_000_000, reason: 'solscan shows history coffer did not read' },
    },
  });
  db.prepare(`UPDATE wallets SET meta = ? WHERE id = ?`).run(meta, w.id);
  const res = await call(ctx, 'GET', `wallets/${w.id}/state`, { bearer: key });
  assert.equal(res.status, 200, JSON.stringify(res.value));
  const v = res.value as unknown as StateAnswer;
  assert.equal(v.status, 'verified', 'the state itself still answers');
  assert.equal(v.witness.agreement, 'disagree');
  assert.ok(v.witness.flag?.includes('WITNESS_DISAGREEMENT'), 'the disagreement is flagged on the answer itself');
  assert.ok(v.witness.explorer?.includes('solscan.io'), 'the public record stays one tap away');
});
