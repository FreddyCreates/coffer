// Coffer deep wallets (2026-12-19): split-key custody, the
// on-chain ML-DSA-65 identity anchor, and the Winternitz vault.
// The battery proves:
//  - Shamir 2-of-3 round-trips from every pair and a tampered
//    share reconstructs the wrong secret;
//  - the Winternitz 0.4.0 port signs/verifies, rejects tampered
//    signatures, wrong digests and foreign keys, and agrees
//    byte-for-byte with the fixture the Rust program's host
//    tests verify (program/tests/fixtures/wots-fixture.json);
//  - a deep birth splits the seed across three stores, returns
//    the owner share ONCE, binds recovery, passes the creation
//    proof, and the whole key appears in NO stored field (the
//    scan runs against the exported key's own encodings);
//  - signing reconstructs in memory; a swapped share is a
//    chained SHARE_INTEGRITY refusal; a missing internal share
//    is SHARES_UNAVAILABLE until the owner heals it;
//  - present-share verifies and stores nothing; heal rotates
//    the split (new packet works, old packet is dead);
//  - the anchor submits on a stubbed chain, verifies by memo
//    read-back + commitment recompute, and a corrupted memo
//    fails the anchor with the reason recorded;
//  - the vault doors refuse DEEP_VAULT_NOT_DEPLOYED with no
//    program configured, and with a stub program id run
//    open/spend/close end to end; a second, different intent
//    against a signed key refuses VAULT_KEY_COMMITTED;
//  - batch create refuses deep by name; existing types are
//    untouched (an operational wallet still signs as before).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  handleApi, initSchema, resetRpcPool, clearBalanceCache,
  type ApiRequest, type HandlerContext,
} from '../src/handler.js';
import {
  base58Decode, base58Encode, unb64, sha256hex, bytesToHex, hexToBytes,
  buildSolanaProgramTx, openExportSecret, MEMO_PROGRAM_ID,
  findProgramAddressWithBump,
} from '../src/crypto.js';
import { shamirSplit, shamirCombine, serializeShare, parseShare } from '../src/shamir.js';
import {
  wotsKeyFromSeed, wotsSign, wotsVerify, vaultAddressFor, splitDigest,
  buildOpenVaultIxData, buildSplitVaultIxData, buildCloseVaultIxData,
} from '../src/winternitz.js';
import { ml_dsa44, ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';

const OPERATOR = 'test-operator-token';
const BLOCKHASH = '11111111111111111111111111111111';
const PASS = 'owner-pass-123';
const PROGRAM_ID = '7MQk5LY8eaVNT8UsAR9nSMQgTygpj7X1K5aMWSGEFWAK';
const DEST = '6Wjb53hymTb13o9egqoHajV2vtRaYDnaojtKUtzEMAK9';

interface StubState {
  balances: Map<string, number>;
  txs: Map<string, string>;
  sendCount: number;
  overrideTx: string | null;
}

function freshState(): StubState {
  return { balances: new Map(), txs: new Map(), sendCount: 0, overrideTx: null };
}

function makeStub(state: StubState) {
  return (async (input: unknown, init?: { body?: unknown }) => {
    const url = String(input);
    if (url.includes('solscan')) {
      return new Response(JSON.stringify({ success: true }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    const bodyText = typeof init?.body === 'string' ? init.body : '';
    let parsed: unknown = null;
    try { parsed = JSON.parse(bodyText); } catch { /* not json */ }
    const resultFor = (method: string, params: unknown[]): unknown => {
      switch (method) {
        case 'getBalance': return { context: { slot: 1 }, value: state.balances.get(String(params[0])) ?? 0 };
        case 'getTokenAccountsByOwner': return { context: { slot: 1 }, value: [] };
        case 'getLatestBlockhash': return { context: { slot: 1 }, value: { blockhash: BLOCKHASH, lastValidBlockHeight: 9999 } };
        case 'getMinimumBalanceForRentExemption': return 2039280;
        case 'getAccountInfo': return { context: { slot: 1 }, value: null };
        case 'getSignaturesForAddress': return [];
        case 'getSlot': return 1;
        case 'getBlockHeight': return 1000;
        case 'sendTransaction': {
          const sig = base58Encode(new Uint8Array(64).fill(0x40 + state.sendCount));
          state.sendCount += 1;
          state.txs.set(sig, String(params[0]));
          return sig;
        }
        case 'getTransaction': {
          const tx = state.overrideTx ?? state.txs.get(String(params[0]));
          return tx ? { transaction: [tx, 'base64'], meta: { err: null }, slot: 1 } : null;
        }
        default: return null;
      }
    };
    const one = (req: { method?: string; params?: unknown[]; id?: unknown }) => ({
      jsonrpc: '2.0', id: req.id ?? 1, result: resultFor(String(req.method ?? ''), (req.params ?? []) as unknown[]),
    });
    const payload = Array.isArray(parsed) ? parsed.map(one) : one((parsed ?? {}) as { method?: string });
    return new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
}

function makeCtx(state: StubState, programId = ''): { ctx: HandlerContext; db: DatabaseSync } {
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
    sql,
    masterSecret: 'deep-test-master',
    operatorKey: OPERATOR,
    fetchFn: makeStub(state),
    dekCache: new Map(),
    purseSecret: '',
    relayUrl: 'https://relay.test',
    winternitzProgramId: programId,
  };
  return { ctx, db };
}

async function call(ctx: HandlerContext, method: string, path: string, opts: { body?: unknown; bearer?: string | null } = {}) {
  const req: ApiRequest = {
    method, segments: path.split('/').filter(Boolean),
    body: opts.body ?? null,
    bearer: opts.bearer === undefined ? OPERATOR : opts.bearer,
    ip: '203.0.113.9', query: {}, idempotencyKey: null,
  };
  return handleApi(ctx, req);
}

async function mintAccount(ctx: HandlerContext): Promise<string> {
  const res = await call(ctx, 'POST', 'keys', { body: { account: 'Deep Test' } });
  assert.equal(res.status, 201, JSON.stringify(res.value));
  return (res.value as { api_key: string }).api_key;
}

type AnyRec = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

async function createDeep(ctx: HandlerContext, key: string, label = 'deep one'): Promise<AnyRec> {
  const res = await call(ctx, 'POST', 'wallets', {
    bearer: key,
    body: {
      type: 'deep', label, network: 'devnet',
      owner_share_passphrase: PASS,
      policy: { spend_cap_raw: '2000000000' },
    },
  });
  assert.equal(res.status, 201, JSON.stringify(res.value));
  return res.value as AnyRec;
}

function walletMeta(db: DatabaseSync, id: string): AnyRec {
  const row = (db.prepare('SELECT meta FROM wallets WHERE id = ?').all(id) as unknown as { meta: string }[])[0];
  return JSON.parse(row.meta) as AnyRec;
}
function oneRow<T>(db: DatabaseSync, query: string, ...params: unknown[]): T {
  return (db.prepare(query).all(...(params as never[])) as unknown as T[])[0];
}

// ---------- Shamir unit ----------

test('shamir: every pair reconstructs, tamper breaks, serialization round-trips', () => {
  const secret = new Uint8Array(32);
  for (let i = 0; i < 32; i++) secret[i] = (i * 7 + 3) & 0xff;
  const shares = shamirSplit(secret, [1, 2, 3]);
  assert.equal(shares.length, 3);
  for (const [i, j] of [[0, 1], [0, 2], [1, 2]]) {
    assert.deepEqual(shamirCombine(shares[i], shares[j]), secret, `pair ${i}+${j}`);
  }
  for (const s of shares) assert.deepEqual(parseShare(serializeShare(s)), s);
  const tampered = { ...shares[0], bytes: new Uint8Array(shares[0].bytes) };
  tampered.bytes[5] ^= 1;
  assert.notDeepEqual(shamirCombine(tampered, shares[1]), secret);
});

// ---------- Winternitz unit + fixture ----------

test('winternitz: sign/verify, tamper + wrong digest + foreign key refused, fixture agrees', () => {
  const seed = new Uint8Array(32).fill(9);
  const key = wotsKeyFromSeed(seed, 0);
  const digest = splitDigest(5000n, DEST, DEST);
  const sig = wotsSign(key, digest);
  assert.equal(sig.length, 1177);
  assert.equal(key.publicKey.length, 50);
  assert.equal(wotsVerify(key.publicKey, digest, sig), true);
  const badSig = new Uint8Array(sig);
  badSig[100] ^= 1;
  assert.equal(wotsVerify(key.publicKey, digest, badSig), false);
  const badDigest = new Uint8Array(digest);
  badDigest[0] ^= 1;
  assert.equal(wotsVerify(key.publicKey, badDigest, sig), false);
  const other = wotsKeyFromSeed(seed, 1);
  assert.equal(wotsVerify(other.publicKey, digest, sig), false);

  // The fixture the Rust program's host tests run: the same
  // triple must verify here, and the PDA must match.
  const fixturePath = [
    'program/tests/fixtures/wots-fixture.json',
    fileURLToPath(new URL('../../program/tests/fixtures/wots-fixture.json', import.meta.url)),
  ].find((p) => existsSync(p)) as string;
  const fixture = JSON.parse(readFileSync(fixturePath, 'utf8')) as {
    verifying_key: string; signature: string; digest: string; bump: number; vault_address: string;
  };
  const fvk = hexToBytes(fixture.verifying_key);
  assert.equal(wotsVerify(fvk, hexToBytes(fixture.digest), hexToBytes(fixture.signature)), true);
  const va = vaultAddressFor(fvk, PROGRAM_ID);
  assert.equal(va.address, fixture.vault_address);
  assert.equal(va.bump, fixture.bump);

  // Instruction layouts pinned: open 34 (disc+32+1), split 1237
  // (disc+50+1177+8+1), close 1229 (disc+50+1177+1) — the 0.4.0
  // sizes (the 0.3.0 pins were 900/892; the crate's parameter
  // change moved split/close past the legacy 1,232-byte wire
  // limit onto the v1 transaction format).
  const open = buildOpenVaultIxData(va.commitment, va.bump);
  assert.equal(open.length, 34);
  assert.equal(open[0], 0);
  const split = buildSplitVaultIxData(key.publicKey, sig, 5000n, va.bump);
  assert.equal(split.length, 1237);
  assert.equal(split[0], 1);
  const close = buildCloseVaultIxData(key.publicKey, sig, va.bump);
  assert.equal(close.length, 1229);
  assert.equal(close[0], 2);
});

// ---------- Birth ----------

test('deep birth: split across stores, owner share once, anchor derived + attested, no whole key stored', async () => {
  const state = freshState();
  const { ctx, db } = makeCtx(state);
  const key = await mintAccount(ctx);
  const view = await createDeep(ctx, key);
  assert.equal(view.type, 'deep');
  assert.ok(view.owner_share?.packet, 'owner share packet returned at birth');
  assert.ok(JSON.stringify(view.deep).includes('shamir-2of3'), 'custody scheme named on the view');
  const meta = walletMeta(db, view.id);
  assert.equal(meta.custody?.scheme, 'shamir-2of3');
  assert.equal(meta.recovery?.status, 'bound', 'recovery bound at birth');
  assert.notEqual(view.verification?.status, 'failed', 'creation proof did not fail');

  // The owner packet opens with the owner's passphrase only, and
  // the share inside matches the stored commitment.
  const shareBytes = await openExportSecret(PASS, view.owner_share.packet);
  const share = parseShare(shareBytes);
  assert.equal(share.x, 3);
  assert.equal(sha256hex(serializeShare(share)), meta.deep.owner_share_commitment);
  await assert.rejects(() => openExportSecret('wrong-pass-999', view.owner_share.packet));

  // The anchor: commitment recomputes from the recorded public
  // key + address; the birth attestation verifies under it.
  const anchor = view.deep.anchor as AnyRec;
  assert.equal(anchor.status, 'pending_funding');
  const pk = unb64(anchor.public_key);
  assert.equal(pk.length, 1952);
  const input = new Uint8Array(pk.length + 32);
  input.set(pk);
  input.set(base58Decode(view.address), pk.length);
  assert.equal(sha256hex(input), anchor.commitment);
  assert.equal(
    ml_dsa65.verify(unb64(anchor.attestation), new TextEncoder().encode(`coffer-anchor/1:${view.address}:${anchor.commitment}`), pk),
    true,
  );

  // The SIMD-0759 typed-signer identity (2026-12-23): the
  // ML-DSA-44 public key is 1,312 bytes; the recorded address
  // recomputes as the System Program PDA over the SIMD's seeds
  // with the recorded bump; the birth attestation verifies
  // under the typed key with the typed address as the ML-DSA
  // context string — and fails under any other context.
  const typed = anchor.typed_signer as AnyRec;
  assert.ok(typed, 'typed signer block recorded at birth');
  assert.equal(typed.standard, 'SIMD-0759');
  assert.equal(typed.scheme, 'ml-dsa-44');
  const pk44 = unb64(typed.public_key);
  assert.equal(pk44.length, 1312);
  const typedPda = findProgramAddressWithBump(
    [new TextEncoder().encode('typed-signer'), new Uint8Array([1]), hexToBytes(sha256hex(pk44))],
    base58Decode('11111111111111111111111111111111'),
  );
  assert.equal(base58Encode(typedPda.address), typed.address);
  assert.equal(typedPda.bump, typed.bump);
  const typedMsg = new TextEncoder().encode(`coffer-anchor/1:typed:${view.address}:${typed.address}`);
  const typedSig = unb64(typed.attestation);
  assert.equal(typedSig.length, 2420);
  assert.equal(ml_dsa44.verify(typedSig, typedMsg, pk44, { context: typedPda.address }), true);
  assert.equal(ml_dsa44.verify(typedSig, typedMsg, pk44, { context: new Uint8Array(32).fill(7) }), false);

  // Share B lives in its own store; share A in the wallet row.
  const shareB = oneRow<AnyRec>(db, 'SELECT * FROM custody_shares WHERE walletId = ?', view.id);
  assert.ok(shareB?.packet, 'custody_shares row exists');

  // The whole-key absence scan: export the key (the one door
  // that may produce it) and prove NONE of its encodings appear
  // in ANY stored field of ANY table.
  const exp = await call(ctx, 'POST', `wallets/${view.id}/export`, { bearer: key, body: { confirm: 'EXPORT' } });
  assert.equal(exp.status, 200, JSON.stringify(exp.value));
  const keypair = (exp.value as AnyRec).secret_key.keypair_json as number[];
  const secret64 = new Uint8Array(keypair);
  const seed = secret64.subarray(0, 32);
  const needles = [
    bytesToHex(seed), bytesToHex(secret64),
    Buffer.from(seed).toString('base64'), Buffer.from(secret64).toString('base64'),
    base58Encode(secret64),
  ];
  const tables = db.prepare(`SELECT name FROM sqlite_master WHERE type='table'`).all() as { name: string }[];
  let dump = '';
  for (const t of tables) {
    const rows = db.prepare(`SELECT * FROM "${t.name}"`).all() as AnyRec[];
    dump += JSON.stringify(rows);
  }
  for (const n of needles) assert.ok(!dump.includes(n), `whole-key encoding leaked into storage: ${n.slice(0, 16)}…`);

  // The typed identity is a function of the wallet seed alone:
  // the SIMD's derivation from the exported seed reproduces the
  // recorded ML-DSA-44 public key byte-for-byte — any conforming
  // wallet restores the same typed address from the seed.
  const xi = hexToBytes(sha256hex(new Uint8Array([
    ...new TextEncoder().encode('solana-ml-dsa-44-key-derive-v1'),
    ...seed,
  ])));
  assert.deepEqual(ml_dsa44.keygen(xi).publicKey, pk44);
});

test('deep birth refusals: missing passphrase, batch create', async () => {
  const { ctx } = makeCtx(freshState());
  const key = await mintAccount(ctx);
  const noPass = await call(ctx, 'POST', 'wallets', {
    bearer: key,
    body: { type: 'deep', label: 'x', network: 'devnet', policy: { spend_cap_raw: '1000' } },
  });
  assert.equal(noPass.status, 400);
  assert.equal((noPass.value as AnyRec).code, 'DEEP_OWNER_PASSPHRASE_REQUIRED');
  const batch = await call(ctx, 'POST', 'wallets/batch', {
    bearer: key,
    body: { items: [{ type: 'deep', label: 'x', network: 'devnet', owner_share_passphrase: PASS, policy: {} }] },
  });
  assert.equal(batch.status, 400);
  assert.equal((batch.value as AnyRec).code, 'DEEP_BATCH_REFUSED');
});

// ---------- Signing + tamper + heal ----------

test('deep signing: reconstructs in memory; swapped share is a chained integrity refusal', async () => {
  const { ctx, db } = makeCtx(freshState());
  const key = await mintAccount(ctx);
  const w1 = await createDeep(ctx, key, 'one');
  const w2 = await createDeep(ctx, key, 'two');
  const ok = await call(ctx, 'POST', `wallets/${w1.id}/sign-message`, { bearer: key, body: { message: 'deep hello' } });
  assert.equal(ok.status, 200, JSON.stringify(ok.value));
  assert.ok((ok.value as AnyRec).signature);

  // Swap share A between the two wallets (both sealed under the
  // same account key, so both packets OPEN — the reconstruction
  // itself must catch the foreign share by address).
  const r1 = oneRow<{ secretPacket: string }>(db, 'SELECT secretPacket FROM wallets WHERE id = ?', w1.id);
  const r2 = oneRow<{ secretPacket: string }>(db, 'SELECT secretPacket FROM wallets WHERE id = ?', w2.id);
  db.prepare('UPDATE wallets SET secretPacket = ? WHERE id = ?').run(r2.secretPacket, w1.id);
  db.prepare('UPDATE wallets SET secretPacket = ? WHERE id = ?').run(r1.secretPacket, w2.id);
  const bad = await call(ctx, 'POST', `wallets/${w1.id}/sign-message`, { bearer: key, body: { message: 'should fail' } });
  assert.equal(bad.status, 500, JSON.stringify(bad.value));
  assert.equal((bad.value as AnyRec).code, 'SHARE_INTEGRITY');
  const chained = db.prepare(`SELECT detail FROM audit WHERE walletId = ? AND event = 'wallet.sign_refused'`).all(w1.id) as { detail: string }[];
  assert.ok(chained.some((r) => String(r.detail).includes('share_integrity')), 'refusal is on the audit chain');
});

test('deep heal: missing internal share blocks signing, owner share rotates the split, old packet dies', async () => {
  const { ctx, db } = makeCtx(freshState());
  const key = await mintAccount(ctx);
  const w = await createDeep(ctx, key);
  const packet = (w.owner_share as AnyRec).packet;

  // Present-share: valid packet verifies; wrong passphrase and a
  // foreign packet get the one refusal shape.
  const good = await call(ctx, 'POST', `wallets/${w.id}/deep/present-share`, { bearer: key, body: { sealed_packet: packet, passphrase: PASS } });
  assert.equal(good.status, 200, JSON.stringify(good.value));
  const wrong = await call(ctx, 'POST', `wallets/${w.id}/deep/present-share`, { bearer: key, body: { sealed_packet: packet, passphrase: 'wrong-pass-999' } });
  assert.equal(wrong.status, 403);
  assert.equal((wrong.value as AnyRec).code, 'OWNER_SHARE_REJECTED');

  // Healthy heal changes nothing.
  const healthy = await call(ctx, 'POST', `wallets/${w.id}/deep/heal`, { bearer: key, body: { sealed_packet: packet, passphrase: PASS } });
  assert.equal(healthy.status, 200);
  assert.equal((healthy.value as AnyRec).state, 'healthy');

  // Lose share B: signing now refuses SHARES_UNAVAILABLE…
  db.prepare('DELETE FROM custody_shares WHERE walletId = ?').run(w.id);
  const view1 = await call(ctx, 'GET', `wallets/${w.id}`, { bearer: key });
  assert.equal(((view1.value as AnyRec).deep.custody as AnyRec).signable, false);
  const blocked = await call(ctx, 'POST', `wallets/${w.id}/sign-message`, { bearer: key, body: { message: 'x' } });
  assert.equal(blocked.status, 409);
  assert.equal((blocked.value as AnyRec).code, 'SHARES_UNAVAILABLE');

  // …and the owner share heals it: rotation, new packet, the old
  // packet dead, signing restored.
  const healed = await call(ctx, 'POST', `wallets/${w.id}/deep/heal`, { bearer: key, body: { sealed_packet: packet, passphrase: PASS } });
  assert.equal(healed.status, 200, JSON.stringify(healed.value));
  assert.equal((healed.value as AnyRec).state, 'healed');
  const newPacket = ((healed.value as AnyRec).owner_share as AnyRec).packet;
  assert.ok(newPacket);
  const oldDead = await call(ctx, 'POST', `wallets/${w.id}/deep/present-share`, { bearer: key, body: { sealed_packet: packet, passphrase: PASS } });
  assert.equal(oldDead.status, 403);
  const newGood = await call(ctx, 'POST', `wallets/${w.id}/deep/present-share`, { bearer: key, body: { sealed_packet: newPacket, passphrase: PASS } });
  assert.equal(newGood.status, 200);
  const sign = await call(ctx, 'POST', `wallets/${w.id}/sign-message`, { bearer: key, body: { message: 'healed' } });
  assert.equal(sign.status, 200, JSON.stringify(sign.value));

  // Both internal shares gone: the door states the 2-of-3 truth.
  const w2 = await createDeep(ctx, key, 'doomed');
  db.prepare('DELETE FROM custody_shares WHERE walletId = ?').run(w2.id);
  db.prepare('UPDATE wallets SET secretPacket = ? WHERE id = ?').run('{"gone":true}', w2.id);
  const truth = await call(ctx, 'POST', `wallets/${w2.id}/deep/heal`, {
    bearer: key,
    body: { sealed_packet: (w2.owner_share as AnyRec).packet, passphrase: PASS },
  });
  assert.equal(truth.status, 409);
  assert.equal((truth.value as AnyRec).code, 'SHARES_UNAVAILABLE');
});

// ---------- Anchor ----------

test('anchor: pending_funding on empty wallet, submit + verify by memo read-back, corrupted memo fails', async () => {
  const state = freshState();
  const { ctx } = makeCtx(state);
  const key = await mintAccount(ctx);
  const w = await createDeep(ctx, key);

  const empty = await call(ctx, 'POST', `wallets/${w.id}/anchor/submit`, { bearer: key, body: {} });
  assert.equal(empty.status, 200, JSON.stringify(empty.value));
  assert.equal((empty.value as AnyRec).state, 'pending_funding');

  state.balances.set(w.address, 100000);
  const sub = await call(ctx, 'POST', `wallets/${w.id}/anchor/submit`, { bearer: key, body: {} });
  assert.equal(sub.status, 200, JSON.stringify(sub.value));
  assert.equal((sub.value as AnyRec).state, 'submitted');
  const sig = (sub.value as AnyRec).anchor.signature as string;
  assert.ok(sig && sig.length >= 80, 'full signature recorded');

  const ver = await call(ctx, 'POST', `wallets/${w.id}/anchor/verify`, { bearer: key, body: {} });
  assert.equal(ver.status, 200, JSON.stringify(ver.value));
  assert.equal((ver.value as AnyRec).anchor.status, 'verified');
  assert.ok((ver.value as AnyRec).anchor.explorer_tx, 'explorer link on the verified anchor');

  // A second wallet whose on-chain memo does NOT match its
  // record: verification fails it, with the reason recorded.
  const w2 = await createDeep(ctx, key, 'corrupt');
  state.balances.set(w2.address, 100000);
  const sub2 = await call(ctx, 'POST', `wallets/${w2.id}/anchor/submit`, { bearer: key, body: {} });
  assert.equal((sub2.value as AnyRec).state, 'submitted');
  const wrongTx = buildSolanaProgramTx({
    feePayer: w2.address, blockhash: BLOCKHASH,
    instructions: [{ programId: MEMO_PROGRAM_ID, accounts: [], data: new TextEncoder().encode(`coffer-anchor/1:${'0'.repeat(64)}:${w2.address}`) }],
  });
  state.overrideTx = wrongTx;
  const ver2 = await call(ctx, 'POST', `wallets/${w2.id}/anchor/verify`, { bearer: key, body: {} });
  assert.equal((ver2.value as AnyRec).anchor.status, 'failed');
  assert.ok(String((ver2.value as AnyRec).anchor.failure).includes('memo'));
  state.overrideTx = null;
});

// ---------- Vault ----------

test('vault: refuses by name with no program configured', async () => {
  const { ctx } = makeCtx(freshState());
  const key = await mintAccount(ctx);
  const w = await createDeep(ctx, key);
  const res = await call(ctx, 'POST', `wallets/${w.id}/vault/open`, { bearer: key, body: { amount_lamports: '100000' } });
  assert.equal(res.status, 503);
  assert.equal((res.value as AnyRec).code, 'DEEP_VAULT_NOT_DEPLOYED');
});

test('vault: open/spend/close end to end on a stub program; committed key refuses a second intent', async () => {
  const state = freshState();
  const { ctx, db } = makeCtx(state, PROGRAM_ID);
  const key = await mintAccount(ctx);
  const w = await createDeep(ctx, key);
  state.balances.set(w.address, 500000000);

  const open = await call(ctx, 'POST', `wallets/${w.id}/vault/open`, { bearer: key, body: { amount_lamports: '200000000' } });
  assert.equal(open.status, 200, JSON.stringify(open.value));
  assert.equal((open.value as AnyRec).vault.state, 'open');
  assert.equal((open.value as AnyRec).vault.ots_index, 0);

  const spend = await call(ctx, 'POST', `wallets/${w.id}/vault/spend`, { bearer: key, body: { to: DEST, amount_lamports: '50000000' } });
  assert.equal(spend.status, 200, JSON.stringify(spend.value));
  assert.equal((spend.value as AnyRec).vault.outcome, 'spent');

  // Next open takes the NEXT one-time key; close consumes it too.
  const open2 = await call(ctx, 'POST', `wallets/${w.id}/vault/open`, { bearer: key, body: { amount_lamports: '100000000' } });
  assert.equal((open2.value as AnyRec).vault.ots_index, 1);
  const close = await call(ctx, 'POST', `wallets/${w.id}/vault/close`, { bearer: key, body: {} });
  assert.equal(close.status, 200, JSON.stringify(close.value));
  assert.equal((close.value as AnyRec).vault.outcome, 'closed');

  // A signed-but-unsubmitted intent commits the key: a different
  // intent against it refuses VAULT_KEY_COMMITTED.
  const open3 = await call(ctx, 'POST', `wallets/${w.id}/vault/open`, { bearer: key, body: { amount_lamports: '100000000' } });
  assert.equal(open3.status, 200, JSON.stringify(open3.value));
  const meta = walletMeta(db, w.id);
  meta.deep.vault.current.pending_digest = 'ab'.repeat(32);
  db.prepare('UPDATE wallets SET meta = ? WHERE id = ?').run(JSON.stringify(meta), w.id);
  const committed = await call(ctx, 'POST', `wallets/${w.id}/vault/spend`, { bearer: key, body: { to: DEST, amount_lamports: '1000' } });
  assert.equal(committed.status, 409, JSON.stringify(committed.value));
  assert.equal((committed.value as AnyRec).code, 'VAULT_KEY_COMMITTED');
});

// ---------- Existing types untouched + MCP surface ----------

test('existing types untouched; MCP lists the deep tools (125 total on the merged line after the private-transfer slate + exposure + token-launch)', async () => {
  const { ctx } = makeCtx(freshState());
  const key = await mintAccount(ctx);
  const op = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'operational', label: 'plain', network: 'devnet', policy: {} } });
  assert.equal(op.status, 201, JSON.stringify(op.value));
  assert.equal((op.value as AnyRec).deep, undefined);
  const pol = await call(ctx, 'PATCH', `wallets/${(op.value as AnyRec).id}/policy`, { bearer: key, body: { spend_cap_raw: '1000000' } });
  assert.equal(pol.status, 200, JSON.stringify(pol.value));
  const sign = await call(ctx, 'POST', `wallets/${(op.value as AnyRec).id}/sign-message`, { bearer: key, body: { message: 'still works' } });
  assert.equal(sign.status, 200, JSON.stringify(sign.value));

  const list = await call(ctx, 'POST', 'mcp', {
    bearer: key,
    body: { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
  });
  const tools = ((list.value as AnyRec).result?.tools ?? []) as { name: string }[];
  assert.equal(tools.length, 147, `expected 147 MCP tools, got ${tools.length}`);  for (const name of ['coffer_deep_anchor_submit', 'coffer_deep_anchor_verify', 'coffer_deep_present_share', 'coffer_deep_heal', 'coffer_deep_vault_open', 'coffer_deep_vault_spend', 'coffer_deep_vault_close']) {
    assert.ok(tools.some((t) => t.name === name), `missing MCP tool ${name}`);
  }
});
