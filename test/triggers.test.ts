// Agent triggers (2026-12-24): per-wallet webhook triggers with
// SIGNED deliveries. The scheme is HYBRID (the architect's
// correction): a SHA-256 payload digest (Coffer-Payload-SHA256 —
// integrity check, content fingerprint, dedup key) authenticated
// by an ML-DSA-65 signature (FIPS 204 — the house's
// post-quantum scheme, the one the audit checkpoints use), with
// the digest itself inside the signed bytes. This battery
// proves: the registration lifecycle (the trigger's public key
// is published on the record, no secret exists anywhere — no
// shared secret, no secret field on any read, the private key
// never leaves the engine); a detected deposit fires a delivery
// whose digest matches its body and whose ML-DSA-65 signature
// verifies against the published public key by the documented
// recipe — and a tampered body fails the digest check, and a
// forged digest fails the signature, and a replayed delivery id
// (the nonce) is rejected by the receiver's seen-set, and no
// HMAC-as-signature header shape remains anywhere; the restored
// general-purpose hmacSha256Hex primitive is exercised by its
// own unit test (it is a library utility, NOT the delivery
// scheme); pause and kill stop deliveries cold; a failing
// endpoint retries on the backoff ladder and dead-letters on
// the record (trigger.dead_letter chained) instead of dropping
// silently; rotation mints a fresh keypair for new deliveries
// while a delivery still in flight keeps verifying under the
// retired public key until it settles, after which the retired
// key leaves the record.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import { hmacSha256Hex, sha256hex } from '../src/crypto.js';
import {
  handleApi,
  initSchema,
  processTriggerRetries,
  resetRpcPool,
  clearBalanceCache,
  type ApiRequest,
  type HandlerContext,
} from '../src/handler.js';

const OPERATOR = 'test-operator-token';
const HOOK_URL = 'https://agent.example/coffer-triggers';

// FIPS 204 ML-DSA-65 wire sizes — the receiver pins them so a
// 32-byte HMAC can never sneak back in AS the signature.
const ML_DSA65_PUBLIC_KEY_BYTES = 1952;
const ML_DSA65_SIGNATURE_BYTES = 3309;

const state = {
  watched: '',
  sigs: [] as Array<{ signature: string; blockTime: number }>,
  receiverMode: 'ok' as 'ok' | 'fail500' | 'throw',
  calls: [] as Array<{ headers: Record<string, string>; body: string }>,
};

const SIG_A = 'trigDepA11111111111111111111111111111111111111111111111111111111111111';
const SIG_B = 'trigDepB22222222222222222222222222222222222222222222222222222222222222';

function jsonRes(status: number, obj: unknown): Response {
  return new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json' } });
}

function rpcFor(method: string, params: unknown[]): unknown {
  switch (method) {
    case 'getBalance': return { context: { slot: 1 }, value: 5_000_000 };
    case 'getTokenAccountsByOwner': return { context: { slot: 1 }, value: [] };
    case 'getSignaturesForAddress': {
      if (String(params[0]) !== state.watched) return [];
      return state.sigs.map((s) => ({ signature: s.signature, err: null, blockTime: s.blockTime }));
    }
    case 'getTransaction': {
      const sig = String(params[0]);
      const found = state.sigs.find((s) => s.signature === sig);
      if (!found) return null;
      return {
        meta: {
          preBalances: [10_000_000_000, 0],
          postBalances: [9_995_000_000, 5_000_000],
          preTokenBalances: [], postTokenBalances: [],
        },
        transaction: { message: { accountKeys: [{ pubkey: 'SenderAddr1111111111111111111111111111111111' }, { pubkey: state.watched }] } },
      };
    }
    default: return null;
  }
}

const stubFetch = (async (input: unknown, init?: { body?: unknown; headers?: Record<string, string> }) => {
  const url = String(input);
  if (url === HOOK_URL) {
    state.calls.push({ headers: init?.headers ?? {}, body: typeof init?.body === 'string' ? init.body : '' });
    if (state.receiverMode === 'throw') throw new Error('connection refused');
    if (state.receiverMode === 'fail500') return jsonRes(500, { error: 'receiver down' });
    return jsonRes(200, { ok: true });
  }
  const bodyText = typeof init?.body === 'string' ? init.body : '';
  let parsed: { method?: string; params?: unknown[]; id?: unknown } | Array<{ method: string; params?: unknown[]; id?: unknown }> | null = null;
  try { parsed = JSON.parse(bodyText); } catch { /* not json */ }
  if (Array.isArray(parsed)) {
    return jsonRes(200, parsed.map((r) => ({ jsonrpc: '2.0', id: r.id ?? 1, result: rpcFor(r.method, r.params ?? []) })));
  }
  if (parsed && typeof parsed === 'object' && parsed.method) {
    return jsonRes(200, { jsonrpc: '2.0', id: parsed.id ?? 1, result: rpcFor(String(parsed.method), parsed.params ?? []) });
  }
  return jsonRes(200, {});
}) as unknown as typeof fetch;

function makeCtx(): { ctx: HandlerContext; db: DatabaseSync } {
  resetRpcPool();
  clearBalanceCache();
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
    sql, masterSecret: 'trigger-test-master', operatorKey: OPERATOR,
    fetchFn: stubFetch, dekCache: new Map(), purseSecret: '', relayUrl: 'https://relay.test',
  };
  return { ctx, db };
}

async function call(ctx: HandlerContext, method: string, path: string, opts: { body?: unknown; bearer?: string | null; query?: Record<string, string> } = {}) {
  const req: ApiRequest = {
    method, segments: path.split('/').filter(Boolean),
    body: opts.body ?? null,
    bearer: opts.bearer === undefined ? OPERATOR : opts.bearer,
    ip: '203.0.113.9', query: opts.query ?? {}, idempotencyKey: null,
  };
  return handleApi(ctx, req);
}

async function mintAccount(ctx: HandlerContext): Promise<string> {
  const res = await call(ctx, 'POST', 'keys', { body: { account: 'Trigger Test' } });
  assert.equal(res.status, 201, JSON.stringify(res.value));
  return (res.value as { api_key: string }).api_key;
}

async function mintWallet(ctx: HandlerContext, key: string): Promise<{ id: string; address: string }> {
  const created = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'trading', network: 'devnet' } });
  assert.equal(created.status, 201, JSON.stringify(created.value));
  return created.value as { id: string; address: string };
}

interface TriggerViewShape {
  id: string; status: string; signing_algorithm: string;
  public_key: string; public_key_fingerprint: string;
  key_generation: number; previous_public_key: string | null;
}

/** The documented HYBRID verification recipe, implemented the
 *  way a receiving agent would — with node:crypto's SHA-256 and
 *  the ML-DSA-65 primitive directly, NOT through Coffer's own
 *  helpers: step 1, the Coffer-Payload-SHA256 digest must equal
 *  SHA-256 of the raw body; step 2, parse t/v1, pin the
 *  algorithm header and the FIPS 204 signature size, and verify
 *  "<t>.<delivery-id>.<payload-sha256-hex>.<raw body>" against
 *  the trigger's published public key; then the replay check
 *  against the seen delivery-id set. */
function verifyDelivery(publicKeyB64: string, headers: Record<string, string>, rawBody: string, seen: Set<string>): 'ok' | 'bad_digest' | 'bad_signature' | 'replay' {
  assert.equal(headers['coffer-signature-alg'], 'ML-DSA-65', 'the algorithm header names ML-DSA-65');
  const sigHeader = headers['coffer-signature'] ?? '';
  assert.ok(!/^t=\d+,v1=[0-9a-f]{64}$/.test(sigHeader), 'no HMAC-as-signature header shape remains');
  const digest = headers['coffer-payload-sha256'] ?? '';
  assert.ok(/^[0-9a-f]{64}$/.test(digest), 'the payload digest header is a SHA-256 hex digest');
  if (createHash('sha256').update(rawBody).digest('hex') !== digest) return 'bad_digest';
  const m = /^t=(\d+),v1=([A-Za-z0-9+/=]+)$/.exec(sigHeader);
  assert.ok(m, `signature header shape: ${sigHeader.slice(0, 40)}…`);
  const [, t, v1] = m;
  const signature = Buffer.from(v1, 'base64');
  assert.equal(signature.length, ML_DSA65_SIGNATURE_BYTES, 'a full ML-DSA-65 signature, not a 32-byte MAC');
  const deliveryId = headers['coffer-delivery-id'];
  assert.ok(deliveryId, 'delivery id header present');
  const publicKey = new Uint8Array(Buffer.from(publicKeyB64, 'base64'));
  assert.equal(publicKey.length, ML_DSA65_PUBLIC_KEY_BYTES, 'an ML-DSA-65 public key');
  let ok = false;
  try {
    ok = ml_dsa65.verify(new Uint8Array(signature), new TextEncoder().encode(`${t}.${deliveryId}.${digest}.${rawBody}`), publicKey);
  } catch { ok = false; }
  if (!ok) return 'bad_signature';
  if (seen.has(deliveryId)) return 'replay';
  seen.add(deliveryId);
  return 'ok';
}

function auditEvents(db: DatabaseSync, event: string): Array<{ detail: Record<string, unknown> }> {
  const rows = db.prepare(`SELECT detail FROM audit WHERE event = ? ORDER BY id`).all(event) as unknown as { detail: string }[];
  return rows.map((r) => ({ detail: JSON.parse(r.detail) as Record<string, unknown> }));
}

test('triggers: registration lifecycle — ML-DSA-65 public key published, no secret anywhere, lifecycle chained', async () => {
  state.calls = []; state.receiverMode = 'ok';
  const { ctx, db } = makeCtx();
  const key = await mintAccount(ctx);
  const w = await mintWallet(ctx, key);

  const created = await call(ctx, 'POST', 'triggers', {
    bearer: key,
    body: { url: HOOK_URL, wallet_id: w.id, events: ['deposit.detected', 'wallet.frozen'] },
  });
  assert.equal(created.status, 201, JSON.stringify(created.value));
  const cv = created.value as { trigger: TriggerViewShape } & Record<string, unknown>;
  assert.ok(!('secret' in cv), 'the create answer carries no secret — there is none');
  assert.equal(cv.trigger.signing_algorithm, 'ML-DSA-65');
  assert.equal(cv.trigger.key_generation, 1);
  assert.equal(cv.trigger.previous_public_key, null);
  const publicKey = Buffer.from(cv.trigger.public_key, 'base64');
  assert.equal(publicKey.length, ML_DSA65_PUBLIC_KEY_BYTES, 'the published key is an ML-DSA-65 public key');
  const fingerprint = `sha256:${createHash('sha256').update(publicKey).digest('hex').slice(0, 16)}`;
  assert.equal(cv.trigger.public_key_fingerprint, fingerprint, 'the fingerprint is the public key\'s SHA-256');
  assert.equal(cv.trigger.status, 'active');
  const triggerId = cv.trigger.id;

  const listed = await call(ctx, 'GET', 'triggers', { bearer: key });
  assert.equal(listed.status, 200);
  const listedTrigger = (listed.value as { triggers: TriggerViewShape[] }).triggers[0];
  assert.equal(listedTrigger.public_key, cv.trigger.public_key, 'reads publish the same public key');
  assert.ok(!('secret_fingerprint' in listedTrigger) && !('secret_set' in listedTrigger), 'no secret-shaped fields on reads');
  const got = await call(ctx, 'GET', `triggers/${triggerId}`, { bearer: key });
  assert.equal(got.status, 200);
  assert.equal((got.value as { trigger: TriggerViewShape }).trigger.public_key, cv.trigger.public_key);

  const registered = auditEvents(db, 'trigger.registered');
  assert.equal(registered.length, 1);
  assert.equal(registered[0].detail.signing_algorithm, 'ML-DSA-65');
  assert.equal(registered[0].detail.public_key_fingerprint, fingerprint, 'the chain carries the fingerprint, never key material');
  assert.ok(!JSON.stringify(registered).includes(cv.trigger.public_key), 'not even the public key is duplicated onto the chain');

  const badEvent = await call(ctx, 'POST', 'triggers', { bearer: key, body: { url: HOOK_URL, events: ['wallet.exploded'] } });
  assert.equal(badEvent.status, 400, 'unknown events refuse by name');
  const badUrl = await call(ctx, 'POST', 'triggers', { bearer: key, body: { url: 'ftp://nope.example/x' } });
  assert.equal(badUrl.status, 400, 'non-http(s) endpoints refuse');
  const foreign = await call(ctx, 'POST', 'triggers', { bearer: key, body: { url: HOOK_URL, wallet_id: 'wal_doesnotexist000' } });
  assert.ok(foreign.status >= 400, 'a wallet the account does not own refuses');

  const otherKey = await mintAccount(ctx);
  const alien = await call(ctx, 'GET', `triggers/${triggerId}`, { bearer: otherKey });
  assert.equal(alien.status, 404, 'another account cannot read the trigger');

  const paused = await call(ctx, 'POST', `triggers/${triggerId}/pause`, { bearer: key, body: {} });
  assert.equal((paused.value as { trigger: { status: string } }).trigger.status, 'paused');
  const resumed = await call(ctx, 'POST', `triggers/${triggerId}/resume`, { bearer: key, body: {} });
  assert.equal((resumed.value as { trigger: { status: string } }).trigger.status, 'active');
  assert.equal(auditEvents(db, 'trigger.registered').length, 1);
  assert.equal(auditEvents(db, 'trigger.paused').length, 1);
  assert.equal(auditEvents(db, 'trigger.resumed').length, 1);

  const killed = await call(ctx, 'POST', `triggers/${triggerId}/kill`, { bearer: key, body: {} });
  assert.equal((killed.value as { trigger: { status: string } }).trigger.status, 'killed');
  const revive = await call(ctx, 'POST', `triggers/${triggerId}/resume`, { bearer: key, body: {} });
  assert.equal(revive.status, 409, 'a kill is final');
  assert.equal(auditEvents(db, 'trigger.killed').length, 1);
});

test('crypto: the restored general-purpose primitives — sha256hex and hmacSha256Hex — are correct library utilities', () => {
  // SHA-256 known-answer vectors (FIPS 180-4 examples).
  assert.equal(sha256hex(''), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  assert.equal(sha256hex('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  assert.equal(sha256hex(new TextEncoder().encode('abc')), sha256hex('abc'), 'bytes and string inputs agree');
  // HMAC-SHA-256 known-answer vector (RFC 4231, test case 2) —
  // the restored primitive is a general library utility of the
  // shared crypto module, NOT the trigger delivery scheme
  // (deliveries are hybrid: SHA-256 digest + ML-DSA-65).
  assert.equal(
    hmacSha256Hex('Jefe', 'what do ya want for nothing?'),
    '5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843',
  );
  // And it agrees with node:crypto on an arbitrary input.
  const key = 'some-caller-key';
  const data = '{"any":"caller payload"}';
  assert.equal(hmacSha256Hex(key, data), createHmac('sha256', key).update(data).digest('hex'));
});

test('triggers: a detected deposit fires a hybrid delivery — digest present and correct, ML-DSA-65 signature verifies; tamper and replay fail', async () => {
  state.calls = []; state.receiverMode = 'ok';
  state.sigs = [{ signature: SIG_A, blockTime: 1_700_000_050 }];
  const { ctx, db } = makeCtx();
  const key = await mintAccount(ctx);
  const w = await mintWallet(ctx, key);
  state.watched = w.address;

  const created = await call(ctx, 'POST', 'triggers', {
    bearer: key, body: { url: HOOK_URL, wallet_id: w.id },
  });
  assert.equal(created.status, 201, JSON.stringify(created.value));
  const triggerId = (created.value as { trigger: TriggerViewShape }).trigger.id;
  const publicKey = (created.value as { trigger: TriggerViewShape }).trigger.public_key;

  const sync = await call(ctx, 'POST', `wallets/${w.id}/deposits/sync`, { bearer: key, body: {} });
  assert.equal(sync.status, 200, JSON.stringify(sync.value));
  const sv = sync.value as { detected: number; triggers?: { fired: number; delivered: number; failed: number } };
  assert.equal(sv.detected, 1);
  assert.deepEqual(sv.triggers, { fired: 1, delivered: 1, failed: 0 });

  assert.equal(state.calls.length, 1, 'exactly one delivery POST');
  assert.equal(state.calls[0].headers['coffer-key-generation'], '1');
  // The hybrid digest header is present and is exactly the
  // SHA-256 of the raw body.
  assert.equal(
    state.calls[0].headers['coffer-payload-sha256'],
    createHash('sha256').update(state.calls[0].body).digest('hex'),
    'Coffer-Payload-SHA256 is the SHA-256 of the raw body',
  );
  const seen = new Set<string>();
  assert.equal(verifyDelivery(publicKey, state.calls[0].headers, state.calls[0].body, seen), 'ok', 'the good hybrid delivery passes both steps');

  // Tamper: one flipped character in the body fails step 1 —
  // the digest no longer matches the body.
  const tampered = state.calls[0].body.replace('deposit.detected', 'deposit.detectee');
  assert.notEqual(tampered, state.calls[0].body);
  assert.equal(verifyDelivery(publicKey, state.calls[0].headers, tampered, new Set()), 'bad_digest', 'a tampered payload fails the digest check');

  // Forge the digest to match the tampered body: step 1 now
  // passes, but the ML-DSA-65 signature — which covers the
  // ORIGINAL digest inside the signed bytes — fails step 2.
  // The digest is authenticated; it cannot be swapped.
  const forgedHeaders = {
    ...state.calls[0].headers,
    'coffer-payload-sha256': createHash('sha256').update(tampered).digest('hex'),
  };
  assert.equal(verifyDelivery(publicKey, forgedHeaders, tampered, new Set()), 'bad_signature', 'a forged digest fails the signature');

  // Replay: the same delivery verbatim a second time is rejected
  // by the receiver's seen-set even though its signature is valid.
  assert.equal(verifyDelivery(publicKey, state.calls[0].headers, state.calls[0].body, seen), 'replay', 'a replayed nonce fails');

  const payload = JSON.parse(state.calls[0].body) as { event: string; wallet_id: string; data: { signature: string } };
  assert.equal(payload.event, 'deposit.detected');
  assert.equal(payload.wallet_id, w.id);
  assert.equal(payload.data.signature, SIG_A);

  const deliveries = await call(ctx, 'GET', `triggers/${triggerId}/deliveries`, { bearer: key });
  const dv = deliveries.value as { deliveries: Array<{ status: string; attempts: number; signing_algorithm: string; key_generation: number }> };
  assert.equal(dv.deliveries.length, 1);
  assert.equal(dv.deliveries[0].status, 'delivered');
  assert.equal(dv.deliveries[0].attempts, 1);
  assert.equal(dv.deliveries[0].signing_algorithm, 'ML-DSA-65');
  assert.equal(dv.deliveries[0].key_generation, 1);
  assert.equal(auditEvents(db, 'trigger.delivered').length, 1, 'the delivery outcome is chained');
});

test('triggers: pause and kill stop deliveries; resume restores them', async () => {
  state.calls = []; state.receiverMode = 'ok';
  const { ctx } = makeCtx();
  const key = await mintAccount(ctx);
  const w = await mintWallet(ctx, key);

  const created = await call(ctx, 'POST', 'triggers', {
    bearer: key, body: { url: HOOK_URL, wallet_id: w.id, events: ['wallet.frozen', 'wallet.thawed'] },
  });
  assert.equal(created.status, 201, JSON.stringify(created.value));
  const triggerId = (created.value as { trigger: TriggerViewShape }).trigger.id;
  const publicKey = (created.value as { trigger: TriggerViewShape }).trigger.public_key;

  await call(ctx, 'POST', `triggers/${triggerId}/pause`, { bearer: key, body: {} });
  const frozen = await call(ctx, 'POST', `wallets/${w.id}/freeze`, { bearer: key, body: {} });
  assert.equal(frozen.status, 200, JSON.stringify(frozen.value));
  assert.equal(state.calls.length, 0, 'paused: the freeze fired nothing');

  await call(ctx, 'POST', `triggers/${triggerId}/resume`, { bearer: key, body: {} });
  const thawed = await call(ctx, 'POST', `wallets/${w.id}/thaw`, { bearer: key, body: {} });
  assert.equal(thawed.status, 200, JSON.stringify(thawed.value));
  assert.equal(state.calls.length, 1, 'resumed: the thaw delivered');
  assert.equal(verifyDelivery(publicKey, state.calls[0].headers, state.calls[0].body, new Set()), 'ok');

  await call(ctx, 'POST', `triggers/${triggerId}/kill`, { bearer: key, body: {} });
  await call(ctx, 'POST', `wallets/${w.id}/freeze`, { bearer: key, body: {} });
  assert.equal(state.calls.length, 1, 'killed: nothing fires again');
});

test('triggers: a failing endpoint retries on the ladder and dead-letters on the record', async () => {
  state.calls = []; state.receiverMode = 'fail500';
  state.sigs = [{ signature: SIG_B, blockTime: 1_700_000_060 }];
  const { ctx, db } = makeCtx();
  const key = await mintAccount(ctx);
  const w = await mintWallet(ctx, key);
  state.watched = w.address;

  const created = await call(ctx, 'POST', 'triggers', {
    bearer: key, body: { url: HOOK_URL, wallet_id: w.id },
  });
  const triggerId = (created.value as { trigger: TriggerViewShape }).trigger.id;

  const sync = await call(ctx, 'POST', `wallets/${w.id}/deposits/sync`, { bearer: key, body: {} });
  assert.equal(sync.status, 200, JSON.stringify(sync.value));
  assert.equal(state.calls.length, 1, 'the first attempt happened at detection');

  const read = async () => {
    const res = await call(ctx, 'GET', `triggers/${triggerId}/deliveries`, { bearer: key });
    return (res.value as { deliveries: Array<{ status: string; attempts: number; last_status: number | null; next_attempt_at: number | null }> }).deliveries[0];
  };
  let d = await read();
  assert.equal(d.status, 'retrying');
  assert.equal(d.attempts, 1);
  assert.equal(d.last_status, 500);
  assert.ok(d.next_attempt_at !== null && d.next_attempt_at > d.attempts, 'a next attempt is scheduled');

  // Walk the ladder: each due pass adds one attempt; the 4th
  // failure dead-letters.
  let now = Date.now();
  for (let i = 2; i <= 4; i++) {
    now += 901_000;
    await processTriggerRetries(ctx, now, 10);
    d = await read();
    assert.equal(d.attempts, i, `attempt ${i} recorded`);
  }
  assert.equal(d.status, 'dead_letter');
  assert.equal(state.calls.length, 4, 'four attempts in total, no more');
  assert.equal(auditEvents(db, 'trigger.dead_letter').length, 1, 'the dead letter is chained, not silent');

  // The endpoint recovers; a fresh event delivers cleanly.
  state.receiverMode = 'ok';
  state.sigs = [{ signature: SIG_A, blockTime: 1_700_000_070 }, { signature: SIG_B, blockTime: 1_700_000_060 }];
  const sync2 = await call(ctx, 'POST', `wallets/${w.id}/deposits/sync`, { bearer: key, body: {} });
  assert.equal(sync2.status, 200, JSON.stringify(sync2.value));
  const after = await call(ctx, 'GET', `triggers/${triggerId}/deliveries`, { bearer: key });
  const rows = (after.value as { deliveries: Array<{ status: string }> }).deliveries;
  assert.ok(rows.some((r) => r.status === 'delivered'), 'the new deposit delivered after recovery');
  assert.equal(auditEvents(db, 'trigger.delivered').length, 1);
});

test('triggers: rotation mints a fresh keypair — in-flight deliveries keep verifying under the retired key', async () => {
  state.calls = []; state.receiverMode = 'ok';
  const { ctx, db } = makeCtx();
  const key = await mintAccount(ctx);
  const w = await mintWallet(ctx, key);

  const created = await call(ctx, 'POST', 'triggers', {
    bearer: key, body: { url: HOOK_URL, wallet_id: w.id, events: ['wallet.frozen', 'wallet.thawed'] },
  });
  assert.equal(created.status, 201, JSON.stringify(created.value));
  const triggerId = (created.value as { trigger: TriggerViewShape }).trigger.id;
  const pk1 = (created.value as { trigger: TriggerViewShape }).trigger.public_key;

  // Delivery 1 settles under generation 1.
  await call(ctx, 'POST', `wallets/${w.id}/freeze`, { bearer: key, body: {} });
  assert.equal(state.calls.length, 1);
  assert.equal(state.calls[0].headers['coffer-key-generation'], '1');
  assert.equal(verifyDelivery(pk1, state.calls[0].headers, state.calls[0].body, new Set()), 'ok');

  // Delivery 2 is born under generation 1 but its first attempt
  // fails — it sits retrying when the rotation happens.
  state.receiverMode = 'fail500';
  await call(ctx, 'POST', `wallets/${w.id}/thaw`, { bearer: key, body: {} });
  assert.equal(state.calls.length, 2, 'the thaw delivery was attempted');
  const ledgerBefore = await call(ctx, 'GET', `triggers/${triggerId}/deliveries`, { bearer: key });
  const inFlight = (ledgerBefore.value as { deliveries: Array<{ status: string; key_generation: number; payload: { event: string } }> })
    .deliveries.find((r) => r.payload.event === 'wallet.thawed');
  assert.ok(inFlight && inFlight.status === 'retrying' && inFlight.key_generation === 1, 'delivery 2 is in flight under generation 1');

  // Rotate: a fresh keypair for new deliveries; the retired
  // public key stays published because delivery 2 is in flight.
  const rotated = await call(ctx, 'POST', `triggers/${triggerId}/rotate-key`, { bearer: key, body: {} });
  assert.equal(rotated.status, 200, JSON.stringify(rotated.value));
  const rv = (rotated.value as { trigger: TriggerViewShape }).trigger;
  assert.equal(rv.key_generation, 2);
  assert.notEqual(rv.public_key, pk1, 'rotation mints a FRESH keypair');
  assert.equal(rv.previous_public_key, pk1, 'the retired public key stays published while its delivery is in flight');
  const pk2 = rv.public_key;
  assert.equal(auditEvents(db, 'trigger.key_rotated').length, 1);
  assert.equal(auditEvents(db, 'trigger.key_rotated')[0].detail.previous_key_kept, true);
  assert.ok(!JSON.stringify(auditEvents(db, 'trigger.key_rotated')).includes(pk2), 'no key material on the chain');

  // The in-flight retry still signs with the RETIRED key and
  // verifies against previous_public_key — and only that key.
  state.receiverMode = 'ok';
  await processTriggerRetries(ctx, Date.now() + 901_000, 10);
  const retryCall = state.calls[state.calls.length - 1];
  assert.equal(retryCall.headers['coffer-delivery-id'], state.calls[1].headers['coffer-delivery-id'], 'the retry is delivery 2');
  assert.equal(retryCall.headers['coffer-key-generation'], '1', 'the retry signs under its birth generation');
  assert.equal(verifyDelivery(pk1, retryCall.headers, retryCall.body, new Set()), 'ok', 'the retired key still verifies its in-flight delivery');
  assert.equal(verifyDelivery(pk2, retryCall.headers, retryCall.body, new Set()), 'bad_signature', 'the new key does not claim the old delivery');

  // Delivery 2 has settled: the retired key leaves the record.
  const after = await call(ctx, 'GET', `triggers/${triggerId}`, { bearer: key });
  const av = (after.value as { trigger: TriggerViewShape }).trigger;
  assert.equal(av.previous_public_key, null, 'the retired key is dropped once its deliveries settle');
  assert.equal(av.key_generation, 2);
  assert.equal(auditEvents(db, 'trigger.key_retired').length, 1, 'the retirement is chained');

  // New deliveries sign under generation 2 only.
  await call(ctx, 'POST', `wallets/${w.id}/freeze`, { bearer: key, body: {} });
  const fresh = state.calls[state.calls.length - 1];
  assert.equal(fresh.headers['coffer-key-generation'], '2');
  assert.equal(verifyDelivery(pk2, fresh.headers, fresh.body, new Set()), 'ok', 'the new key signs new deliveries');
  assert.equal(verifyDelivery(pk1, fresh.headers, fresh.body, new Set()), 'bad_signature', 'the retired key verifies nothing new');
});
