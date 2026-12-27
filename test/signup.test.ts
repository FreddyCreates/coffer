// Coffer — public signup + discovery battery (go-live pass,
// 2026-11-24). Runs the EXACT handler the Worker ships against a
// real SQLite store, same harness shape as api.test.ts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import {
  handleApi,
  initSchema,
  cofferDiscovery,
  SIGNUP_LIMITS,
  type HandlerContext,
  type SqlExec,
  type ApiRequest,
} from '../src/handler.js';
import { sha256hex } from '../src/crypto.js';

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
  const [pathPart, queryPart] = path.split('?');
  const segments = pathPart.split('/').filter((s) => s !== '');
  const query: Record<string, string> = {};
  if (queryPart) for (const [k, v] of new URLSearchParams(queryPart)) query[k] = v;
  const req: ApiRequest = {
    method,
    segments,
    body: opts.body ?? null,
    bearer: opts.bearer === undefined ? null : opts.bearer,
    ip: opts.ip ?? '203.0.113.10',
    query,
  };
  return handleApi(ctx, req);
}

function dayOfTest(ts: number): string {
  const d = new Date(ts);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
}

test('signup: public, no operator key — mints an account, key shown once and stored hashed', async () => {
  const { ctx, db } = makeCtx();
  const res = await call(ctx, 'POST', 'signup', { body: { name: 'Self Serve Inc' } });
  assert.equal(res.status, 201, JSON.stringify(res.value));
  const v = res.value as {
    account_id: string;
    api_key: string;
    pricing: { liveCharging: boolean; freeRequestsPerMonth: number; usdcPer1000Requests: number };
    signup: { source: string; free_requests_per_month: number };
  };
  assert.match(v.account_id, /^acc_[0-9a-f]+$/);
  assert.match(v.api_key, /^sk_wal_[0-9a-f]{48}$/);
  assert.equal(v.pricing.liveCharging, false);
  assert.equal(v.pricing.freeRequestsPerMonth, 10000);
  assert.equal(v.pricing.usdcPer1000Requests, 0.25);
  assert.equal(v.signup.source, 'public-signup');
  assert.equal(v.signup.free_requests_per_month, 10000);
  const rows = db.prepare(`SELECT keyHash, source FROM accounts`).all() as { keyHash: string; source: string }[];
  assert.equal(rows.length, 1);
  assert.equal(rows[0].keyHash, sha256hex(v.api_key));
  assert.equal(rows[0].source, 'public-signup');
  assert.ok(!JSON.stringify(rows).includes(v.api_key), 'raw key must never be stored');
});

test('signup: the minted key works — wallet create, list, usage', async () => {
  const { ctx } = makeCtx();
  const res = await call(ctx, 'POST', 'signup', { body: { name: 'Wallet User' }, ip: '203.0.113.20' });
  const key = (res.value as { api_key: string }).api_key;
  const created = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'operational', label: 'first' } });
  assert.equal(created.status, 201, JSON.stringify(created.value));
  const list = await call(ctx, 'GET', 'wallets', { bearer: key });
  assert.equal((list.value as { wallets: unknown[] }).wallets.length, 1);
  const usage = await call(ctx, 'GET', 'usage', { bearer: key });
  assert.equal(usage.status, 200);
  assert.ok((usage.value as { requests: number }).requests >= 2);
});

test('signup: missing or invalid name is a generic 400; account alias works', async () => {
  const { ctx } = makeCtx();
  const noBody = await call(ctx, 'POST', 'signup', { body: {}, ip: '203.0.113.30' });
  assert.equal(noBody.status, 400);
  const badType = await call(ctx, 'POST', 'signup', { body: { name: 42 }, ip: '203.0.113.31' });
  assert.equal(badType.status, 400);
  const alias = await call(ctx, 'POST', 'signup', { body: { account: 'Alias Co' }, ip: '203.0.113.32' });
  assert.equal(alias.status, 201, JSON.stringify(alias.value));
});

test('signup: per-IP minute rate limit refuses the burst', async () => {
  const { ctx } = makeCtx();
  const ip = '203.0.113.40';
  let last = 0;
  for (let i = 0; i < SIGNUP_LIMITS.perIpPerMinute + 1; i++) {
    const r = await call(ctx, 'POST', 'signup', { body: { name: `Burst ${i}` }, ip });
    last = r.status;
    if (i < SIGNUP_LIMITS.perIpPerMinute) assert.equal(r.status, 201, `signup ${i} should pass`);
  }
  assert.equal(last, 429);
  // A different IP is unaffected by the first IP's burst.
  const other = await call(ctx, 'POST', 'signup', { body: { name: 'Other IP' }, ip: '203.0.113.41' });
  assert.equal(other.status, 201);
});

test('signup: per-IP daily cap refuses even with a fresh minute bucket', async () => {
  const { ctx, db } = makeCtx();
  const ip = '203.0.113.50';
  db.prepare(`INSERT INTO daily_limits(bucket, day, count) VALUES(?, ?, ?)`)
    .run(`signup-day:ip:${ip}`, dayOfTest(Date.now()), SIGNUP_LIMITS.perIpPerDay);
  const res = await call(ctx, 'POST', 'signup', { body: { name: 'Capped' }, ip });
  assert.equal(res.status, 429);
  const rows = db.prepare(`SELECT COUNT(*) AS c FROM accounts`).all() as { c: number }[];
  assert.equal(Number(rows[0].c), 0, 'a capped signup must create nothing');
});

test('signup: global daily cap refuses a fresh IP', async () => {
  const { ctx, db } = makeCtx();
  db.prepare(`INSERT INTO daily_limits(bucket, day, count) VALUES(?, ?, ?)`)
    .run('signup-day:global', dayOfTest(Date.now()), SIGNUP_LIMITS.globalPerDay);
  const res = await call(ctx, 'POST', 'signup', { body: { name: 'Global Capped' }, ip: '203.0.113.60' });
  assert.equal(res.status, 429);
  const rows = db.prepare(`SELECT COUNT(*) AS c FROM accounts`).all() as { c: number }[];
  assert.equal(Number(rows[0].c), 0);
});

test('operator mint unchanged: still operator-only, signup key cannot mint, source recorded', async () => {
  const { ctx, db } = makeCtx();
  const bad = await call(ctx, 'POST', 'keys', { bearer: 'nope', body: { account: 'X' }, ip: '203.0.113.70' });
  assert.equal(bad.status, 401);
  const ok = await call(ctx, 'POST', 'keys', { bearer: OPERATOR, body: { account: 'Operator Made' }, ip: '203.0.113.70' });
  assert.equal(ok.status, 201, JSON.stringify(ok.value));
  // A public-signup account key is NOT an operator key.
  const su = await call(ctx, 'POST', 'signup', { body: { name: 'Public' }, ip: '203.0.113.71' });
  const suKey = (su.value as { api_key: string }).api_key;
  const asMint = await call(ctx, 'POST', 'keys', { bearer: suKey, body: { account: 'Sneaky' }, ip: '203.0.113.71' });
  assert.equal(asMint.status, 401);
  const rows = db.prepare(`SELECT source FROM accounts ORDER BY createdAt`).all() as { source: string }[];
  assert.deepEqual(rows.map((r) => r.source), ['operator', 'public-signup']);
});

test('discovery: well-known object + pricing carry the signup door and honest labels', async () => {
  const { ctx } = makeCtx();
  const wk = await call(ctx, 'GET', '.well-known/coffer.json', { ip: '203.0.113.80' });
  assert.equal(wk.status, 200, JSON.stringify(wk.value));
  const d = wk.value as {
    service: string;
    pricing: { liveCharging: boolean };
    signup: { path: string; method: string };
    wallet_types: unknown[];
    signing_boundary: string;
    live_charging: boolean;
    agent_door: { live_charging: boolean };
  };
  assert.equal(d.service, 'coffer');
  assert.equal(d.signup.path, '/v1/signup');
  assert.equal(d.signup.method, 'POST');
  assert.equal(d.pricing.liveCharging, false);
  assert.equal(d.live_charging, false);
  assert.equal(d.agent_door.live_charging, false);
  assert.ok(Array.isArray(d.wallet_types) && d.wallet_types.length === 27);
  assert.match(d.signing_boundary, /signs inside Coffer/);
  // The exported builder and the routed response are the same object shape.
  assert.equal(cofferDiscovery().service, 'coffer');

  const pub = await call(ctx, 'GET', 'pricing', { ip: '203.0.113.81' });
  assert.equal(pub.status, 200);
  const pv = pub.value as { signup: { path: string }; discovery: string };
  assert.equal(pv.signup.path, '/v1/signup');
  assert.match(pv.discovery, /\.well-known\/coffer\.json$/);
});
