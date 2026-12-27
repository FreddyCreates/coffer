// Read layer v2 battery (2026-11-19 production/scale pass):
// JSON-RPC batching shape + fallback, endpoint-pool demotion and
// per-method policy memory, the labeled balance cache, and the
// per-read deadline. Runs the exact handler the Worker ships
// against node:sqlite, with RPC stubs that speak (or refuse) the
// batch envelope the way the measured providers do.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import {
  handleApi,
  initSchema,
  fetchBalances,
  TRACKED_MINTS,
  HOUSE_MINTS,
  rpcStats,
  resetRpcStats,
  resetRpcPool,
  rpcPoolSnapshot,
  clearBalanceCache,
  RPC_URL_MAINNET_BETA,
  type HandlerContext,
  type SqlExec,
  type ApiRequest,
} from '../src/handler.js';
import { TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID } from '../src/crypto.js';

const MASTER = 'test-master-secret-not-production';
const OPERATOR = 'test-operator-key-not-production';

function makeCtx(fetchFn?: typeof fetch): { ctx: HandlerContext; db: DatabaseSync } {
  const db = new DatabaseSync(':memory:');
  const sql: SqlExec = {
    exec(statement: string, ...params: unknown[]) {
      const stmt = db.prepare(statement);
      const rows = stmt.all(...(params as never[])) as Record<string, unknown>[];
      return { toArray: () => rows };
    },
  };
  initSchema(sql);
  return {
    ctx: {
      sql,
      masterSecret: MASTER,
      operatorKey: OPERATOR,
      fetchFn: fetchFn ?? (fetch as typeof fetch),
      dekCache: new Map(),
      purseSecret: '',
      relayUrl: 'https://relay.test',
    },
    db,
  };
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
    ip: `10.0.0.${(ipCounter++ % 200) + 1}`,
    query,
  };
  return handleApi(ctx, req);
}

async function mintAccount(ctx: HandlerContext, name = 'Acme'): Promise<string> {
  const res = await call(ctx, 'POST', 'keys', { bearer: OPERATOR, body: { account: name } });
  assert.equal(res.status, 201, JSON.stringify(res.value));
  return (res.value as { api_key: string }).api_key;
}

function resetLayer(): void {
  resetRpcPool();
  resetRpcStats();
  clearBalanceCache();
}

const USDC = TRACKED_MINTS.find((m) => m.symbol === 'USDC')!;
const scanEntry = (pubkey: string, mint: string, amount: string) => ({
  pubkey,
  account: { data: { parsed: { info: { mint, tokenAmount: { amount, decimals: 6, uiAmount: 5 } } } } },
});

/** A batch-speaking stub: answers an array body per call, a single
 *  body per call, and counts every HTTP request per host. */
function batchStub(counts: Map<string, number>, opts: { mainnetBeta429?: boolean } = {}) {
  return (async (input: unknown, init?: { body?: string }) => {
    const url = String(input);
    const host = url.includes('mainnet-beta') ? 'mainnet-beta' : url.includes('publicnode') ? 'publicnode' : url.includes('ankr') ? 'ankr' : 'drpc';
    counts.set(host, (counts.get(host) ?? 0) + 1);
    if (host === 'ankr') return new Response('key required', { status: 403 });
    if (host === 'drpc') return new Response('not on plan', { status: 400 });
    if (opts.mainnetBeta429 && host === 'mainnet-beta') return new Response('rate limited', { status: 429 });
    const answer = (method: string, params: unknown[]) => {
      if (method === 'getBalance') return { value: 4242 };
      if (method === 'getTokenAccountsByOwner') {
        const programId = (params[1] as { programId: string }).programId;
        return { value: programId === TOKEN_PROGRAM_ID ? [scanEntry('LegacyAcct1111111111111111111111111111111', USDC.mint, '5000000')] : [] };
      }
      if (method === 'getMultipleAccounts') return { value: (params[0] as string[]).map(() => null) };
      throw new Error(`unexpected method ${method}`);
    };
    const parsed = JSON.parse(String(init?.body ?? '{}')) as { id: number; method: string; params: unknown[] } | { id: number; method: string; params: unknown[] }[];
    if (Array.isArray(parsed)) {
      // Deliberately out of order: the client must match by id.
      const out = parsed.map((c) => ({ jsonrpc: '2.0', id: c.id, result: answer(c.method, c.params) })).reverse();
      return new Response(JSON.stringify(out), { status: 200 });
    }
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: parsed.id ?? 1, result: answer(parsed.method, parsed.params) }), { status: 200 });
  }) as unknown as typeof fetch;
}

test('readlayer: a healthy balance read is ONE batched HTTP request, matched by id', async () => {
  resetLayer();
  const counts = new Map<string, number>();
  const { ctx } = makeCtx(batchStub(counts));
  const key = await mintAccount(ctx);
  const res = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'token' } });
  const { id } = res.value as { id: string };
  const bal = await call(ctx, 'GET', `wallets/${id}/balance`, { bearer: key });
  assert.equal(bal.status, 200, JSON.stringify(bal.value));
  const v = bal.value as {
    lamports: number;
    tokens: { mint: string; symbol?: string }[];
    coverage: { mode: string; mints: number; source: string; age_seconds: number };
  };
  assert.equal(v.lamports, 4242);
  assert.equal(v.tokens.length, 1);
  assert.equal(v.tokens[0].symbol, 'USDC');
  assert.equal(v.coverage.mode, 'full-scan');
  assert.equal(v.coverage.source, 'live');
  assert.equal(v.coverage.age_seconds, 0);
  const totalRequests = [...counts.values()].reduce((a, b) => a + b, 0);
  assert.equal(totalRequests, 1, `expected exactly 1 upstream HTTP request, saw ${totalRequests} (${JSON.stringify([...counts])})`);
  assert.equal(rpcStats.batchRequests, 1);
  assert.equal(rpcStats.httpRequests, 1);
  assert.equal(rpcStats.logicalCalls, 3);
});

test('readlayer: a provider that will not speak batch degrades to the sequential path', async () => {
  resetLayer();
  let singles = 0;
  const stub = (async (input: unknown, init?: { body?: string }) => {
    const parsed = JSON.parse(String(init?.body ?? '{}')) as { method: string; params: unknown[] } | unknown[];
    if (Array.isArray(parsed)) {
      // The classic non-batch answer: one error object, no array.
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'batch not supported' } }), { status: 200 });
    }
    singles++;
    if (parsed.method === 'getBalance') {
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { value: 99 } }), { status: 200 });
    }
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { value: [] } }), { status: 200 });
  }) as unknown as typeof fetch;
  const { ctx } = makeCtx(stub);
  const key = await mintAccount(ctx);
  const res = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'token' } });
  const { id } = res.value as { id: string };
  const bal = await call(ctx, 'GET', `wallets/${id}/balance`, { bearer: key });
  assert.equal(bal.status, 200, JSON.stringify(bal.value));
  assert.equal((bal.value as { lamports: number }).lamports, 99);
  assert.equal((bal.value as { coverage: { mode: string } }).coverage.mode, 'full-scan');
  assert.ok(singles >= 3, `sequential path made its calls (${singles})`);
});

test('readlayer: a scan refused INSIDE the batch degrades that leg to the registry only', async () => {
  resetLayer();
  let httpRequests = 0;
  const stub = (async (input: unknown, init?: { body?: string }) => {
    httpRequests++;
    const parsed = JSON.parse(String(init?.body ?? '{}')) as { method: string; params: unknown[] } | { id: number; method: string }[];
    if (Array.isArray(parsed)) {
      return new Response(JSON.stringify(parsed.map((c) => c.method === 'getBalance'
        ? { jsonrpc: '2.0', id: c.id, result: { value: 7000 } }
        : { jsonrpc: '2.0', id: c.id, error: { code: -32602, message: 'Request blocked' } })), { status: 200 });
    }
    if (parsed.method === 'getMultipleAccounts') {
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { value: (parsed.params[0] as string[]).map(() => null) } }), { status: 200 });
    }
    throw new Error(`unexpected single method ${parsed.method}`);
  }) as unknown as typeof fetch;
  const { ctx } = makeCtx(stub);
  const key = await mintAccount(ctx);
  const res = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'token' } });
  const { id } = res.value as { id: string };
  const bal = await call(ctx, 'GET', `wallets/${id}/balance`, { bearer: key });
  assert.equal(bal.status, 200, JSON.stringify(bal.value));
  const v = bal.value as { lamports: number; coverage: { mode: string; mints: number } };
  assert.equal(v.lamports, 7000, 'the batched balance stands');
  assert.equal(v.coverage.mode, 'registry');
  assert.equal(v.coverage.mints, TRACKED_MINTS.length + HOUSE_MINTS.length);
  assert.equal(httpRequests, 2, `batch + one registry call, saw ${httpRequests}`);
});

test('readlayer: the pool demotes a 429-ing endpoint and stops spending requests on it', async () => {
  resetLayer();
  const counts = new Map<string, number>();
  const { ctx } = makeCtx(batchStub(counts, { mainnetBeta429: true }));
  const key = await mintAccount(ctx);
  const mk = async () => {
    const r = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'token' } });
    return (r.value as { id: string }).id;
  };
  const a = await mk();
  const b = await mk();
  const balA = await call(ctx, 'GET', `wallets/${a}/balance`, { bearer: key });
  assert.equal(balA.status, 200, JSON.stringify(balA.value));
  assert.equal(counts.get('mainnet-beta'), 1, 'first read probes mainnet-beta once and is refused');
  const balB = await call(ctx, 'GET', `wallets/${b}/balance`, { bearer: key });
  assert.equal(balB.status, 200, JSON.stringify(balB.value));
  assert.equal(counts.get('mainnet-beta'), 1, 'second read spends nothing on the demoted endpoint');
  const snap = rpcPoolSnapshot();
  assert.ok((snap[RPC_URL_MAINNET_BETA]?.failures ?? 0) >= 1, 'pool recorded the refusal');
  assert.ok((snap[RPC_URL_MAINNET_BETA]?.cooldown_until ?? 0) > Date.now(), 'pool holds the endpoint in cooldown');
});

test('readlayer: the pool remembers a per-method policy block across reads', async () => {
  resetLayer();
  const scanSingles = new Map<string, number>();
  const stub = (async (input: unknown, init?: { body?: string }) => {
    const url = String(input);
    const host = url.includes('mainnet-beta') ? 'mainnet-beta' : url.includes('publicnode') ? 'publicnode' : url.includes('ankr') ? 'ankr' : 'drpc';
    if (host === 'ankr') return new Response('key required', { status: 403 });
    if (host === 'drpc') return new Response('not on plan', { status: 400 });
    const parsed = JSON.parse(String(init?.body ?? '{}')) as { method: string; params: unknown[] } | unknown[];
    if (Array.isArray(parsed)) {
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'batch not supported' } }), { status: 200 });
    }
    if (parsed.method === 'getTokenAccountsByOwner') {
      scanSingles.set(host, (scanSingles.get(host) ?? 0) + 1);
      // Both serving hosts refuse the scan METHOD by policy (the
      // PublicNode shape) while serving everything else.
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32602, message: 'Request blocked' } }), { status: 200 });
    }
    if (parsed.method === 'getBalance') {
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { value: 777 } }), { status: 200 });
    }
    if (parsed.method === 'getMultipleAccounts') {
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { value: (parsed.params[0] as string[]).map(() => null) } }), { status: 200 });
    }
    throw new Error(`unexpected method ${parsed.method}`);
  }) as unknown as typeof fetch;
  const { ctx } = makeCtx(stub);
  const key = await mintAccount(ctx);
  const mk = async () => {
    const r = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'token' } });
    return (r.value as { id: string }).id;
  };
  const a = await mk();
  const b = await mk();
  const balA = await call(ctx, 'GET', `wallets/${a}/balance`, { bearer: key });
  assert.equal(balA.status, 200, JSON.stringify(balA.value));
  assert.equal((balA.value as { coverage: { mode: string } }).coverage.mode, 'registry');
  const scansAfterFirst = new Map(scanSingles);
  assert.ok((scansAfterFirst.get('publicnode') ?? 0) >= 1, 'first read probed the scan on publicnode');
  const balB = await call(ctx, 'GET', `wallets/${b}/balance`, { bearer: key });
  assert.equal(balB.status, 200, JSON.stringify(balB.value));
  assert.equal((balB.value as { lamports: number }).lamports, 777, 'the blocked-scan hosts still serve the balance');
  assert.equal(scanSingles.get('publicnode') ?? 0, scansAfterFirst.get('publicnode') ?? 0, 'second read does not re-ask publicnode for the blocked method');
  assert.equal(scanSingles.get('mainnet-beta') ?? 0, scansAfterFirst.get('mainnet-beta') ?? 0, 'second read does not re-ask mainnet-beta for the blocked method');
});

test('readlayer: a repeat read inside the TTL is served labeled as cache; the upstream is not re-asked', async () => {
  resetLayer();
  const counts = new Map<string, number>();
  const { ctx } = makeCtx(batchStub(counts));
  const key = await mintAccount(ctx);
  const res = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'token' } });
  const { id } = res.value as { id: string };
  const first = await call(ctx, 'GET', `wallets/${id}/balance`, { bearer: key });
  assert.equal(first.status, 200);
  assert.equal((first.value as { coverage: { source: string } }).coverage.source, 'live');
  const afterFirst = [...counts.values()].reduce((a, b) => a + b, 0);
  const second = await call(ctx, 'GET', `wallets/${id}/balance`, { bearer: key });
  assert.equal(second.status, 200);
  const cov = (second.value as { coverage: { source: string; age_seconds: number } }).coverage;
  assert.equal(cov.source, 'cache', 'a cached read is labeled as one, never dressed as live');
  assert.ok(cov.age_seconds >= 0 && cov.age_seconds <= 30, `age is reported (${cov.age_seconds}s)`);
  assert.equal((second.value as { lamports: number }).lamports, 4242);
  assert.equal([...counts.values()].reduce((a, b) => a + b, 0), afterFirst, 'no new upstream request for the cached read');
  assert.equal(rpcStats.cacheHits, 1);
  const audit = await call(ctx, 'GET', `wallets/${id}/audit`, { bearer: key });
  const reads = (audit.value as { trail: { event: string; detail: Record<string, unknown> }[] }).trail
    .filter((e) => e.event === 'wallet.balance_read');
  assert.equal(reads.length, 2, 'both reads are audited');
  assert.equal(reads[1].detail.source, 'cache', 'the audit trail names the cached read as cached');
});

test('readlayer: errors are never cached — a refused read leaves nothing behind', async () => {
  resetLayer();
  let refusing = true;
  const stub = (async (input: unknown, init?: { body?: string }) => {
    if (refusing) return new Response('gone', { status: 410 });
    const parsed = JSON.parse(String(init?.body ?? '{}')) as { method: string; params: unknown[] } | { id: number; method: string; params: unknown[] }[];
    if (Array.isArray(parsed)) {
      return new Response(JSON.stringify(parsed.map((c) => ({
        jsonrpc: '2.0', id: c.id,
        result: c.method === 'getBalance' ? { value: 31337 } : { value: [] },
      }))), { status: 200 });
    }
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: parsed.method === 'getBalance' ? { value: 31337 } : { value: [] } }), { status: 200 });
  }) as unknown as typeof fetch;
  const { ctx } = makeCtx(stub);
  const key = await mintAccount(ctx);
  const res = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'token' } });
  const { id } = res.value as { id: string };
  const refused = await call(ctx, 'GET', `wallets/${id}/balance`, { bearer: key });
  assert.equal(refused.status, 503, JSON.stringify(refused.value));
  refusing = false;
  const after = await call(ctx, 'GET', `wallets/${id}/balance`, { bearer: key });
  assert.equal(after.status, 200, JSON.stringify(after.value));
  assert.equal((after.value as { lamports: number }).lamports, 31337);
  assert.equal((after.value as { coverage: { source: string } }).coverage.source, 'live', 'the recovery read is a real live read, not a cached error');
});

test('readlayer: the per-read deadline bounds a stalling upstream', async () => {
  resetLayer();
  let requests = 0;
  const stub = (async (input: unknown, init?: { signal?: AbortSignal }) => {
    requests++;
    // A stalling provider: answers only after 3s, and honors the
    // caller's abort signal the way real fetch does.
    await new Promise((resolvePromise, reject) => {
      const t = setTimeout(resolvePromise, 3_000);
      init?.signal?.addEventListener('abort', () => { clearTimeout(t); reject(new Error('aborted')); });
    });
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { value: 1 } }), { status: 200 });
  }) as unknown as typeof fetch;
  const { ctx } = makeCtx(stub);
  const started = Date.now();
  await assert.rejects(() => fetchBalances(ctx, '4ttB9VBAfvMsKuyXiPwuzpcXyQ2xtUGoEPqWYz7Ta2NA', 'mainnet-beta', 1_200));
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 2_500, `the read gave up at the deadline (${elapsed}ms), not at the provider's pace`);
  assert.ok(requests <= 3, `requests stayed bounded (${requests})`);
});

test('readlayer: TOKEN_2022 program id is exported-shaped correctly for the batch scan legs', () => {
  // Guards the batch composition against a program-id swap: the
  // two scan legs must carry the two distinct program ids.
  assert.notEqual(TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID);
  assert.equal(TOKEN_PROGRAM_ID, 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA');
  assert.equal(TOKEN_2022_PROGRAM_ID, 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb');
});
