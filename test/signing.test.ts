// Policy-gated signing (production-wallets Phase 3, 2026-12-05):
// Coffer signs inside Coffer, under the wallet's policy — and the
// battery proves the cryptography, not just the responses:
// signatures verify against the wallet's public key, EVM output
// is byte-identical to signing with the exported key locally,
// refusals (no policy / over cap / wrong scope) are chained, and
// scoped keys split read ≠ export ≠ sign. All RPC rides a stub.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import {
  handleApi,
  initSchema,
  resetRpcPool,
  clearBalanceCache,
  type ApiRequest,
  type HandlerContext,
} from '../src/handler.js';
import {
  verifyEd25519,
  base58Decode,
  base58Encode,
  unb64,
  buildSolanaNativeTransferTx,
  parseSolanaTransaction,
  refreshSolanaBlockhash,
  solanaTxBlockhash,
  signSolanaTransaction,
  signEvmTransaction,
  type AeadPacket,
} from '../src/crypto.js';

const OPERATOR = 'test-operator-token';
const BLOCKHASH = '11111111111111111111111111111111';
const SEND_RESULT = '4xJvKpQzRtYuHsDfGhJkLmNpQrStUvWxYzAbCdEfGhJkLmNpQrStUvWxYzAbCdEfGhJkLmNpQrStUvWx';

function rpcResult(body: unknown, id: unknown): unknown {
  const req = body as { method?: string; id?: unknown };
  const resultFor = (method: string): unknown => {
    switch (method) {
      case 'getBalance': return { context: { slot: 1 }, value: 0 };
      case 'getTokenAccountsByOwner': return { context: { slot: 1 }, value: [] };
      case 'getLatestBlockhash': return { context: { slot: 1 }, value: { blockhash: BLOCKHASH, lastValidBlockHeight: 9999 } };
      case 'sendTransaction': return SEND_RESULT;
      default: return null;
    }
  };
  if (Array.isArray(body)) {
    return (body as Array<{ method: string; id?: unknown }>).map((r) => ({ jsonrpc: '2.0', id: r.id ?? 1, result: resultFor(r.method) }));
  }
  return { jsonrpc: '2.0', id: id ?? req.id ?? 1, result: resultFor(String(req.method ?? '')) };
}

const stubFetch = (async (input: unknown, init?: { body?: unknown }) => {
  const bodyText = typeof init?.body === 'string' ? init.body : '';
  let parsed: unknown = null;
  try { parsed = JSON.parse(bodyText); } catch { /* not json */ }
  const payload = rpcResult(parsed, undefined);
  return new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } });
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
    sql,
    masterSecret: 'signing-test-master',
    operatorKey: OPERATOR,
    fetchFn: stubFetch,
    dekCache: new Map(),
    purseSecret: '',
    relayUrl: 'https://relay.test',
  };
  return { ctx, db };
}

async function call(ctx: HandlerContext, method: string, path: string, opts: { body?: unknown; bearer?: string | null } = {}) {
  const segments = path.split('/').filter(Boolean);
  const req: ApiRequest = {
    method, segments,
    body: opts.body ?? null,
    bearer: opts.bearer === undefined ? OPERATOR : opts.bearer,
    ip: '203.0.113.9', query: {}, idempotencyKey: null,
  };
  return handleApi(ctx, req);
}

async function mintAccount(ctx: HandlerContext): Promise<string> {
  const res = await call(ctx, 'POST', 'keys', { body: { account: 'Signing Test' } });
  assert.equal(res.status, 201, JSON.stringify(res.value));
  return (res.value as { api_key: string }).api_key;
}

async function auditEvents(ctx: HandlerContext, key: string, walletId: string): Promise<Array<Record<string, unknown>>> {
  const res = await call(ctx, 'GET', `wallets/${walletId}/audit`, { bearer: key });
  assert.equal(res.status, 200, JSON.stringify(res.value));
  return (res.value as { trail: Array<Record<string, unknown>> }).trail;
}

test('signing: solana message signature verifies against the wallet key; no-policy wallets refuse first', async () => {
  const { ctx } = makeCtx();
  const key = await mintAccount(ctx);
  // An operational wallet is born WITHOUT a policy: signing refuses.
  const plain = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'operational' } });
  const plainId = (plain.value as { id: string }).id;
  const refused = await call(ctx, 'POST', `wallets/${plainId}/sign-message`, { bearer: key, body: { message: 'hello' } });
  assert.equal(refused.status, 403, JSON.stringify(refused.value));
  assert.equal((refused.value as { code: string }).code, 'SIGNING_NO_POLICY');
  const trail = await auditEvents(ctx, key, plainId);
  const refusal = trail.find((e) => e.event === 'wallet.sign_refused');
  assert.ok(refusal, 'the no-policy refusal is chained');
  assert.equal((refusal!.detail as { rule: string }).rule, 'no_policy');

  // A trading wallet is born with a policy: the signature verifies.
  const trading = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'trading', acknowledge_unprotected: true, policy: { spend_cap_raw: '1000000' } } });
  assert.equal(trading.status, 201, JSON.stringify(trading.value));
  const w = trading.value as { id: string; address: string };
  const signed = await call(ctx, 'POST', `wallets/${w.id}/sign-message`, { bearer: key, body: { message: 'coffer signs' } });
  assert.equal(signed.status, 200, JSON.stringify(signed.value));
  const sig = base58Decode((signed.value as { signature: string }).signature);
  const pub = base58Decode(w.address);
  assert.ok(verifyEd25519(pub, new TextEncoder().encode('coffer signs'), sig), 'signature verifies');
  const trail2 = await auditEvents(ctx, key, w.id);
  assert.ok(trail2.some((e) => e.event === 'wallet.message_signed'));
});

test('signing: raw solana transaction — outflow cap judged, signature lands in the wallet slot', async () => {
  const { ctx } = makeCtx();
  const key = await mintAccount(ctx);
  const created = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'trading', network: 'devnet', policy: { spend_cap_raw: '5000' } } });
  const w = created.value as { id: string; address: string };
  const dest = '9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin';
  const overTx = buildSolanaNativeTransferTx({ from: w.address, to: dest, lamports: 6000n, blockhash: BLOCKHASH });
  const over = await call(ctx, 'POST', `wallets/${w.id}/sign-transaction`, { bearer: key, body: { transaction: overTx } });
  assert.equal(over.status, 403, JSON.stringify(over.value));
  assert.equal((over.value as { code: string }).code, 'WALLET_POLICY_CAP');
  const underTx = buildSolanaNativeTransferTx({ from: w.address, to: dest, lamports: 4000n, blockhash: BLOCKHASH });
  const under = await call(ctx, 'POST', `wallets/${w.id}/sign-transaction`, { bearer: key, body: { transaction: underTx } });
  assert.equal(under.status, 200, JSON.stringify(under.value));
  const signedTx = (under.value as { signed_transaction: string }).signed_transaction;
  const parts = parseSolanaTransaction(signedTx);
  const sig = parts.wire.subarray(parts.messageOffset - 64, parts.messageOffset);
  assert.ok(verifyEd25519(base58Decode(w.address), parts.message, sig), 'the slot-0 signature verifies over the message');
  const trail = await auditEvents(ctx, key, w.id);
  assert.ok(trail.some((e) => e.event === 'wallet.sign_refused'));
  assert.ok(trail.some((e) => e.event === 'wallet.tx_signed'));
});

test('signing: versioned (v0) transactions parse and sign', async () => {
  const { ctx } = makeCtx();
  const key = await mintAccount(ctx);
  const created = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'trading', network: 'devnet', policy: {} } });
  const w = created.value as { id: string; address: string };
  // Hand-build a minimal v0 transfer: keys [wallet, dest, system].
  const wallet = base58Decode(w.address);
  const dest = base58Decode('9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin');
  const system = new Uint8Array(32);
  const data = new Uint8Array(12);
  new DataView(data.buffer).setUint32(0, 2, true);
  new DataView(data.buffer).setBigUint64(4, 1234n, true);
  const message = new Uint8Array([
    0x80, 1, 0, 1, 3,
    ...wallet, ...dest, ...system,
    ...new Uint8Array(32),
    1, 2, 2, 0, 1, data.length, ...data,
  ]);
  const wire = new Uint8Array([1, ...new Uint8Array(64), ...message]);
  const b64 = Buffer.from(wire).toString('base64');
  const res = await call(ctx, 'POST', `wallets/${w.id}/sign-transaction`, { bearer: key, body: { transaction: b64 } });
  assert.equal(res.status, 200, JSON.stringify(res.value));
  const signed = parseSolanaTransaction((res.value as { signed_transaction: string }).signed_transaction);
  assert.equal(signed.version, 0);
  const sig = signed.wire.subarray(signed.messageOffset - 64, signed.messageOffset);
  assert.ok(verifyEd25519(wallet, signed.message, sig));
});

test('signing: signed transfer build + submit — the send-back door end to end', async () => {
  const { ctx } = makeCtx();
  const key = await mintAccount(ctx);
  const created = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'trading', network: 'devnet', policy: { spend_cap_raw: '100000' } } });
  const w = created.value as { id: string; address: string };
  const dest = '9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin';
  // Unsigned build stays unsigned (byte-shape unchanged).
  const plain = await call(ctx, 'POST', `wallets/${w.id}/transfer/build`, { bearer: key, body: { to: dest, amount: '5000' } });
  assert.equal(plain.status, 200, JSON.stringify(plain.value));
  assert.ok(!('signed_transaction' in (plain.value as Record<string, unknown>)));
  // Signed + submitted in one call, through the public door only.
  const res = await call(ctx, 'POST', `wallets/${w.id}/transfer/build`, { bearer: key, body: { to: dest, amount: '5000', sign: true, submit: true } });
  assert.equal(res.status, 200, JSON.stringify(res.value));
  const v = res.value as { signed_transaction: string; signature: string; submission: { signature: string } };
  assert.ok(v.signed_transaction);
  assert.equal(v.submission.signature, SEND_RESULT);
  // The separate submit door accepts the signed form too.
  const sub = await call(ctx, 'POST', `wallets/${w.id}/submit`, { bearer: key, body: { signed_transaction: v.signed_transaction } });
  assert.equal(sub.status, 200, JSON.stringify(sub.value));
  const trail = await auditEvents(ctx, key, w.id);
  assert.ok(trail.some((e) => e.event === 'wallet.tx_signed'));
  assert.ok(trail.filter((e) => e.event === 'wallet.tx_submitted').length >= 2);
});

test('signing: EVM sign-transaction is byte-identical to signing with the exported key', async () => {
  const { ctx } = makeCtx();
  const key = await mintAccount(ctx);
  const created = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'evm' } });
  const w = created.value as { id: string; address: string };
  const noPolicy = await call(ctx, 'POST', `wallets/${w.id}/sign-message`, { bearer: key, body: { message: 'x' } });
  assert.equal(noPolicy.status, 403);
  await call(ctx, 'PATCH', `wallets/${w.id}/policy`, { bearer: key, body: { spend_cap_raw: '2000' } });
  const txObj = { to: '0x000000000000000000000000000000000000dEaD', value: '1000', data: '0x', chainId: 1, nonce: 0, gas: 21000, gasPrice: '1000000000', from: w.address };
  const overObj = { ...txObj, value: '3000' };
  const over = await call(ctx, 'POST', `wallets/${w.id}/sign-transaction`, { bearer: key, body: { transaction: overObj } });
  assert.equal(over.status, 403, JSON.stringify(over.value));
  assert.equal((over.value as { code: string }).code, 'WALLET_POLICY_CAP');
  const res = await call(ctx, 'POST', `wallets/${w.id}/sign-transaction`, { bearer: key, body: { transaction: txObj } });
  assert.equal(res.status, 200, JSON.stringify(res.value));
  // Export the key and sign locally: RFC 6979 makes it deterministic.
  const exp = await call(ctx, 'POST', `wallets/${w.id}/export`, { bearer: key, body: { confirm: 'EXPORT' } });
  assert.equal(exp.status, 200, JSON.stringify(exp.value));
  const pkHex = (exp.value as { secret_key: { private_key: string } }).secret_key.private_key.replace(/^0x/, '');
  const pk = new Uint8Array(pkHex.match(/.{2}/g)!.map((h) => parseInt(h, 16)));
  const local = signEvmTransaction(pk, txObj);
  assert.equal((res.value as { signed_transaction: string }).signed_transaction, local.rawTransaction);
  assert.equal((res.value as { tx_hash: string }).tx_hash, local.txHash);
  // EIP-191 message signing works on the same wallet.
  const msg = await call(ctx, 'POST', `wallets/${w.id}/sign-message`, { bearer: key, body: { message: 'hello evm' } });
  assert.equal(msg.status, 200, JSON.stringify(msg.value));
  assert.match((msg.value as { signature: string }).signature, /^0x[0-9a-f]{130}$/);
});

test('signing: no-secret types refuse by name', async () => {
  const { ctx } = makeCtx();
  const key = await mintAccount(ctx);
  const watch = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'watch', address: '9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin' } });
  const wid = (watch.value as { id: string }).id;
  const res = await call(ctx, 'POST', `wallets/${wid}/sign-message`, { bearer: key, body: { message: 'x' } });
  assert.equal(res.status, 400, JSON.stringify(res.value));
  assert.equal((res.value as { code: string }).code, 'SIGN_NOT_APPLICABLE');
  const nest = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'nested' } });
  const nid = (nest.value as { id: string }).id;
  const res2 = await call(ctx, 'POST', `wallets/${nid}/sign-transaction`, { bearer: key, body: { transaction: 'AAAA' } });
  assert.equal(res2.status, 400);
  assert.equal((res2.value as { code: string }).code, 'SIGN_NOT_APPLICABLE');
});

test('scoped keys: read is not export is not sign — refusals chained', async () => {
  const { ctx, db } = makeCtx();
  const master = await mintAccount(ctx);
  const created = await call(ctx, 'POST', 'wallets', { bearer: master, body: { type: 'trading', acknowledge_unprotected: true, policy: { spend_cap_raw: '1000' } } });
  const w = created.value as { id: string };

  async function mintKey(scopes: string[], kind = 'secret'): Promise<{ status: number; apiKey?: string; value: unknown }> {
    const res = await call(ctx, 'POST', 'api-keys', { bearer: master, body: { name: `scoped-${scopes.join('-')}`, kind, mode: 'live', scopes } });
    return { status: res.status, apiKey: (res.value as { api_key?: string }).api_key, value: res.value };
  }

  const readKey = await mintKey(['read']);
  assert.equal(readKey.status, 201, JSON.stringify(readKey.value));
  const listOk = await call(ctx, 'GET', 'wallets', { bearer: readKey.apiKey });
  assert.equal(listOk.status, 200, JSON.stringify(listOk.value));
  const expRefused = await call(ctx, 'POST', `wallets/${w.id}/export`, { bearer: readKey.apiKey, body: { confirm: 'EXPORT' } });
  assert.equal(expRefused.status, 403, JSON.stringify(expRefused.value));
  assert.equal((expRefused.value as { code: string }).code, 'SCOPE_REFUSED');
  const signRefused = await call(ctx, 'POST', `wallets/${w.id}/sign-message`, { bearer: readKey.apiKey, body: { message: 'x' } });
  assert.equal(signRefused.status, 403);
  assert.equal((signRefused.value as { code: string }).code, 'SCOPE_REFUSED');

  const signKey = await mintKey(['sign']);
  const readRefused = await call(ctx, 'GET', 'wallets', { bearer: signKey.apiKey });
  assert.equal(readRefused.status, 403, JSON.stringify(readRefused.value));
  const signOk = await call(ctx, 'POST', `wallets/${w.id}/sign-message`, { bearer: signKey.apiKey, body: { message: 'trader one' } });
  assert.equal(signOk.status, 200, JSON.stringify(signOk.value));

  const exportKey = await mintKey(['export']);
  const expOk = await call(ctx, 'POST', `wallets/${w.id}/export`, { bearer: exportKey.apiKey, body: { confirm: 'EXPORT' } });
  assert.equal(expOk.status, 200, JSON.stringify(expOk.value));
  const signRefused2 = await call(ctx, 'POST', `wallets/${w.id}/sign-message`, { bearer: exportKey.apiKey, body: { message: 'x' } });
  assert.equal(signRefused2.status, 403);

  const pubBad = await mintKey(['sign'], 'publishable');
  assert.equal(pubBad.status, 400, JSON.stringify(pubBad.value));

  // Scope refusals are on the account trail.
  const rows = db.prepare(`SELECT COUNT(*) AS c FROM audit WHERE event = 'account.scope_refused'`).all() as { c: number }[];
  assert.ok(Number(rows[0].c) >= 3, `scope refusals chained: ${rows[0].c}`);

  // An unscoped pair key keeps full scope (no breaking change).
  const full = await mintKey([]);
  assert.equal(full.status, 400, 'empty scopes array is refused — omit the field instead');
  const plainRes = await call(ctx, 'POST', 'api-keys', { bearer: master, body: { name: 'plain', kind: 'secret', mode: 'live' } });
  const plainKey = (plainRes.value as { api_key: string }).api_key;
  const plainSign = await call(ctx, 'POST', `wallets/${w.id}/sign-message`, { bearer: plainKey, body: { message: 'full scope' } });
  assert.equal(plainSign.status, 200, JSON.stringify(plainSign.value));
});

test('per-trader nests: two traders, one account key, different caps — the nest recipe', async () => {
  const { ctx } = makeCtx();
  const key = await mintAccount(ctx);
  const nest = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'nested', label: 'trading desk' } });
  assert.equal(nest.status, 201, JSON.stringify(nest.value));
  const nestId = (nest.value as { id: string }).id;
  async function trader(name: string, cap: string): Promise<{ id: string; address: string }> {
    const res = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'trading', network: 'devnet', label: name, parent: nestId, policy: { spend_cap_raw: cap } } });
    assert.equal(res.status, 201, JSON.stringify(res.value));
    return res.value as { id: string; address: string };
  }
  const alpha = await trader('trader-alpha', '10000');
  const beta = await trader('trader-beta', '100');
  const dest = '9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin';
  const aRes = await call(ctx, 'POST', `wallets/${alpha.id}/transfer/build`, { bearer: key, body: { to: dest, amount: '500', sign: true } });
  assert.equal(aRes.status, 200, JSON.stringify(aRes.value));
  assert.ok((aRes.value as { signed_transaction?: string }).signed_transaction, 'alpha signs under its cap');
  const bRes = await call(ctx, 'POST', `wallets/${beta.id}/transfer/build`, { bearer: key, body: { to: dest, amount: '500', sign: true } });
  assert.equal(bRes.status, 403, JSON.stringify(bRes.value));
  assert.equal((bRes.value as { code: string }).code, 'WALLET_POLICY_CAP');
  // Local cross-check: alpha's signed tx verifies with alpha's key.
  const exported = await call(ctx, 'POST', `wallets/${alpha.id}/export`, { bearer: key, body: { confirm: 'EXPORT' } });
  const keypairJson = (exported.value as { secret_key: { keypair_json: number[] } }).secret_key.keypair_json;
  const secret = new Uint8Array(keypairJson);
  const local = signSolanaTransaction(secret, (aRes.value as { unsigned_transaction: string }).unsigned_transaction);
  assert.equal(local.signedTransaction, (aRes.value as { signed_transaction: string }).signed_transaction);
});

test('signing: discovery states the true boundary', async () => {
  const { ctx } = makeCtx();
  const res = await call(ctx, 'GET', '.well-known/coffer.json', {});
  assert.equal(res.status, 200);
  const boundary = (res.value as { signing_boundary: string }).signing_boundary;
  assert.match(boundary, /signs inside Coffer/);
  assert.ok(!/never signs/.test(boundary));
});

test('signing: blockhash restamp — an unsigned tx takes a fresh blockhash byte-exactly, a signed one refuses', () => {
  // The swap-blockhash fix (2026-12-25): venue builds embed the
  // venue's blockhash, measured already expired on live builds;
  // maybeSignBuild restamps before signing. These pins hold the
  // transform to its contract: only the 32 blockhash bytes move.
  const from = '9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin';
  const dest = '5tzFkiKscXHK5ZXCGbXZxdw7gTjjD1mBwuoFbhUvuAi9';
  const stale = base58Encode(new Uint8Array(32).fill(7));
  const fresh = base58Encode(new Uint8Array(32).fill(9));
  const tx = buildSolanaNativeTransferTx({ from, to: dest, lamports: 5000n, blockhash: stale });
  assert.equal(solanaTxBlockhash(tx), stale);
  const restamped = refreshSolanaBlockhash(tx, fresh);
  assert.equal(solanaTxBlockhash(restamped), fresh);
  const a = unb64(tx);
  const b = unb64(restamped);
  assert.equal(a.length, b.length, 'wire length unchanged');
  let diffs = 0;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) diffs++;
  assert.ok(diffs > 0 && diffs <= 32, `only blockhash bytes moved (${diffs})`);
  const parts = parseSolanaTransaction(restamped);
  assert.equal(parts.signatureCount, 1);
  // A transaction carrying any signature refuses the restamp:
  // restamping would silently invalidate a co-signer's signature.
  const signedLike = new Uint8Array(a);
  signedLike[1] = 1; // first signature slot, first byte
  const signedB64 = Buffer.from(signedLike).toString('base64');
  assert.throws(() => refreshSolanaBlockhash(signedB64, fresh), /already carries a signature/);
});
