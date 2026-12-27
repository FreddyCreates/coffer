// Monday-demo fixes battery (2026-12-19): the demo note's items,
// pinned one by one —
//   (f) the error model: EVERY error body carries code + hint
//       (plain err() doors included), and the chain-read 503 is
//       structured {code: UPSTREAM_UNAVAILABLE, hint, retryable,
//       read_attempts} with a retry-after header;
//   (a) regression pins: GET /v1/pricing answers 200 unauthenticated
//       and unauthenticated /v1/wallets answers a guided 401 — the
//       in-tree verdict on the note's intermittent 1101s (no throw
//       site exists on either path in this build; production runs
//       the older Dec-9 build);
//   (d) the mint listing is the WALLET'S network: a devnet wallet's
//       deposit addresses name the devnet set only, a mainnet
//       wallet's the mainnet index (51 Jupiter mints + the house mint);
//   the dedicated devnet RPC seam: devnetEndpointsFor heads the
//       rotation with the staged endpoint, and a live read calls
//       it first;
//   the balance door's kept-state fallback: a forced refresh over
//       a dead rotation answers kept state, labeled — never a 503
//       when Coffer already knows the balance; a never-synced
//       wallet still gets the honest structured 503;
//   transfer/build: an exhausted rotation's 503 carries
//       read_attempts (the build path records diagnostics like the
//       read path), and the healthy path still quotes + builds;
//   (b) the generated documents: the MCP card's tool list IS the
//       tools/list answer, and the OpenAPI route table's static
//       segments all appear in the dispatch sources (the drift
//       pin), so neither document can drift from the engine.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  handleApi,
  initSchema,
  resetRpcPool,
  resetRpcStats,
  clearBalanceCache,
  devnetEndpointsFor,
  mcpServerCard,
  DEVNET_ENDPOINTS,
  TRACKED_MINTS,
  DEVNET_MINTS,
  HOUSE_MINTS,
  type HandlerContext,
  type ApiRequest,
} from '../src/handler.js';
import { openApiDocument, searchDescriptor, REST_ROUTES } from '../src/openapi.js';

const MASTER = 'demo-fixes-test-master';
const OPERATOR = 'demo-fixes-test-operator';
const SLOT = 555_001;
const BLOCKHASH = '11111111111111111111111111111111';
const DEST = '6Wjb53hymTb13o9egqoHajV2vtRaYDnaojtKUtzEMAK9';
const DEVNET_USDC = '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU';
const MAINNET_USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const NATIVE_MINT = 'So11111111111111111111111111111111111111112';

// ---- a host-routed Solana RPC stub with an all-down knob ----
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
  if (method === 'getBalance') return { context: { slot: SLOT }, value: stubState.balances.get(String(params[0])) ?? 0 };
  if (method === 'getTokenAccountsByOwner') return { context: { slot: SLOT }, value: [] };
  if (method === 'getMultipleAccounts') return { context: { slot: SLOT }, value: (params[0] as unknown[]).map(() => null) };
  if (method === 'getLatestBlockhash') return { context: { slot: SLOT }, value: { blockhash: BLOCKHASH, lastValidBlockHeight: 9999 } };
  if (method === 'getSignaturesForAddress') return [];
  return null;
}

const stubFetch = (async (input: unknown, init?: { body?: unknown }) => {
  const url = new URL(String(input));
  stubState.calls.push(url.hostname);
  if (stubState.allDown) return new Response('rate limited', { status: 429 });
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

function makeCtx(extra?: Partial<HandlerContext>): { ctx: HandlerContext; db: DatabaseSync } {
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
    ...extra,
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
    method,
    segments,
    body: opts.body ?? null,
    bearer: opts.bearer === undefined ? null : opts.bearer,
    ip: `10.9.0.${(ipCounter++ % 200) + 1}`,
    query,
  };
  return handleApi(ctx, req);
}

async function signup(ctx: HandlerContext): Promise<string> {
  const res = await call(ctx, 'POST', 'signup', { body: { name: 'Demo Fixes' } });
  assert.equal(res.status, 201, JSON.stringify(res.value));
  return (res.value as { api_key: string }).api_key;
}

type ErrBody = { error: string; code?: string; hint?: string; retryable?: boolean; read_attempts?: unknown[] };

test('error model: plain err() refusals now carry code + hint by status class', async () => {
  const { ctx } = makeCtx();
  const key = await signup(ctx);
  const created = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'operational' } });
  assert.equal(created.status, 201, JSON.stringify(created.value));
  const id = (created.value as { id: string }).id;

  // DELETE without the confirm body — a plain err(400) door.
  const del = await call(ctx, 'DELETE', `wallets/${id}`, { bearer: key, body: {} });
  assert.equal(del.status, 400, JSON.stringify(del.value));
  const delBody = del.value as ErrBody;
  assert.equal(delBody.code, 'BAD_REQUEST');
  assert.ok(delBody.hint && delBody.hint.length > 0, 'hint present');

  // A wallet that does not exist — a plain err(404) door.
  const missing = await call(ctx, 'GET', 'wallets/wal_doesnotexist', { bearer: key });
  assert.equal(missing.status, 404, JSON.stringify(missing.value));
  const missBody = missing.value as ErrBody;
  assert.equal(missBody.code, 'NOT_FOUND');
  assert.ok(missBody.hint && missBody.hint.length > 0, 'hint present');
});

test('item (a) pins: pricing answers 200 unauthenticated; wallets answers a guided 401', async () => {
  const { ctx } = makeCtx();
  const pricing = await call(ctx, 'GET', 'pricing');
  assert.equal(pricing.status, 200, JSON.stringify(pricing.value));
  assert.ok(JSON.stringify(pricing.value).includes('free'), 'pricing body carries the free tier');

  const wallets = await call(ctx, 'GET', 'wallets');
  assert.equal(wallets.status, 401, JSON.stringify(wallets.value));
  const body = wallets.value as ErrBody;
  assert.ok(body.code && body.hint, 'the 401 carries code + hint');
});

test('item (d): a devnet wallet lists devnet mints only; a mainnet wallet the full index', async () => {
  const { ctx } = makeCtx();
  const key = await signup(ctx);

  const dev = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'operational', network: 'devnet' } });
  assert.equal(dev.status, 201, JSON.stringify(dev.value));
  const devView = await call(ctx, 'GET', `wallets/${(dev.value as { id: string }).id}`, { bearer: key });
  assert.equal(devView.status, 200, JSON.stringify(devView.value));
  const devAddrs = (devView.value as { deposit_addresses: { token_accounts: Array<{ mint: string; symbol: string }> } }).deposit_addresses;
  const devMints = devAddrs.token_accounts.map((t) => t.mint).sort();
  assert.deepEqual(devMints, DEVNET_MINTS.map((m) => m.mint).sort());
  assert.ok(devMints.includes(DEVNET_USDC) && devMints.includes(NATIVE_MINT));
  assert.ok(!devMints.includes(MAINNET_USDC), 'no mainnet mint on a devnet wallet');

  const main = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'operational' } });
  assert.equal(main.status, 201, JSON.stringify(main.value));
  const mainView = await call(ctx, 'GET', `wallets/${(main.value as { id: string }).id}`, { bearer: key });
  const mainAddrs = (mainView.value as { deposit_addresses: { token_accounts: Array<{ mint: string }> } }).deposit_addresses;
  assert.equal(mainAddrs.token_accounts.length, TRACKED_MINTS.length + HOUSE_MINTS.length);
  assert.ok(mainAddrs.token_accounts.some((t) => t.mint === MAINNET_USDC));
  assert.ok(!mainAddrs.token_accounts.some((t) => t.mint === DEVNET_USDC), 'no devnet mint on a mainnet wallet');
});

test('dedicated devnet RPC: the staged endpoint heads the rotation and is called first', async () => {
  const dedicated = 'https://dedicated.example/rpc?api-key=TESTONLY';
  const { ctx } = makeCtx({ rpcDevnetDedicatedUrl: dedicated });
  assert.equal(devnetEndpointsFor(ctx)[0], dedicated);
  const plain = makeCtx();
  assert.deepEqual(devnetEndpointsFor(plain.ctx), DEVNET_ENDPOINTS);

  const key = await signup(ctx);
  const w = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'operational', network: 'devnet' } });
  assert.equal(w.status, 201, JSON.stringify(w.value));
  const id = (w.value as { id: string }).id;
  stubState.calls.length = 0;
  const bal = await call(ctx, 'GET', `wallets/${id}/balance?refresh=1`, { bearer: key });
  assert.equal(bal.status, 200, JSON.stringify(bal.value));
  assert.ok(stubState.calls.length > 0, 'the read ran');
  assert.equal(stubState.calls[0], 'dedicated.example', 'the dedicated endpoint is called first');
});

test('balance door: a forced refresh over a dead rotation answers kept state, labeled', async () => {
  const { ctx } = makeCtx();
  const key = await signup(ctx);
  const w = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'operational', network: 'devnet' } });
  assert.equal(w.status, 201, JSON.stringify(w.value));
  const { id, address } = w.value as { id: string; address: string };
  stubState.balances.set(address, 777_000_000);
  const first = await call(ctx, 'GET', `wallets/${id}/balance`, { bearer: key });
  assert.equal(first.status, 200, JSON.stringify(first.value));
  assert.equal((first.value as { lamports: number }).lamports, 777_000_000);

  // The rotation dies; a forced refresh must still answer — from
  // kept state, with the failure on its face.
  stubState.allDown = true;
  clearBalanceCache();
  const second = await call(ctx, 'GET', `wallets/${id}/balance?refresh=1`, { bearer: key });
  assert.equal(second.status, 200, JSON.stringify(second.value));
  const v = second.value as { lamports: number; refresh_failed?: boolean; read_attempts?: unknown[] };
  assert.equal(v.lamports, 777_000_000);
  assert.equal(v.refresh_failed, true);
  assert.ok(Array.isArray(v.read_attempts) && v.read_attempts.length > 0, 'the failed attempts ride the answer');
});

test('balance door: a never-synced wallet over a dead rotation gets the structured 503', async () => {
  const { ctx } = makeCtx();
  stubState.allDown = true;
  const key = await signup(ctx);
  const w = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'operational', network: 'devnet' } });
  assert.equal(w.status, 201, JSON.stringify(w.value));
  const id = (w.value as { id: string }).id;
  const bal = await call(ctx, 'GET', `wallets/${id}/balance`, { bearer: key });
  assert.equal(bal.status, 503, JSON.stringify(bal.value));
  const body = bal.value as ErrBody;
  assert.equal(body.code, 'UPSTREAM_UNAVAILABLE');
  assert.ok(body.hint && body.hint.length > 0, 'hint present');
  assert.equal(body.retryable, true);
  assert.ok(Array.isArray(body.read_attempts) && body.read_attempts.length > 0, 'read_attempts present');
  assert.equal(bal.headers?.['retry-after'], '20');
});

test('transfer/build: healthy rotation quotes + builds; a dead one 503s with read_attempts', async () => {
  const { ctx } = makeCtx();
  const key = await signup(ctx);
  const w = await call(ctx, 'POST', 'wallets', {
    bearer: key,
    body: { type: 'trading', network: 'devnet', acknowledge_unprotected: true, policy: { spend_cap_raw: '25000000' } },
  });
  assert.equal(w.status, 201, JSON.stringify(w.value));
  const { id, address } = w.value as { id: string; address: string };
  stubState.balances.set(address, 100_000_000);

  const quote = await call(ctx, 'POST', `wallets/${id}/transfer/quote`, { bearer: key, body: { to: DEST, amount: '100000' } });
  assert.equal(quote.status, 200, JSON.stringify(quote.value));
  const build = await call(ctx, 'POST', `wallets/${id}/transfer/build`, { bearer: key, body: { to: DEST, amount: '100000' } });
  assert.equal(build.status, 200, JSON.stringify(build.value));
  assert.ok((build.value as { unsigned_transaction?: string }).unsigned_transaction, 'the build carries the unsigned transaction');

  stubState.allDown = true;
  const dead = await call(ctx, 'POST', `wallets/${id}/transfer/build`, { bearer: key, body: { to: DEST, amount: '100000' } });
  assert.equal(dead.status, 503, JSON.stringify(dead.value));
  const body = dead.value as ErrBody;
  assert.equal(body.code, 'UPSTREAM_UNAVAILABLE');
  assert.ok(body.hint && body.hint.length > 0, 'hint present');
  assert.ok(Array.isArray(body.read_attempts) && body.read_attempts.length > 0, 'the build path records read_attempts');
});

test('item (b): the MCP card IS the tools/list answer; the OpenAPI table cannot drift', async () => {
  const { ctx } = makeCtx();
  const key = await signup(ctx);
  const list = await call(ctx, 'POST', 'mcp', {
    bearer: key,
    body: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
  });
  assert.equal(list.status, 200, JSON.stringify(list.value));
  const served = ((list.value as { result: { tools: Array<{ name: string }> } }).result.tools).map((t) => t.name);
  const card = mcpServerCard();
  const cardTools = (card.tools as Array<{ name: string }>).map((t) => t.name);
  assert.deepEqual(cardTools, served);
  assert.equal(card.tool_count, served.length);

  const doc = openApiDocument() as { openapi: string; paths: Record<string, unknown> };
  assert.equal(doc.openapi, '3.1.0');
  assert.ok(Object.keys(doc.paths).length >= 120, `paths: ${Object.keys(doc.paths).length}`);

  // The drift pin: every static segment of every documented route
  // appears as a literal in the dispatch sources (handler.ts
  // serves /v1; index.ts serves the well-known + edge paths).
  const HERE = dirname(fileURLToPath(import.meta.url));
  const SRC = [join(HERE, '..', '..', 'src'), join(HERE, '..', 'src')]
    .find((p) => readFileSync(join(p, 'index.ts'), 'utf8').length > 0) as string;
  const sources = readFileSync(join(SRC, 'handler.ts'), 'utf8') + readFileSync(join(SRC, 'index.ts'), 'utf8');
  for (const r of REST_ROUTES) {
    for (const seg of r.path.split('/')) {
      if (!seg || seg.startsWith('{') || seg === 'v1') continue;
      if (seg.length < 3 && !seg.includes('.')) continue;
      assert.ok(sources.includes(seg), `route ${r.method} ${r.path}: segment "${seg}" not found in the dispatch sources`);
    }
    assert.ok(doc.paths[r.path], `document carries ${r.path}`);
  }

  const search = searchDescriptor() as { search: { surfaces: Array<{ door: string }> } };
  assert.ok(search.search.surfaces.length >= 4, 'the search descriptor names the real surfaces');
  for (const s of search.search.surfaces) assert.ok(s.door.startsWith('GET '), s.door);
});
