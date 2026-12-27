// Wallet-types pass (2026-12-19): the four types Coffer gained to
// close the competitor gap — smart (ERC-4337/EIP-7702 account
// record), session (scoped delegated signer), escrow (destination-
// judged deal wallet), bitcoin (UTXO keypair wallet) — against the
// exact handler + crypto the Worker ships, on real node:sqlite
// storage. Bitcoin derivation is pinned to the canonical private-
// key-1 vectors (hash160 / P2PKH / P2WPKH / WIF are published,
// implementation-independent values).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import {
  handleApi,
  initSchema,
  resetRpcPool,
  clearBalanceCache,
  WALLET_TYPE_INFO,
  networksDiscovery,
  type HandlerContext,
  type SqlExec,
  type ApiRequest,
} from '../src/handler.js';
import {
  bitcoinAddressFromPrivateKey,
  bitcoinWifFromPrivateKey,
  signBitcoinMessage,
  buildSolanaNativeTransferTx,
  base58Decode,
  unb64,
  bytesToHex,
} from '../src/crypto.js';

const MASTER = 'wallet-types-test-master';
const OPERATOR = 'wallet-types-test-operator';
const BLOCKHASH = '11111111111111111111111111111111';

function rpcResult(body: unknown): unknown {
  const resultFor = (method: string): unknown => {
    switch (method) {
      case 'getBalance': return { context: { slot: 1 }, value: 0 };
      case 'getTokenAccountsByOwner': return { context: { slot: 1 }, value: [] };
      case 'getLatestBlockhash': return { context: { slot: 1 }, value: { blockhash: BLOCKHASH, lastValidBlockHeight: 9999 } };
      case 'getSignaturesForAddress': return [];
      case 'getMultipleAccounts': return { context: { slot: 1 }, value: [] };
      case 'eth_getBalance': return '0xde0b6b3a7640000'; // 1 ETH
      case 'eth_chainId': return '0x1';
      default: return null;
    }
  };
  if (Array.isArray(body)) {
    return (body as Array<{ method: string; id?: unknown }>).map((r) => ({ jsonrpc: '2.0', id: r.id ?? 1, result: resultFor(r.method) }));
  }
  const req = body as { method?: string; id?: unknown };
  return { jsonrpc: '2.0', id: req.id ?? 1, result: resultFor(String(req.method ?? '')) };
}

const stubFetch = (async (input: unknown, init?: { body?: unknown }) => {
  const url = String(input);
  if (url.includes('/address/')) {
    // esplora address read: 150,000 sats funded, 50,000 spent.
    return new Response(JSON.stringify({
      chain_stats: { funded_txo_sum: 150000, spent_txo_sum: 50000, funded_txo_count: 2, spent_txo_count: 1, tx_count: 2 },
      mempool_stats: { funded_txo_sum: 0, spent_txo_sum: 0, funded_txo_count: 0, spent_txo_count: 0, tx_count: 0 },
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  }
  const bodyText = typeof init?.body === 'string' ? init.body : '';
  let parsed: unknown = null;
  try { parsed = JSON.parse(bodyText); } catch { /* not json */ }
  return new Response(JSON.stringify(rpcResult(parsed)), { status: 200, headers: { 'content-type': 'application/json' } });
}) as unknown as typeof fetch;

function makeCtx(): { ctx: HandlerContext; db: DatabaseSync } {
  resetRpcPool();
  clearBalanceCache();
  const db = new DatabaseSync(':memory:');
  const sql: SqlExec = {
    exec(statement: string, ...params: unknown[]) {
      const stmt = db.prepare(statement);
      const isRead = /^\s*(SELECT|WITH|PRAGMA)/i.test(statement);
      const rows = isRead || /\bRETURNING\b/i.test(statement)
        ? stmt.all(...(params as never[]))
        : (stmt.run(...(params as never[])), []);
      return { toArray: () => rows as Record<string, unknown>[] };
    },
  };
  initSchema(sql);
  return {
    ctx: {
      sql,
      masterSecret: MASTER,
      operatorKey: OPERATOR,
      fetchFn: stubFetch,
      dekCache: new Map(),
      purseSecret: '',
      relayUrl: 'https://relay.test',
    } as HandlerContext,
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
    ip: `10.7.0.${(ipCounter++ % 200) + 1}`,
    query,
  };
  return handleApi(ctx, req);
}

async function mintAccount(ctx: HandlerContext, name = 'WalletTypes'): Promise<string> {
  const res = await call(ctx, 'POST', 'keys', { bearer: OPERATOR, body: { account: name } });
  assert.equal(res.status, 201, JSON.stringify(res.value));
  return (res.value as { api_key: string }).api_key;
}

async function createWallet(ctx: HandlerContext, key: string, body: Record<string, unknown>) {
  const res = await call(ctx, 'POST', 'wallets', { bearer: key, body });
  assert.equal(res.status, 201, JSON.stringify(res.value));
  return res.value as Record<string, unknown> & { id: string; address: string };
}

const BENEFICIARY = 'GmSzsrJTCLtXBNMCPYUmv8EMtPzgXCyeNtmecPNy8A1s';
const REFUND_TO = '6Wjb53hymTb13o9egqoHajV2vtRaYDnaojtKUtzEMAK9';
const STRANGER = 'DSZGnBFf6mEeLpzBH6x96A5SRrHFddmzQRbeS4oq1yy7';
const EVM_OWNER = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';
const EVM_ACCOUNT = '0x7E5F4552091A69125d5DfCb7b8C2659029395Bdf';

// ---------- catalogue ----------

test('catalogue: the four new types are in the source of truth and the network catalogue', () => {
  const types = WALLET_TYPE_INFO.map((t) => t.type);
  assert.equal(types.length, 27); // merged catalogue: ship line 23 + the private-transfer slate (burner-v2, money-burner, envelope), staging merge 2026-12-24 + receive (receive-privacy pass, 2026-12-24)
  for (const t of ['smart', 'session', 'escrow', 'bitcoin', 'inheritance', 'paper']) assert.ok(types.includes(t as never), t);
  const nets = networksDiscovery();
  const btc = nets.find((n) => n.name === 'bitcoin-mainnet');
  assert.ok(btc, 'bitcoin-mainnet is discoverable');
  assert.deepEqual(btc.wallet_types, ['bitcoin']);
  const mainnet = nets.find((n) => n.name === 'mainnet-beta');
  assert.ok((mainnet?.wallet_types as string[]).includes('session'));
  assert.ok((mainnet?.wallet_types as string[]).includes('escrow'));
  const eth = nets.find((n) => n.name === 'ethereum-mainnet');
  assert.ok((eth?.wallet_types as string[]).includes('smart'));
});

// ---------- bitcoin crypto vectors ----------

test('bitcoin: derivation matches the canonical private-key-1 vectors', () => {
  const one = new Uint8Array(32);
  one[31] = 1;
  const derived = bitcoinAddressFromPrivateKey(one, false);
  assert.equal(derived.address, 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4');
  assert.equal(derived.legacyAddress, '1BgGZ9tcN4rm9KBzDn7KprQz87SZ26SAMH');
  assert.equal(bitcoinWifFromPrivateKey(one, false), 'KwDiBf89QgGbjEhKnhXJuH7LrciVrZi3qYjgd9M7rFU73sVHnoWn');
  const t = bitcoinAddressFromPrivateKey(one, true);
  assert.ok(t.address.startsWith('tb1q'), t.address);
});

test('bitcoin: message signature verifies against the key (noble secp256k1)', () => {
  const one = new Uint8Array(32);
  one[31] = 1;
  const message = 'coffer bitcoin proof';
  const sigB64 = signBitcoinMessage(one, message);
  const sig = unb64(sigB64);
  assert.equal(sig.length, 65);
  assert.ok(sig[0] >= 31 && sig[0] <= 34, `header ${sig[0]}`);
  const prefix = new TextEncoder().encode('\x18Bitcoin Signed Message:\n');
  const msgBytes = new TextEncoder().encode(message);
  const payload = new Uint8Array(prefix.length + 1 + msgBytes.length);
  payload.set(prefix, 0);
  payload[prefix.length] = msgBytes.length;
  payload.set(msgBytes, prefix.length + 1);
  const digest = createHash('sha256').update(createHash('sha256').update(payload).digest()).digest();
  const pub = secp256k1.getPublicKey(one, true);
  assert.equal(secp256k1.verify(sig.subarray(1), new Uint8Array(digest), pub, { prehash: false }), true);
});

// ---------- bitcoin wallet ----------

test('bitcoin: create → view → message sign → WIF export round-trip → balance → named refusals', async () => {
  const { ctx } = makeCtx();
  const key = await mintAccount(ctx);
  const w = await createWallet(ctx, key, { type: 'bitcoin', label: 'btc vault' });
  assert.equal(w.chain, 'bitcoin');
  assert.equal(w.network, 'bitcoin-mainnet');
  assert.ok(String(w.address).startsWith('bc1q'), String(w.address));
  const btcBlock = w.bitcoin as { legacy_address: string; spend_signing: string };
  assert.ok(btcBlock.legacy_address.startsWith('1'), btcBlock.legacy_address);
  assert.match(btcBlock.spend_signing, /NOT BUILT/);
  assert.equal((w.verification as { status: string }).status, 'verified');

  // Message signing: the signature verifies against the exported key.
  const signed = await call(ctx, 'POST', `wallets/${w.id}/sign-message`, { bearer: key, body: { message: 'mine' } });
  assert.equal(signed.status, 200, JSON.stringify(signed.value));
  const sigVal = signed.value as { signature: string; chain: string };
  assert.equal(sigVal.chain, 'bitcoin');
  assert.equal(unb64(sigVal.signature).length, 65);

  // Export: WIF decodes back to a key that re-derives the address.
  const exp = await call(ctx, 'POST', `wallets/${w.id}/export`, { bearer: key, body: { confirm: 'EXPORT' } });
  assert.equal(exp.status, 200, JSON.stringify(exp.value));
  const sk = (exp.value as { secret_key: { format: string; wif: string; private_key_hex: string } }).secret_key;
  assert.equal(sk.format, 'bitcoin-wif');
  assert.ok(sk.wif.startsWith('K') || sk.wif.startsWith('L'), sk.wif);
  const decoded = base58Decode(sk.wif);
  assert.equal(decoded[0], 0x80);
  assert.equal(decoded[decoded.length - 5], 0x01); // compressed marker before the 4-byte checksum
  const priv = decoded.subarray(1, 33);
  assert.equal(bytesToHex(priv), sk.private_key_hex);
  assert.equal(bitcoinAddressFromPrivateKey(priv, false).address, w.address);

  // Balance: the esplora stub's 100,000 sats.
  const bal = await call(ctx, 'GET', `wallets/${w.id}/balance`, { bearer: key });
  assert.equal(bal.status, 200, JSON.stringify(bal.value));
  assert.equal((bal.value as { satoshis: string; chain: string }).satoshis, '100000');
  assert.equal((bal.value as { chain: string }).chain, 'bitcoin');

  // Spend paths refuse BY NAME — no UTXO backend exists.
  const build = await call(ctx, 'POST', `wallets/${w.id}/transfer/build`, { bearer: key, body: { to: String(w.address), amount: '1000' } });
  assert.equal(build.status, 400);
  assert.equal((build.value as { code?: string }).code, 'BUILD_NOT_APPLICABLE');
  const signTx = await call(ctx, 'POST', `wallets/${w.id}/sign-transaction`, { bearer: key, body: { transaction: 'AAAA' } });
  assert.equal(signTx.status, 400);
  assert.equal((signTx.value as { code?: string }).code, 'NOT_APPLICABLE');
  // Deposit sync is honestly skipped, not run against the wrong chain.
  const sync = await call(ctx, 'POST', `wallets/${w.id}/deposits/sync`, { bearer: key });
  assert.equal(sync.status, 200, JSON.stringify(sync.value));
  assert.match(String((sync.value as { skipped?: string }).skipped ?? ''), /Bitcoin deposit detection is not built/);
});

// ---------- session ----------

test('session: birth requirements refuse by name (parent, ttl, cap)', async () => {
  const { ctx } = makeCtx();
  const key = await mintAccount(ctx);
  const parent = await createWallet(ctx, key, { type: 'operational' });

  const noParent = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'session', ttl_seconds: 3600, policy: { spend_cap_raw: '5000' } } });
  assert.equal(noParent.status, 400);
  assert.equal((noParent.value as { code?: string }).code, 'SESSION_PARENT_REQUIRED');

  const noTtl = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'session', delegated_by: parent.id, policy: { spend_cap_raw: '5000' } } });
  assert.equal(noTtl.status, 400);
  assert.equal((noTtl.value as { code?: string }).code, 'SESSION_TTL_REQUIRED');

  const noCap = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'session', delegated_by: parent.id, ttl_seconds: 3600, policy: {} } });
  assert.equal(noCap.status, 400);
  assert.equal((noCap.value as { code?: string }).code, 'SESSION_CAP_REQUIRED');

  const ghostParent = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'session', delegated_by: 'wal_missing', ttl_seconds: 3600, policy: { spend_cap_raw: '5000' } } });
  assert.equal(ghostParent.status, 400);
  assert.equal((ghostParent.value as { code?: string }).code, 'SESSION_PARENT_NOT_FOUND');
});

test('session: signs under its cap, refuses over it, expires by name, key survives expiry', async () => {
  const { ctx, db } = makeCtx();
  const key = await mintAccount(ctx);
  const parent = await createWallet(ctx, key, { type: 'operational' });
  const s = await createWallet(ctx, key, {
    type: 'session', delegated_by: parent.id, ttl_seconds: 3600, policy: { spend_cap_raw: '5000' },
  });
  const sessBlock = s.session as { delegated_by: string; expired: boolean };
  assert.equal(sessBlock.delegated_by, parent.id);
  assert.equal(sessBlock.expired, false);
  assert.ok(typeof s.expires_at === 'number');

  // A session cannot parent another session.
  const chained = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'session', delegated_by: s.id, ttl_seconds: 60, policy: { spend_cap_raw: '1' } } });
  assert.equal(chained.status, 400);
  assert.equal((chained.value as { code?: string }).code, 'SESSION_PARENT_IS_SESSION');

  // Signs a message, and a transaction under the cap.
  const msg = await call(ctx, 'POST', `wallets/${s.id}/sign-message`, { bearer: key, body: { message: 'session proof' } });
  assert.equal(msg.status, 200, JSON.stringify(msg.value));
  const underTx = buildSolanaNativeTransferTx({ from: s.address, to: STRANGER, lamports: 4000n, blockhash: BLOCKHASH });
  const under = await call(ctx, 'POST', `wallets/${s.id}/sign-transaction`, { bearer: key, body: { transaction: underTx } });
  assert.equal(under.status, 200, JSON.stringify(under.value));
  const overTx = buildSolanaNativeTransferTx({ from: s.address, to: STRANGER, lamports: 6000n, blockhash: BLOCKHASH });
  const over = await call(ctx, 'POST', `wallets/${s.id}/sign-transaction`, { bearer: key, body: { transaction: overTx } });
  assert.equal(over.status, 403);
  assert.equal((over.value as { code?: string }).code, 'WALLET_POLICY_CAP');

  // The cap cannot be removed through the policy door.
  const strip = await call(ctx, 'PATCH', `wallets/${s.id}/policy`, { bearer: key, body: { policy: {} } });
  assert.equal(strip.status, 400);
  assert.equal((strip.value as { code?: string }).code, 'SESSION_CAP_REQUIRED');
  const raise = await call(ctx, 'PATCH', `wallets/${s.id}/policy`, { bearer: key, body: { policy: { spend_cap_raw: '9000' } } });
  assert.equal(raise.status, 200, JSON.stringify(raise.value));

  // Expiry: signing refuses by name; the key is NOT destroyed.
  db.prepare(`UPDATE wallets SET expiresAt = ? WHERE id = ?`).run(Date.now() - 1000, s.id);
  const expiredMsg = await call(ctx, 'POST', `wallets/${s.id}/sign-message`, { bearer: key, body: { message: 'too late' } });
  assert.equal(expiredMsg.status, 403);
  assert.equal((expiredMsg.value as { code?: string }).code, 'SESSION_EXPIRED');
  const view = await call(ctx, 'GET', `wallets/${s.id}`, { bearer: key });
  assert.equal((view.value as { status: string }).status, 'expired');
  const exp = await call(ctx, 'POST', `wallets/${s.id}/export`, { bearer: key, body: { confirm: 'EXPORT' } });
  assert.equal(exp.status, 200, 'the expired session key remains exportable — expiry refuses signing, it does not destroy');
});

test('session: an EVM-network session is a secp256k1 signer', async () => {
  const { ctx } = makeCtx();
  const key = await mintAccount(ctx);
  const parent = await createWallet(ctx, key, { type: 'evm' });
  const s = await createWallet(ctx, key, {
    type: 'session', delegated_by: parent.id, ttl_seconds: 3600, network: 'ethereum-mainnet', policy: { spend_cap_raw: '1000' },
  });
  assert.ok(s.address.startsWith('0x'), s.address);
  assert.equal(s.chain, 'ethereum');
  assert.equal((s.session as { key_family: string }).key_family, 'evm-secp256k1');
  const msg = await call(ctx, 'POST', `wallets/${s.id}/sign-message`, { bearer: key, body: { message: 'evm session' } });
  assert.equal(msg.status, 200, JSON.stringify(msg.value));
  assert.equal((msg.value as { chain: string }).chain, 'evm');
});

// ---------- escrow ----------

test('escrow: birth requirements refuse by name (beneficiary, refund, deadline)', async () => {
  const { ctx } = makeCtx();
  const key = await mintAccount(ctx);
  const future = Math.floor(Date.now() / 1000) + 3600;
  const noBen = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'escrow', network: 'devnet', refund_to: REFUND_TO, deadline: future } });
  assert.equal(noBen.status, 400);
  assert.equal((noBen.value as { code?: string }).code, 'ESCROW_BENEFICIARY_REQUIRED');
  const noRef = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'escrow', network: 'devnet', beneficiary: BENEFICIARY, deadline: future } });
  assert.equal(noRef.status, 400);
  assert.equal((noRef.value as { code?: string }).code, 'ESCROW_REFUND_REQUIRED');
  const noDl = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'escrow', network: 'devnet', beneficiary: BENEFICIARY, refund_to: REFUND_TO } });
  assert.equal(noDl.status, 400);
  assert.equal((noDl.value as { code?: string }).code, 'ESCROW_DEADLINE_REQUIRED');
  const past = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'escrow', network: 'devnet', beneficiary: BENEFICIARY, refund_to: REFUND_TO, deadline: Math.floor(Date.now() / 1000) - 60 } });
  assert.equal(past.status, 400);
  assert.equal((past.value as { code?: string }).code, 'ESCROW_DEADLINE_PAST');
});

test('escrow: the judge pays the beneficiary before the deadline and only refund_to after it', async () => {
  const { ctx, db } = makeCtx();
  const key = await mintAccount(ctx);
  const deadline = Math.floor(Date.now() / 1000) + 3600;
  const w = await createWallet(ctx, key, {
    type: 'escrow', network: 'devnet', beneficiary: BENEFICIARY, refund_to: REFUND_TO, deadline,
    amount_raw: '2000000', policy: { spend_cap_raw: '100000000' },
  });
  assert.equal(w.escrow_status, 'open');
  const terms = w.escrow as { beneficiary: string; window: string };
  assert.equal(terms.beneficiary, BENEFICIARY);
  assert.equal(terms.window, 'release');

  // Build door: beneficiary builds, stranger and refund_to refuse (release window).
  const buildOk = await call(ctx, 'POST', `wallets/${w.id}/transfer/build`, { bearer: key, body: { to: BENEFICIARY, amount: '1000000' } });
  assert.equal(buildOk.status, 200, JSON.stringify(buildOk.value));
  const buildRefund = await call(ctx, 'POST', `wallets/${w.id}/transfer/build`, { bearer: key, body: { to: REFUND_TO, amount: '1000000' } });
  assert.equal(buildRefund.status, 403);
  assert.equal((buildRefund.value as { code?: string }).code, 'ESCROW_DESTINATION');
  const buildStranger = await call(ctx, 'POST', `wallets/${w.id}/transfer/build`, { bearer: key, body: { to: STRANGER, amount: '1000000' } });
  assert.equal(buildStranger.status, 403);
  assert.equal((buildStranger.value as { code?: string }).code, 'ESCROW_DESTINATION');

  // Sign door: a raw transaction to the beneficiary signs and chains the release.
  const relTx = buildSolanaNativeTransferTx({ from: w.address, to: BENEFICIARY, lamports: 1000000n, blockhash: BLOCKHASH });
  const rel = await call(ctx, 'POST', `wallets/${w.id}/sign-transaction`, { bearer: key, body: { transaction: relTx } });
  assert.equal(rel.status, 200, JSON.stringify(rel.value));
  const after = await call(ctx, 'GET', `wallets/${w.id}`, { bearer: key });
  assert.equal((after.value as { escrow_status: string }).escrow_status, 'released');
  const badTx = buildSolanaNativeTransferTx({ from: w.address, to: STRANGER, lamports: 1000000n, blockhash: BLOCKHASH });
  const bad = await call(ctx, 'POST', `wallets/${w.id}/sign-transaction`, { bearer: key, body: { transaction: badTx } });
  assert.equal(bad.status, 403);
  assert.equal((bad.value as { code?: string }).code, 'ESCROW_DESTINATION');

  // Swap builds refuse: an escrow pays out, it does not trade.
  // (Checked on a mainnet escrow — the trade door is mainnet-only
  // and refuses devnet wallets before the type judge is reached.)
  const wMain = await createWallet(ctx, key, {
    type: 'escrow', beneficiary: BENEFICIARY, refund_to: REFUND_TO,
    deadline: Math.floor(Date.now() / 1000) + 3600, acknowledge_unprotected: true,
    policy: { spend_cap_raw: '100000000' },
  });
  const swap = await call(ctx, 'POST', `wallets/${wMain.id}/swap/build`, { bearer: key, body: { token_in: 'SOL', token_out: 'USDC', amount: '1000' } });
  assert.equal(swap.status, 400, JSON.stringify(swap.value));
  assert.equal((swap.value as { code?: string }).code, 'BUILD_NOT_APPLICABLE');

  // Past the deadline the window flips: refund_to builds, the beneficiary refuses.
  const w2 = await createWallet(ctx, key, {
    type: 'escrow', network: 'devnet', beneficiary: BENEFICIARY, refund_to: REFUND_TO,
    deadline: Math.floor(Date.now() / 1000) + 120, policy: { spend_cap_raw: '100000000' },
  });
  const rows = db.prepare(`SELECT meta FROM wallets WHERE id = ?`).all(w2.id) as { meta: string }[];
  const meta = JSON.parse(rows[0].meta) as { escrow_deal: { deadline: number } };
  meta.escrow_deal.deadline = Math.floor(Date.now() / 1000) - 10; // deal terms ride meta.escrow_deal since the catalogue merge (meta.escrow is the custody shape)
  db.prepare(`UPDATE wallets SET meta = ? WHERE id = ?`).run(JSON.stringify(meta), w2.id);
  const view2 = await call(ctx, 'GET', `wallets/${w2.id}`, { bearer: key });
  assert.equal((view2.value as { escrow_status: string }).escrow_status, 'refundable');
  const refundBuild = await call(ctx, 'POST', `wallets/${w2.id}/transfer/build`, { bearer: key, body: { to: REFUND_TO, amount: '1000000' } });
  assert.equal(refundBuild.status, 200, JSON.stringify(refundBuild.value));
  const lateBen = await call(ctx, 'POST', `wallets/${w2.id}/transfer/build`, { bearer: key, body: { to: BENEFICIARY, amount: '1000000' } });
  assert.equal(lateBen.status, 403);
  assert.equal((lateBen.value as { code?: string }).code, 'ESCROW_DESTINATION');
});

// ---------- smart ----------

test('smart: a record — create/view/balance real, signing and export refused by design', async () => {
  const { ctx, db } = makeCtx();
  const key = await mintAccount(ctx);
  const noOwner = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'smart', account_address: EVM_ACCOUNT } });
  assert.equal(noOwner.status, 400);
  assert.equal((noOwner.value as { code?: string }).code, 'SMART_OWNER_REQUIRED');
  const noAccount = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'smart', owner_address: EVM_OWNER } });
  assert.equal(noAccount.status, 400);
  assert.equal((noAccount.value as { code?: string }).code, 'SMART_ACCOUNT_REQUIRED');

  const w = await createWallet(ctx, key, { type: 'smart', owner_address: EVM_OWNER, account_address: EVM_ACCOUNT });
  assert.equal(w.address, EVM_ACCOUNT);
  assert.equal(w.chain, 'ethereum');
  assert.equal(w.holds_secret, false);
  const sm = w.smart as { owner_address: string; standard: string; record_only: boolean };
  assert.equal(sm.owner_address, EVM_OWNER);
  assert.equal(sm.standard, 'erc-4337');
  assert.equal(sm.record_only, true);
  const rows = db.prepare(`SELECT secretPacket FROM wallets WHERE id = ?`).all(w.id) as { secretPacket: string }[];
  assert.equal(rows[0].secretPacket, '');

  // Balances read through the EVM read path (stub: 1 ETH).
  const bal = await call(ctx, 'GET', `wallets/${w.id}/balance`, { bearer: key });
  assert.equal(bal.status, 200, JSON.stringify(bal.value));
  assert.equal((bal.value as { wei: string }).wei, '1000000000000000000');

  // No key exists: signing and export refuse by design.
  const sign = await call(ctx, 'POST', `wallets/${w.id}/sign-message`, { bearer: key, body: { message: 'x' } });
  assert.equal(sign.status, 400);
  const exp = await call(ctx, 'POST', `wallets/${w.id}/export`, { bearer: key, body: { confirm: 'EXPORT' } });
  assert.equal(exp.status, 400);
  assert.equal((exp.value as { code?: string }).code, 'EXPORT_NOT_APPLICABLE');
  const build = await call(ctx, 'POST', `wallets/${w.id}/transfer/build`, { bearer: key, body: { to: EVM_OWNER, amount: '1000' } });
  assert.equal(build.status, 400);
  assert.equal((build.value as { code?: string }).code, 'BUILD_NOT_APPLICABLE');
});
