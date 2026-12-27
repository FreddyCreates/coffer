// Coffer — agent return path battery (2026-11-27, agent-first-class
// pass). The master key is hash-only: these tests pin the wallet-
// bound recovery door end to end — bind at signup or while signed
// in, challenge, sign, redeem, rotate — plus every refusal shape:
// unbound account, bad signature, spent challenge, expired
// challenge, wrong-key binding, pair-key-only rotation.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { ed25519 } from '@noble/curves/ed25519.js';
import {
  handleApi,
  initSchema,
  type HandlerContext,
  type SqlExec,
  type ApiRequest,
} from '../src/handler.js';
import { base58Encode, base58Decode, b64 } from '../src/crypto.js';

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

function wallet() {
  const { secretKey, publicKey } = ed25519.keygen();
  return { secretKey, publicKey, address: base58Encode(publicKey) };
}

function sign(secretKey: Uint8Array, message: string): string {
  return base58Encode(ed25519.sign(new TextEncoder().encode(message), secretKey));
}

async function signup(ctx: HandlerContext, ip: string, body: Record<string, unknown> = {}) {
  const res = await call(ctx, 'POST', 'signup', { body: { name: 'Return Path Agent', ...body }, ip });
  assert.equal(res.status, 201, JSON.stringify(res.value));
  return res.value as { account_id: string; api_key: string; recovery_wallet: string | null };
}

test('signup binds a recovery wallet at birth; a bad address is refused by name', async () => {
  const { ctx, db } = makeCtx();
  const w = wallet();
  const v = await signup(ctx, '203.0.113.1', { recovery_address: w.address });
  assert.equal(v.recovery_wallet, w.address);
  const rows = db.prepare(`SELECT recoveryAddress FROM accounts WHERE id = ?`).all(v.account_id) as { recoveryAddress: string }[];
  assert.equal(rows[0].recoveryAddress, w.address);
  const bad = await call(ctx, 'POST', 'signup', { body: { name: 'Bad Addr', recovery_address: 'not-an-address' }, ip: '203.0.113.2' });
  assert.equal(bad.status, 400);
  assert.equal((bad.value as { code: string }).code, 'BAD_RECOVERY_ADDRESS');
});

test('full return: bind while signed in, lose the key, sign the challenge, recover', async () => {
  const { ctx } = makeCtx();
  const w = wallet();
  const v = await signup(ctx, '203.0.113.3');
  // Never-lose-a-wallet enforcement (2026-12-08): the account is born
  // with the engine's recovery wallet bound — never null, never naked.
  assert.ok(typeof v.recovery_wallet === 'string' && v.recovery_wallet.length > 0, 'born bound to the engine recovery wallet');
  assert.notEqual(v.recovery_wallet, w.address);

  // Bind while signed in (the owner's wallet replaces the engine's).
  const bind = await call(ctx, 'POST', 'account/recovery-wallet', { bearer: v.api_key, body: { address: w.address }, ip: '203.0.113.3' });
  assert.equal(bind.status, 200, JSON.stringify(bind.value));
  assert.equal((bind.value as { recovery_wallet: string }).recovery_wallet, w.address);

  // Self view shows the binding.
  const self = await call(ctx, 'GET', 'account', { bearer: v.api_key, ip: '203.0.113.3' });
  assert.equal(self.status, 200);
  assert.equal((self.value as { recovery_wallet: string }).recovery_wallet, w.address);
  assert.equal((self.value as { auth: { master: boolean } }).auth.master, true);

  // Challenge (public, no key).
  const ch = await call(ctx, 'POST', 'account/recover/challenge', { body: { account_id: v.account_id }, ip: '203.0.113.3' });
  assert.equal(ch.status, 201, JSON.stringify(ch.value));
  const cv = ch.value as { challenge_id: string; message: string; recovery_wallet: string };
  assert.equal(cv.recovery_wallet, w.address);
  assert.ok(cv.message.includes(v.account_id));

  // Redeem with the wallet's signature (base58).
  const redeem = await call(ctx, 'POST', 'account/recover', {
    body: { account_id: v.account_id, challenge_id: cv.challenge_id, signature: sign(w.secretKey, cv.message) },
    ip: '203.0.113.3',
  });
  assert.equal(redeem.status, 200, JSON.stringify(redeem.value));
  const newKey = (redeem.value as { api_key: string }).api_key;
  assert.match(newKey, /^sk_wal_[0-9a-f]{48}$/);
  assert.notEqual(newKey, v.api_key);

  // The old key is dead; the new key works.
  const oldUse = await call(ctx, 'GET', 'usage', { bearer: v.api_key, ip: '203.0.113.3' });
  assert.equal(oldUse.status, 401);
  const newUse = await call(ctx, 'GET', 'usage', { bearer: newKey, ip: '203.0.113.3' });
  assert.equal(newUse.status, 200);
});

test('recovery refuses: unbound account, bad signature (challenge spent), spent challenge, expired challenge', async () => {
  const { ctx, db } = makeCtx();
  const w = wallet();
  const stranger = wallet();

  // Unbound: challenge refuses by name. Since the never-lose-a-
  // wallet enforcement (2026-12-08) a bare signup is engine-bound,
  // so the unbound state is constructed by stripping the binding
  // directly — the refusal now guards legacy/stripped records and
  // the sweep is what heals them in production.
  const unbound = await signup(ctx, '203.0.113.4');
  db.prepare(`UPDATE accounts SET recoveryAddress = NULL, recoverySecretPacket = NULL, recoverySource = NULL WHERE id = ?`).run(unbound.account_id);
  const chU = await call(ctx, 'POST', 'account/recover/challenge', { body: { account_id: unbound.account_id }, ip: '203.0.113.4' });
  assert.equal(chU.status, 409);
  assert.equal((chU.value as { code: string }).code, 'RECOVERY_NOT_BOUND');

  // Bound account.
  const v = await signup(ctx, '203.0.113.5', { recovery_address: w.address });

  // Bad signature: refused AND the challenge is spent by the attempt.
  const ch1 = await call(ctx, 'POST', 'account/recover/challenge', { body: { account_id: v.account_id }, ip: '203.0.113.5' });
  const cv1 = ch1.value as { challenge_id: string; message: string };
  const badSig = await call(ctx, 'POST', 'account/recover', {
    body: { account_id: v.account_id, challenge_id: cv1.challenge_id, signature: sign(stranger.secretKey, cv1.message) },
    ip: '203.0.113.5',
  });
  assert.equal(badSig.status, 401);
  assert.equal((badSig.value as { code: string }).code, 'BAD_SIGNATURE');
  const retry = await call(ctx, 'POST', 'account/recover', {
    body: { account_id: v.account_id, challenge_id: cv1.challenge_id, signature: sign(w.secretKey, cv1.message) },
    ip: '203.0.113.5',
  });
  assert.equal(retry.status, 409);
  assert.equal((retry.value as { code: string }).code, 'CHALLENGE_SPENT');

  // Expired: a fresh challenge aged past its TTL in the store.
  const ch2 = await call(ctx, 'POST', 'account/recover/challenge', { body: { account_id: v.account_id }, ip: '203.0.113.5' });
  const cv2 = ch2.value as { challenge_id: string; message: string };
  db.prepare(`UPDATE recovery_challenges SET expiresAt = ? WHERE id = ?`).run(Date.now() - 1000, cv2.challenge_id);
  const expired = await call(ctx, 'POST', 'account/recover', {
    body: { account_id: v.account_id, challenge_id: cv2.challenge_id, signature: sign(w.secretKey, cv2.message) },
    ip: '203.0.113.5',
  });
  assert.equal(expired.status, 410);
  assert.equal((expired.value as { code: string }).code, 'CHALLENGE_EXPIRED');

  // Base64 signatures are accepted too.
  const ch3 = await call(ctx, 'POST', 'account/recover/challenge', { body: { account_id: v.account_id }, ip: '203.0.113.5' });
  const cv3 = ch3.value as { challenge_id: string; message: string };
  const sigB64 = b64(ed25519.sign(new TextEncoder().encode(cv3.message), w.secretKey));
  const ok = await call(ctx, 'POST', 'account/recover', {
    body: { account_id: v.account_id, challenge_id: cv3.challenge_id, signature: sigB64 },
    ip: '203.0.113.5',
  });
  assert.equal(ok.status, 200, JSON.stringify(ok.value));
});

test('binding rules: pair keys — live secret may bind, test secret may not; unbind works', async () => {
  const { ctx } = makeCtx();
  const w = wallet();
  const v = await signup(ctx, '203.0.113.6');

  const mintLive = await call(ctx, 'POST', 'api-keys', { bearer: v.api_key, body: { kind: 'secret', mode: 'live', name: 'live pair' }, ip: '203.0.113.6' });
  assert.equal(mintLive.status, 201, JSON.stringify(mintLive.value));
  const liveKey = (mintLive.value as { api_key: string }).api_key;
  const bindLive = await call(ctx, 'POST', 'account/recovery-wallet', { bearer: liveKey, body: { address: w.address }, ip: '203.0.113.6' });
  assert.equal(bindLive.status, 200, JSON.stringify(bindLive.value));

  const mintTest = await call(ctx, 'POST', 'api-keys', { bearer: v.api_key, body: { kind: 'secret', mode: 'test', name: 'test pair' }, ip: '203.0.113.6' });
  const testKey = (mintTest.value as { api_key: string }).api_key;
  const bindTest = await call(ctx, 'POST', 'account/recovery-wallet', { bearer: testKey, body: { address: w.address }, ip: '203.0.113.6' });
  assert.equal(bindTest.status, 403, JSON.stringify(bindTest.value));

  const unbind = await call(ctx, 'POST', 'account/recovery-wallet', { bearer: v.api_key, body: { address: null }, ip: '203.0.113.6' });
  assert.equal(unbind.status, 200);
  // Enforcement: unbinding the owner's wallet rebinds the engine
  // default in the same act — the account is never left naked.
  const fallback = (unbind.value as { recovery_wallet: string; recovery_source: string });
  assert.ok(typeof fallback.recovery_wallet === 'string' && fallback.recovery_wallet.length > 0, 'the engine fallback is bound');
  assert.notEqual(fallback.recovery_wallet, w.address);
  assert.equal(fallback.recovery_source, 'engine');
  const self = await call(ctx, 'GET', 'account', { bearer: v.api_key, ip: '203.0.113.6' });
  assert.equal((self.value as { recovery_wallet: string }).recovery_wallet, fallback.recovery_wallet);
});

test('rotate-key: master rotates, old dies, pair keys survive; pair key alone cannot rotate', async () => {
  const { ctx } = makeCtx();
  const v = await signup(ctx, '203.0.113.7');
  const mint = await call(ctx, 'POST', 'api-keys', { bearer: v.api_key, body: { kind: 'secret', mode: 'live', name: 'survivor' }, ip: '203.0.113.7' });
  const liveKey = (mint.value as { api_key: string }).api_key;

  const pairRotate = await call(ctx, 'POST', 'account/rotate-key', { bearer: liveKey, body: {}, ip: '203.0.113.7' });
  assert.equal(pairRotate.status, 403);
  assert.equal((pairRotate.value as { code: string }).code, 'ROTATE_FORBIDDEN');

  const rot = await call(ctx, 'POST', 'account/rotate-key', { bearer: v.api_key, body: {}, ip: '203.0.113.7' });
  assert.equal(rot.status, 200, JSON.stringify(rot.value));
  const newKey = (rot.value as { api_key: string }).api_key;
  const oldUse = await call(ctx, 'GET', 'usage', { bearer: v.api_key, ip: '203.0.113.7' });
  assert.equal(oldUse.status, 401);
  const newUse = await call(ctx, 'GET', 'usage', { bearer: newKey, ip: '203.0.113.7' });
  assert.equal(newUse.status, 200);
  // The pair key minted before the rotation still works.
  const pairUse = await call(ctx, 'GET', 'account', { bearer: liveKey, ip: '203.0.113.7' });
  assert.equal(pairUse.status, 200, JSON.stringify(pairUse.value));
});

test('discovery carries the return path', async () => {
  const { ctx } = makeCtx();
  const res = await call(ctx, 'GET', '.well-known/coffer.json', { ip: '203.0.113.8' });
  assert.equal(res.status, 200);
  const v = res.value as { account?: { return_path?: { wallet_recovery?: string } }; signup?: { body?: { recovery_address?: string } } };
  assert.ok(v.account?.return_path?.wallet_recovery?.includes('/v1/account/recover'), 'discovery names the recover doors');
  assert.ok(v.signup?.body?.recovery_address, 'signup body names recovery_address');
  // base58 sanity for the test helper itself (decode of the bound form).
  const w = wallet();
  assert.equal(base58Decode(w.address).length, 32);
});
