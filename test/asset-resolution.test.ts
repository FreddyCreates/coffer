// Asset resolution (2026-12-23, the CTT devnet trial defect):
// escrow-terms and sweep-rule creation resolved a raw mint
// through solanaSwapToken — the mainnet Jupiter index only — and
// stored its truthy {symbol:'UNKNOWN'} fallback for anything
// else. CTT lives in DEVNET_MINTS + HOUSE_MINTS, visible only
// through trackedMintsForNetwork, so a custody escrow denominated
// in CTT was born with asset:"UNKNOWN" (asset_mint correct), its
// release refused BAD_ASSET, and a CTT sweep rule never fired.
// These pins hold the fix: birth resolution goes through the
// wallet's NETWORK registry (the tables deposit detection and
// kept state read), an asset the registry cannot resolve is
// REFUSED at birth, settlement proves the terms asset by mint,
// and a legacy record born broken (label UNKNOWN over a correct
// mint) settles on the fixed code with no record edit.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import {
  handleApi,
  initSchema,
  resetRpcPool,
  clearBalanceCache,
  sweepAutoSweeps,
  type ApiRequest,
  type HandlerContext,
} from '../src/handler.js';
import { base58Encode, parseSolanaTransaction, solanaMessageInstructions } from '../src/crypto.js';

const OPERATOR = 'test-operator-token';
const BLOCKHASH = '11111111111111111111111111111111';
const SIG_PAY = base58Encode(new Uint8Array(64).fill(0xab));
const TOKEN_PROGRAM_ID = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const TOKEN_2022_PROGRAM_ID = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
const CTT = '59SabnD3KYdVKqdut2brukQJwWE79uUHbCZNMg1AuW6R';
const DEVNET_USDC = '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU';
const MAINNET_USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
// A valid Solana address that is no tracked mint anywhere.
const UNTRACKED = '6Wjb53hymTb13o9egqoHajV2vtRaYDnaojtKUtzEMAK9';
const DEST = '6Wjb53hymTb13o9egqoHajV2vtRaYDnaojtKUtzEMAK9';

interface MintState {
  decimals: number;
  supply: bigint;
  mintAuthority: string | null;
  freezeAuthority: string | null;
  atas: Map<string, { owner: string; amount: bigint }>;
}

interface StubState { balances: Map<string, number>; sends: string[]; mints: Map<string, MintState>; }
function freshState(): StubState { return { balances: new Map(), sends: [], mints: new Map() }; }

/** The launch mini-chain (ported from launch.test.ts): submitted
 *  transactions are parsed semantically — create / initialize /
 *  mint-to / set-authority / create-ATA — so a launch driven
 *  through the real launch door reads back as live and registers
 *  in launched_mints, exactly the record the birth doors must
 *  then resolve. */
function applyTx(state: StubState, txB64: string): void {
  const parts = parseSolanaTransaction(txB64);
  const keys = parts.accountKeys.map((k) => base58Encode(k));
  const keyAt = (i: number): string => keys[i];
  for (const ix of solanaMessageInstructions(parts)) {
    const prog = keyAt(ix.programIdIndex);
    const accts = ix.accountIndices.map(keyAt);
    const data = ix.data;
    if (prog === '11111111111111111111111111111111' && data.length >= 4 && data[0] === 0 && data[1] === 0 && data[2] === 0 && data[3] === 0) {
      const created = accts[1];
      if (!state.mints.has(created)) {
        state.mints.set(created, { decimals: 0, supply: 0n, mintAuthority: null, freezeAuthority: null, atas: new Map() });
      }
    } else if (prog === 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL') {
      const [, ata, owner, mint] = accts;
      const m = state.mints.get(mint);
      if (m && !m.atas.has(ata)) m.atas.set(ata, { owner, amount: 0n });
    } else if (prog === TOKEN_2022_PROGRAM_ID || prog === TOKEN_PROGRAM_ID) {
      const mint = accts[0];
      const m = state.mints.get(mint);
      if (!m) continue;
      if (data[0] === 0 && data.length === 34 + 1) {
        m.decimals = data[1];
        m.mintAuthority = base58Encode(data.slice(2, 34));
        m.freezeAuthority = data[34] === 1 ? base58Encode(data.slice(35, 67)) : null;
      } else if (data[0] === 14) {
        const amount = Buffer.from(data.slice(1, 9)).readBigUInt64LE();
        const dest = accts[1];
        const ata = m.atas.get(dest);
        if (ata) ata.amount += amount;
        m.supply += amount;
      } else if (data[0] === 7) {
        const amount = Buffer.from(data.slice(1, 9)).readBigUInt64LE();
        const dest = accts[1];
        const ata = m.atas.get(dest);
        if (ata) ata.amount += amount;
        m.supply += amount;
      } else if (data[0] === 6 && data[1] === 0) {
        m.mintAuthority = data[2] === 1 ? base58Encode(data.slice(3, 35)) : null;
      }
    }
  }
}

function makeStub(state: StubState) {
  return (async (input: unknown, init?: { body?: unknown }) => {
    const url = String(input);
    if (url.includes('lite-api.jup.ag')) {
      return new Response(JSON.stringify({ error: 'no jupiter in this battery' }), { status: 500 });
    }
    const bodyText = typeof init?.body === 'string' ? init.body : '';
    let parsed: unknown = null;
    try { parsed = JSON.parse(bodyText); } catch { /* not json */ }
    const resultFor = (method: string, params: unknown[]): unknown => {
      switch (method) {
        case 'getBalance': return { context: { slot: 1 }, value: state.balances.get(String(params[0])) ?? 0 };
        case 'getTokenAccountsByOwner': {
          const owner = String(params[0]);
          const programId = (params[1] as { programId?: string })?.programId;
          const value: unknown[] = [];
          for (const [mint, m] of state.mints) {
            if (programId === TOKEN_PROGRAM_ID) continue; // every stub mint is Token-2022
            for (const [ata, rec] of m.atas) {
              if (rec.owner !== owner) continue;
              value.push({
                pubkey: ata,
                account: {
                  lamports: 2039280, owner: TOKEN_2022_PROGRAM_ID,
                  data: { parsed: { type: 'account', info: { mint, tokenAmount: { amount: rec.amount.toString(), decimals: m.decimals, uiAmount: Number(rec.amount) / 10 ** m.decimals }, isInitialized: true } } },
                },
              });
            }
          }
          return { context: { slot: 1 }, value };
        }
        case 'getLatestBlockhash': return { context: { slot: 1 }, value: { blockhash: BLOCKHASH, lastValidBlockHeight: 9999 } };
        case 'getMinimumBalanceForRentExemption': return 2039280;
        case 'sendTransaction': {
          const txB64 = String(params[0]);
          state.sends.push(txB64);
          applyTx(state, txB64);
          return SIG_PAY;
        }
        case 'getAccountInfo': {
          const addr = String(params[0]);
          const encoding = (params[1] as { encoding?: string })?.encoding;
          const mm = state.mints.get(addr);
          if (mm) {
            if (encoding === 'jsonParsed') {
              return {
                context: { slot: 1 },
                value: {
                  lamports: 1000000, owner: TOKEN_2022_PROGRAM_ID,
                  data: {
                    parsed: {
                      type: 'mint',
                      info: {
                        decimals: mm.decimals,
                        supply: mm.supply.toString(),
                        mintAuthority: mm.mintAuthority,
                        freezeAuthority: mm.freezeAuthority,
                        isInitialized: true,
                      },
                    },
                  },
                },
              };
            }
            return { context: { slot: 1 }, value: { lamports: 1000000, owner: TOKEN_2022_PROGRAM_ID, data: ['', 'base64'] } };
          }
          for (const [, m2] of state.mints) {
            const rec = m2.atas.get(addr);
            if (rec) {
              if (encoding === 'jsonParsed') {
                return {
                  context: { slot: 1 },
                  value: {
                    lamports: 2039280, owner: TOKEN_2022_PROGRAM_ID,
                    data: { parsed: { type: 'account', info: { tokenAmount: { amount: rec.amount.toString(), decimals: m2.decimals } } } },
                  },
                };
              }
              return { context: { slot: 1 }, value: { lamports: 2039280, owner: TOKEN_2022_PROGRAM_ID, data: ['', 'base64'] } };
            }
          }
          if (String(params[0]) === CTT) {
            return {
              context: { slot: 1 },
              value: {
                owner: TOKEN_2022_PROGRAM_ID,
                data: { parsed: { info: { decimals: 6, mintAuthority: null, freezeAuthority: null, supply: '1000000000000', isInitialized: true }, type: 'mint' } },
              },
            };
          }
          if (String(params[0]) === MAINNET_USDC) {
            return { context: { slot: 1 }, value: { owner: TOKEN_PROGRAM_ID, data: { parsed: { info: { decimals: 6 } } } } };
          }
          // Any other account (ATAs included) exists.
          return { context: { slot: 1 }, value: { lamports: 2039280, owner: TOKEN_2022_PROGRAM_ID } };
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

function makeCtx(state: StubState): { ctx: HandlerContext; db: DatabaseSync } {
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
    masterSecret: 'asset-resolution-test-master',
    operatorKey: OPERATOR,
    fetchFn: makeStub(state),
    dekCache: new Map(),
    purseSecret: '',
    relayUrl: 'https://relay.test',
  };
  return { ctx, db };
}

async function call(ctx: HandlerContext, method: string, path: string, opts: { body?: unknown; bearer?: string | null; query?: Record<string, string> } = {}) {
  const segments = path.split('/').filter(Boolean);
  const req: ApiRequest = {
    method, segments,
    body: opts.body ?? null,
    bearer: opts.bearer === undefined ? OPERATOR : opts.bearer,
    ip: '203.0.113.9', query: opts.query ?? {}, idempotencyKey: null,
  };
  return handleApi(ctx, req);
}

async function mintAccount(ctx: HandlerContext): Promise<string> {
  const res = await call(ctx, 'POST', 'keys', { body: { account: 'Asset Resolution Test' } });
  assert.equal(res.status, 201, JSON.stringify(res.value));
  return (res.value as { api_key: string }).api_key;
}

async function makeWallet(ctx: HandlerContext, key: string, spec: Record<string, unknown>): Promise<{ id: string; address: string }> {
  const res = await call(ctx, 'POST', 'wallets', { bearer: key, body: { acknowledge_unprotected: true, ...spec } });
  assert.equal(res.status, 201, JSON.stringify(res.value));
  return res.value as { id: string; address: string };
}

/** Seed kept state carrying a token balance — the store the
 *  escrow doors and sweep rules read. */
function seedKeptTokens(
  ctx: HandlerContext, db: DatabaseSync, walletId: string,
  lamports: number, tokens: Array<{ mint: string; amount: string; decimals: number; symbol?: string }>,
  syncedAt: number = Date.now(),
): void {
  const rows = ctx.sql.exec(`SELECT accountId FROM wallets WHERE id = ?`, walletId).toArray();
  const accountId = String(rows[0].accountId);
  const tokensJson = JSON.stringify(tokens.map((t) => ({
    mint: t.mint, account: `${walletId}-ata`, amount: t.amount, decimals: t.decimals,
    uiAmount: Number(t.amount) / 10 ** t.decimals, ...(t.symbol ? { symbol: t.symbol } : {}),
  })));
  db.prepare(`INSERT INTO wallet_chain_state(walletId, accountId, network, lamports, tokensJson, coverageMode, chainState, slot, syncedAt, lastAttemptAt, lastError, attemptsJson, updatedAt)
    VALUES (?, ?, 'devnet', ?, ?, 'registry', 'has_history', 1, ?, ?, NULL, '[]', ?)
    ON CONFLICT(walletId) DO UPDATE SET lamports = excluded.lamports, tokensJson = excluded.tokensJson, syncedAt = excluded.syncedAt, updatedAt = excluded.updatedAt`)
    .run(walletId, accountId, lamports, tokensJson, syncedAt, syncedAt, syncedAt);
}

async function auditEvents(ctx: HandlerContext, key: string, walletId: string): Promise<Array<Record<string, unknown>>> {
  const res = await call(ctx, 'GET', `wallets/${walletId}/audit`, { bearer: key });
  assert.equal(res.status, 200, JSON.stringify(res.value));
  return (res.value as { trail: Array<Record<string, unknown>> }).trail;
}

interface EscrowView {
  state: string; effective_state: string; asset: string; asset_mint: string | null;
  amount_raw: string; kept_balance_raw: string | null;
}

async function escrowView(ctx: HandlerContext, key: string, id: string): Promise<EscrowView> {
  const got = await call(ctx, 'GET', `wallets/${id}`, { bearer: key });
  assert.equal(got.status, 200, JSON.stringify(got.value));
  return (got.value as { escrow: EscrowView }).escrow;
}

function escrowSpec(dep: { id: string }, ben: { id: string }, extra: Record<string, unknown>): Record<string, unknown> {
  return {
    type: 'escrow', network: 'devnet', label: 'asset escrow',
    policy: { spend_cap_raw: '10000000000000000' },
    escrow: {
      depositor: { kind: 'wallet', value: dep.id },
      beneficiary: { kind: 'wallet', value: ben.id },
      amount_raw: '25000000000', // 25,000 CTT
      ...extra,
    },
  };
}

// ---------------- escrow birth resolution ----------------

test('escrow birth: a house mint (CTT) resolves through the network registry — by mint and by symbol', async () => {
  const state = freshState();
  const { ctx } = makeCtx(state);
  const key = await mintAccount(ctx);
  const dep = await makeWallet(ctx, key, { type: 'transfer', network: 'devnet', label: 'depositor' });
  const ben = await makeWallet(ctx, key, { type: 'transfer', network: 'devnet', label: 'beneficiary' });

  const byMint = await makeWallet(ctx, key, escrowSpec(dep, ben, { asset: CTT }));
  const v1 = await escrowView(ctx, key, byMint.id);
  assert.equal(v1.asset, 'CTT', 'the stored asset is the real symbol, never UNKNOWN');
  assert.equal(v1.asset_mint, CTT);

  const bySymbol = await makeWallet(ctx, key, escrowSpec(dep, ben, { asset: 'CTT' }));
  const v2 = await escrowView(ctx, key, bySymbol.id);
  assert.equal(v2.asset, 'CTT');
  assert.equal(v2.asset_mint, CTT, 'the symbol resolves to the house mint on this network');
});

test('escrow birth: devnet USDC resolves to the DEVNET mint, not the mainnet index mint', async () => {
  const state = freshState();
  const { ctx } = makeCtx(state);
  const key = await mintAccount(ctx);
  const dep = await makeWallet(ctx, key, { type: 'transfer', network: 'devnet', label: 'depositor' });
  const ben = await makeWallet(ctx, key, { type: 'transfer', network: 'devnet', label: 'beneficiary' });
  const esc = await makeWallet(ctx, key, escrowSpec(dep, ben, { asset: 'USDC', amount_raw: '25000000' }));
  const v = await escrowView(ctx, key, esc.id);
  assert.equal(v.asset, 'USDC');
  assert.equal(v.asset_mint, DEVNET_USDC, 'the devnet registry\u2019s USDC — the swap index would have stored the mainnet mint');
});

test('escrow birth: an asset the network registry does not know is refused at birth', async () => {
  const state = freshState();
  const { ctx } = makeCtx(state);
  const key = await mintAccount(ctx);
  const dep = await makeWallet(ctx, key, { type: 'transfer', network: 'devnet', label: 'depositor' });
  const ben = await makeWallet(ctx, key, { type: 'transfer', network: 'devnet', label: 'beneficiary' });
  for (const asset of [UNTRACKED, 'NOSUCHTOKEN']) {
    const res = await call(ctx, 'POST', 'wallets', { bearer: key, body: { acknowledge_unprotected: true, ...escrowSpec(dep, ben, { asset }) } });
    assert.equal(res.status, 400, JSON.stringify(res.value));
    assert.equal((res.value as { code?: string }).code, 'BAD_ESCROW_TERMS', JSON.stringify(res.value));
    assert.match((res.value as { error: string }).error, /not a tracked Solana asset/);
  }
});

// ---------------- escrow settlement in a house mint ----------------

test('escrow in CTT: funded off kept state, the release settles exactly the terms to the beneficiary', async () => {
  const state = freshState();
  const { ctx, db } = makeCtx(state);
  const key = await mintAccount(ctx);
  const dep = await makeWallet(ctx, key, { type: 'transfer', network: 'devnet', label: 'depositor' });
  const ben = await makeWallet(ctx, key, { type: 'transfer', network: 'devnet', label: 'beneficiary' });
  const esc = await makeWallet(ctx, key, escrowSpec(dep, ben, { asset: CTT }));

  // Underfunded in CTT: the door reads the terms asset off kept
  // state by mint and names the shortfall — never BAD_ASSET.
  seedKeptTokens(ctx, db, esc.id, 50_000_000, [{ mint: CTT, amount: '10000000000', decimals: 6, symbol: 'CTT' }]);
  const short = await call(ctx, 'POST', `wallets/${esc.id}/escrow/release`, { bearer: key, body: {} });
  assert.equal(short.status, 409, JSON.stringify(short.value));
  assert.equal((short.value as { code?: string }).code, 'ESCROW_NOT_FUNDED');

  // Funded: the release executes through the pay engine, proved
  // against the terms mint, and the receipt names the real asset.
  seedKeptTokens(ctx, db, esc.id, 50_000_000, [{ mint: CTT, amount: '25000000000', decimals: 6, symbol: 'CTT' }]);
  state.balances.set(esc.address, 50_000_000);
  const rel = await call(ctx, 'POST', `wallets/${esc.id}/escrow/release`, { bearer: key, body: {} });
  assert.equal(rel.status, 201, JSON.stringify(rel.value));
  const out = rel.value as {
    escrow: EscrowView;
    payment: { status: string; receipt: { actual: { payment: { to: string; amount: string; signature: string } } } | null; plan: { payment: { asset: string; asset_id: string } } };
  };
  assert.equal(out.escrow.state, 'released');
  assert.equal(out.payment.status, 'executed');
  assert.equal(out.payment.plan.payment.asset, 'CTT');
  assert.equal(out.payment.plan.payment.asset_id, CTT);
  assert.equal(out.payment.receipt!.actual.payment.to, ben.address);
  assert.equal(out.payment.receipt!.actual.payment.amount, '25000000000');
  assert.equal(out.payment.receipt!.actual.payment.signature, SIG_PAY);
  const trail = await auditEvents(ctx, key, esc.id);
  assert.ok(trail.some((e) => e.event === 'escrow.released'), 'escrow.released is chained');
});

test('escrow legacy record: a born-broken label (UNKNOWN over a correct mint) settles on the fixed code, no record edit', async () => {
  const state = freshState();
  const { ctx, db } = makeCtx(state);
  const key = await mintAccount(ctx);
  const dep = await makeWallet(ctx, key, { type: 'transfer', network: 'devnet', label: 'depositor' });
  const ben = await makeWallet(ctx, key, { type: 'transfer', network: 'devnet', label: 'beneficiary' });
  const esc = await makeWallet(ctx, key, escrowSpec(dep, ben, { asset: CTT }));
  // Reconstruct the trial's born-broken record exactly: the stored
  // label rewritten to UNKNOWN, the mint left correct — the state
  // the pre-fix code produced on 2026-12-23.
  const rows = db.prepare(`SELECT meta FROM wallets WHERE id = ?`).all(esc.id) as unknown as Array<{ meta: string }>;
  const meta = JSON.parse(rows[0].meta) as { escrow: { asset: string; asset_mint: string } };
  assert.equal(meta.escrow.asset, 'CTT');
  meta.escrow.asset = 'UNKNOWN';
  db.prepare(`UPDATE wallets SET meta = ? WHERE id = ?`).run(JSON.stringify(meta), esc.id);
  const broken = await escrowView(ctx, key, esc.id);
  assert.equal(broken.asset, 'UNKNOWN', 'the fixture is the legacy record: label broken, mint intact');
  assert.equal(broken.asset_mint, CTT);

  seedKeptTokens(ctx, db, esc.id, 50_000_000, [{ mint: CTT, amount: '25000000000', decimals: 6, symbol: 'CTT' }]);
  state.balances.set(esc.address, 50_000_000);
  const rel = await call(ctx, 'POST', `wallets/${esc.id}/escrow/release`, { bearer: key, body: {} });
  assert.equal(rel.status, 201, JSON.stringify(rel.value));
  const out = rel.value as { escrow: EscrowView; payment: { status: string } };
  assert.equal(out.escrow.state, 'released', 'the mint proves the settlement — the legacy record heals by code, not by edit');
  assert.equal(out.payment.status, 'executed');
});

// ---------------- sweep-rule birth + firing ----------------

test('sweep rule birth: house and devnet mints resolve through the network registry; the unknown is refused', async () => {
  const state = freshState();
  const { ctx } = makeCtx(state);
  const key = await mintAccount(ctx);
  const src = await makeWallet(ctx, key, { type: 'trading', network: 'devnet', label: 'desk', policy: { spend_cap_raw: '10000000000000000' } });
  const dst = await makeWallet(ctx, key, { type: 'treasury', network: 'devnet', label: 'treasury', policy: { spend_cap_raw: '10000000000000000' } });

  const byMint = await call(ctx, 'POST', 'sweep-rules', {
    bearer: key,
    body: { source_wallet_id: src.id, destination: { kind: 'wallet', wallet_id: dst.id }, asset: CTT, threshold_raw: '50000000000', keep_raw: '40000000000' },
  });
  assert.equal(byMint.status, 201, JSON.stringify(byMint.value));
  assert.equal((byMint.value as { rule: { asset: string } }).rule.asset, 'CTT');

  const bySymbol = await call(ctx, 'POST', 'sweep-rules', {
    bearer: key,
    body: { source_wallet_id: src.id, destination: { kind: 'wallet', wallet_id: dst.id }, asset: 'USDC', threshold_raw: '50000000', keep_raw: '40000000' },
  });
  assert.equal(bySymbol.status, 201, JSON.stringify(bySymbol.value));
  assert.equal((bySymbol.value as { rule: { asset: string } }).rule.asset, 'USDC');

  const unknown = await call(ctx, 'POST', 'sweep-rules', {
    bearer: key,
    body: { source_wallet_id: src.id, destination: { kind: 'wallet', wallet_id: dst.id }, asset: UNTRACKED, threshold_raw: '50000000000', keep_raw: '40000000000' },
  });
  assert.equal(unknown.status, 400, JSON.stringify(unknown.value));
  assert.equal((unknown.value as { code?: string }).code, 'BAD_SWEEP_RULE');
});

test('sweep rule in CTT: the standing sweep reads the kept CTT balance by mint and moves the excess', async () => {
  const state = freshState();
  const { ctx, db } = makeCtx(state);
  const key = await mintAccount(ctx);
  const src = await makeWallet(ctx, key, { type: 'trading', network: 'devnet', label: 'desk', policy: { spend_cap_raw: '10000000000000000' } });
  const dst = await makeWallet(ctx, key, { type: 'treasury', network: 'devnet', label: 'treasury', policy: { spend_cap_raw: '10000000000000000' } });
  const created = await call(ctx, 'POST', 'sweep-rules', {
    bearer: key,
    body: { source_wallet_id: src.id, destination: { kind: 'wallet', wallet_id: dst.id }, asset: CTT, threshold_raw: '50000000000', keep_raw: '40000000000' },
  });
  assert.equal(created.status, 201, JSON.stringify(created.value));

  // Kept state: 105,000 CTT — above the 50,000 threshold, keep
  // 40,000 → 65,000 CTT moves to the treasury.
  seedKeptTokens(ctx, db, src.id, 50_000_000, [{ mint: CTT, amount: '105000000000', decimals: 6, symbol: 'CTT' }]);
  state.balances.set(src.address, 50_000_000);
  const moved = await sweepAutoSweeps(ctx, Date.now());
  assert.equal(moved, 1, 'the CTT rule fired');
  const pays = await call(ctx, 'GET', 'payments', { bearer: key });
  const sweepPay = (pays.value as { payments: Array<{ status: string; plan: { payment: { amount: string; asset: string } }; request?: { sweep_rule_id?: string } }> }).payments
    .find((p) => p.request?.sweep_rule_id);
  assert.ok(sweepPay, 'the sweep produced a payment');
  assert.equal(sweepPay!.status, 'executed');
  assert.equal(sweepPay!.plan.payment.amount, '65000000000', 'the excess over the keep line, in CTT base units');
  assert.equal(sweepPay!.plan.payment.asset, 'CTT');
  const trail = await auditEvents(ctx, key, src.id);
  assert.ok(trail.some((e) => e.event === 'sweep.executed'), 'sweep.executed is chained on the source');
});

// ---------------- launched mints at standing-record birth ----------------
// The seam the registry fix left named: a token launched
// through the launch service registered in launched_mints and
// resolved on the pay door, but escrow-terms and sweep-rule
// BIRTH consulted only the static network registry — a
// launched mint was refused at birth on both doors. These pins
// hold the close: birth resolves through the same layered
// union the pay door uses (network registry, then the launch
// table), a launched token is escrow-able and sweep-able in
// its own symbol from birth, and both settlement legs run.

interface LaunchView { launch_id: string; mint: string; status: string; symbol: string; }

/** Drive a real launch through the launch door: the mini-chain
 *  stub applies the creation transaction, the read-back
 *  verifies, and the mint registers in launched_mints. */
async function launchToken(ctx: HandlerContext, key: string, issuerId: string): Promise<LaunchView> {
  const res = await call(ctx, 'POST', 'launch', {
    bearer: key,
    body: {
      name: 'Launched Test Token', symbol: 'LTT', uri: 'https://example.com/ltt.json',
      decimals: 6, supply: '1000000',
      description: 'A token launched in-battery to prove standing-record resolution.',
      encapsulates: { kind: 'asset', name: 'Launched Test Token' },
      wallet_id: issuerId,
    },
  });
  assert.equal(res.status, 201, JSON.stringify(res.value));
  const launch = (res.value as { launch: LaunchView }).launch;
  assert.equal(launch.status, 'live', 'the launch read back verified — it registered');
  assert.equal(launch.symbol, 'LTT');
  return launch;
}

async function makeIssuer(ctx: HandlerContext, state: StubState, key: string): Promise<{ id: string; address: string }> {
  const issuer = await makeWallet(ctx, key, { type: 'treasury', network: 'devnet', label: 'issuer', policy: { spend_cap_raw: '100000000' } });
  state.balances.set(issuer.address, 50_000_000);
  return issuer;
}

test('launched mint: escrow birth resolves it by symbol and by mint — and the release settles', async () => {
  const state = freshState();
  const { ctx, db } = makeCtx(state);
  const key = await mintAccount(ctx);
  const issuer = await makeIssuer(ctx, state, key);
  const launch = await launchToken(ctx, key, issuer.id);

  // The registration the birth doors must consult.
  const rows = db.prepare(`SELECT mint, symbol, network FROM launched_mints WHERE mint = ?`).all(launch.mint) as unknown as Array<{ mint: string; symbol: string; network: string }>;
  assert.equal(rows.length, 1, 'the launch registered exactly one launched_mints row');
  assert.equal(rows[0].symbol, 'LTT');
  assert.equal(rows[0].network, 'devnet');

  const dep = await makeWallet(ctx, key, { type: 'transfer', network: 'devnet', label: 'depositor' });
  const ben = await makeWallet(ctx, key, { type: 'transfer', network: 'devnet', label: 'beneficiary' });

  const bySymbol = await makeWallet(ctx, key, escrowSpec(dep, ben, { asset: 'LTT' }));
  const v1 = await escrowView(ctx, key, bySymbol.id);
  assert.equal(v1.asset, 'LTT', 'the launched symbol resolves at escrow birth');
  assert.equal(v1.asset_mint, launch.mint);

  const byMint = await makeWallet(ctx, key, escrowSpec(dep, ben, { asset: launch.mint }));
  const v2 = await escrowView(ctx, key, byMint.id);
  assert.equal(v2.asset, 'LTT');
  assert.equal(v2.asset_mint, launch.mint);

  // Settlement: funded off kept state under the launched mint,
  // the release executes through the pay engine and the receipt
  // names the launched asset.
  seedKeptTokens(ctx, db, bySymbol.id, 50_000_000, [{ mint: launch.mint, amount: '25000000000', decimals: 6, symbol: 'LTT' }]);
  state.balances.set(bySymbol.address, 50_000_000);
  const rel = await call(ctx, 'POST', `wallets/${bySymbol.id}/escrow/release`, { bearer: key, body: {} });
  assert.equal(rel.status, 201, JSON.stringify(rel.value));
  const out = rel.value as {
    escrow: EscrowView;
    payment: { status: string; receipt: { actual: { payment: { to: string; amount: string; signature: string } } } | null; plan: { payment: { asset: string; asset_id: string } } };
  };
  assert.equal(out.escrow.state, 'released');
  assert.equal(out.payment.status, 'executed');
  assert.equal(out.payment.plan.payment.asset, 'LTT');
  assert.equal(out.payment.plan.payment.asset_id, launch.mint);
  assert.equal(out.payment.receipt!.actual.payment.to, ben.address);
  assert.equal(out.payment.receipt!.actual.payment.amount, '25000000000');
  assert.equal(out.payment.receipt!.actual.payment.signature, SIG_PAY);
  const trail = await auditEvents(ctx, key, bySymbol.id);
  assert.ok(trail.some((e) => e.event === 'escrow.released'), 'escrow.released is chained');
});

test('launched mint: sweep birth resolves it — and the standing sweep fires under its mint', async () => {
  const state = freshState();
  const { ctx, db } = makeCtx(state);
  const key = await mintAccount(ctx);
  const issuer = await makeIssuer(ctx, state, key);
  const launch = await launchToken(ctx, key, issuer.id);

  const src = await makeWallet(ctx, key, { type: 'trading', network: 'devnet', label: 'desk', policy: { spend_cap_raw: '10000000000000000' } });
  const dst = await makeWallet(ctx, key, { type: 'treasury', network: 'devnet', label: 'treasury', policy: { spend_cap_raw: '10000000000000000' } });

  const bySymbol = await call(ctx, 'POST', 'sweep-rules', {
    bearer: key,
    body: { source_wallet_id: src.id, destination: { kind: 'wallet', wallet_id: dst.id }, asset: 'LTT', threshold_raw: '50000000000', keep_raw: '40000000000' },
  });
  assert.equal(bySymbol.status, 201, JSON.stringify(bySymbol.value));
  assert.equal((bySymbol.value as { rule: { asset: string } }).rule.asset, 'LTT', 'the launched symbol resolves at sweep birth');

  const byMint = await call(ctx, 'POST', 'sweep-rules', {
    bearer: key,
    body: { source_wallet_id: src.id, destination: { kind: 'wallet', wallet_id: dst.id }, asset: launch.mint, threshold_raw: '50000000000', keep_raw: '40000000000' },
  });
  assert.equal(byMint.status, 201, JSON.stringify(byMint.value));
  assert.equal((byMint.value as { rule: { asset: string } }).rule.asset, 'LTT', 'the launched mint resolves at sweep birth');

  // Kept state: 105,000 LTT on the desk — above the 50,000
  // threshold, keep 40,000 → 65,000 LTT sweeps to the treasury.
  // (Two identical rules stand; the sweep moves the excess once
  // — after the first fires, the second reads the same kept
  // state, so assert on the payment set, not the move count.)
  seedKeptTokens(ctx, db, src.id, 50_000_000, [{ mint: launch.mint, amount: '105000000000', decimals: 6, symbol: 'LTT' }]);
  state.balances.set(src.address, 50_000_000);
  await sweepAutoSweeps(ctx, Date.now());
  const pays = await call(ctx, 'GET', 'payments', { bearer: key });
  const sweepPay = (pays.value as { payments: Array<{ status: string; plan: { payment: { amount: string; asset: string; asset_id: string } }; request?: { sweep_rule_id?: string } }> }).payments
    .find((p) => p.request?.sweep_rule_id);
  assert.ok(sweepPay, 'the launched-mint sweep produced a payment');
  assert.equal(sweepPay!.status, 'executed');
  assert.equal(sweepPay!.plan.payment.amount, '65000000000', 'the excess over the keep line, in LTT base units');
  assert.equal(sweepPay!.plan.payment.asset, 'LTT');
  assert.equal(sweepPay!.plan.payment.asset_id, launch.mint);
  const trail = await auditEvents(ctx, key, src.id);
  assert.ok(trail.some((e) => e.event === 'sweep.executed'), 'sweep.executed is chained on the source');
});

test('launched mint: registration is network-scoped, and the never-launched stays refused at birth', async () => {
  const state = freshState();
  const { ctx } = makeCtx(state);
  const key = await mintAccount(ctx);
  const issuer = await makeIssuer(ctx, state, key);
  const launch = await launchToken(ctx, key, issuer.id);

  // The launch registered on DEVNET. A mainnet escrow naming
  // the same symbol or mint must NOT resolve it: the launch
  // table is read per network, like every registry layer.
  const dep = await makeWallet(ctx, key, { type: 'transfer', network: 'mainnet-beta', label: 'depositor' });
  const ben = await makeWallet(ctx, key, { type: 'transfer', network: 'mainnet-beta', label: 'beneficiary' });
  for (const asset of ['LTT', launch.mint]) {
    const res = await call(ctx, 'POST', 'wallets', {
      bearer: key,
      body: {
        acknowledge_unprotected: true, type: 'escrow', network: 'mainnet-beta', label: 'scoped escrow',
        policy: { spend_cap_raw: '10000000000000000' },
        escrow: {
          depositor: { kind: 'wallet', value: dep.id },
          beneficiary: { kind: 'wallet', value: ben.id },
          asset, amount_raw: '25000000000',
        },
      },
    });
    assert.equal(res.status, 400, JSON.stringify(res.value));
    assert.equal((res.value as { code?: string }).code, 'BAD_ESCROW_TERMS', 'a devnet launch does not leak onto mainnet birth');
  }

  // And on the launch's own network, a symbol nobody launched
  // and no registry tracks is still refused at both birth doors
  // — the launched layer widened resolution to the launch
  // table, not to anything-goes.
  const depD = await makeWallet(ctx, key, { type: 'transfer', network: 'devnet', label: 'depositor d' });
  const benD = await makeWallet(ctx, key, { type: 'transfer', network: 'devnet', label: 'beneficiary d' });
  const esc = await call(ctx, 'POST', 'wallets', { bearer: key, body: { acknowledge_unprotected: true, ...escrowSpec(depD, benD, { asset: 'NEVERSEEN' }) } });
  assert.equal(esc.status, 400, JSON.stringify(esc.value));
  assert.equal((esc.value as { code?: string }).code, 'BAD_ESCROW_TERMS');

  const src = await makeWallet(ctx, key, { type: 'trading', network: 'devnet', label: 'desk', policy: { spend_cap_raw: '10000000000000000' } });
  const swp = await call(ctx, 'POST', 'sweep-rules', {
    bearer: key,
    body: { source_wallet_id: src.id, destination: { kind: 'wallet', wallet_id: depD.id }, asset: 'NEVERSEEN', threshold_raw: '50000000000', keep_raw: '40000000000' },
  });
  assert.equal(swp.status, 400, JSON.stringify(swp.value));
  assert.equal((swp.value as { code?: string }).code, 'BAD_SWEEP_RULE');
});
