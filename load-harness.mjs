// Coffer load/perf harness — read-layer v2 before/after measurement.
//
// Usage: node load-harness.mjs <path-to-dist-test> <label>
//
// Runs the EXACT handler build found at <path-to-dist-test> (the same
// dist-test output the battery and proof-scan.mjs consume) behind a
// fake RPC upstream that models the endpoint reality measured in
// STATUS.md, from this egress class:
//   - solana-rpc.publicnode.com: serves getBalance +
//     getMultipleAccounts; REFUSES getTokenAccountsByOwner with a
//     JSON-RPC policy error (-32602), as measured.
//   - api.mainnet-beta.solana.com: serves every method.
//   - rpc.ankr.com: HTTP 403 (key required). solana.drpc.org: 400.
//   - Per-host request rationing: a token bucket per host (capacity
//     50, refill 20/s — a rationed window, the condition this layer
//     exists for); past the bucket the host answers HTTP 429.
//     The bucket charges ONE token per HTTP request — a JSON-RPC
//     batch is one HTTP request — which is the volume model the
//     house record supports ("volume is the trigger", STATUS.md).
//   - Latency: 40 ms per successful request, 10 ms per refusal.
//
// Workload (identical for both builds):
//   setup: 1 account, 40 wallets, 1 vault.
//   phase A (cold reads): 30 balance reads of 30 DISTINCT wallets,
//     concurrency 6 — no response cache can serve these; this phase
//     isolates the transport (batching + pool).
//   phase B (sustained mix): 160 API ops at concurrency 8 — 70%
//     balance reads over the 40 setup wallets (dashboard-style
//     re-reads; a shipped response cache legitimately serves
//     repeats inside its TTL), 20% wallet creates, 10% vault item
//     writes.
// Output: one JSON object on stdout — per-phase op counts, error
// counts, p50/p95/p99 latency, upstream HTTP request totals and
// per-host counts, upstream requests per balance read.
//
// This harness NEVER touches production: the handler runs in-process
// against node:sqlite :memory: and the fake upstream. Production
// gets only the normal proof scripts.
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';

const distPath = process.argv[2];
const label = process.argv[3] ?? 'run';
if (!distPath) { console.error('usage: node load-harness.mjs <dist-test-path> <label>'); process.exit(2); }
const { handleApi, initSchema } = await import(pathToFileURL(resolve(distPath, 'src/handler.js')).href);

const MASTER = 'harness-master';
const OPERATOR = 'harness-operator';

// ---------- fake upstream ----------
const HOST_RULES = [
  { match: 'solana-rpc.publicnode.com', blockedMethods: new Set(['getTokenAccountsByOwner']) },
  { match: 'api.mainnet-beta.solana.com', blockedMethods: new Set() },
  { match: 'rpc.ankr.com', httpStatus: 403 },
  { match: 'solana.drpc.org', httpStatus: 400 },
];
const BUCKET_CAPACITY = 50;
const BUCKET_REFILL_PER_SEC = 20;
const OK_LATENCY_MS = 40;
const REFUSAL_LATENCY_MS = 10;

const upstream = { total: 0, byHost: {}, byStatus: {} };
const buckets = new Map();
function bucketFor(host, now) {
  let b = buckets.get(host);
  if (!b) { b = { tokens: BUCKET_CAPACITY, last: now }; buckets.set(host, b); }
  b.tokens = Math.min(BUCKET_CAPACITY, b.tokens + ((now - b.last) / 1000) * BUCKET_REFILL_PER_SEC);
  b.last = now;
  return b;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function resultFor(method, params) {
  if (method === 'getBalance') return { value: 1_500_000_000 };
  if (method === 'getTokenAccountsByOwner') return { value: [] };
  if (method === 'getMultipleAccounts') return { value: (params[0] ?? []).map(() => null) };
  return null;
}

const fakeFetch = async (input, init = {}) => {
  const url = String(input);
  const host = HOST_RULES.find((r) => url.includes(r.match))?.match ?? url;
  const rule = HOST_RULES.find((r) => url.includes(r.match));
  upstream.total++;
  upstream.byHost[host] = (upstream.byHost[host] ?? 0) + 1;
  const record = (status) => { upstream.byStatus[status] = (upstream.byStatus[status] ?? 0) + 1; };
  const b = bucketFor(host, Date.now());
  if (b.tokens < 1) {
    record(429);
    await sleep(REFUSAL_LATENCY_MS);
    return new Response('rate limited', { status: 429 });
  }
  b.tokens -= 1;
  if (rule?.httpStatus) {
    record(rule.httpStatus);
    await sleep(REFUSAL_LATENCY_MS);
    return new Response('refused', { status: rule.httpStatus });
  }
  await sleep(OK_LATENCY_MS);
  record(200);
  const parsed = JSON.parse(String(init.body ?? '{}'));
  if (Array.isArray(parsed)) {
    // JSON-RPC batch: one HTTP request, per-call answers.
    const out = parsed.map((call) => rule?.blockedMethods.has(call.method)
      ? { jsonrpc: '2.0', id: call.id, error: { code: -32602, message: 'Request blocked' } }
      : { jsonrpc: '2.0', id: call.id, result: resultFor(call.method, call.params ?? []) });
    return new Response(JSON.stringify(out), { status: 200, headers: { 'content-type': 'application/json' } });
  }
  if (rule?.blockedMethods.has(parsed.method)) {
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: parsed.id ?? 1, error: { code: -32602, message: 'Request blocked' } }),
      { status: 200, headers: { 'content-type': 'application/json' } });
  }
  return new Response(JSON.stringify({ jsonrpc: '2.0', id: parsed.id ?? 1, result: resultFor(parsed.method, parsed.params ?? []) }),
    { status: 200, headers: { 'content-type': 'application/json' } });
};

// ---------- handler ctx ----------
const db = new DatabaseSync(':memory:');
const sql = {
  exec(statement, ...params) {
    const rows = db.prepare(statement).all(...params);
    return { toArray: () => rows };
  },
};
initSchema(sql);
const ctx = {
  sql, masterSecret: MASTER, operatorKey: OPERATOR,
  fetchFn: fakeFetch, dekCache: new Map(), purseSecret: '', relayUrl: 'https://relay.invalid',
};

let ipN = 0;
async function call(method, path, { bearer = null, body = null } = {}) {
  const [pathPart, queryPart] = path.split('?');
  const query = {};
  if (queryPart) for (const [k, v] of new URLSearchParams(queryPart)) query[k] = v;
  const started = performance.now();
  const res = await handleApi(ctx, {
    method,
    segments: pathPart.split('/').filter((s) => s !== ''),
    body, bearer, ip: `10.1.0.${(ipN++ % 200) + 1}`, query,
  });
  return { status: res.status, value: res.value, ms: performance.now() - started };
}

// ---------- workload ----------
async function pool(items, concurrency, fn, deadlineMs = Infinity) {
  const results = new Array(items.length);
  const started = performance.now();
  let next = 0;
  await Promise.all(Array.from({ length: concurrency }, async () => {
    while (next < items.length) {
      if (performance.now() - started > deadlineMs) return; // phase cap: unstarted ops stay undefined = aborted
      const i = next++;
      results[i] = await fn(items[i], i);
    }
  }));
  return results;
}
function pct(sorted, p) {
  if (!sorted.length) return null;
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
}
function summarize(runs) {
  const lat = runs.map((r) => r.ms).sort((a, b) => a - b);
  return {
    ops: runs.length,
    errors: runs.filter((r) => r.status >= 500).length,
    errorRate: runs.length ? +(runs.filter((r) => r.status >= 500).length / runs.length).toFixed(4) : 0,
    p50: pct(lat, 50), p95: pct(lat, 95), p99: pct(lat, 99), max: lat[lat.length - 1] ?? null,
  };
}

const out = { label, phases: {} };
const mint = await call('POST', 'keys', { bearer: OPERATOR, body: { account: 'Harness' } });
const key = mint.value.api_key;
const walletIds = [];
for (let i = 0; i < 40; i++) {
  const w = await call('POST', 'wallets', { bearer: key, body: { type: 'operational', label: `harness ${i}` } });
  walletIds.push(w.value.id);
}
const vault = await call('POST', 'vaults', { bearer: key, body: { name: 'harness vault' } });
const vaultId = vault.value.id;

// phase A — cold reads of distinct wallets
{
  const before = upstream.total;
  const started = performance.now();
  const runs = await pool(walletIds.slice(0, 30), 6, async (id) => call('GET', `wallets/${id}/balance`, { bearer: key }));
  out.phases.A_cold_reads = {
    ...summarize(runs),
    wallMs: Math.round(performance.now() - started),
    upstreamRequests: upstream.total - before,
    upstreamPerRead: +((upstream.total - before) / runs.length).toFixed(2),
  };
}

// phase B — sustained mix
{
  const before = upstream.total;
  const started = performance.now();
  const ops = [];
  let createN = 0;
  for (let i = 0; i < 160; i++) {
    const r = (i * 2654435761 % 100) / 100; // deterministic spread
    if (r < 0.70) ops.push({ kind: 'read', run: () => call('GET', `wallets/${walletIds[i % walletIds.length]}/balance`, { bearer: key }) });
    else if (r < 0.90) ops.push({ kind: 'create', run: () => call('POST', 'wallets', { bearer: key, body: { type: 'token', label: `mix ${createN++}` } }) });
    else ops.push({ kind: 'write', run: () => call('PUT', `vaults/${vaultId}/items/k${i}`, { bearer: key, body: { value: `v${i}` } }) });
  }
  const raw = await pool(ops, 8, async (op) => ({ ...(await op.run()), kind: op.kind }), 240_000);
  const runs = raw.filter((r) => r !== undefined);
  const byKind = {};
  for (const kind of ['read', 'create', 'write']) byKind[kind] = summarize(runs.filter((x) => x.kind === kind));
  out.phases.B_mix = {
    ...summarize(runs),
    aborted: ops.length - runs.length,
    wallMs: Math.round(performance.now() - started),
    upstreamRequests: upstream.total - before,
    byKind,
  };
}

out.upstream = upstream;
console.log(JSON.stringify(out, null, 2));
