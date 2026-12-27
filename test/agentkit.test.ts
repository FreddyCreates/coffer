// Coffer — agent-readiness battery (2026-11-26): the doors an outside
// agent hits cold. Guided errors (a refusal must name the problem and
// the next action), the MCP server, and the discovery kit block.
// Same harness shape as signup.test.ts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import {
  handleApi,
  initSchema,
  SIGNUP_LIMITS,
  type HandlerContext,
  type SqlExec,
  type ApiRequest,
} from '../src/handler.js';

const MASTER = 'test-master-secret-not-production';
const OPERATOR = 'test-operator-key-not-production';

function makeCtx(): { ctx: HandlerContext; db: DatabaseSync } {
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
      fetchFn: fetch as typeof fetch,
      dekCache: new Map(),
      purseSecret: '',
      relayUrl: 'https://relay.test',
    },
    db,
  };
}

async function call(
  ctx: HandlerContext,
  method: string,
  path: string,
  opts: { bearer?: string | null; body?: unknown; ip?: string } = {},
) {
  const segments = path.split('/').filter((s) => s !== '');
  const req: ApiRequest = {
    method,
    segments,
    body: opts.body ?? null,
    bearer: opts.bearer === undefined ? null : opts.bearer,
    ip: opts.ip ?? '203.0.113.10',
    query: {},
  };
  return handleApi(ctx, req);
}

function dayOfTest(ts: number): string {
  const d = new Date(ts);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
}

async function signupKey(ctx: HandlerContext, ip: string): Promise<string> {
  const res = await call(ctx, 'POST', 'signup', { body: { name: 'Kit Tester' }, ip });
  assert.equal(res.status, 201, JSON.stringify(res.value));
  return (res.value as { api_key: string }).api_key;
}

test('guided errors: no key and wrong key say how to get a key', async () => {
  const { ctx } = makeCtx();
  const noKey = await call(ctx, 'GET', 'wallets', {});
  assert.equal(noKey.status, 401);
  const v = noKey.value as { error: string; code?: string; hint?: string };
  assert.equal(v.code, 'UNAUTHORIZED');
  assert.match(v.hint ?? '', /\/v1\/signup/);
  const wrong = await call(ctx, 'GET', 'wallets', { bearer: 'sk_wal_deadbeef' });
  assert.equal(wrong.status, 401);
  assert.match((wrong.value as { hint?: string }).hint ?? '', /Bearer/);
});

test('guided errors: missing field names the field; unknown wallet type lists the types', async () => {
  const { ctx } = makeCtx();
  const key = await signupKey(ctx, '203.0.113.21');
  const missing = await call(ctx, 'POST', 'wallets', { bearer: key, body: {} });
  assert.equal(missing.status, 400);
  assert.match((missing.value as { error: string }).error, /"type"/);
  const bogus = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'bogus' } });
  assert.equal(bogus.status, 400);
  const bv = bogus.value as { code?: string; hint?: string };
  assert.equal(bv.code, 'UNKNOWN_WALLET_TYPE');
  assert.match(bv.hint ?? '', /operational/);
});

test('guided errors: signup daily IP cap names itself and the way out', async () => {
  const { ctx, db } = makeCtx();
  const ip = '203.0.113.22';
  db.prepare(`INSERT INTO daily_limits(bucket, day, count) VALUES(?, ?, ?)`)
    .run(`signup-day:ip:${ip}`, dayOfTest(Date.now()), SIGNUP_LIMITS.perIpPerDay);
  const res = await call(ctx, 'POST', 'signup', { body: { name: 'Capped' }, ip });
  assert.equal(res.status, 429);
  const v = res.value as { code?: string; hint?: string };
  assert.equal(v.code, 'SIGNUP_RATE_DAILY_IP');
  assert.match(v.hint ?? '', /UTC midnight/);
  assert.match(v.hint ?? '', /reuse its API key/);
  // The daily cap's retry-after is the seconds left in the UTC day,
  // floored at 60 (the handler's secsToUtcMidnight). It exceeds the
  // minute window whenever the day has more than a minute to run;
  // inside the day's final minute the honest wait IS the floor —
  // assert the contract, not a blanket >60, or this test fails for
  // one minute every day (it did: the 2026-12-23 readiness battery
  // crossed UTC midnight mid-run and this leg went red at 60).
  const retryAfter = Number(res.headers?.['retry-after'] ?? 0);
  const secsLeftToday = Math.ceil((Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), new Date().getUTCDate() + 1) - Date.now()) / 1000);
  assert.ok(retryAfter >= 60, 'daily cap retry-after is at least the minute window');
  assert.ok(retryAfter > Math.min(60, secsLeftToday - 1), 'daily cap retry-after exceeds the minute window while the day has one to give');
  assert.ok(retryAfter <= Math.max(60, secsLeftToday) + 2, 'daily cap retry-after never promises past UTC midnight');
});

test('guided errors: unknown route points at the index, resource 404s stay plain', async () => {
  const { ctx } = makeCtx();
  const key = await signupKey(ctx, '203.0.113.23');
  const route = await call(ctx, 'GET', 'nonexistent', { bearer: key });
  assert.equal(route.status, 404);
  assert.equal((route.value as { code?: string }).code, 'NOT_FOUND');
  assert.match((route.value as { hint?: string }).hint ?? '', /llms\.txt/);
});

test('mcp: initialize, tools/list, tools/call round-trip on a fresh account', async () => {
  const { ctx } = makeCtx();
  const key = await signupKey(ctx, '203.0.113.24');
  const rpc = async (method: string, params?: unknown, bearer: string = key) =>
    call(ctx, 'POST', 'mcp', { bearer, body: { jsonrpc: '2.0', id: 7, method, params } });

  const init = await rpc('initialize', {});
  assert.equal(init.status, 200);
  const initV = init.value as { result: { serverInfo: { name: string }; protocolVersion: string } };
  assert.equal(initV.result.serverInfo.name, 'coffer');
  assert.ok(initV.result.protocolVersion);

  const list = await rpc('tools/list');
  const tools = (list.value as { result: { tools: { name: string }[] } }).result.tools;
  const names = tools.map((t) => t.name);
  for (const want of ['coffer_create_wallet', 'coffer_wallet_balance', 'coffer_sandbox_services', 'coffer_run_sandbox_battery', 'coffer_get_pricing']) {
    assert.ok(names.includes(want), `tool ${want} present`);
  }
  assert.ok(tools.length >= 15, 'catalog is the full mirror, not a stub');

  const created = await rpc('tools/call', { name: 'coffer_create_wallet', arguments: { type: 'operational', label: 'via-mcp' } });
  const cv = created.value as { result: { isError: boolean; content: { text: string }[] } };
  assert.equal(cv.result.isError, false, cv.result.content[0].text);
  const wallet = JSON.parse(cv.result.content[0].text) as { id: string; type: string };
  assert.match(wallet.id, /^wal_/);
  assert.equal(wallet.type, 'operational');

  const priced = await rpc('tools/call', { name: 'coffer_get_pricing', arguments: {} });
  const pv = JSON.parse((priced.value as { result: { content: { text: string }[] } }).result.content[0].text) as { pricing: { freeRequestsPerMonth: number } };
  assert.equal(pv.pricing.freeRequestsPerMonth, 10000);

  const unknown = await rpc('tools/call', { name: 'coffer_nope', arguments: {} });
  assert.equal((unknown.value as { error: { code: number } }).error.code, -32602);
  const badMethod = await rpc('resources/list');
  assert.equal((badMethod.value as { error: { code: number } }).error.code, -32601);
});

test('mcp: a test-mode key is refused live tools by name, and served sandbox tools', async () => {
  const { ctx } = makeCtx();
  const key = await signupKey(ctx, '203.0.113.25');
  const mint = await call(ctx, 'POST', 'api-keys', { bearer: key, body: { name: 't', kind: 'secret', mode: 'test' } });
  assert.equal(mint.status, 201, JSON.stringify(mint.value));
  const testKey = (mint.value as { api_key: string }).api_key;
  const rpc = async (method: string, params?: unknown) =>
    call(ctx, 'POST', 'mcp', { bearer: testKey, body: { jsonrpc: '2.0', id: 1, method, params } });
  const live = await rpc('tools/call', { name: 'coffer_create_wallet', arguments: { type: 'operational' } });
  const lv = live.value as { result: { isError: boolean; content: { text: string }[] } };
  assert.equal(lv.result.isError, true);
  assert.match(lv.result.content[0].text, /test-mode key/);
  const catalog = await rpc('tools/call', { name: 'coffer_sandbox_services', arguments: {} });
  const cv = catalog.value as { result: { isError: boolean; content: { text: string }[] } };
  assert.equal(cv.result.isError, false, cv.result.content[0].text);
  const parsed = JSON.parse(cv.result.content[0].text) as { services: unknown[] };
  assert.equal(parsed.services.length, 27);
});

test('discovery: the well-known object carries the whole agent kit', async () => {
  const { ctx } = makeCtx();
  const wk = await call(ctx, 'GET', '.well-known/coffer.json', {});
  const d = wk.value as { agent_kit: { mcp: { path: string }; cli: { download: string }; kit: { download: string }; llms_txt: string } };
  assert.equal(d.agent_kit.mcp.path, '/v1/mcp');
  assert.match(d.agent_kit.cli.download, /\/cli\/coffer\.mjs$/);
  assert.match(d.agent_kit.kit.download, /\/kit\/coffer\.mjs$/);
  assert.match(d.agent_kit.llms_txt, /\/llms\.txt$/);
});
