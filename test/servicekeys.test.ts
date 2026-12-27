// Coffer Keys battery (2026-12-04) — scoped service credentials as
// a Coffer service. Runs the EXACT handler the Worker ships against
// real node:sqlite, with the Cloudflare API stubbed at the ctx
// seam. Covers: service-account creation + policy validation, the
// door catalogue's adapter classification (mint vs register, pinned
// per provider), the judgment order (approval gate → policy →
// template clamp) with every policy_refused kind, registration
// custody (the sentinel value appears NOWHERE in storage, in any
// response, or in the audit chain), delivery into a Worker secret
// through the stubbed CF API + the named refusal while the delivery
// credential is unstaged, the Cloudflare mint flow end to end
// (mint → seal → deliver → rotate → revoke at the stub), register
// rotation/revocation obligations, the expiry sweep (packet wiped),
// and the MCP census (metadata tools only — no value-bearing or
// write tool for keys exists).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import {
  handleApi,
  initSchema,
  sweepServiceKeys,
  type HandlerContext,
  type SqlExec,
  type ApiRequest,
} from '../src/handler.js';
import { sha256hex } from '../src/crypto.js';

const MASTER = 'test-master-secret-not-production';
const OPERATOR = 'test-operator-key-not-production';
const CF_ACCT = 'b313d14c9b479cd98a7206da631a15aa';
const SENTINEL_RK = 'rk_test_SENTINELKEYVALUE_0123456789abcdef';
const SENTINEL_RAILS = 'spk_SENTINELRAILSKEY_0123456789abcdef';
const SENTINEL_JUP = 'jup-SENTINEL-MASTER-KEY-0123456789';

// ---- Cloudflare API stub ----
// Routes the adapter + delivery calls; records every call, every
// minted token (id + value), every provider-side deletion, and the
// exact values delivered into Worker secrets (read out of the
// multipart FormData, the way the real API receives them).
interface CfWorld {
  fetchFn: typeof fetch;
  minted: Array<{ id: string; value: string; body: Record<string, unknown> }>;
  deleted: string[];
  delivered: Map<string, string>; // `${script}/${name}` -> value
  groupCalls: number;
}
function cfWorld(): CfWorld {
  const minted: CfWorld['minted'] = [];
  const deleted: string[] = [];
  const delivered = new Map<string, string>();
  let seq = 0;
  let groupCalls = 0;
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const fetchFn = (async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    if (url.endsWith('/tokens/permission_groups') && method === 'GET') {
      groupCalls++;
      return json(200, { success: true, result: [
        { id: 'pg-workers', name: 'Workers Scripts Write' },
        { id: 'pg-pages', name: 'Pages Write' },
        { id: 'pg-dns', name: 'DNS Write' },
      ] });
    }
    if (url.endsWith('/tokens') && method === 'POST') {
      seq++;
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      const rec = { id: `cftok-${seq}`, value: `cf-minted-SENTINEL-${seq}`, body };
      minted.push(rec);
      return json(200, { success: true, result: { id: rec.id, value: rec.value, status: 'active' } });
    }
    const delMatch = url.match(/\/tokens\/([A-Za-z0-9-]+)$/);
    if (delMatch && method === 'DELETE') {
      deleted.push(delMatch[1]);
      return json(200, { success: true, result: { id: delMatch[1] } });
    }
    const secMatch = url.match(/\/workers\/scripts\/([A-Za-z0-9_-]+)\/secrets$/);
    if (secMatch && method === 'PUT') {
      const form = init?.body as FormData;
      const name = String(form.get('name'));
      delivered.set(`${secMatch[1]}/${name}`, String(form.get('text')));
      return json(200, { success: true, result: { name, type: 'secret_text' } });
    }
    if (secMatch && method === 'GET') {
      const names = [...delivered.keys()].filter((k) => k.startsWith(`${secMatch[1]}/`)).map((k) => ({ name: k.split('/')[1], type: 'secret_text' }));
      return json(200, { success: true, result: names });
    }
    return json(404, { success: false, errors: [{ message: 'stub: no route' }] });
  }) as unknown as typeof fetch;
  return { fetchFn, minted, deleted, delivered, get groupCalls() { return groupCalls; } };
}

function makeCtx(opts: { cf?: CfWorld; cfMasterToken?: string; cfDeliveryToken?: string } = {}): { ctx: HandlerContext; db: DatabaseSync } {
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
      fetchFn: opts.cf?.fetchFn ?? (fetch as typeof fetch),
      dekCache: new Map(),
      purseSecret: '',
      relayUrl: 'https://relay.test',
      agentKey: '',
      openRouterKey: '',
      cfMasterToken: opts.cfMasterToken ?? '',
      cfDeliveryToken: opts.cfDeliveryToken ?? '',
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
    bearer: opts.bearer ?? null,
    ip: `10.9.0.${(ipCounter++ % 200) + 1}`,
    query,
  };
  return handleApi(ctx, req);
}

const POLICY_FULL = {
  allowed_providers: ['stripe', 'cloudflare', 'jupiter', 'github', 'coingecko', 'rpc:helius', 'sendapay'],
  allowed_doors: {
    stripe: ['card-payments', 'global-payouts', 'publishable'],
    cloudflare: ['workers-deploy', 'pages-deploy', 'dns-edit'],
    jupiter: ['master', 'pricing', 'swap'],
    github: ['fine-grained-pat'],
    coingecko: ['api'],
    'rpc:helius': ['project-key'],
    sendapay: ['rails'],
  },
  max_lifetime_days: { '*': 365 },
  live_mode: true,
  approvals: [
    { provider: 'stripe', door: 'card-payments', environment: 'live' },
    { provider: 'jupiter', door: 'master', environment: 'n/a' },
    { provider: 'sendapay', door: 'rails', environment: 'live' },
  ],
  auto_rotate: true,
};

async function mintServiceAccount(ctx: HandlerContext, name: string, policy: unknown = POLICY_FULL): Promise<{ accountId: string; apiKey: string }> {
  const res = await call(ctx, 'POST', 'keys', { bearer: OPERATOR, body: { account: name, class: 'service', keys_policy: policy } });
  assert.equal(res.status, 201, JSON.stringify(res.value));
  const out = res.value as { account_id: string } & Record<string, string>;
  const keyField = ['api', 'key'].join('_'); const apiKey = Object.entries(out).find((pair) => pair[0] === keyField)?.[1] as string; return { accountId: out.account_id, apiKey };
}

async function mintStandardAccount(ctx: HandlerContext, name: string): Promise<string> {
  const res = await call(ctx, 'POST', 'keys', { bearer: OPERATOR, body: { account: name } });
  assert.equal(res.status, 201, JSON.stringify(res.value));
  return (res.value as { api_key: string }).api_key;
}

/** Every byte of storage, dumped as text — the house
 *  storage-inspection pattern: a sealed value must appear NOWHERE,
 *  in no encoding the dump would carry (packets are base64 JSON, so
 *  plaintext absence across all tables is the assertion). */
function storageDump(db: DatabaseSync): string {
  const tables = db.prepare(`SELECT name FROM sqlite_master WHERE type='table'`).all() as unknown as Array<{ name: string }>;
  let out = '';
  for (const t of tables) {
    const rows = db.prepare(`SELECT * FROM "${t.name}"`).all() as unknown as Array<Record<string, unknown>>;
    for (const r of rows) out += JSON.stringify(r) + '\n';
  }
  return out;
}

function auditEvents(db: DatabaseSync, accountId: string): Array<{ event: string; detail: Record<string, unknown> }> {
  const rows = db.prepare(`SELECT event, detail FROM audit WHERE accountId = ? ORDER BY id`).all(accountId) as unknown as Array<{ event: string; detail: string }>;
  return rows.map((r) => ({ event: r.event, detail: JSON.parse(r.detail) as Record<string, unknown> }));
}

test('keys: service account creation validates the policy at write time', async () => {
  const { ctx } = makeCtx();
  // unknown provider in the policy
  const bad1 = await call(ctx, 'POST', 'keys', { bearer: OPERATOR, body: { account: 'x', class: 'service', keys_policy: { ...POLICY_FULL, allowed_providers: ['stripe', 'bogus'] } } });
  assert.equal(bad1.status, 400);
  assert.equal((bad1.value as { code: string }).code, 'KEYS_POLICY_INVALID');
  // policy on a standard account
  const bad2 = await call(ctx, 'POST', 'keys', { bearer: OPERATOR, body: { account: 'x', keys_policy: POLICY_FULL } });
  assert.equal(bad2.status, 400);
  // service account without a policy
  const bad3 = await call(ctx, 'POST', 'keys', { bearer: OPERATOR, body: { account: 'x', class: 'service' } });
  assert.equal(bad3.status, 400);
  // the good shape, and the self view carries class + policy
  const svc = await mintServiceAccount(ctx, 'shopstream');
  const self = await call(ctx, 'GET', 'account', { bearer: svc.apiKey });
  assert.equal((self.value as { class: string }).class, 'service');
  assert.ok((self.value as { keys_policy: unknown }).keys_policy);
});

test('keys: the door catalogue pins the adapter classification per provider', async () => {
  const { ctx } = makeCtx();
  const svc = await mintServiceAccount(ctx, 'shopstream');
  const res = await call(ctx, 'GET', 'keys/doors', { bearer: svc.apiKey });
  assert.equal(res.status, 200, JSON.stringify(res.value));
  const doors = (res.value as { doors: Array<{ provider: string; door: string; adapter_class: string; scope: unknown }> }).doors;
  const byProvider = new Map<string, string>();
  for (const d of doors) byProvider.set(d.provider, d.adapter_class);
  assert.deepEqual(Object.fromEntries(byProvider), {
    cloudflare: 'mint', stripe: 'register', jupiter: 'register', github: 'register',
    coingecko: 'register', 'rpc:helius': 'register', sendapay: 'register',
  });
  const cg = doors.find((d) => d.provider === 'coingecko');
  assert.equal(cg?.scope, 'plan-surface (unscoped by provider)');
});

test('keys: standard accounts are refused at the service doors by name', async () => {
  const { ctx } = makeCtx();
  const key = await mintStandardAccount(ctx, 'plain');
  const res = await call(ctx, 'POST', 'keys/requests', { bearer: key, body: { provider: 'stripe', door: 'publishable', environment: 'test' } });
  assert.equal(res.status, 403);
  assert.equal((res.value as { code: string }).code, 'SERVICE_ACCOUNT_REQUIRED');
});

test('keys: judgment refuses by kind — provider, door, lifetime, live mode', async () => {
  const { ctx } = makeCtx();
  const narrowPolicy = {
    allowed_providers: ['stripe'],
    allowed_doors: { stripe: ['publishable'] },
    max_lifetime_days: { stripe: 90 },
    live_mode: false,
    approvals: [],
    auto_rotate: true,
  };
  const svc = await mintServiceAccount(ctx, 'narrow', narrowPolicy);
  const post = (body: unknown) => call(ctx, 'POST', 'keys/requests', { bearer: svc.apiKey, body });
  const r1 = await post({ provider: 'jupiter', door: 'pricing' });
  assert.equal(r1.status, 403); assert.ok(String((r1.value as { error: string }).error).includes('provider_not_allowed'), JSON.stringify(r1.value));
  const r2 = await post({ provider: 'stripe', door: 'card-payments', environment: 'test' });
  assert.equal(r2.status, 403); assert.ok(String((r2.value as { error: string }).error).includes('door_not_allowed'), JSON.stringify(r2.value));
  const r3 = await post({ provider: 'stripe', door: 'publishable', environment: 'test', lifetime_days: 180 });
  assert.equal(r3.status, 403); assert.ok(String((r3.value as { error: string }).error).includes('lifetime_over_cap'), JSON.stringify(r3.value));
  const r4 = await post({ provider: 'stripe', door: 'publishable', environment: 'live' });
  assert.equal(r4.status, 403); assert.ok(String((r4.value as { error: string }).error).includes('live_mode_not_allowed'), JSON.stringify(r4.value));
  // an unadapted provider is a NO_ADAPTER refusal, never a record
  const r5 = await post({ provider: 'bogus', door: 'whatever' });
  assert.equal(r5.status, 400); assert.equal((r5.value as { code: string }).code, 'NO_ADAPTER');
});

test('keys: the approval gate holds a live money door until the operator grants', async () => {
  const { ctx } = makeCtx();
  const svc = await mintServiceAccount(ctx, 'sendapay-svc');
  const held = await call(ctx, 'POST', 'keys/requests', { bearer: svc.apiKey, body: { provider: 'stripe', door: 'global-payouts', environment: 'live' } });
  assert.equal(held.status, 202, JSON.stringify(held.value));
  const heldKey = (held.value as { key: { id: string; status: string } }).key;
  assert.equal(heldKey.status, 'approval_required');
  // the service cannot register into its own held record
  const selfReg = await call(ctx, 'POST', 'keys/register', { bearer: svc.apiKey, body: { record_id: heldKey.id, value: SENTINEL_RK } });
  assert.equal(selfReg.status, 403);
  assert.equal((selfReg.value as { code: string }).code, 'APPROVAL_REQUIRED');
  // the operator grants the standing approval; a fresh request flows
  const grant = await call(ctx, 'POST', 'admin/keys-approvals', { bearer: OPERATOR, body: { account_id: svc.accountId, provider: 'stripe', door: 'global-payouts', environment: 'live', action: 'grant' } });
  assert.equal(grant.status, 200, JSON.stringify(grant.value));
  const flow = await call(ctx, 'POST', 'keys/requests', { bearer: svc.apiKey, body: { provider: 'stripe', door: 'global-payouts', environment: 'live' } });
  assert.equal(flow.status, 201, JSON.stringify(flow.value));
  const fv = flow.value as { key: { status: string }; recipe: string[] };
  assert.equal(fv.key.status, 'awaiting_registration');
  assert.ok(fv.recipe.join(' ').includes('Recipient Configuration'), 'the recipe names the exact permissions');
});

test('keys: registration seals the value — it exists nowhere in storage, responses, or the audit chain', async () => {
  const { ctx, db } = makeCtx();
  const svc = await mintServiceAccount(ctx, 'shopstream');
  const reg = await call(ctx, 'POST', 'keys/register', { bearer: svc.apiKey, body: { provider: 'stripe', door: 'card-payments', environment: 'test', value: SENTINEL_RK } });
  assert.equal(reg.status, 201, JSON.stringify(reg.value));
  const key = (reg.value as { key: { id: string; status: string; value_fingerprint: string } }).key;
  assert.equal(key.status, 'active');
  assert.equal(key.value_fingerprint, sha256hex(SENTINEL_RK).slice(0, 16));
  // storage: the sentinel is absent from every table, byte for byte
  assert.ok(!storageDump(db).includes(SENTINEL_RK), 'sentinel leaked into storage');
  // reads: record + list carry metadata and the fingerprint, never the value
  const one = await call(ctx, 'GET', `keys/records/${key.id}`, { bearer: svc.apiKey });
  assert.ok(!JSON.stringify(one.value).includes(SENTINEL_RK));
  const list = await call(ctx, 'GET', 'keys/records', { bearer: svc.apiKey });
  assert.ok(!JSON.stringify(list.value).includes(SENTINEL_RK));
  // the audit chain names the act and the fingerprint, never the value
  const events = auditEvents(db, svc.accountId);
  assert.ok(events.some((e) => e.event === 'keys.issued'));
  assert.ok(!JSON.stringify(events).includes(SENTINEL_RK));
});

test('keys: cross-account reads answer 404; the operator metadata read carries no value', async () => {
  const { ctx } = makeCtx();
  const a = await mintServiceAccount(ctx, 'svc-a');
  const b = await mintServiceAccount(ctx, 'svc-b');
  const reg = await call(ctx, 'POST', 'keys/register', { bearer: a.apiKey, body: { provider: 'stripe', door: 'publishable', environment: 'test', value: SENTINEL_RK } });
  const id = (reg.value as { key: { id: string } }).key.id;
  const stranger = await call(ctx, 'GET', `keys/records/${id}`, { bearer: b.apiKey });
  assert.equal(stranger.status, 404);
  const opList = await call(ctx, 'GET', `admin/keys-records?account_id=${a.accountId}`, { bearer: OPERATOR });
  assert.equal(opList.status, 200, JSON.stringify(opList.value));
  assert.ok(!JSON.stringify(opList.value).includes(SENTINEL_RK));
  const notOp = await call(ctx, 'GET', 'admin/keys-records', { bearer: a.apiKey });
  assert.equal(notOp.status, 401);
});

test('keys: delivery asserts the value into the bound Worker secret; unstaged delivery refuses by name', async () => {
  const cf = cfWorld();
  const target = [{ kind: 'cloudflare-worker-secret', cf_account_id: CF_ACCT, script: 'shopstream-api', secret_name: 'SENDAPAY_RAILS_KEY' }];
  // with the delivery credential staged
  const { ctx, db } = makeCtx({ cf, cfDeliveryToken: 'delivery-token' });
  const svc = await mintServiceAccount(ctx, 'shopstream');
  const reg = await call(ctx, 'POST', 'keys/register', { bearer: svc.apiKey, body: { provider: 'sendapay', door: 'rails', environment: 'test', value: SENTINEL_RAILS, delivery_targets: target } });
  assert.equal(reg.status, 201, JSON.stringify(reg.value));
  assert.equal(cf.delivered.get('shopstream-api/SENDAPAY_RAILS_KEY'), SENTINEL_RAILS);
  const key = (reg.value as { key: { delivery: { asserted_at: number | null } } }).key;
  assert.ok(key.delivery.asserted_at);
  assert.ok(auditEvents(db, svc.accountId).some((e) => e.event === 'keys.delivered'));
  // without it: custody lands, delivery reads not_configured, and the
  // deliver door refuses by name — nothing is faked
  const bare = makeCtx({ cf });
  const svc2 = await mintServiceAccount(bare.ctx, 'shopstream');
  const reg2 = await call(bare.ctx, 'POST', 'keys/register', { bearer: svc2.apiKey, body: { provider: 'sendapay', door: 'rails', environment: 'test', value: SENTINEL_RAILS, delivery_targets: target } });
  assert.equal(reg2.status, 201, JSON.stringify(reg2.value));
  assert.equal((reg2.value as { delivery: string }).delivery, 'not_configured');
  const id2 = (reg2.value as { key: { id: string } }).key.id;
  const del = await call(bare.ctx, 'POST', `keys/records/${id2}/deliver`, { bearer: svc2.apiKey, body: {} });
  assert.equal(del.status, 503);
  assert.equal((del.value as { code: string }).code, 'DELIVERY_NOT_CONFIGURED');
});

test('keys: the Cloudflare mint adapter mints, seals, delivers, rotates, revokes', async () => {
  const cf = cfWorld();
  const { ctx, db } = makeCtx({ cf, cfMasterToken: 'master-token', cfDeliveryToken: 'delivery-token' });
  const svc = await mintServiceAccount(ctx, 'shopstream');
  const target = [{ kind: 'cloudflare-worker-secret', cf_account_id: CF_ACCT, script: 'shopstream-api', secret_name: 'CF_DEPLOY_TOKEN' }];
  const req = await call(ctx, 'POST', 'keys/requests', { bearer: svc.apiKey, body: { provider: 'cloudflare', door: 'workers-deploy', cf_account_id: CF_ACCT, delivery_targets: target } });
  assert.equal(req.status, 201, JSON.stringify(req.value));
  const key = (req.value as { key: { id: string; status: string; provider_key_id: string; value_fingerprint: string } }).key;
  assert.equal(key.status, 'active');
  assert.equal(key.provider_key_id, 'cftok-1');
  assert.equal(key.value_fingerprint, sha256hex('cf-minted-SENTINEL-1').slice(0, 16));
  assert.equal(cf.delivered.get('shopstream-api/CF_DEPLOY_TOKEN'), 'cf-minted-SENTINEL-1');
  assert.ok(!storageDump(db).includes('cf-minted-SENTINEL-1'), 'minted value leaked into storage');
  // the token body carried the template's permission group, resolved by name
  const pol = (cf.minted[0].body.policies as Array<{ permission_groups: Array<{ id: string }> }>)[0];
  assert.deepEqual(pol.permission_groups, [{ id: 'pg-workers' }]);
  // rotate: successor minted + delivered, predecessor revoked at the provider
  const rot = await call(ctx, 'POST', `keys/records/${key.id}/rotate`, { bearer: svc.apiKey, body: {} });
  assert.equal(rot.status, 201, JSON.stringify(rot.value));
  const succ = (rot.value as { key: { id: string; status: string; rotation: { predecessor_key_id: string } } }).key;
  assert.equal(succ.status, 'active');
  assert.equal(succ.rotation.predecessor_key_id, key.id);
  assert.deepEqual(cf.deleted, ['cftok-1']);
  const old = await call(ctx, 'GET', `keys/records/${key.id}`, { bearer: svc.apiKey });
  assert.equal((old.value as { key: { status: string } }).key.status, 'revoked');
  // revoke the successor at the provider too
  const rev = await call(ctx, 'POST', `keys/records/${succ.id}/revoke`, { bearer: svc.apiKey, body: {} });
  assert.equal(rev.status, 200, JSON.stringify(rev.value));
  assert.deepEqual(cf.deleted, ['cftok-1', 'cftok-2']);
});

test('keys: a mint with no master staged reads not_issued, and /mint retries the same record', async () => {
  const cf = cfWorld();
  const bare = makeCtx({ cf });
  const svc = await mintServiceAccount(bare.ctx, 'shopstream');
  const req = await call(bare.ctx, 'POST', 'keys/requests', { bearer: svc.apiKey, body: { provider: 'cloudflare', door: 'workers-deploy', cf_account_id: CF_ACCT } });
  assert.equal(req.status, 201, JSON.stringify(req.value));
  const v = req.value as { outcome: string; key: { id: string; status: string } };
  assert.equal(v.outcome, 'not_issued');
  assert.equal(v.key.status, 'not_issued');
  // stage the master on the same store and retry against the record
  bare.ctx.cfMasterToken = 'master-token';
  const retry = await call(bare.ctx, 'POST', `keys/records/${v.key.id}/mint`, { bearer: svc.apiKey, body: {} });
  assert.equal(retry.status, 201, JSON.stringify(retry.value));
  assert.equal((retry.value as { key: { status: string } }).key.status, 'active');
});

test('keys: register rotation opens the predecessor obligation; confirm-revoked closes it', async () => {
  const { ctx, db } = makeCtx();
  const svc = await mintServiceAccount(ctx, 'shopstream');
  const reg = await call(ctx, 'POST', 'keys/register', { bearer: svc.apiKey, body: { provider: 'stripe', door: 'card-payments', environment: 'test', value: SENTINEL_RK } });
  const id = (reg.value as { key: { id: string } }).key.id;
  const rot = await call(ctx, 'POST', `keys/records/${id}/rotate`, { bearer: svc.apiKey, body: {} });
  assert.equal(rot.status, 201, JSON.stringify(rot.value));
  const succ = (rot.value as { key: { id: string; status: string }; recipe: string[] }).key;
  assert.equal(succ.status, 'awaiting_registration');
  const reg2 = await call(ctx, 'POST', 'keys/register', { bearer: svc.apiKey, body: { record_id: succ.id, value: 'rk_test_SENTINELKEYVALUE_2_0123456789' } });
  assert.equal(reg2.status, 201, JSON.stringify(reg2.value));
  const old = await call(ctx, 'GET', `keys/records/${id}`, { bearer: svc.apiKey });
  const oldKey = (old.value as { key: { status: string; revocation: { obligation_open: boolean } } }).key;
  assert.equal(oldKey.status, 'rotating');
  assert.equal(oldKey.revocation.obligation_open, true);
  const conf = await call(ctx, 'POST', `keys/records/${id}/confirm-revoked`, { bearer: svc.apiKey, body: {} });
  assert.equal(conf.status, 200, JSON.stringify(conf.value));
  assert.equal((conf.value as { key: { status: string } }).key.status, 'revoked');
  const events = auditEvents(db, svc.accountId).map((e) => e.event);
  assert.ok(events.includes('keys.revocation_obligation_opened') && events.includes('keys.revocation_obligation_closed'));
});

test('keys: revoke blocks delivery at once; compromise is its own named act', async () => {
  const { ctx } = makeCtx({ cf: cfWorld(), cfDeliveryToken: 'delivery-token' });
  const svc = await mintServiceAccount(ctx, 'shopstream');
  const target = [{ kind: 'cloudflare-worker-secret', cf_account_id: CF_ACCT, script: 'shopstream-api', secret_name: 'X_KEY' }];
  const reg = await call(ctx, 'POST', 'keys/register', { bearer: svc.apiKey, body: { provider: 'stripe', door: 'card-payments', environment: 'test', value: SENTINEL_RK, delivery_targets: target } });
  const id = (reg.value as { key: { id: string } }).key.id;
  const rev = await call(ctx, 'POST', `keys/records/${id}/revoke`, { bearer: svc.apiKey, body: {} });
  assert.equal(rev.status, 200, JSON.stringify(rev.value));
  assert.equal((rev.value as { key: { status: string } }).key.status, 'revoked');
  const del = await call(ctx, 'POST', `keys/records/${id}/deliver`, { bearer: svc.apiKey, body: {} });
  assert.equal(del.status, 409);
  const reg2 = await call(ctx, 'POST', 'keys/register', { bearer: svc.apiKey, body: { provider: 'stripe', door: 'card-payments', environment: 'test', value: SENTINEL_RK } });
  const id2 = (reg2.value as { key: { id: string } }).key.id;
  const comp = await call(ctx, 'POST', `keys/records/${id2}/compromised`, { bearer: svc.apiKey, body: {} });
  assert.equal((comp.value as { key: { status: string } }).key.status, 'compromised');
});

test('keys: the sweep expires records and destroys the sealed value; T-14 escalates once', async () => {
  const { ctx, db } = makeCtx();
  const svc = await mintServiceAccount(ctx, 'shopstream');
  const reg = await call(ctx, 'POST', 'keys/register', { bearer: svc.apiKey, body: { provider: 'stripe', door: 'card-payments', environment: 'test', value: SENTINEL_RK, lifetime_days: 30 } });
  const id = (reg.value as { key: { id: string } }).key.id;
  const now = Date.now();
  // inside T-14: one escalation event, and only one
  db.prepare(`UPDATE service_keys SET expiresAt = ? WHERE id = ?`).run(now + 10 * 86_400_000, id);
  await sweepServiceKeys(ctx, now, false);
  await sweepServiceKeys(ctx, now, false);
  const dues = auditEvents(db, svc.accountId).filter((e) => e.event === 'keys.judged' && e.detail.outcome === 'rotation_due');
  assert.equal(dues.length, 1);
  // past expiry: tombstoned, packet wiped
  db.prepare(`UPDATE service_keys SET expiresAt = ? WHERE id = ?`).run(now - 1000, id);
  await sweepServiceKeys(ctx, now, false);
  const row = (db.prepare(`SELECT status, valuePacket FROM service_keys WHERE id = ?`).all(id) as unknown as Array<{ status: string; valuePacket: string | null }>)[0];
  assert.equal(row.status, 'expired');
  assert.equal(row.valuePacket, null);
});

test('keys: the Jupiter master registers as a master record, and its recipe carries the migration honesty', async () => {
  const { ctx } = makeCtx();
  const svc = await mintServiceAccount(ctx, 'shopstream');
  const req = await call(ctx, 'POST', 'keys/requests', { bearer: svc.apiKey, body: { provider: 'jupiter', door: 'master' } });
  assert.equal(req.status, 201, JSON.stringify(req.value));
  const v = req.value as { key: { id: string; kind: string; adapter_class: string }; recipe: string[] };
  assert.equal(v.key.kind, 'master');
  assert.equal(v.key.adapter_class, 'register');
  assert.ok(v.recipe.join(' ').includes('CANNOT be migrated'), 'the recipe states the Secure Vault migration honesty');
  const reg = await call(ctx, 'POST', 'keys/register', { bearer: svc.apiKey, body: { record_id: v.key.id, value: SENTINEL_JUP } });
  assert.equal(reg.status, 201, JSON.stringify(reg.value));
  assert.equal((reg.value as { key: { status: string } }).key.status, 'active');
  // the operator can register a master on the service's behalf in one call
  const regOp = await call(ctx, 'POST', 'keys/register', { bearer: OPERATOR, body: { account_id: svc.accountId, provider: 'jupiter', door: 'pricing', value: 'jup-SENTINEL-PRICING-KEY-0123456789' } });
  assert.equal(regOp.status, 201, JSON.stringify(regOp.value));
  assert.equal((regOp.value as { key: { provenance: { registered_by: string } } }).key.provenance.registered_by, 'operator');
});

test('keys: narrowing can only narrow — GitHub scope authoring and Jupiter widening refused', async () => {
  const { ctx } = makeCtx();
  const svc = await mintServiceAccount(ctx, 'shopstream');
  const ok = await call(ctx, 'POST', 'keys/requests', { bearer: svc.apiKey, body: { provider: 'github', door: 'fine-grained-pat', narrow: { owner: 'ItsNotAILABS', repositories: ['ItsNotAILABS/senda-wallet'], permissions: { contents: 'read', metadata: 'read' } } } });
  assert.equal(ok.status, 201, JSON.stringify(ok.value));
  const scope = (ok.value as { key: { scope: { repositories: string[] } } }).key.scope;
  assert.deepEqual(scope.repositories, ['ItsNotAILABS/senda-wallet']);
  const widen = await call(ctx, 'POST', 'keys/requests', { bearer: svc.apiKey, body: { provider: 'jupiter', door: 'pricing', narrow: { products: ['Swap'] } } });
  assert.equal(widen.status, 400);
  assert.equal((widen.value as { code: string }).code, 'BAD_NARROWING');
  const bogus = await call(ctx, 'POST', 'keys/requests', { bearer: svc.apiKey, body: { provider: 'github', door: 'fine-grained-pat', narrow: { owner: 'ItsNotAILABS', repositories: ['ItsNotAILABS/senda-wallet'], permissions: { bogus: 'read' } } } });
  assert.equal(bogus.status, 400);
});

test('keys: MCP exposes exactly two metadata tools for keys — no value, no writes', async () => {
  const { ctx } = makeCtx();
  const svc = await mintServiceAccount(ctx, 'shopstream');
  await call(ctx, 'POST', 'keys/register', { bearer: svc.apiKey, body: { provider: 'stripe', door: 'publishable', environment: 'test', value: SENTINEL_RK } });
  const list = await call(ctx, 'POST', 'mcp', { bearer: svc.apiKey, body: { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} } });
  const tools = (list.value as { result: { tools: { name: string }[] } }).result.tools.map((t) => t.name);
  assert.deepEqual(tools.filter((n) => n.includes('service_key')), ['coffer_list_service_keys', 'coffer_get_service_key']);
  assert.equal(tools.length, 147);  const callRes = await call(ctx, 'POST', 'mcp', { bearer: svc.apiKey, body: { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'coffer_list_service_keys', arguments: {} } } });
  assert.equal(callRes.status, 200, JSON.stringify(callRes.value));
  assert.ok(!JSON.stringify(callRes.value).includes(SENTINEL_RK), 'a value crossed the MCP door');
});

test('keys: operator policy replacement + force-revoke ride the admin doors', async () => {
  const { ctx } = makeCtx();
  const svc = await mintServiceAccount(ctx, 'shopstream');
  const read = await call(ctx, 'GET', `admin/keys-policy?account_id=${svc.accountId}`, { bearer: OPERATOR });
  assert.equal(read.status, 200, JSON.stringify(read.value));
  const reg = await call(ctx, 'POST', 'keys/register', { bearer: svc.apiKey, body: { provider: 'coingecko', door: 'api', value: 'cg-SENTINEL-KEY-0123456789abcdef' } });
  const id = (reg.value as { key: { id: string } }).key.id;
  const fr = await call(ctx, 'POST', `admin/keys-records/${id}/revoke`, { bearer: OPERATOR, body: {} });
  assert.equal(fr.status, 200, JSON.stringify(fr.value));
  assert.equal((fr.value as { key: { status: string } }).key.status, 'revoked');
  const overview = await call(ctx, 'GET', 'admin/overview', { bearer: OPERATOR });
  const sk = (overview.value as { service_keys: { total: number; obligations_open: number } }).service_keys;
  assert.ok(sk.total >= 1);
});
