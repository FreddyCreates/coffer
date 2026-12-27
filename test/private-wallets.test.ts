// Private wallets battery (2026-12-08): the `private` type — a
// wallet with NO onchain address and NO onchain balance. The
// position is Coffer ledger state backed 1:1 by one-time deposit
// addresses. This battery pins: the catalogue carries the type on
// every door's source (pricing + networks), the born-private shape
// (address null on the face, synthetic marker in storage, policy
// present), the birth gate (private stands inside it with the
// production types), one-time deposit-address issuance, funding
// through the detection discipline (credit exactly once, deferred
// fetch retries), the ledger balance read, the deposits list, the
// webhook fan-out (which must name the wallet, never a chain
// address for it), the guided refusals (export / sign / spends),
// cross-account invisibility, and the funded-delete refusal.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import {
  handleApi,
  initSchema,
  clearBalanceCache,
  resetRpcPool,
  type HandlerContext,
  type ApiRequest,
} from '../src/handler.js';

const OPERATOR = 'test-operator-key-not-production';
const RECOVERY = '11111111111111111111111111111111';
const USDC_SOL = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const SIG_SOL = 'priSol1111111111111111111111111111111111111111111111111111111111111111';
const SIG_TOK = 'priTok2222222222222222222222222222222222222222222222222222222222222222';
const HOOK_URL = 'https://notify.example/coffer-private';

const state = {
  watched: '',
  txDown: new Set<string>(),
  webhookCalls: [] as Array<{ body: string }>,
};

function jsonRes(status: number, obj: unknown): Response {
  return new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json' } });
}

function rpcFor(method: string, params: unknown[]): unknown {
  switch (method) {
    case 'getSignaturesForAddress': {
      if (String(params[0]) !== state.watched) return [];
      const until = (params[1] as { until?: string } | undefined)?.until;
      const all = [
        { signature: SIG_TOK, err: null, blockTime: 1_700_000_100 },
        { signature: SIG_SOL, err: null, blockTime: 1_700_000_050 },
      ];
      return until ? all.filter((s) => s.signature !== until && (until === SIG_SOL ? s.signature === SIG_TOK : true)) : all;
    }
    case 'getTransaction': {
      const sig = String(params[0]);
      if (state.txDown.has(sig)) return null;
      if (sig === SIG_SOL) {
        return {
          meta: {
            preBalances: [10_000_000_000, 0],
            postBalances: [9_995_000_000, 5_000_000],
            preTokenBalances: [], postTokenBalances: [],
          },
          transaction: { message: { accountKeys: [{ pubkey: 'SenderAddr1111111111111111111111111111111111' }, { pubkey: state.watched }] } },
        };
      }
      if (sig === SIG_TOK) {
        return {
          meta: {
            preBalances: [1_000_000, 0],
            postBalances: [1_000_000, 0],
            preTokenBalances: [],
            postTokenBalances: [{ accountIndex: 1, mint: USDC_SOL, owner: state.watched, uiTokenAmount: { amount: '1000000', decimals: 6 } }],
          },
          transaction: { message: { accountKeys: [{ pubkey: 'SenderAddr1111111111111111111111111111111111' }, { pubkey: 'TokenAcct111111111111111111111111111111111111' }] } },
        };
      }
      return null;
    }
    default: return null;
  }
}

const stubFetch = (async (input: unknown, init?: { body?: unknown }) => {
  const url = String(input);
  if (url === HOOK_URL) {
    state.webhookCalls.push({ body: typeof init?.body === 'string' ? init.body : '' });
    return jsonRes(200, { ok: true });
  }
  const bodyText = typeof init?.body === 'string' ? init.body : '';
  let parsed: { method?: string; params?: unknown[]; id?: unknown } | Array<{ method: string; params?: unknown[]; id?: unknown }> | null = null;
  try { parsed = JSON.parse(bodyText); } catch { /* not json */ }
  if (Array.isArray(parsed)) {
    return jsonRes(200, parsed.map((r) => ({ jsonrpc: '2.0', id: r.id ?? 1, result: rpcFor(r.method, r.params ?? []) })));
  }
  if (parsed && typeof parsed === 'object') {
    return jsonRes(200, { jsonrpc: '2.0', id: parsed.id ?? 1, result: rpcFor(String(parsed.method ?? ''), parsed.params ?? []) });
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
    sql, masterSecret: 'private-test-master', operatorKey: OPERATOR,
    fetchFn: stubFetch, dekCache: new Map(), purseSecret: '', relayUrl: 'https://relay.test',
  };
  return { ctx, db };
}

async function call(ctx: HandlerContext, method: string, path: string, opts: { body?: unknown; bearer?: string | null } = {}) {
  const req: ApiRequest = {
    method, segments: path.split('/').filter(Boolean),
    body: opts.body ?? null,
    bearer: opts.bearer === undefined ? OPERATOR : opts.bearer,
    ip: '203.0.113.11', query: {}, idempotencyKey: null,
  };
  return handleApi(ctx, req);
}

async function mintAccount(ctx: HandlerContext, name: string): Promise<string> {
  const res = await call(ctx, 'POST', 'keys', { body: { account: name } });
  assert.equal(res.status, 201, JSON.stringify(res.value));
  return (res.value as { api_key: string }).api_key;
}

async function createPrivate(ctx: HandlerContext, key: string, extra: Record<string, unknown> = {}) {
  const res = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'private', network: 'devnet', ...extra } });
  assert.equal(res.status, 201, JSON.stringify(res.value));
  return res.value as Record<string, unknown>;
}

test('private: the catalogue carries the type (pricing + networks)', async () => {
  const { ctx } = makeCtx();
  const pricing = await call(ctx, 'GET', 'pricing', { bearer: null });
  assert.equal(pricing.status, 200, JSON.stringify(pricing.value));
  const types = (pricing.value as { wallet_types: Array<{ type: string; secret: boolean }> }).wallet_types;
  const priv = types.find((t) => t.type === 'private');
  assert.ok(priv, 'wallet_types includes private');
  assert.equal(priv!.secret, false, 'private holds no secret of its own');
});

test('private: born-private shape — no address on the face, marker in storage, policy present', async () => {
  const { ctx, db } = makeCtx();
  const key = await mintAccount(ctx, 'Shape');
  const w = await createPrivate(ctx, key, { policy: { spend_cap_raw: '5000' } });
  assert.equal(w.address, null, 'the served view carries NO address');
  assert.equal(w.holds_secret, false);
  const privacy = w.privacy as { mode: string; public_address: unknown };
  assert.equal(privacy.mode, 'private');
  assert.equal(privacy.public_address, null);
  assert.deepEqual(w.policy, { spend_cap_raw: '5000' }, 'born with the named spend policy');
  const backup = w.backup as { status: string };
  // Merged truth (never-lose enforcement, 2026-12-08): a fresh
  // account is engine-bound at ITS birth, so even a devnet private
  // wallet is born covered — 'unprotected' is no longer a state a
  // new wallet can be born into.
  assert.equal(backup.status, 'account_recovery', 'born covered: the account recovery path (engine-bound at account birth) covers the wallet from its first record');
  const rows = db.prepare(`SELECT address FROM wallets WHERE id = ?`).all(w.id as string) as unknown as Array<{ address: string }>;
  assert.match(rows[0].address, /^private:wal_/, 'storage keeps the synthetic non-address marker');
});

test('private: birth gate — a mainnet private wallet is born covered (the enforcement supersedes the old refusal)', async () => {
  const { ctx, db } = makeCtx();
  const key = await mintAccount(ctx, 'Gate');
  // The private branch pinned the old BACKUP_REQUIRED refusal: a
  // mainnet create on an account with no recovery bound was
  // refused. The never-lose-a-wallet ENFORCEMENT (architect's
  // correction, same night: "build it into Coffer, not you")
  // superseded the refusal for EVERY type: the engine binds a
  // recovery path at account birth, so the create completes and
  // the wallet is born covered. Private stands inside that
  // guarantee — "private" never means "losable".
  const bornCovered = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'private' } });
  assert.equal(bornCovered.status, 201, JSON.stringify(bornCovered.value));
  const cw = bornCovered.value as { backup: { status: string; via: string[] }; recovery: { status: string; account_recovery_source?: string } };
  assert.equal(cw.backup.status, 'account_recovery');
  assert.ok(cw.backup.via.includes('account_recovery_wallet'));
  assert.equal(cw.recovery.status, 'bound');
  assert.equal(cw.recovery.account_recovery_source, 'engine', 'no owner wallet was given: the engine-generated binding is the cover');
  const born = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'private', recovery_wallet: RECOVERY } });
  assert.equal(born.status, 201, JSON.stringify(born.value));
  const bw = born.value as { backup: { status: string; via: string[] }; recovery: { account_recovery_source?: string } };
  assert.equal(bw.backup.status, 'account_recovery');
  assert.ok(bw.backup.via.includes('account_recovery_wallet'));
  assert.equal(bw.recovery.account_recovery_source, 'owner', 'an owner-supplied recovery wallet replaces the engine binding');
  const count = db.prepare(`SELECT COUNT(*) AS c FROM wallets`).all() as unknown as Array<{ c: number }>;
  assert.equal(Number(count[0].c), 2, 'both creates landed — covered, not refused');
});

test('private: deposit addresses are one-time, distinct, and refused for other types', async () => {
  const { ctx } = makeCtx();
  const key = await mintAccount(ctx, 'Doors');
  const w = await createPrivate(ctx, key);
  const a1 = await call(ctx, 'POST', `wallets/${w.id}/deposit-address`, { bearer: key, body: {} });
  assert.equal(a1.status, 201, JSON.stringify(a1.value));
  const addr1 = (a1.value as { address: string }).address;
  assert.match(addr1, /^[1-9A-HJ-NP-Za-km-z]{32,44}$/, 'a real Solana address — for this one funding');
  const a2 = await call(ctx, 'POST', `wallets/${w.id}/deposit-address`, { bearer: key, body: {} });
  assert.equal(a2.status, 201);
  assert.notEqual((a2.value as { address: string }).address, addr1, 'every issuance is a fresh address');
  const other = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'operational', network: 'devnet' } });
  assert.equal(other.status, 201, JSON.stringify(other.value));
  const refused = await call(ctx, 'POST', `wallets/${(other.value as { id: string }).id}/deposit-address`, { bearer: key, body: {} });
  assert.equal(refused.status, 400);
  assert.equal((refused.value as { code?: string }).code, 'NOT_APPLICABLE');
});

test('private: funding credits the ledger exactly once — SOL + USDC — and the owner is told', async () => {
  const { ctx, db } = makeCtx();
  const key = await mintAccount(ctx, 'Funded');
  await call(ctx, 'POST', 'account/notifications', { bearer: key, body: { url: HOOK_URL } });
  const w = await createPrivate(ctx, key);
  const issued = await call(ctx, 'POST', `wallets/${w.id}/deposit-address`, { bearer: key, body: {} });
  state.watched = (issued.value as { address: string }).address;
  state.webhookCalls = [];

  const sync = await call(ctx, 'POST', `wallets/${w.id}/deposits/sync`, { bearer: key, body: {} });
  assert.equal(sync.status, 200, JSON.stringify(sync.value));
  assert.equal((sync.value as { detected: number }).detected, 2, 'SOL + USDC arrivals both land');

  const bal = await call(ctx, 'GET', `wallets/${w.id}/balance`, { bearer: key });
  assert.equal(bal.status, 200, JSON.stringify(bal.value));
  const bv = bal.value as { address: unknown; lamports: number; sol: number; tokens: Array<{ mint: string; amount: string; decimals: number; symbol?: string }>; coverage: { source: string } };
  assert.equal(bv.address, null, 'the balance read serves no address either');
  assert.equal(bv.lamports, 5_000_000);
  assert.equal(bv.sol, 0.005);
  assert.equal(bv.tokens.length, 1);
  assert.equal(bv.tokens[0].mint, USDC_SOL);
  assert.equal(bv.tokens[0].amount, '1000000');
  assert.equal(bv.tokens[0].decimals, 6);
  assert.equal(bv.coverage.source, 'coffer-ledger');

  const deps = await call(ctx, 'GET', `wallets/${w.id}/deposits`, { bearer: key });
  assert.equal((deps.value as { total: number }).total, 2, 'the deposits list reads the credits');
  const chained = db.prepare(`SELECT COUNT(*) AS c FROM audit WHERE walletId = ? AND event = 'deposit.detected'`).all(w.id as string) as unknown as Array<{ c: number }>;
  assert.equal(Number(chained[0].c), 2, 'both credits are on the audit chain');
  assert.equal(state.webhookCalls.length, 2, 'the owner webhook fired per deposit');
  const payload = JSON.parse(state.webhookCalls[0].body) as { wallet_address: string; wallet_id: string };
  assert.equal(payload.wallet_id, w.id);
  assert.match(payload.wallet_address, /^private:/, 'the webhook names the wallet by its marker — there is no chain address to leak');

  const again = await call(ctx, 'POST', `wallets/${w.id}/deposits/sync`, { bearer: key, body: {} });
  assert.equal((again.value as { detected: number }).detected, 0, 'a second pass detects nothing new');
  const bal2 = await call(ctx, 'GET', `wallets/${w.id}/balance`, { bearer: key });
  assert.equal((bal2.value as { lamports: number }).lamports, 5_000_000, 'no double credit');
});

test('private: a failed transaction fetch defers the credit — never erases it', async () => {
  const { ctx } = makeCtx();
  const key = await mintAccount(ctx, 'Deferred');
  const w = await createPrivate(ctx, key);
  const issued = await call(ctx, 'POST', `wallets/${w.id}/deposit-address`, { bearer: key, body: {} });
  state.watched = (issued.value as { address: string }).address;
  state.txDown = new Set([SIG_TOK]);
  const s1 = await call(ctx, 'POST', `wallets/${w.id}/deposits/sync`, { bearer: key, body: {} });
  const v1 = s1.value as { detected: number; deferred?: number };
  assert.equal(v1.detected, 1, 'the SOL credit still lands');
  assert.equal(v1.deferred, 1, 'the unfetchable USDC signature is deferred, not dropped');
  state.txDown.clear();
  const s2 = await call(ctx, 'POST', `wallets/${w.id}/deposits/sync`, { bearer: key, body: {} });
  assert.equal((s2.value as { detected: number }).detected, 1, 'the deferred credit lands on the next pass');
  const bal = await call(ctx, 'GET', `wallets/${w.id}/balance`, { bearer: key });
  const tokens = (bal.value as { tokens: Array<{ amount: string }> }).tokens;
  assert.equal(tokens.length, 1);
  assert.equal(tokens[0].amount, '1000000');
});

test('private: deposit-link issues a one-time address and labels it as one', async () => {
  const { ctx } = makeCtx();
  const key = await mintAccount(ctx, 'Link');
  const w = await createPrivate(ctx, key);
  const link = await call(ctx, 'GET', `wallets/${w.id}/deposit-link`, { bearer: key });
  assert.equal(link.status, 200, JSON.stringify(link.value));
  const lv = link.value as { recipient: string; recipient_via: string; solana_pay_url: string };
  assert.match(lv.recipient, /^[1-9A-HJ-NP-Za-km-z]{32,44}$/);
  assert.match(lv.recipient_via, /one-time deposit address/);
  assert.ok(lv.solana_pay_url.startsWith(`solana:${lv.recipient}?`), 'the Pay URL pays the one-time address');
});

test('private: refusals — export, sign, and the spend builds answer by name', async () => {
  const { ctx } = makeCtx();
  const key = await mintAccount(ctx, 'Refusals');
  const w = await createPrivate(ctx, key, { recovery_wallet: RECOVERY, network: 'mainnet-beta' });
  const exp = await call(ctx, 'POST', `wallets/${w.id}/export`, { bearer: key, body: { confirm: 'EXPORT' } });
  assert.equal(exp.status, 400, JSON.stringify(exp.value));
  assert.match(JSON.stringify(exp.value), /private wallet: Coffer holds no key/);
  const sign = await call(ctx, 'POST', `wallets/${w.id}/sign-message`, { bearer: key, body: { message: 'hello' } });
  assert.equal(sign.status, 400);
  assert.equal((sign.value as { code?: string }).code, 'NOT_APPLICABLE');
  const transfer = await call(ctx, 'POST', `wallets/${w.id}/transfer/build`, { bearer: key, body: { address: RECOVERY, amount: '1000' } });
  assert.equal(transfer.status, 409, JSON.stringify(transfer.value));
  assert.equal((transfer.value as { code?: string }).code, 'PRIVATE_SPEND_NOT_BUILT');
  const swap = await call(ctx, 'POST', `wallets/${w.id}/swap/build`, { bearer: key, body: { token_in: 'SOL', token_out: 'USDC', amount: '1000' } });
  assert.equal(swap.status, 409, JSON.stringify(swap.value));
  assert.equal((swap.value as { code?: string }).code, 'PRIVATE_SPEND_NOT_BUILT');
});

test('private: another account cannot see the wallet at all', async () => {
  const { ctx } = makeCtx();
  const keyA = await mintAccount(ctx, 'Owner');
  const keyB = await mintAccount(ctx, 'Stranger');
  const w = await createPrivate(ctx, keyA);
  const read = await call(ctx, 'GET', `wallets/${w.id}`, { bearer: keyB });
  assert.equal(read.status, 404);
  const bal = await call(ctx, 'GET', `wallets/${w.id}/balance`, { bearer: keyB });
  assert.equal(bal.status, 404);
  const issue = await call(ctx, 'POST', `wallets/${w.id}/deposit-address`, { bearer: keyB, body: {} });
  assert.equal(issue.status, 404);
});

test('private: a funded private wallet refuses a silent delete', async () => {
  const { ctx } = makeCtx();
  const key = await mintAccount(ctx, 'Delete');
  const w = await createPrivate(ctx, key);
  const issued = await call(ctx, 'POST', `wallets/${w.id}/deposit-address`, { bearer: key, body: {} });
  state.watched = (issued.value as { address: string }).address;
  await call(ctx, 'POST', `wallets/${w.id}/deposits/sync`, { bearer: key, body: {} });
  const refused = await call(ctx, 'DELETE', `wallets/${w.id}`, { bearer: key, body: { confirm: 'DELETE' } });
  assert.equal(refused.status, 409, JSON.stringify(refused.value));
  assert.equal((refused.value as { code?: string }).code, 'WALLET_FUNDED');
  const done = await call(ctx, 'DELETE', `wallets/${w.id}`, { bearer: key, body: { confirm: 'DELETE', acknowledge_funded: true } });
  assert.equal(done.status, 200, JSON.stringify(done.value));
  assert.equal((done.value as { deleted: boolean }).deleted, true);
});
