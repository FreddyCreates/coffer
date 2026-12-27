// Production-wallets battery (2026-12-05): the Phantom-grade
// guarantees as executable facts — production role types born
// with policies, mainnet-first defaults pinned for every type,
// funded-wallet destruction protections (delete / family seed /
// burner expiry), backup state derived from the audit chain, and
// funding detection. RPC is stubbed per address (the readlayer
// pattern): funded, empty, and failing variants.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import {
  handleApi,
  initSchema,
  sweepExpiredBurners,
  clearBalanceCache,
  resetRpcPool,
  type HandlerContext,
  type SqlExec,
  type ApiRequest,
} from '../src/handler.js';

const MASTER = 'test-master-secret-not-production';
const OPERATOR = 'test-operator-key-not-production';

interface StubToken { mint: string; amount: string; decimals: number; uiAmount: number }
interface StubBalance { lamports: number; tokens?: StubToken[] }

/** A Solana+EVM JSON-RPC stub keyed by address. fail=true answers
 *  every call with a definitive 403 (the read layer's fast-dead
 *  path) so unverified-balance behavior is exercised. */
function stubFetch(balances: Map<string, StubBalance>, opts: { fail?: boolean } = {}): typeof fetch {
  const resultFor = (method: string, params: unknown[]): unknown => {
    const address = typeof params[0] === 'string' ? params[0] : '';
    const bal = balances.get(address) ?? { lamports: 0 };
    switch (method) {
      case 'getBalance': return { context: { slot: 1 }, value: bal.lamports };
      case 'getTokenAccountsByOwner': {
        const programId = (params[1] as { programId?: string } | undefined)?.programId ?? '';
        if (programId !== 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA') return { context: { slot: 1 }, value: [] };
        return {
          context: { slot: 1 },
          value: (bal.tokens ?? []).map((t, i) => ({
            pubkey: `StubTokenAcct${i}1111111111111111111111111`,
            account: { data: { parsed: { info: { mint: t.mint, tokenAmount: { amount: t.amount, decimals: t.decimals, uiAmount: t.uiAmount } } } } },
          })),
        };
      }
      case 'getMultipleAccounts': return { context: { slot: 1 }, value: [] };
      case 'getAccountInfo': return { context: { slot: 1 }, value: null };
      case 'getLatestBlockhash': return { context: { slot: 1 }, value: { blockhash: '11111111111111111111111111111111', lastValidBlockHeight: 1 } };
      case 'eth_getBalance': return '0x0';
      case 'eth_gasPrice': return '0x3b9aca00';
      case 'eth_estimateGas': return '0x5208';
      case 'eth_getTransactionCount': return '0x0';
      case 'eth_call': return '0x' + '0'.repeat(64);
      default: return null;
    }
  };
  return (async (_input: unknown, init?: { body?: string }) => {
    if (opts.fail) {
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'stub refusal' } }), { status: 403, headers: { 'content-type': 'application/json' } });
    }
    const parsed = JSON.parse(init?.body ?? '{}') as { method?: string; params?: unknown[]; id?: number } | Array<{ method: string; params?: unknown[]; id: number }>;
    const answer = (r: { method?: string; params?: unknown[]; id?: number }) => ({ jsonrpc: '2.0', id: r.id ?? 1, result: resultFor(r.method ?? '', r.params ?? []) });
    const payload = Array.isArray(parsed) ? parsed.map(answer) : answer(parsed);
    return new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
}

function makeCtx(fetchFn?: typeof fetch): { ctx: HandlerContext; db: DatabaseSync } {
  resetRpcPool();
  clearBalanceCache();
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
      fetchFn: fetchFn ?? stubFetch(new Map()),
      dekCache: new Map(),
      purseSecret: '',
      relayUrl: 'https://relay.test',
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
    bearer: opts.bearer === undefined ? null : opts.bearer,
    ip: `10.2.0.${(ipCounter++ % 200) + 1}`,
    query,
  };
  return handleApi(ctx, req);
}

async function mintAccount(ctx: HandlerContext, name = 'Prod'): Promise<string> {
  const res = await call(ctx, 'POST', 'keys', { bearer: OPERATOR, body: { account: name } });
  assert.equal(res.status, 201, JSON.stringify(res.value));
  return (res.value as { api_key: string }).api_key;
}

interface WalletViewT {
  id: string; type: string; network: string; address: string;
  policy?: Record<string, unknown>; backup?: { status: string; via: string[] };
  recovery?: { status: string; kind: string | null; via: string[] };
  backup_warning?: string; status: string;
}

async function createWallet(ctx: HandlerContext, key: string, body: Record<string, unknown>): Promise<WalletViewT> {
  const res = await call(ctx, 'POST', 'wallets', { bearer: key, body });
  assert.equal(res.status, 201, JSON.stringify(res.value));
  return res.value as WalletViewT;
}

const SOME_ADDRESS = '11111111111111111111111111111111';
const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';

test('production types: born with a policy, mainnet by default, backup state loud', async () => {
  clearBalanceCache();
  const { ctx } = makeCtx();
  const key = await mintAccount(ctx);
  for (const type of ['trading', 'transfer', 'treasury', 'bank', 'neobank']) {
    const w = await createWallet(ctx, key, { type, acknowledge_unprotected: true });
    assert.equal(w.network, 'mainnet-beta', `${type} must default to mainnet`);
    assert.deepEqual(w.policy, {}, `${type} is born with a policy (exists, uncapped)`);
    // Never-lose-a-wallet enforcement (2026-12-08): production types
    // are born covered by the engine's account recovery binding — the
    // unprotected birth this loop once asserted is structurally gone.
    assert.equal(w.backup?.status, 'account_recovery');
    assert.equal(w.recovery?.status, 'bound');
    assert.equal(w.backup_warning, undefined, `${type} is born covered — no NO BACKUP warning`);
  }
  const capped = await createWallet(ctx, key, { type: 'trading', acknowledge_unprotected: true, policy: { spend_cap_raw: '500000000' }, target_asset: 'USDC' });
  assert.equal((capped.policy as { spend_cap_raw?: string }).spend_cap_raw, '500000000');
  const dev = await createWallet(ctx, key, { type: 'bank', network: 'devnet' });
  assert.equal(dev.network, 'devnet');
  assert.equal(dev.backup_warning, undefined, 'devnet carries no real-money backup warning');
});

test('mainnet-first defaults pinned for every wallet type', async () => {
  const { ctx } = makeCtx();
  const key = await mintAccount(ctx);
  const cases: Array<{ body: Record<string, unknown>; network: string }> = [
    { body: { type: 'operational' }, network: 'mainnet-beta' },
    { body: { type: 'token' }, network: 'mainnet-beta' },
    { body: { type: 'agent', agent_identity: 'svc' }, network: 'mainnet-beta' },
    { body: { type: 'watch', address: SOME_ADDRESS }, network: 'mainnet-beta' },
    { body: { type: 'hd' }, network: 'mainnet-beta' },
    { body: { type: 'evm' }, network: 'ethereum-mainnet' },
    { body: { type: 'multisig', owners: [SOME_ADDRESS], threshold: 1 }, network: 'mainnet-beta' },
    { body: { type: 'burner', ttl_seconds: 600 }, network: 'mainnet-beta' },
    { body: { type: 'nested' }, network: 'multi' },
    { body: { type: 'trading', acknowledge_unprotected: true }, network: 'mainnet-beta' },
    { body: { type: 'transfer', acknowledge_unprotected: true }, network: 'mainnet-beta' },
    { body: { type: 'treasury', acknowledge_unprotected: true }, network: 'mainnet-beta' },
    { body: { type: 'bank', acknowledge_unprotected: true }, network: 'mainnet-beta' },
    { body: { type: 'neobank', acknowledge_unprotected: true }, network: 'mainnet-beta' },
  ];
  for (const c of cases) {
    const w = await createWallet(ctx, key, c.body);
    assert.equal(w.network, c.network, `${String(c.body.type)} default network`);
  }
  // All networks visible at once: the unfiltered list carries both.
  await createWallet(ctx, key, { type: 'operational', network: 'devnet' });
  const list = await call(ctx, 'GET', 'wallets?limit=1000', { bearer: key });
  const networks = new Set((list.value as { wallets: WalletViewT[] }).wallets.map((w) => w.network));
  assert.ok(networks.has('mainnet-beta') && networks.has('devnet') && networks.has('ethereum-mainnet'));
});

test('policy door: PATCH sets a cap on a key-shape wallet; bad shapes refuse guided', async () => {
  const { ctx } = makeCtx();
  const key = await mintAccount(ctx);
  const w = await createWallet(ctx, key, { type: 'operational' });
  assert.equal(w.policy, undefined, 'key-shape types are born policy-less');
  const set = await call(ctx, 'PATCH', `wallets/${w.id}/policy`, { bearer: key, body: { spend_cap_raw: '1000' } });
  assert.equal(set.status, 200, JSON.stringify(set.value));
  assert.equal(((set.value as WalletViewT).policy as { spend_cap_raw?: string }).spend_cap_raw, '1000');
  const bad = await call(ctx, 'PATCH', `wallets/${w.id}/policy`, { bearer: key, body: { spend_cap_raw: 'ten' } });
  assert.equal(bad.status, 400);
  assert.equal((bad.value as { code?: string }).code, 'BAD_POLICY');
});

test('funded delete: refuses without acknowledge, lands with it, audit carries the balances', async () => {
  clearBalanceCache();
  const balances = new Map<string, StubBalance>();
  const { ctx } = makeCtx(stubFetch(balances));
  const key = await mintAccount(ctx);
  const w = await createWallet(ctx, key, { type: 'trading', acknowledge_unprotected: true });
  balances.set(w.address, { lamports: 2_000_000_000 });
  const refused = await call(ctx, 'DELETE', `wallets/${w.id}`, { bearer: key, body: { confirm: 'DELETE' } });
  assert.equal(refused.status, 409, JSON.stringify(refused.value));
  assert.equal((refused.value as { code?: string }).code, 'WALLET_FUNDED');
  const alive = await call(ctx, 'GET', `wallets/${w.id}`, { bearer: key });
  assert.equal((alive.value as WalletViewT).status, 'active', 'a refused delete changes nothing');
  const done = await call(ctx, 'DELETE', `wallets/${w.id}`, { bearer: key, body: { confirm: 'DELETE', acknowledge_funded: true } });
  assert.equal(done.status, 200, JSON.stringify(done.value));
  assert.equal((done.value as { funded_acknowledged?: boolean }).funded_acknowledged, true);
  const audit = await call(ctx, 'GET', `wallets/${w.id}/audit`, { bearer: key });
  const del = (audit.value as { trail: Array<{ event: string; detail: Record<string, unknown> }> }).trail.find((e) => e.event === 'wallet.deleted');
  assert.equal(del?.detail.funded_acknowledged, true);
});

test('unverified balance: delete refuses 503 — a key is never destroyed on an unverified zero', async () => {
  const { ctx } = makeCtx(stubFetch(new Map(), { fail: true }));
  const key = await mintAccount(ctx);
  const w = await createWallet(ctx, key, { type: 'operational' });
  const res = await call(ctx, 'DELETE', `wallets/${w.id}`, { bearer: key, body: { confirm: 'DELETE', acknowledge_funded: true } });
  assert.equal(res.status, 503, JSON.stringify(res.value));
  assert.equal((res.value as { code?: string }).code, 'WALLET_BALANCE_UNVERIFIED');
  const alive = await call(ctx, 'GET', `wallets/${w.id}`, { bearer: key });
  assert.equal((alive.value as WalletViewT).status, 'active');
});

test('funded burner: expiry HOLDS the secret; once empty, a later sweep tombstones', async () => {
  clearBalanceCache();
  const balances = new Map<string, StubBalance>();
  const { ctx, db } = makeCtx(stubFetch(balances));
  const key = await mintAccount(ctx);
  const w = await createWallet(ctx, key, { type: 'burner', ttl_seconds: 60 });
  balances.set(w.address, { lamports: 500_000_000 });
  db.prepare(`UPDATE wallets SET expiresAt = ? WHERE id = ?`).run(Date.now() - 1000, w.id);
  const swept1 = await sweepExpiredBurners(ctx, Date.now());
  assert.equal(swept1, 0, 'a funded burner is never wiped by the clock');
  const rows = db.prepare(`SELECT secretPacket, deletedAt, meta FROM wallets WHERE id = ?`).all(w.id) as Array<{ secretPacket: string; deletedAt: number | null; meta: string }>;
  assert.notEqual(rows[0].secretPacket, '', 'the sealed secret survives the hold');
  assert.equal(rows[0].deletedAt, null);
  assert.equal((JSON.parse(rows[0].meta) as { expiry_held?: string }).expiry_held, 'funded');
  const view = await call(ctx, 'GET', `wallets/${w.id}`, { bearer: key });
  assert.equal((view.value as WalletViewT).status, 'expiry_held');
  // Drain it (stub reads empty now) and sweep past the re-check gate.
  balances.set(w.address, { lamports: 0 });
  const swept2 = await sweepExpiredBurners(ctx, Date.now() + 601_000);
  assert.equal(swept2, 1);
  const after = db.prepare(`SELECT secretPacket, deletedAt FROM wallets WHERE id = ?`).all(w.id) as Array<{ secretPacket: string; deletedAt: number | null }>;
  assert.equal(after[0].secretPacket, '');
  assert.ok(after[0].deletedAt !== null);
});

test('backup transitions: export backs a wallet up; a bound recovery wallet covers the account', async () => {
  const { ctx, db } = makeCtx();
  const key = await mintAccount(ctx);
  const w = await createWallet(ctx, key, { type: 'operational' });
  // Born covered under never-lose-a-wallet enforcement; the export
  // transition below is exercised from the covered state (export is
  // the stronger path and takes precedence in the derivation).
  assert.equal(w.backup?.status, 'account_recovery');
  const exp = await call(ctx, 'POST', `wallets/${w.id}/export`, { bearer: key, body: { confirm: 'EXPORT' } });
  assert.equal(exp.status, 200);
  const after = await call(ctx, 'GET', `wallets/${w.id}`, { bearer: key });
  assert.equal((after.value as WalletViewT).backup?.status, 'exported');
  assert.ok((after.value as WalletViewT).backup?.via.includes('key_exported'));
  assert.equal((after.value as WalletViewT).backup_warning, undefined);

  const key2 = await mintAccount(ctx, 'Second');
  const w2 = await createWallet(ctx, key2, { type: 'trading', acknowledge_unprotected: true });
  assert.equal(w2.backup?.status, 'account_recovery', 'born covered by the engine binding');
  // Construct the legacy unbound state directly (the state the bind
  // transition was written for): strip the account binding, read the
  // wallet back unprotected, then bind and watch it cover.
  db.prepare(`UPDATE accounts SET recoveryAddress = NULL, recoverySecretPacket = NULL, recoverySource = NULL WHERE name = 'Second'`).run();
  const naked = await call(ctx, 'GET', `wallets/${w2.id}`, { bearer: key2 });
  assert.equal((naked.value as WalletViewT).backup?.status, 'unprotected');
  const bind = await call(ctx, 'POST', 'account/recovery-wallet', { bearer: key2, body: { address: SOME_ADDRESS } });
  assert.equal(bind.status, 200, JSON.stringify(bind.value));
  const covered = await call(ctx, 'GET', `wallets/${w2.id}`, { bearer: key2 });
  assert.equal((covered.value as WalletViewT).backup?.status, 'account_recovery');

  const overview = await call(ctx, 'GET', 'account/overview', { bearer: key2 });
  const backup = (overview.value as { backup: { wallets_unprotected: { total: number }; recovery_wallet_bound: boolean } }).backup;
  assert.equal(backup.recovery_wallet_bound, true);
  assert.equal(backup.wallets_unprotected.total, 0);
});

test('funding detection: a funded read on an unprotected wallet warns once and chains once', async () => {
  clearBalanceCache();
  const balances = new Map<string, StubBalance>();
  const { ctx, db } = makeCtx(stubFetch(balances));
  const key = await mintAccount(ctx);
  const w = await createWallet(ctx, key, { type: 'transfer', acknowledge_unprotected: true });
  // The wallet is born covered under never-lose-a-wallet enforcement;
  // the funded-unprotected warning machinery now guards LEGACY rows —
  // construct one by stripping the account binding directly.
  db.prepare(`UPDATE accounts SET recoveryAddress = NULL, recoverySecretPacket = NULL, recoverySource = NULL`).run();
  balances.set(w.address, { lamports: 0, tokens: [{ mint: USDC_MINT, amount: '5000000', decimals: 6, uiAmount: 5 }] });
  const bal1 = await call(ctx, 'GET', `wallets/${w.id}/balance`, { bearer: key });
  assert.equal(bal1.status, 200, JSON.stringify(bal1.value));
  assert.ok((bal1.value as { backup_warning?: string }).backup_warning, 'funded + unprotected must warn on the read');
  const bal2 = await call(ctx, 'GET', `wallets/${w.id}/balance`, { bearer: key });
  assert.ok((bal2.value as { backup_warning?: string }).backup_warning);
  const audit = await call(ctx, 'GET', `wallets/${w.id}/audit`, { bearer: key });
  const hits = (audit.value as { trail: Array<{ event: string }> }).trail.filter((e) => e.event === 'wallet.funded_unprotected');
  assert.equal(hits.length, 1, 'exactly one funded_unprotected entry per wallet');
});

test('family seed: funded children gate the family delete behind the acknowledge', async () => {
  clearBalanceCache();
  const balances = new Map<string, StubBalance>();
  const { ctx } = makeCtx(stubFetch(balances));
  const key = await mintAccount(ctx);
  const child = await createWallet(ctx, key, { type: 'hd' });
  const familyId = (child as unknown as { hd: { family_id: string } }).hd.family_id;
  balances.set(child.address, { lamports: 1_000_000_000 });
  const refused = await call(ctx, 'DELETE', `hd-families/${familyId}`, { bearer: key, body: { confirm: 'DELETE' } });
  assert.equal(refused.status, 409, JSON.stringify(refused.value));
  assert.equal((refused.value as { code?: string }).code, 'WALLET_FUNDED');
  const done = await call(ctx, 'DELETE', `hd-families/${familyId}`, { bearer: key, body: { confirm: 'DELETE', acknowledge_funded: true } });
  assert.equal(done.status, 200, JSON.stringify(done.value));
  assert.equal((done.value as { funded_acknowledged?: boolean }).funded_acknowledged, true);
});

test('production types export like any sealed wallet', async () => {
  const { ctx } = makeCtx();
  const key = await mintAccount(ctx);
  const w = await createWallet(ctx, key, { type: 'bank', acknowledge_unprotected: true });
  const exp = await call(ctx, 'POST', `wallets/${w.id}/export`, { bearer: key, body: { confirm: 'EXPORT' } });
  assert.equal(exp.status, 200);
  const sk = (exp.value as { secret_key: { format: string; keypair_json: number[] } }).secret_key;
  assert.equal(sk.format, 'solana-keypair');
  assert.equal(sk.keypair_json.length, 64);
});
