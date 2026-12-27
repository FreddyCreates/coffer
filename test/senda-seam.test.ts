// The Senda seam, closed (senda-seam pass, 2026-12-24).
// The Sendapay lane built the SolSend-in-Senda surfacing
// against schema coffer-senda-coin/1 and returned three gaps
// on Coffer's side; this battery pins all three shut:
//   GAP 2 — the token page 500'd for ADOPTED mints (the adopt
//     door stored a subject with a kind and no name, and the
//     page's escHtml threw on the missing name). Pinned: an
//     adopted mint's page answers 200; a nameless-subject
//     record's page answers 200; an unknown mint answers a
//     guided 404, never a bare 500.
//   GAP 3 — no distribution buckets on the seam. Pinned: the
//     declaration rides adopt / the distribution door, is
//     validated (wallet exists, on-network, shares ≤ 100),
//     and the seam serves it with kept-state balances —
//     'unread' with a null balance when no state exists,
//     never an invented figure; undeclared → null.
//   GAP 1 — no settled-volume data on the seam. Pinned: the
//     series derives from Coffer's own audit records
//     (deposit.detected + payment.executed merged by
//     signature, wallet.tx_signed attribution), per-network
//     totals, other mints excluded — and the sign door now
//     chains token_outflows_detailed (the mint with the
//     outflow) so outbound settles are attributable.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { handleApi, initSchema, resetRpcPool, clearBalanceCache, type ApiRequest, type HandlerContext } from '../src/handler.js';
import { buildSolanaTokenTransferTx, parseSolanaTransaction, solanaTokenOutflowDetails, base58Decode, base58Encode } from '../src/crypto.js';

const OPERATOR = 'test-operator-token';
const BLOCKHASH = '11111111111111111111111111111111';
const MINT = 'G9b64YaNb9h6sEsSwXx4uZnm9qaFrm1t6maADYcdyH4m';
// The two real mainnet SolSend settles (from the launch
// record) — used here as well-formed signature fixtures.
const SIG1 = 'DdrzJoQ6w5sFtYEjxyG4A2RkTEVZHykPspLaerz8xvaN4yd72H3upXSS746LPDrJ4VyhMnPwHoHcnry1yPuQzQo';
const SIG2 = '3NKRimLiCGJf2Avu8P47mYm3KFbR5HEimZ9THgn2Lx3bSuco5fay7Edm86ub99j8qdPxpGkMeXuGq9x2FCFJiVPk';
const TOKEN_2022 = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';

function mintInfo(): Record<string, unknown> {
  return {
    decimals: 6, supply: '1000000000000', mintAuthority: null, freezeAuthority: null, isInitialized: true,
    extensions: [
      { extension: 'metadataPointer', state: { authority: 'C6gSqoQGP48VgDf5BJnxcMcgkiVFXQ3hKDn4g58qLLDy', metadataAddress: MINT } },
      { extension: 'mintCloseAuthority', state: { closeAuthority: 'C6gSqoQGP48VgDf5BJnxcMcgkiVFXQ3hKDn4g58qLLDy' } },
      { extension: 'tokenMetadata', state: { mint: MINT, name: 'SolSend', symbol: 'SOLSEND', uri: `https://coffer.pocketnova.app/v1/token/${MINT}/metadata.json`, updateAuthority: 'C6gSqoQGP48VgDf5BJnxcMcgkiVFXQ3hKDn4g58qLLDy', additionalMetadata: [] } },
    ],
  };
}
function makeStub() {
  return (async (input: unknown, init?: { body?: unknown }) => {
    const bodyText = typeof init?.body === 'string' ? init.body : '';
    let parsed: unknown = null;
    try { parsed = JSON.parse(bodyText); } catch { /* */ }
    const resultFor = (method: string): unknown => {
      switch (method) {
        case 'getBalance': return { context: { slot: 1 }, value: 0 };
        case 'getTokenAccountsByOwner': return { context: { slot: 1 }, value: [] };
        case 'getLatestBlockhash': return { context: { slot: 1 }, value: { blockhash: BLOCKHASH, lastValidBlockHeight: 9999 } };
        case 'getAccountInfo': return { context: { slot: 1 }, value: { data: { parsed: { info: mintInfo() } }, owner: TOKEN_2022 } };
        default: return null;
      }
    };
    const one = (req: { method?: string; id?: unknown }) => ({ jsonrpc: '2.0', id: req.id ?? 1, result: resultFor(String(req.method ?? '')) });
    const payload = Array.isArray(parsed) ? parsed.map(one) : one((parsed ?? {}) as { method?: string });
    return new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
}
function makeCtx(): HandlerContext {
  resetRpcPool(); clearBalanceCache();
  const db = new DatabaseSync(':memory:');
  const sql = {
    exec: (query: string, ...params: unknown[]) => {
      const stmt = db.prepare(query);
      const isRead = /^\s*(SELECT|WITH|PRAGMA)/i.test(query);
      const rows = isRead || /\bRETURNING\b/i.test(query) ? stmt.all(...(params as never[])) : (stmt.run(...(params as never[])), []);
      return { toArray: () => rows as Record<string, unknown>[] };
    },
  } as unknown as HandlerContext['sql'];
  initSchema(sql);
  return { sql, masterSecret: 'seam-master', operatorKey: OPERATOR, fetchFn: makeStub(), dekCache: new Map(), purseSecret: '', relayUrl: 'https://relay.test' };
}
async function call(ctx: HandlerContext, method: string, path: string, opts: { body?: unknown; bearer?: string | null } = {}) {
  const segments = path.split('/').filter(Boolean);
  const req: ApiRequest = { method, segments, body: opts.body ?? null, bearer: opts.bearer === null ? null : (opts.bearer ?? OPERATOR), ip: '203.0.113.9', query: {}, idempotencyKey: null };
  return handleApi(ctx, req);
}

interface Boot { ctx: HandlerContext; key: string; homeId: string; homeAddress: string; launchId: string }
async function boot(distribution?: unknown): Promise<Boot> {
  const ctx = makeCtx();
  const res = await call(ctx, 'POST', 'keys', { body: { account: 'Seam' } });
  const key = (res.value as { api_key: string }).api_key;
  const w = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'treasury', acknowledge_unprotected: true } });
  const homeId = (w.value as { id: string }).id;
  const homeAddress = (w.value as { address: string }).address;
  const ad = await call(ctx, 'POST', 'launch/adopt', { bearer: key, body: { mint: MINT, wallet_id: homeId, ...(distribution !== undefined ? { distribution } : {}) } });
  assert.equal(ad.status, 201, JSON.stringify(ad.value));
  const launchId = (ad.value as { launch: { launch_id: string } }).launch.launch_id;
  return { ctx, key, homeId, homeAddress, launchId };
}
async function addWallet(ctx: HandlerContext, key: string): Promise<{ id: string; address: string }> {
  const w = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'treasury', acknowledge_unprotected: true } });
  const v = w.value as { id: string; address: string };
  return { id: v.id, address: v.address };
}

test('gap 2: an adopted mint\'s token page answers 200; an unknown mint a guided 404', async () => {
  const { ctx } = await boot();
  const page = await call(ctx, 'GET', `token/${MINT}`, { bearer: null });
  assert.equal(page.status, 200, JSON.stringify(page.value));
  const html = new TextDecoder().decode((page as { rawBody?: Uint8Array }).rawBody);
  assert.ok(html.includes('SolSend'), 'the page names the token');
  const meta = await call(ctx, 'GET', `token/${MINT}/metadata.json`, { bearer: null });
  assert.equal(meta.status, 200);
  const missing = await call(ctx, 'GET', 'token/4Nd1mPzVRYLGYbBJkLMPkBvTzVKKaaJ2mUJzUJzUJzUJ', { bearer: null });
  assert.equal(missing.status, 404, JSON.stringify(missing.value));
  assert.equal((missing.value as { code?: string }).code, 'LAUNCH_NOT_FOUND');
});

test('gap 2: a nameless-subject record (the pre-fix adopt shape) still renders', async () => {
  const { ctx, launchId } = await boot();
  // Rewrite the subject to the exact shape the pre-fix adopt
  // door stored — kind only, no name — and prove the page
  // renders instead of throwing.
  ctx.sql.exec(`UPDATE launches SET subject = ? WHERE id = ?`, JSON.stringify({ kind: 'asset' }), launchId);
  const page = await call(ctx, 'GET', `token/${MINT}`, { bearer: null });
  assert.equal(page.status, 200, JSON.stringify(page.value));
});

test('gap 3: distribution declared at adoption, served with kept-state balances', async () => {
  const ctx = makeCtx();
  const res = await call(ctx, 'POST', 'keys', { body: { account: 'SeamDist' } });
  const key = (res.value as { api_key: string }).api_key;
  const home = await addWallet(ctx, key);
  const agent = await addWallet(ctx, key);
  const ad = await call(ctx, 'POST', 'launch/adopt', {
    bearer: key,
    body: {
      mint: MINT, wallet_id: home.id,
      distribution: [
        { name: 'Treasury', share_pct: 30, wallet_id: home.id },
        { name: 'Agent', share_pct: 20, wallet_id: agent.id },
      ],
    },
  });
  assert.equal(ad.status, 201, JSON.stringify(ad.value));
  const coin = await call(ctx, 'GET', `senda/coins/${MINT}`, { bearer: null });
  assert.equal(coin.status, 200);
  const dist = (coin.value as { distribution: { declared_total_pct: number; buckets: Array<Record<string, unknown>> } }).distribution;
  assert.equal(dist.declared_total_pct, 50);
  assert.equal(dist.buckets.length, 2);
  // No kept state exists yet: the balance says unread, null —
  // never an invented zero.
  assert.equal(dist.buckets[1].balance_state, 'unread');
  assert.equal(dist.buckets[1].balance_raw, null);
  // Seed the agent wallet's kept state holding the mint: the
  // seam now reads the balance from it, with its slot.
  ctx.sql.exec(
    `INSERT INTO wallet_chain_state(walletId, accountId, network, lamports, tokensJson, coverageMode, chainState, slot, syncedAt, lastAttemptAt, lastError, attemptsJson, updatedAt)
     VALUES(?, 'acc', 'mainnet', 477000, ?, 'full-scan', 'has_history', 4242, 123456, NULL, NULL, '[]', 123456)`,
    agent.id, JSON.stringify([{ mint: MINT, account: 'ata', amount: '190000000000', decimals: 6, uiAmount: 190000 }]),
  );
  const coin2 = await call(ctx, 'GET', `senda/coins/${MINT}`, { bearer: null });
  const dist2 = (coin2.value as { distribution: { buckets: Array<Record<string, unknown>> } }).distribution;
  assert.equal(dist2.buckets[1].balance_state, 'read');
  assert.equal(dist2.buckets[1].balance_raw, '190000000000');
  assert.equal(dist2.buckets[1].slot, 4242);
  // The home bucket holds none of the mint under a completed
  // read once ITS state exists: an honest zero, not unread.
  ctx.sql.exec(
    `INSERT INTO wallet_chain_state(walletId, accountId, network, lamports, tokensJson, coverageMode, chainState, slot, syncedAt, lastAttemptAt, lastError, attemptsJson, updatedAt)
     VALUES(?, 'acc', 'mainnet', 480000, '[]', 'full-scan', 'has_history', 4243, 123457, NULL, NULL, '[]', 123457)`,
    home.id,
  );
  const coin3 = await call(ctx, 'GET', `senda/coins/${MINT}`, { bearer: null });
  const dist3 = (coin3.value as { distribution: { buckets: Array<Record<string, unknown>> } }).distribution;
  assert.equal(dist3.buckets[0].balance_state, 'read');
  assert.equal(dist3.buckets[0].balance_raw, '0');
});

test('gap 3: the distribution door sets, validates, and clears', async () => {
  const { ctx, key, homeId, launchId } = await boot();
  // Undeclared: the seam says null.
  const coin0 = await call(ctx, 'GET', `senda/coins/${MINT}`, { bearer: null });
  assert.equal((coin0.value as { distribution: unknown }).distribution, null);
  const agent = await addWallet(ctx, key);
  const set = await call(ctx, 'POST', `launch/${launchId}/distribution`, {
    bearer: key,
    body: { buckets: [{ name: 'Treasury', share_pct: 30, wallet_id: homeId }, { name: 'Agent', share_pct: 20, wallet_id: agent.id }] },
  });
  assert.equal(set.status, 201, JSON.stringify(set.value));
  const coin1 = await call(ctx, 'GET', `senda/coins/${MINT}`, { bearer: null });
  assert.equal(((coin1.value as { distribution: { buckets: unknown[] } }).distribution).buckets.length, 2);
  // A bucket naming a wallet Coffer does not hold refuses.
  const ghost = await call(ctx, 'POST', `launch/${launchId}/distribution`, {
    bearer: key, body: { buckets: [{ name: 'Ghost', share_pct: 10, wallet_id: 'wal_doesnotexist' }] },
  });
  assert.equal(ghost.status, 400);
  assert.equal((ghost.value as { code?: string }).code, 'LAUNCH_BAD_DISTRIBUTION');
  // Shares past 100 refuse.
  const over = await call(ctx, 'POST', `launch/${launchId}/distribution`, {
    bearer: key, body: { buckets: [{ name: 'A', share_pct: 80, wallet_id: homeId }, { name: 'B', share_pct: 50, wallet_id: agent.id }] },
  });
  assert.equal(over.status, 400);
  assert.equal((over.value as { code?: string }).code, 'LAUNCH_BAD_DISTRIBUTION');
  // An empty list clears the declaration.
  const clear = await call(ctx, 'POST', `launch/${launchId}/distribution`, { bearer: key, body: { buckets: [] } });
  assert.equal(clear.status, 201, JSON.stringify(clear.value));
  const coin2 = await call(ctx, 'GET', `senda/coins/${MINT}`, { bearer: null });
  assert.equal((coin2.value as { distribution: unknown }).distribution, null);
});

test('gap 1: settled volume derives from Coffer\'s own records, merged by signature', async () => {
  const ctx = makeCtx();
  const res = await call(ctx, 'POST', 'keys', { body: { account: 'SeamVol' } });
  const key = (res.value as { api_key: string }).api_key;
  const home = await addWallet(ctx, key);
  const agent = await addWallet(ctx, key);
  const ad = await call(ctx, 'POST', 'launch/adopt', {
    bearer: key,
    body: {
      mint: MINT, wallet_id: home.id,
      distribution: [
        { name: 'Treasury', share_pct: 30, wallet_id: home.id },
        { name: 'Agent', share_pct: 20, wallet_id: agent.id },
      ],
    },
  });
  assert.equal(ad.status, 201, JSON.stringify(ad.value));
  const seed = (walletId: string, event: string, detail: Record<string, unknown>, ts: number) => {
    ctx.sql.exec(`INSERT INTO audit(accountId, walletId, event, detail, prevHash, hash, ts) VALUES('acc', ?, ?, ?, 'p', 'h', ?)`,
      walletId, event, JSON.stringify(detail), ts);
  };
  // Settle 1: the pay engine executed it FROM the agent
  // bucket TO the home wallet, and deposit detection chained
  // the landing on the home wallet — one movement, two
  // witnesses, counted once.
  seed(agent.id, 'payment.executed', { asset: 'SOLSEND', amount: '5000000000', to: home.address, signature: SIG1, payment_id: 'pay_1', network: 'mainnet' }, 900);
  seed(home.id, 'deposit.detected', { signature: SIG1, asset: 'SOLSEND', mint: MINT, amount: '5000000000', decimals: 6, address: home.address, source: 'watch' }, 1000);
  // Settle 2: detection chained the landing; the sender is
  // attributed by the sign record carrying the signature.
  seed(agent.id, 'wallet.tx_signed', { kind: 'raw', chain: 'solana', network: 'mainnet', signature: SIG2 }, 1900);
  seed(home.id, 'deposit.detected', { signature: SIG2, asset: 'SOLSEND', mint: MINT, amount: '5000000000', decimals: 6, address: home.address, source: 'watch' }, 2000);
  // Noise: another mint's deposit on the same wallet is not
  // this coin's volume.
  seed(home.id, 'deposit.detected', { signature: SIG1.replace('D', 'E'), asset: 'OTHER', mint: 'SomeOtherMint1111111111111111111111111111111', amount: '999000000', decimals: 6, address: home.address, source: 'watch' }, 3000);

  const coin = await call(ctx, 'GET', `senda/coins/${MINT}`, { bearer: null });
  assert.equal(coin.status, 200);
  const vol = (coin.value as { settled_volume: { networks: Record<string, { settled_raw: string; count: number }>; settles: Array<Record<string, unknown>> } }).settled_volume;
  assert.equal(vol.networks.mainnet.settled_raw, '10000000000');
  assert.equal(vol.networks.mainnet.count, 2);
  assert.equal(vol.settles.length, 2);
  const s1 = vol.settles.find((s) => s.signature === SIG1)!;
  assert.equal(s1.from_wallet_id, agent.id);
  assert.equal(s1.to_wallet_id, home.id);
  assert.equal(s1.amount_raw, '5000000000');
  assert.ok(String(s1.source).includes('deposit_detected'));
  assert.ok(String(s1.source).includes('payment_executed'));
  const s2 = vol.settles.find((s) => s.signature === SIG2)!;
  assert.equal(s2.from_wallet_id, agent.id, 'the sign record attributes the sender');
  assert.equal(s2.to_wallet_id, home.id);
});

test('gap 1 recording: token outflow details carry the mint off the wire', () => {
  const wallet = base58Encode(new Uint8Array(32).fill(7));
  const mint = base58Encode(new Uint8Array(32).fill(9));
  const sourceAta = base58Encode(new Uint8Array(32).fill(11));
  const destAta = base58Encode(new Uint8Array(32).fill(13));
  const destOwner = base58Encode(new Uint8Array(32).fill(15));
  // transferChecked (what Coffer's builders emit): the mint
  // is a wire fact.
  const checked = buildSolanaTokenTransferTx({
    from: wallet, mint, sourceAta, destAta, destOwner,
    amount: 5000000000n, decimals: 6, tokenProgramId: TOKEN_2022, destAtaExists: true, blockhash: BLOCKHASH, version: 'legacy',
  });
  const checkedDetails = solanaTokenOutflowDetails(parseSolanaTransaction(checked), base58Decode(wallet));
  assert.deepEqual(checkedDetails, [{ amount: 5000000000n, mint }]);
  // A plain transfer (disc 3): the wire names no mint — the
  // detail records null rather than a guess. Hand-assembled
  // legacy wire: keys [wallet, sourceAta, destAta, program].
  const program = base58Decode(TOKEN_2022);
  const keys = [base58Decode(wallet), base58Decode(sourceAta), base58Decode(destAta), program];
  const amount = new Uint8Array(8);
  new DataView(amount.buffer).setBigUint64(0, 7000000000n, true);
  const message = new Uint8Array([
    1, 0, 1, keys.length, ...keys.flatMap((k) => [...k]), ...new Uint8Array(32),
    1, 3, 3, 1, 2, 0, 9, 3, ...amount,
  ]);
  const wire = new Uint8Array([1, ...new Uint8Array(64), ...message]);
  let binary = '';
  for (const b of wire) binary += String.fromCharCode(b);
  const plainDetails = solanaTokenOutflowDetails(parseSolanaTransaction(btoa(binary)), base58Decode(wallet));
  assert.deepEqual(plainDetails, [{ amount: 7000000000n, mint: null }]);
});
