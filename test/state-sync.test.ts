// State-sync + devnet-reads battery (2026-12-09): the devnet
// rotation widening (four endpoints, mainnet attempts/backoff
// parity), per-attempt read diagnostics, the maintained chain
// state (sweep refresh, state-first balance answers with their
// freshness stamps, force-refresh honesty), and the burner
// settle that runs off state + sync — the exact flow the field
// agent's 2026-12-09 devnet 503 broke: create → active → balance
// 503 → cleanup unverifiable.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import {
  handleApi,
  initSchema,
  fetchBalances,
  resetRpcPool,
  resetRpcStats,
  clearBalanceCache,
  sweepExpiredBurners,
  sweepWalletStateRoundRobin,
  DEVNET_ENDPOINTS,
  DEVNET_OPTS,
  type HandlerContext,
  type RpcAttempt,
  type ApiRequest,
} from '../src/handler.js';

const MASTER = 'state-sync-test-master';
const OPERATOR = 'state-sync-test-operator';
const SLOT = 424_242;

// ---- a Solana RPC stub routed by host, with failure knobs ----
const stubState = {
  downHosts: new Set<string>(),
  allDown: false,
  balances: new Map<string, number>(),
  calls: [] as string[],
};

function stubReset(): void {
  stubState.downHosts.clear();
  stubState.allDown = false;
  stubState.balances.clear();
  stubState.calls.length = 0;
}

function rpcAnswer(id: unknown, method: string, params: unknown[]): unknown {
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
  if (stubState.allDown || stubState.downHosts.has(url.hostname)) {
    return new Response('rate limited', { status: 429 });
  }
  const body = JSON.parse(String(init?.body ?? '{}')) as
    | { id?: unknown; method: string; params: unknown[] }
    | Array<{ id?: unknown; method: string; params: unknown[] }>;
  if (Array.isArray(body)) {
    return new Response(JSON.stringify(body.map((c) => ({ jsonrpc: '2.0', id: c.id, result: rpcAnswer(c.id, c.method, c.params) }))), {
      status: 200, headers: { 'content-type': 'application/json' },
    });
  }
  return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: rpcAnswer(body.id, body.method, body.params) }), {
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
    bearer: opts.bearer === undefined ? null : opts.bearer,
    ip: `10.1.0.${(ipCounter++ % 200) + 1}`, query,
  };
  return handleApi(ctx, req);
}

async function mintAccount(ctx: HandlerContext, name = 'State Sync Test'): Promise<string> {
  const res = await call(ctx, 'POST', 'keys', { bearer: OPERATOR, body: { account: name } });
  assert.equal(res.status, 201, JSON.stringify(res.value));
  return (res.value as { api_key: string }).api_key;
}

async function createBurner(ctx: HandlerContext, key: string, network = 'devnet'): Promise<{ id: string; address: string }> {
  const res = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'burner', network, ttl_seconds: 300, label: 'state-sync proof' } });
  assert.equal(res.status, 201, JSON.stringify(res.value));
  const v = res.value as { id: string; address: string };
  return { id: v.id, address: v.address };
}

// ---------- the devnet rotation ----------

test('devnet rotation: four endpoints, mainnet attempts/backoff parity', () => {
  assert.deepEqual(DEVNET_ENDPOINTS, [
    'https://api.devnet.solana.com',
    'https://solana-devnet-rpc.publicnode.com',
    'https://solana-devnet.drpc.org',
    'https://rpc.ankr.com/solana_devnet',
  ]);
  assert.equal(DEVNET_OPTS.attempts, 4);
  assert.deepEqual(DEVNET_OPTS.backoffMs, [2_000, 5_000, 12_000]);
  assert.equal(DEVNET_OPTS.endpoints, DEVNET_ENDPOINTS);
});

test('devnet read: failover past two rationing endpoints answers from the widened rotation', async () => {
  const { ctx } = makeCtx();
  stubState.downHosts.add('api.devnet.solana.com');
  stubState.downHosts.add('solana-devnet-rpc.publicnode.com');
  const diag: RpcAttempt[] = [];
  const balances = await fetchBalances(ctx, 'SomeDevnetAddress1111111111111111111111111', 'devnet', 20_000, diag);
  assert.equal(balances.lamports, 0);
  assert.equal(balances.slot, SLOT);
  const ok = diag.find((d) => d.outcome === 'ok');
  assert.ok(ok, 'one endpoint in the widened rotation answered');
  assert.ok(ok.endpoint === 'solana-devnet.drpc.org' || ok.endpoint === 'rpc.ankr.com', `answered by ${ok.endpoint}`);
  assert.ok(diag.some((d) => d.outcome === 'rationed' && d.status === 429), 'the rationing endpoints are on the record');
});

test('devnet read: total exhaustion throws the honest error, diagnostics name every attempt', async () => {
  const { ctx } = makeCtx();
  stubState.allDown = true;
  const diag: RpcAttempt[] = [];
  await assert.rejects(fetchBalances(ctx, 'SomeDevnetAddress1111111111111111111111111', 'devnet', 20_000, diag), /rpc unavailable/);
  assert.ok(diag.length > 0, 'attempts were recorded');
  assert.ok(diag.every((d) => d.outcome !== 'ok'), 'no attempt is dressed as a success');
  const hosts = new Set(diag.map((d) => d.endpoint));
  assert.ok(hosts.size >= 3, `the rotation was actually walked: ${[...hosts].join(', ')}`);
});

// ---------- maintained state: the balance door ----------

test('state-first balance: first read syncs inline, later reads answer from state with NO rpc on the path', async () => {
  const { ctx } = makeCtx();
  const key = await mintAccount(ctx);
  const w = await createBurner(ctx, key);
  const first = await call(ctx, 'GET', `wallets/${w.id}/balance`, { bearer: key });
  assert.equal(first.status, 200, JSON.stringify(first.value));
  const fv = first.value as { lamports: number; slot: number; synced_at: number; chain_state: string };
  assert.equal(fv.lamports, 0);
  assert.equal(fv.slot, SLOT);
  assert.ok(fv.synced_at > 0, 'the first read stamped its sync');
  // The door's sync derives classification from the read alone:
  // an empty read certifies nothing about history, so the
  // classification honestly stays 'unread' until a probed pass.
  assert.equal(fv.chain_state, 'unread');
  // Every endpoint dies; the memory cache is cleared so the ONLY
  // thing that can answer is Coffer's maintained state.
  stubState.allDown = true;
  clearBalanceCache();
  const callsBefore = stubState.calls.length;
  const second = await call(ctx, 'GET', `wallets/${w.id}/balance`, { bearer: key });
  assert.equal(second.status, 200, JSON.stringify(second.value));
  const sv = second.value as { lamports: number; coverage: { source: string; age_seconds: number }; synced_at: number; slot: number };
  assert.equal(sv.lamports, 0, 'the state\u2019s number, not a fabricated one');
  assert.equal(sv.coverage.source, 'sync');
  assert.equal(sv.slot, SLOT);
  assert.equal(sv.synced_at, fv.synced_at, 'the answer rests on the recorded sync');
  assert.equal(stubState.calls.length, callsBefore, 'no RPC ran on the request path');
  // The wallet record itself carries the state.
  const view = await call(ctx, 'GET', `wallets/${w.id}`, { bearer: key });
  const cs = (view.value as { chain_state?: { classification: string; synced_at: number; slot: number } }).chain_state;
  assert.ok(cs, 'chain_state rides the wallet record');
  assert.equal(cs.slot, SLOT);
  // The sweep's probed pass certifies the classification the
  // door's read deliberately left open.
  stubState.allDown = false;
  clearBalanceCache();
  const sweptSync = await sweepWalletStateRoundRobin(ctx, Date.now());
  assert.equal(sweptSync, 1);
  const view2 = await call(ctx, 'GET', `wallets/${w.id}`, { bearer: key });
  const cs2 = (view2.value as { chain_state?: { classification: string } }).chain_state;
  assert.equal(cs2?.classification, 'new_empty');
});

test('force refresh: ?refresh=1 reads live, updates state, and its exhaustion answers kept state labeled (Monday-demo pass: kept-state fallback before any 503 — the honest 503 remains for never-synced wallets, pinned by the next test and the demo-fixes suite)', async () => {
  const { ctx } = makeCtx();
  const key = await mintAccount(ctx);
  const w = await createBurner(ctx, key);
  const first = await call(ctx, 'GET', `wallets/${w.id}/balance`, { bearer: key });
  assert.equal(first.status, 200);
  stubState.balances.set(w.address, 500_000);
  const refreshed = await call(ctx, 'GET', `wallets/${w.id}/balance?refresh=1`, { bearer: key });
  assert.equal(refreshed.status, 200, JSON.stringify(refreshed.value));
  const rv = refreshed.value as { lamports: number; coverage: { source: string } };
  assert.equal(rv.lamports, 500_000);
  assert.equal(rv.coverage.source, 'live');
  const view = await call(ctx, 'GET', `wallets/${w.id}`, { bearer: key });
  assert.equal((view.value as { chain_state: { lamports: number } }).chain_state.lamports, 500_000, 'the refresh updated the maintained state');
  // Exhaustion on the force path (Monday-demo pass, 2026-12-19):
  // kept state exists, so the door answers it — labeled
  // refresh_failed, the kept number (500_000, not a fabricated
  // one), the failed attempts riding the answer. Before this
  // pass this leg asserted a 503; the demo note's order (kept-
  // state fallback BEFORE any 503) supersedes that contract.
  // The 503 itself survives for wallets with nothing kept —
  // pinned by 'never-synced + endpoints down' below and by the
  // demo-fixes suite's structured-503 test.
  stubState.allDown = true;
  clearBalanceCache();
  const failed = await call(ctx, 'GET', `wallets/${w.id}/balance?refresh=1`, { bearer: key });
  assert.equal(failed.status, 200, JSON.stringify(failed.value));
  const fv = failed.value as { lamports: number; refresh_failed?: boolean; read_attempts?: RpcAttempt[] };
  assert.equal(fv.lamports, 500_000, 'the kept number, not a fabricated one');
  assert.equal(fv.refresh_failed, true);
  assert.ok(Array.isArray(fv.read_attempts) && fv.read_attempts.length > 0, 'the failed attempts ride the answer');
  assert.ok(fv.read_attempts.every((d) => d.outcome !== 'ok'));
});

test('never-synced + endpoints down: the 503 leaves its reason on the wallet\u2019s state record', async () => {
  const { ctx } = makeCtx();
  const key = await mintAccount(ctx);
  stubState.allDown = true;
  const w = await createBurner(ctx, key);
  const res = await call(ctx, 'GET', `wallets/${w.id}/balance`, { bearer: key });
  assert.equal(res.status, 503, JSON.stringify(res.value));
  assert.ok((res.value as { read_attempts?: RpcAttempt[] }).read_attempts?.length, 'the answer itself carries the attempts');
  const view = await call(ctx, 'GET', `wallets/${w.id}`, { bearer: key });
  const cs = (view.value as { chain_state?: { synced_at: number | null; last_error: string; last_attempts: RpcAttempt[] } }).chain_state;
  assert.ok(cs, 'the failed sync still wrote a state record');
  assert.equal(cs.synced_at, null, 'no sync is claimed');
  assert.equal(cs.last_error, 'rpc unavailable');
  assert.ok(cs.last_attempts.length > 0, 'per-attempt outcomes are on the record');
});

// ---------- the sweep ----------

test('state sweep: least-recently-synced wallets refresh; failures record and never erase good state', async () => {
  const { ctx } = makeCtx();
  const key = await mintAccount(ctx);
  const burner = await createBurner(ctx, key);
  const op = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'operational', label: 'sweep target' } });
  assert.equal(op.status, 201, JSON.stringify(op.value));
  const opId = (op.value as { id: string }).id;
  const opAddr = (op.value as { address: string }).address;
  stubState.balances.set(opAddr, 700);
  const synced = await sweepWalletStateRoundRobin(ctx, Date.now());
  assert.equal(synced, 2, 'both wallets synced in one leg');
  const view = await call(ctx, 'GET', `wallets/${opId}`, { bearer: key });
  assert.equal((view.value as { chain_state: { lamports: number } }).chain_state.lamports, 700);
  const burnerView = await call(ctx, 'GET', `wallets/${burner.id}`, { bearer: key });
  assert.equal((burnerView.value as { chain_state: { classification: string } }).chain_state.classification, 'new_empty');
  // Endpoints die: the sweep reports zero, and the good state
  // survives — the failure is recorded beside it, not over it.
  stubState.allDown = true;
  const again = await sweepWalletStateRoundRobin(ctx, Date.now());
  assert.equal(again, 0);
  const after = await call(ctx, 'GET', `wallets/${opId}`, { bearer: key });
  const cs = (after.value as { chain_state: { lamports: number; last_error: string } }).chain_state;
  assert.equal(cs.lamports, 700, 'the last good state stands');
  assert.equal(cs.last_error, 'rpc unavailable');
});

// ---------- the burner settle (the field agent\u2019s flow) ----------

test('burner settle: the reported flow, fixed — create, read, expiry, tombstone verified from the record', async () => {
  const { ctx, db } = makeCtx();
  const key = await mintAccount(ctx);
  const w = await createBurner(ctx, key);
  const active = await call(ctx, 'GET', `wallets/${w.id}`, { bearer: key });
  assert.equal((active.value as { status: string }).status, 'active');
  const bal = await call(ctx, 'GET', `wallets/${w.id}/balance`, { bearer: key });
  assert.equal(bal.status, 200, 'the balance check answers (the 2026-12-09 503, gone)');
  db.prepare(`UPDATE wallets SET expiresAt = ? WHERE id = ?`).run(Date.now() - 1000, w.id);
  const swept = await sweepExpiredBurners(ctx, Date.now());
  assert.equal(swept, 1);
  const rows = db.prepare(`SELECT secretPacket, deletedAt FROM wallets WHERE id = ?`).all(w.id) as Array<{ secretPacket: string; deletedAt: number | null }>;
  assert.equal(rows[0].secretPacket, '', 'the sealed secret was destroyed');
  assert.ok(rows[0].deletedAt !== null);
  const view = await call(ctx, 'GET', `wallets/${w.id}`, { bearer: key });
  assert.equal((view.value as { status: string }).status, 'expired', 'cleanup is verified from the wallet\u2019s own record');
});

test('burner settle: reads down and NO state — held unverified, then settles when reads recover', async () => {
  const { ctx, db } = makeCtx();
  const key = await mintAccount(ctx);
  stubState.allDown = true;
  const w = await createBurner(ctx, key);
  db.prepare(`UPDATE wallets SET expiresAt = ? WHERE id = ?`).run(Date.now() - 1000, w.id);
  const swept1 = await sweepExpiredBurners(ctx, Date.now());
  assert.equal(swept1, 0, 'a key is never destroyed on an unverified zero');
  const held = await call(ctx, 'GET', `wallets/${w.id}`, { bearer: key });
  const hv = held.value as { status: string; expiry_held?: string };
  assert.equal(hv.status, 'expiry_held');
  assert.match(hv.expiry_held ?? '', /could not be verified/);
  stubState.allDown = false;
  const swept2 = await sweepExpiredBurners(ctx, Date.now() + 601_000);
  assert.equal(swept2, 1, 'the settle lands on the next working pass');
  const view = await call(ctx, 'GET', `wallets/${w.id}`, { bearer: key });
  assert.equal((view.value as { status: string }).status, 'expired');
});

test('burner settle: endpoints down but FRESH maintained state reads empty — the settle lands on state', async () => {
  const { ctx, db } = makeCtx();
  const key = await mintAccount(ctx);
  const w = await createBurner(ctx, key);
  const bal = await call(ctx, 'GET', `wallets/${w.id}/balance`, { bearer: key });
  assert.equal(bal.status, 200, 'the inline first sync seeds the state');
  db.prepare(`UPDATE wallets SET expiresAt = ? WHERE id = ?`).run(Date.now() - 1000, w.id);
  stubState.allDown = true;
  const swept = await sweepExpiredBurners(ctx, Date.now());
  assert.equal(swept, 1, 'fresh state settles the burner inside the bounded window');
  const view = await call(ctx, 'GET', `wallets/${w.id}`, { bearer: key });
  assert.equal((view.value as { status: string }).status, 'expired');
});

test('burner settle: STALE state never settles a burner — the window is bounded', async () => {
  const { ctx, db } = makeCtx();
  const key = await mintAccount(ctx);
  const w = await createBurner(ctx, key);
  const bal = await call(ctx, 'GET', `wallets/${w.id}/balance`, { bearer: key });
  assert.equal(bal.status, 200);
  db.prepare(`UPDATE wallets SET expiresAt = ? WHERE id = ?`).run(Date.now() - 1000, w.id);
  stubState.allDown = true;
  const swept = await sweepExpiredBurners(ctx, Date.now() + 601_000);
  assert.equal(swept, 0, 'state older than the settle window cannot destroy a key');
  const view = await call(ctx, 'GET', `wallets/${w.id}`, { bearer: key });
  assert.equal((view.value as { status: string }).status, 'expiry_held');
});
