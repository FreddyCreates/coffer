// Coffer — production pass battery (2026-11-19): service attachment,
// the network dimension, and idempotency on the create doors. Runs
// the exact handler the Worker ships against node:sqlite, with RPC
// answered by a recording stub so network routing is proven by the
// URLs the handler actually calls.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  handleApi,
  initSchema,
  type HandlerContext,
  type SqlExec,
  type ApiRequest,
  resetRpcPool,
} from '../src/handler.js';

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
async function call(
  ctx: HandlerContext,
  method: string,
  path: string,
  opts: { bearer?: string | null; body?: unknown; idem?: string } = {},
) {
  const [pathPart, queryPart] = path.split('?');
  const segments = pathPart.split('/').filter((s) => s !== '').map((s) => decodeURIComponent(s));
  const query: Record<string, string> = {};
  if (queryPart) for (const [k, v] of new URLSearchParams(queryPart)) query[k] = v;
  const req: ApiRequest = {
    method,
    segments,
    body: opts.body ?? null,
    bearer: opts.bearer === undefined ? null : opts.bearer,
    ip: `10.1.0.${(ipCounter++ % 200) + 1}`,
    query,
    idempotencyKey: opts.idem ?? null,
  };
  return handleApi(ctx, req);
}

async function mintAccount(ctx: HandlerContext, name = 'Acme'): Promise<string> {
  const res = await call(ctx, 'POST', 'keys', { bearer: OPERATOR, body: { account: name } });
  assert.equal(res.status, 201, JSON.stringify(res.value));
  return (res.value as { api_key: string }).api_key;
}

type WalletView = {
  id: string; type: string; address: string; network: string;
  service?: string; agent_identity?: string;
};

test('services: attachment is first-class — create, view, list, drill down', async () => {
  resetRpcPool();
  const { ctx } = makeCtx(zeroRpcFetch);
  const key = await mintAccount(ctx);

  const a = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'operational', label: 'senda ops', service: 'senda' } });
  assert.equal(a.status, 201, JSON.stringify(a.value));
  assert.equal((a.value as WalletView).service, 'senda');
  assert.equal((a.value as WalletView).agent_identity, 'senda', 'service fills the legacy stamp too');

  const b = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'agent', label: 'senda agent', agent_identity: 'senda' } });
  assert.equal(b.status, 201);
  assert.equal((b.value as WalletView).service, 'senda', 'agent_identity reads back as the service attachment');

  const c = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'token', label: 'loose' } });
  assert.equal(c.status, 201);
  assert.equal((c.value as WalletView).service, undefined, 'unattached wallets carry no service field');

  const list = await call(ctx, 'GET', 'services', { bearer: key });
  assert.equal(list.status, 200);
  const lv = list.value as { services: { service: string; wallets: number; by_type: Record<string, number> }[]; unattached: number; total: number };
  assert.equal(lv.total, 3);
  assert.equal(lv.unattached, 1);
  assert.equal(lv.services.length, 1);
  assert.equal(lv.services[0].service, 'senda');
  assert.equal(lv.services[0].wallets, 2);
  assert.deepEqual(lv.services[0].by_type, { operational: 1, agent: 1 });

  const drill = await call(ctx, 'GET', 'services/senda/wallets', { bearer: key });
  assert.equal(drill.status, 200);
  const dv = drill.value as { service: string; total: number; wallets: WalletView[] };
  assert.equal(dv.total, 2);
  assert.ok(dv.wallets.every((w) => w.service === 'senda'));

  const missing = await call(ctx, 'GET', 'services/nope/wallets', { bearer: key });
  assert.equal(missing.status, 404);

  const filtered = await call(ctx, 'GET', 'wallets?service=senda', { bearer: key });
  assert.equal((filtered.value as { total: number }).total, 2);
  const unattached = await call(ctx, 'GET', 'wallets?unattached=true', { bearer: key });
  assert.equal((unattached.value as { total: number }).total, 1);

  // A deleted wallet leaves the service's list.
  const del = await call(ctx, 'DELETE', `wallets/${(a.value as WalletView).id}`, { bearer: key, body: { confirm: 'DELETE' } });
  assert.equal(del.status, 200);
  const after = await call(ctx, 'GET', 'services/senda/wallets', { bearer: key });
  assert.equal((after.value as { total: number }).total, 1);
});

test('services: operator aggregates span accounts; drill-down carries account_id', async () => {
  const { ctx } = makeCtx();
  const k1 = await mintAccount(ctx, 'One');
  const k2 = await mintAccount(ctx, 'Two');
  await call(ctx, 'POST', 'wallets', { bearer: k1, body: { type: 'operational', service: 'minutely' } });
  await call(ctx, 'POST', 'wallets', { bearer: k2, body: { type: 'token', service: 'minutely' } });
  await call(ctx, 'POST', 'wallets', { bearer: k2, body: { type: 'token', service: 'senda' } });

  const denied = await call(ctx, 'GET', 'admin/services', { bearer: k1 });
  assert.equal(denied.status, 401);

  const agg = await call(ctx, 'GET', 'admin/services', { bearer: OPERATOR });
  assert.equal(agg.status, 200, JSON.stringify(agg.value));
  const av = agg.value as { services: { service: string; wallets: number; accounts: number }[]; total: number };
  assert.equal(av.total, 3);
  const minutely = av.services.find((s) => s.service === 'minutely');
  assert.ok(minutely);
  assert.equal(minutely.wallets, 2);
  assert.equal(minutely.accounts, 2, 'two accounts hold minutely wallets');

  const drill = await call(ctx, 'GET', 'admin/services/minutely/wallets', { bearer: OPERATOR });
  assert.equal(drill.status, 200);
  const dv = drill.value as { wallets: (WalletView & { account_id: string })[] };
  assert.equal(dv.wallets.length, 2);
  assert.ok(dv.wallets.every((w) => typeof w.account_id === 'string' && w.account_id.startsWith('acc_')));
});

test('networks: create defaults to mainnet; devnet is explicit and validated', async () => {
  const { ctx } = makeCtx();
  const key = await mintAccount(ctx);

  const main = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'operational' } });
  assert.equal((main.value as WalletView).network, 'mainnet-beta');

  const dev = await call(ctx, 'POST', 'wallets', {
    bearer: key,
    body: { type: 'watch', address: '4ttB9VBAfvMsKuyXiPwuzpcXyQ2xtUGoEPqWYz7Ta2NA', network: 'devnet', service: 'minutely' },
  });
  assert.equal(dev.status, 201, JSON.stringify(dev.value));
  assert.equal((dev.value as WalletView).network, 'devnet');

  const bad = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'operational', network: 'testnet' } });
  assert.equal(bad.status, 400);

  const evmBad = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'evm', network: 'devnet' } });
  assert.equal(evmBad.status, 400, 'the evm type has no devnet');

  const onlyDev = await call(ctx, 'GET', 'wallets?network=devnet', { bearer: key });
  assert.equal((onlyDev.value as { total: number }).total, 1);
});

test('networks: a devnet wallet\'s balance read hits devnet endpoints only', async () => {
  const calls: string[] = [];
  const methods: string[] = [];
  // Method-aware RPC stub: a real balance for getBalance, empty
  // account lists for the scans, and every URL + method recorded so
  // the test proves which network the handler actually dialed. The
  // stub speaks the batch envelope too — the read layer leads with
  // one batched request, so the routing claim is about the union of
  // methods carried, not a request count.
  const stub = (async (input: unknown, init?: { body?: string }) => {
    const url = String(input);
    calls.push(url);
    const parsed = init?.body ? JSON.parse(init.body) as { method: string } | { id: number; method: string }[] : '';
    if (Array.isArray(parsed)) {
      for (const c of parsed) methods.push(c.method);
      return new Response(JSON.stringify(parsed.map((c) => ({
        jsonrpc: '2.0', id: c.id,
        result: c.method === 'getBalance' ? { value: 6_000_000_000 } : { value: [] },
      }))), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    const method = parsed ? parsed.method : '';
    methods.push(method);
    const result = method === 'getBalance' ? { value: 6_000_000_000 } : { value: [] };
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
  const { ctx } = makeCtx(stub);
  const key = await mintAccount(ctx);
  const dev = await call(ctx, 'POST', 'wallets', {
    bearer: key,
    body: { type: 'watch', address: '4ttB9VBAfvMsKuyXiPwuzpcXyQ2xtUGoEPqWYz7Ta2NA', network: 'devnet' },
  });
  const id = (dev.value as WalletView).id;
  const bal = await call(ctx, 'GET', `wallets/${id}/balance`, { bearer: key });
  assert.equal(bal.status, 200, JSON.stringify(bal.value));
  const bv = bal.value as { network: string; lamports: number };
  assert.equal(bv.network, 'devnet');
  assert.equal(bv.lamports, 6_000_000_000);
  assert.ok(calls.length >= 1, 'at least one RPC request');
  assert.ok(methods.includes('getBalance') && methods.filter((m) => m === 'getTokenAccountsByOwner').length === 2,
    `balance + two program scans were carried: ${methods.join(', ')}`);
  assert.ok(calls.every((u) => u.includes('devnet')), `every RPC call went to a devnet host: ${calls.join(', ')}`);
});

test('networks: trade refuses a devnet wallet before any upstream call', async () => {
  let upstreamCalls = 0;
  const stub = (async () => {
    upstreamCalls++;
    return new Response('{}', { status: 200 });
  }) as typeof fetch;
  const { ctx } = makeCtx(stub);
  const key = await mintAccount(ctx);
  const dev = await call(ctx, 'POST', 'wallets', {
    bearer: key,
    body: { type: 'watch', address: '4ttB9VBAfvMsKuyXiPwuzpcXyQ2xtUGoEPqWYz7Ta2NA', network: 'devnet' },
  });
  const id = (dev.value as WalletView).id;
  const quote = await call(ctx, 'POST', `wallets/${id}/swap/quote`, {
    bearer: key,
    body: { token_in: 'SOL', token_out: 'USDC', amount: '1000000' },
  });
  assert.equal(quote.status, 409, JSON.stringify(quote.value));
  assert.equal(upstreamCalls, 0, 'the refusal happens before Jupiter/DLN are touched');
});

test('idempotency: wallet create replays; a changed body conflicts', async () => {
  const { ctx } = makeCtx();
  const key = await mintAccount(ctx);
  const body = { type: 'operational', label: 'idem one', service: 'senda' };

  const first = await call(ctx, 'POST', 'wallets', { bearer: key, body, idem: 'create-1' });
  assert.equal(first.status, 201);
  const replay = await call(ctx, 'POST', 'wallets', { bearer: key, body, idem: 'create-1' });
  assert.equal(replay.status, 201);
  assert.equal((replay.value as WalletView).id, (first.value as WalletView).id, 'replay returns the first wallet');

  const list = await call(ctx, 'GET', 'wallets', { bearer: key });
  assert.equal((list.value as { total: number }).total, 1, 'no double-create');

  const conflict = await call(ctx, 'POST', 'wallets', { bearer: key, body: { ...body, label: 'other' }, idem: 'create-1' });
  assert.equal(conflict.status, 409);
  assert.equal((conflict.value as { code?: string }).code, 'IDEMPOTENCY_CONFLICT');

  const fresh = await call(ctx, 'POST', 'wallets', { bearer: key, body, idem: 'create-2' });
  assert.equal(fresh.status, 201);
  assert.notEqual((fresh.value as WalletView).id, (first.value as WalletView).id);

  // Without a key, behavior is unchanged: two creates, two wallets.
  await call(ctx, 'POST', 'wallets', { bearer: key, body });
  const list2 = await call(ctx, 'GET', 'wallets', { bearer: key });
  assert.equal((list2.value as { total: number }).total, 3);
});

test('idempotency: vault create and wallet batch replay whole', async () => {
  const { ctx } = makeCtx();
  const key = await mintAccount(ctx);

  const v1 = await call(ctx, 'POST', 'vaults', { bearer: key, body: { name: 'idem vault' }, idem: 'vault-1' });
  assert.equal(v1.status, 201);
  const v2 = await call(ctx, 'POST', 'vaults', { bearer: key, body: { name: 'idem vault' }, idem: 'vault-1' });
  assert.equal(v2.status, 201);
  assert.equal((v2.value as { id: string }).id, (v1.value as { id: string }).id);
  const vaults = await call(ctx, 'GET', 'vaults', { bearer: key });
  assert.equal((vaults.value as { total: number }).total, 1);

  const batchBody = { items: [{ type: 'token', label: 'b1' }, { type: 'token', label: 'b2' }] };
  const b1 = await call(ctx, 'POST', 'wallets/batch', { bearer: key, body: batchBody, idem: 'batch-1' });
  assert.equal(b1.status, 201, JSON.stringify(b1.value));
  const b2 = await call(ctx, 'POST', 'wallets/batch', { bearer: key, body: batchBody, idem: 'batch-1' });
  assert.equal(b2.status, 201);
  const ids1 = (b1.value as { wallets: WalletView[] }).wallets.map((w) => w.id);
  const ids2 = (b2.value as { wallets: WalletView[] }).wallets.map((w) => w.id);
  assert.deepEqual(ids2, ids1);
  const wallets = await call(ctx, 'GET', 'wallets', { bearer: key });
  assert.equal((wallets.value as { total: number }).total, 2, 'the batch created exactly one set');
});

test('rate limits: a 429 carries Retry-After', async () => {
  const { ctx } = makeCtx();
  const key = await mintAccount(ctx);
  let last;
  for (let i = 0; i < 61; i++) {
    last = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'operational', label: `rl ${i}` } });
    if (last.status === 429) break;
  }
  assert.equal(last?.status, 429, 'the write bucket (60/min) refuses the 61st write');
  assert.equal(last?.headers?.['retry-after'], '60');
});

test('sandbox catalog: hire + key wired to the hire-key battery; every offered Verification & Proof service wired', async () => {
  const { ctx } = makeCtx();
  const key = await mintAccount(ctx);
  const res = await call(ctx, 'GET', 'sandbox/services', { bearer: key });
  assert.equal(res.status, 200, JSON.stringify(res.value).slice(0, 300));
  const services = (res.value as { services: Record<string, unknown>[] }).services;
  for (const id of ['hire', 'key']) {
    const s = services.find((x) => x.id === id) as Record<string, unknown>;
    assert.ok(s, `${id} service in the catalog`);
    assert.equal(s.family, 'Verification & Proof');
    const sandbox = s.sandbox as Record<string, unknown>;
    assert.equal(sandbox.battery_wired, true, `${id} battery_wired`);
    assert.equal(sandbox.battery_suite, 'hire & key verification battery');
  }
  // Every OFFERED Verification & Proof service is now wired — the
  // last unwired family in the catalog.
  const vp = services.filter((s) => s.family === 'Verification & Proof');
  const offered = vp.filter((s) => (s.sandbox as Record<string, unknown>).offered === true);
  assert.ok(offered.length >= 4 && offered.every((s) => (s.sandbox as Record<string, unknown>).battery_wired === true), 'Verification & Proof family fully wired (offered services)');
  const HERE = dirname(fileURLToPath(import.meta.url));
  const SRC = [join(HERE, '..', '..', 'src'), join(HERE, '..', 'src')]
    .find((p) => readFileSync(join(p, 'index.ts'), 'utf8').length > 0) as string;
  const llms = readFileSync(join(SRC, 'llms.txt'), 'utf8');
  assert.ok(llms.includes('hire-key'), 'llms names the wired hire-key battery');
});

test('pricing: the discovery doc names services, networks, idempotency', async () => {
  const { ctx } = makeCtx();
  const res = await call(ctx, 'GET', 'pricing', {});
  assert.equal(res.status, 200);
  const v = res.value as { services?: string; networks?: string; idempotency?: string };
  assert.ok(v.services?.includes('/v1/services'));
  assert.ok(v.networks?.includes('devnet'));
  assert.ok(v.idempotency?.includes('Idempotency-Key'));
});

/** Zero-balance JSON-RPC stub (production-wallets pass): every
 *  chain read answers empty, so funded-wallet protections see a
 *  VERIFIED zero. The funded and unverified paths are covered by
 *  production-wallets.test.ts with funded/throwing variants. */
function zeroRpcResult(method: string): unknown {
  switch (method) {
    case 'getBalance': return { context: { slot: 1 }, value: 0 };
    case 'getTokenAccountsByOwner': return { context: { slot: 1 }, value: [] };
    case 'getMultipleAccounts': return { context: { slot: 1 }, value: [] };
    case 'getAccountInfo': return { context: { slot: 1 }, value: null };
    case 'getLatestBlockhash': return { context: { slot: 1 }, value: { blockhash: '11111111111111111111111111111111', lastValidBlockHeight: 1 } };
    case 'eth_getBalance': return '0x0';
    case 'eth_gasPrice': return '0x3b9aca00';
    case 'eth_estimateGas': return '0x5208';
    case 'eth_getTransactionCount': return '0x0';
    case 'eth_call': return '0x' + '0'.repeat(64);
    default: return null;
  }
}
const zeroRpcFetch = (async (_input: unknown, init?: { body?: string }) => {
  const parsed = JSON.parse(init?.body ?? '{}') as { method?: string; id?: number } | Array<{ method: string; id: number }>;
  const answer = (r: { method?: string; id?: number }) => ({ jsonrpc: '2.0', id: r.id ?? 1, result: zeroRpcResult(r.method ?? '') });
  const payload = Array.isArray(parsed) ? parsed.map(answer) : answer(parsed);
  return new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } });
}) as unknown as typeof fetch;
