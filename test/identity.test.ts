// Coffer — wallet identity battery (2026-11-27, console/identity
// pass). Pins the human layer on top of the machine ids: purpose at
// create, label/purpose edit via PATCH, fast find (?q= across label,
// purpose, address, id), the plain network_label, and the account
// overview aggregate the console reads.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import {
  handleApi,
  initSchema,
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
  opts: { bearer?: string | null; body?: unknown; ip?: string; query?: Record<string, string> } = {},
) {
  const segments = path.split('/').filter((s) => s !== '');
  const req: ApiRequest = {
    method,
    segments,
    body: opts.body ?? null,
    bearer: opts.bearer === undefined ? null : opts.bearer,
    ip: opts.ip ?? '203.0.113.10',
    query: opts.query ?? {},
    idempotencyKey: null,
  };
  return handleApi(ctx, req);
}

async function signup(ctx: HandlerContext, ip: string) {
  const res = await call(ctx, 'POST', 'signup', { body: { name: 'Identity Agent' }, ip });
  assert.equal(res.status, 201, JSON.stringify(res.value));
  return res.value as { account_id: string; api_key: string };
}

interface WalletView { id: string; label: string; purpose?: string; address: string; network: string; network_label: string }

async function mkWallet(ctx: HandlerContext, key: string, body: Record<string, unknown>, ip: string): Promise<WalletView> {
  const res = await call(ctx, 'POST', 'wallets', { bearer: key, body, ip });
  assert.equal(res.status, 201, JSON.stringify(res.value));
  return res.value as WalletView;
}

test('purpose rides at create, on every surface that returns the wallet', async () => {
  const { ctx } = makeCtx();
  const v = await signup(ctx, '203.0.113.21');
  const w = await mkWallet(ctx, v.api_key, { type: 'operational', label: 'Senda treasury', purpose: 'pays program deploys', network: 'devnet' }, '203.0.113.21');
  assert.equal(w.purpose, 'pays program deploys');
  assert.equal(w.network, 'devnet');
  assert.match(w.network_label, /DEVNET/);
  const got = await call(ctx, 'GET', `wallets/${w.id}`, { bearer: v.api_key });
  assert.equal((got.value as WalletView).purpose, 'pays program deploys');
  const main = await mkWallet(ctx, v.api_key, { type: 'operational', label: 'Real money' }, '203.0.113.21');
  assert.match(main.network_label, /MAINNET/);
  assert.equal(main.purpose, undefined, 'no purpose stays absent, never a fake note');
});

test('PATCH renames and re-purposes; empty purpose clears; nature is not editable', async () => {
  const { ctx } = makeCtx();
  const v = await signup(ctx, '203.0.113.22');
  const w = await mkWallet(ctx, v.api_key, { type: 'operational', label: 'old name', purpose: 'old job' }, '203.0.113.22');
  const p = await call(ctx, 'PATCH', `wallets/${w.id}`, { bearer: v.api_key, body: { label: 'new name', purpose: 'new job' } });
  assert.equal(p.status, 200, JSON.stringify(p.value));
  assert.equal((p.value as WalletView).label, 'new name');
  assert.equal((p.value as WalletView).purpose, 'new job');
  const cleared = await call(ctx, 'PATCH', `wallets/${w.id}`, { bearer: v.api_key, body: { purpose: '' } });
  assert.equal(cleared.status, 200);
  assert.equal((cleared.value as WalletView).purpose, undefined);
  const noop = await call(ctx, 'PATCH', `wallets/${w.id}`, { bearer: v.api_key, body: {} });
  assert.equal(noop.status, 400);
  assert.equal((noop.value as { code: string }).code, 'NOTHING_TO_UPDATE');
  const audit = await call(ctx, 'GET', `wallets/${w.id}/audit`, { bearer: v.api_key });
  const events = (audit.value as { trail: { event: string }[] }).trail.map((e) => e.event);
  assert.ok(events.includes('wallet.updated'), 'the rename is on the audit chain');
});

test('fast find: one needle across label, purpose, address fragment and id', async () => {
  const { ctx } = makeCtx();
  const v = await signup(ctx, '203.0.113.23');
  const a = await mkWallet(ctx, v.api_key, { type: 'operational', label: 'Treasury ops', purpose: 'fleet payouts', network: 'devnet' }, '203.0.113.23');
  await mkWallet(ctx, v.api_key, { type: 'operational', label: 'Cold storage', purpose: 'long hold' }, '203.0.113.23');
  await mkWallet(ctx, v.api_key, { type: 'token', label: 'Rewards', purpose: 'fleet payouts mirror' }, '203.0.113.23');
  const list = async (query: Record<string, string>) => {
    const r = await call(ctx, 'GET', 'wallets', { bearer: v.api_key, query });
    assert.equal(r.status, 200, JSON.stringify(r.value));
    return r.value as { wallets: WalletView[]; total: number };
  };
  assert.equal((await list({ q: 'payouts' })).total, 2, 'purpose needle finds both payout wallets');
  assert.equal((await list({ q: 'treasury' })).total, 1, 'label needle');
  assert.equal((await list({ q: a.address.slice(0, 8) })).total, 1, 'address fragment needle');
  assert.equal((await list({ q: a.id.slice(0, 10) })).total, 1, 'id fragment needle');
  assert.equal((await list({ purpose: 'long hold' })).total, 1, 'purpose filter');
  assert.equal((await list({ q: 'payouts', network: 'devnet' })).total, 1, 'needle + network compose');
  assert.equal((await list({ q: 'no-such-thing' })).total, 0);
});

test('account overview counts the whole estate from its own records', async () => {
  const { ctx } = makeCtx();
  const v = await signup(ctx, '203.0.113.24');
  await mkWallet(ctx, v.api_key, { type: 'operational', label: 'd1', network: 'devnet' }, '203.0.113.24');
  await mkWallet(ctx, v.api_key, { type: 'operational', label: 'd2', network: 'devnet' }, '203.0.113.24');
  await mkWallet(ctx, v.api_key, { type: 'operational', label: 'm1' }, '203.0.113.24');
  await call(ctx, 'POST', 'vaults', { bearer: v.api_key, body: { name: 'secrets' } });
  await call(ctx, 'POST', 'sandbox/sandboxes', { bearer: v.api_key, body: { name: 'sb' } }).catch(() => null);
  const r = await call(ctx, 'GET', 'account/overview', { bearer: v.api_key });
  assert.equal(r.status, 200, JSON.stringify(r.value));
  const o = r.value as {
    wallets: { total: number; by_network: Record<string, number> };
    vaults: { total: number };
    recovery: string;
    usage: { period: string };
    audit_entries: number;
  };
  assert.equal(o.wallets.total, 3);
  assert.equal(o.wallets.by_network['devnet'], 2);
  assert.equal(o.wallets.by_network['mainnet-beta'], 1);
  assert.equal(o.vaults.total, 1);
  assert.match(o.recovery, /bound \(engine-generated/);
  assert.ok(o.audit_entries >= 4, 'creates are on the chain');
  assert.ok(o.usage.period.length > 0);
});
