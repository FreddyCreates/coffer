// Coffer — never-lose-a-wallet ENFORCEMENT battery (2026-12-08).
// The architect's correction: the guarantee is a property of the
// engine, not of an audit. These tests pin it at the doors:
//  - an account is BORN with a recovery wallet bound (the owner's if
//    supplied, the engine-generated one otherwise);
//  - wallet creation on every door (single, batch, HD child, nested,
//    production, no-secret) births a wallet whose own record carries
//    the recovery field, bound;
//  - the engine recovery key is exportable by the master key only,
//    and it actually recovers the account (challenge → sign →
//    rotate) — the binding is real, not decorative;
//  - owner binding replaces the engine key (destroyed); unbinding
//    can never naked the account; the engine binding is the floor;
//  - the standing sweep binds a deliberately-stripped legacy
//    account and stamps its wallets — self-healing, chained.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { ed25519 } from '@noble/curves/ed25519.js';
import {
  handleApi,
  initSchema,
  sweepRecoveryBindings,
  type HandlerContext,
  type SqlExec,
  type ApiRequest,
} from '../src/handler.js';
import { base58Encode, base58Decode } from '../src/crypto.js';

const MASTER = 'test-master-secret-not-production';
const OPERATOR = 'test-operator-key-not-production';
const OWNER_WALLET = '9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin';
const WATCH_ADDR = 'BU3U64LvMVm1PAyF7SZn92rr78GwHvoycPZnDgXwgByz';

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
    bearer: typeof opts.bearer === 'string' ? opts.bearer : null,
    ip: opts.ip ?? '203.0.113.10',
    query: {},
  };
  return handleApi(ctx, req);
}

async function mintAccount(ctx: HandlerContext): Promise<string> {
  const res = await call(ctx, 'POST', 'keys', { bearer: OPERATOR, body: { account: 'ENF' } });
  assert.equal(res.status, 201, JSON.stringify(res.value));
  return (res.value as { api_key: string }).api_key;
}

type RecoveryField = { status: string; kind: string | null; via: string[]; bound_at: number | null };

test('enforcement: an account is born with a recovery wallet bound (engine default)', async () => {
  const { ctx, db } = makeCtx();
  const key = await mintAccount(ctx);
  const self = await call(ctx, 'GET', 'account', { bearer: key });
  assert.equal(self.status, 200, JSON.stringify(self.value));
  const sv = self.value as { recovery_wallet: string | null; recovery_source: string | null };
  assert.ok(sv.recovery_wallet, 'a bare account still has a recovery wallet bound');
  assert.equal(sv.recovery_source, 'engine');
  const door = await call(ctx, 'GET', 'account/recovery-wallet', { bearer: key });
  const dv = door.value as { source: string; held_by_coffer: boolean };
  assert.equal(dv.source, 'engine');
  assert.equal(dv.held_by_coffer, true, 'the engine binding\u2019s key is sealed in Coffer, exportable by the owner');
  const rows = db.prepare(`SELECT recoverySource FROM accounts`).all() as Array<{ recoverySource: string }>;
  assert.equal(rows[0].recoverySource, 'engine');
});

test('enforcement: a wallet on a fresh account is born WITH the recovery field bound', async () => {
  const { ctx } = makeCtx();
  const key = await mintAccount(ctx);
  const res = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'trading', policy: { spend_cap_raw: '25000000' } } });
  assert.equal(res.status, 201, JSON.stringify(res.value));
  const w = res.value as { id: string; recovery: RecoveryField; backup: { status: string } };
  assert.equal(w.recovery.status, 'bound');
  assert.equal(w.recovery.kind, 'account_recovery_wallet');
  assert.equal(typeof w.recovery.bound_at, 'number');
  assert.equal(w.backup.status, 'account_recovery');
  const read = await call(ctx, 'GET', `wallets/${w.id}`, { bearer: key });
  assert.equal(read.status, 200);
  assert.equal((read.value as { recovery: RecoveryField }).recovery.status, 'bound', 'the field rides every read door, not just the create response');
});

test('enforcement: every type is born carrying the field (production, plain, nested, burner, watch)', async () => {
  const { ctx } = makeCtx();
  const key = await mintAccount(ctx);
  const specs: Array<Record<string, unknown>> = [
    { type: 'operational' },
    { type: 'bank' },
    { type: 'nested' },
    { type: 'burner', ttl_seconds: 3600 },
    { type: 'watch', address: WATCH_ADDR },
  ];
  for (const spec of specs) {
    const res = await call(ctx, 'POST', 'wallets', { bearer: key, body: spec });
    assert.equal(res.status, 201, `${spec.type}: ${JSON.stringify(res.value)}`);
    const w = res.value as { recovery: RecoveryField };
    assert.ok(w.recovery, `${spec.type} carries the recovery field`);
    assert.equal(typeof w.recovery.bound_at, 'number', `${spec.type} was stamped at birth`);
    assert.notEqual(w.recovery.status, 'unbound', `${spec.type} is never born naked`);
  }
});

test('enforcement: batch births are all bound; HD children are born bound', async () => {
  const { ctx } = makeCtx();
  const key = await mintAccount(ctx);
  const batch = await call(ctx, 'POST', 'wallets/batch', {
    bearer: key,
    body: { items: [{ type: 'operational' }, { type: 'trading' }, { type: 'treasury' }] },
  });
  assert.equal(batch.status, 201, JSON.stringify(batch.value));
  const created = (batch.value as { wallets: Array<{ recovery: RecoveryField }> }).wallets
    ?? (batch.value as unknown as Array<{ recovery: RecoveryField }>);
  const list = Array.isArray(created) ? created : [];
  assert.equal(list.length, 3);
  for (const w of list) assert.equal(w.recovery.status, 'bound');

  const fam = await call(ctx, 'POST', 'hd-families', { bearer: key, body: { label: 'Enforcement family' } });
  assert.equal(fam.status, 201, JSON.stringify(fam.value));
  const family = fam.value as { id: string };
  const child = await call(ctx, 'POST', `hd-families/${family.id}/children`, { bearer: key, body: { label: 'child zero' } });
  assert.equal(child.status, 201, JSON.stringify(child.value));
  const cv = child.value as { id: string; recovery?: RecoveryField };
  const read = await call(ctx, 'GET', `wallets/${cv.id}`, { bearer: key });
  assert.equal(((read.value as { recovery: RecoveryField }).recovery ?? cv.recovery)?.status, 'bound', 'the HD child is born bound');
});

test('enforcement: the engine recovery key exports (master only) and actually recovers the account', async () => {
  const { ctx } = makeCtx();
  const res = await call(ctx, 'POST', 'signup', { body: { name: 'Engine Recovery Agent' }, ip: '203.0.113.40' });
  assert.equal(res.status, 201, JSON.stringify(res.value));
  const v = res.value as { account_id: string; api_key: string; recovery_wallet: string; recovery_source: string };
  assert.equal(v.recovery_source, 'engine');
  assert.ok(v.recovery_wallet, 'signup returns the engine-bound recovery wallet');

  // Wrong confirm refuses; a pair key refuses (master only).
  const badConfirm = await call(ctx, 'POST', 'account/recovery-wallet/export', { bearer: v.api_key, body: { confirm: 'NOPE' } });
  assert.equal(badConfirm.status, 400);
  const pair = await call(ctx, 'POST', 'api-keys', { bearer: v.api_key, body: { kind: 'secret', mode: 'live' } });
  assert.equal(pair.status, 201, JSON.stringify(pair.value));
  const pairKey = (pair.value as { api_key: string }).api_key;
  assert.ok(pairKey, 'a live pair key was minted');
  const pairTry = await call(ctx, 'POST', 'account/recovery-wallet/export', { bearer: pairKey, body: { confirm: 'EXPORT' } });
  assert.equal(pairTry.status, 403, JSON.stringify(pairTry.value));
  assert.equal((pairTry.value as { code: string }).code, 'RECOVERY_EXPORT_FORBIDDEN');

  // The export is the bound wallet's real key.
  const exp = await call(ctx, 'POST', 'account/recovery-wallet/export', { bearer: v.api_key, body: { confirm: 'EXPORT' } });
  assert.equal(exp.status, 200, JSON.stringify(exp.value));
  const ev = exp.value as { address: string; secret_key: { base58: string; keypair_json: number[] } };
  assert.equal(ev.address, v.recovery_wallet);
  const secret = base58Decode(ev.secret_key.base58);
  assert.equal(secret.length, 64);
  const derived = base58Encode(ed25519.getPublicKey(secret.slice(0, 32)));
  assert.equal(derived, v.recovery_wallet, 'the exported key controls the bound recovery address');

  // Lose the master key; recover with the exported recovery key.
  const ch = await call(ctx, 'POST', 'account/recover/challenge', { body: { account_id: v.account_id }, ip: '203.0.113.41' });
  assert.equal(ch.status, 201, JSON.stringify(ch.value));
  const cv = ch.value as { challenge_id: string; message: string; recovery_wallet: string };
  assert.equal(cv.recovery_wallet, v.recovery_wallet);
  const signature = base58Encode(ed25519.sign(new TextEncoder().encode(cv.message), secret.slice(0, 32)));
  const redeem = await call(ctx, 'POST', 'account/recover', {
    body: { account_id: v.account_id, challenge_id: cv.challenge_id, signature },
    ip: '203.0.113.41',
  });
  assert.equal(redeem.status, 200, JSON.stringify(redeem.value));
  const newKey = (redeem.value as { api_key: string }).api_key;
  assert.notEqual(newKey, v.api_key);
  const oldUse = await call(ctx, 'GET', 'usage', { bearer: v.api_key, ip: '203.0.113.41' });
  assert.equal(oldUse.status, 401);
  const newUse = await call(ctx, 'GET', 'usage', { bearer: newKey, ip: '203.0.113.41' });
  assert.equal(newUse.status, 200);
});

test('enforcement: owner binding replaces the engine key; unbind falls back, never naked', async () => {
  const { ctx } = makeCtx();
  const key = await mintAccount(ctx);
  const bind = await call(ctx, 'POST', 'account/recovery-wallet', { bearer: key, body: { address: OWNER_WALLET } });
  assert.equal(bind.status, 200, JSON.stringify(bind.value));
  assert.equal((bind.value as { source: string }).source, 'owner');
  const exp = await call(ctx, 'POST', 'account/recovery-wallet/export', { bearer: key, body: { confirm: 'EXPORT' } });
  assert.equal(exp.status, 409, 'the engine key is destroyed when the owner binds their own');
  assert.equal((exp.value as { code: string }).code, 'RECOVERY_KEY_NOT_HELD');

  const unbind = await call(ctx, 'POST', 'account/recovery-wallet', { bearer: key, body: { address: null } });
  assert.equal(unbind.status, 200, JSON.stringify(unbind.value));
  const uv = unbind.value as { recovery_wallet: string; source: string };
  assert.equal(uv.source, 'engine', 'unbinding the owner wallet falls back to the engine binding in the same act');
  assert.ok(uv.recovery_wallet && uv.recovery_wallet !== OWNER_WALLET);

  const unbindEngine = await call(ctx, 'POST', 'account/recovery-wallet', { bearer: key, body: { address: null } });
  assert.equal(unbindEngine.status, 409);
  assert.equal((unbindEngine.value as { code: string }).code, 'RECOVERY_UNBIND_REFUSED');
});

test('enforcement: owner-supplied recovery at signup is never overridden by the engine', async () => {
  const { ctx } = makeCtx();
  const res = await call(ctx, 'POST', 'signup', { body: { name: 'Owner Bound Agent', recovery_address: OWNER_WALLET }, ip: '203.0.113.42' });
  assert.equal(res.status, 201, JSON.stringify(res.value));
  const v = res.value as { recovery_wallet: string; recovery_source: string };
  assert.equal(v.recovery_wallet, OWNER_WALLET);
  assert.equal(v.recovery_source, 'owner');
});

test('enforcement: the sweep binds a deliberately-stripped legacy account and stamps its wallets', async () => {
  const { ctx, db } = makeCtx();
  const key = await mintAccount(ctx);
  const w = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'trading' } });
  assert.equal(w.status, 201);
  const wid = (w.value as { id: string }).id;
  // Simulate the pre-enforcement world: no binding, no field.
  db.prepare(`UPDATE accounts SET recoveryAddress = NULL, recoverySecretPacket = NULL, recoverySource = NULL`).run();
  db.prepare(`UPDATE wallets SET meta = '{}' WHERE id = ?`).run(wid);
  const before = await call(ctx, 'GET', `wallets/${wid}`, { bearer: key });
  assert.equal((before.value as { recovery: RecoveryField }).recovery.status, 'unbound', 'the stripped wallet reads naked before the sweep');

  const applied = await sweepRecoveryBindings(ctx, Date.now());
  assert.ok(applied >= 2, `sweep applied the account binding + the wallet stamp (got ${applied})`);
  const after = await call(ctx, 'GET', `wallets/${wid}`, { bearer: key });
  const rv = (after.value as { recovery: RecoveryField }).recovery;
  assert.equal(rv.status, 'bound');
  assert.equal(typeof rv.bound_at, 'number');
  const events = db.prepare(`SELECT event FROM audit WHERE walletId = ? AND event = 'recovery.auto_bound'`).all(wid) as Array<{ event: string }>;
  assert.equal(events.length, 1, 'the self-healing stamp is on the audit chain');
  const acct = db.prepare(`SELECT recoverySource FROM accounts`).all() as Array<{ recoverySource: string }>;
  assert.equal(acct[0].recoverySource, 'engine');
});
