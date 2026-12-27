// Token launch — the venue pass (2026-12-24): tradable from
// birth, discovery as a launch step, and the house fee with
// its one exemption. Proven against the launch battery's
// mini-chain stub, extended here with Raydium CPMM semantics
// (initialize + swap_base_input against a seeded amm config,
// constant-product math with the config's trade fee), pump.fun
// create_v2 semantics (the supply lands on the bonding curve),
// plain accounts (the amm config, pool states, curves), and
// wrapped SOL (system transfer + syncNative):
//  - the CPMM + pump instruction builders' byte shapes
//    against the venues' own published layouts (Raydium's
//    official IDL; Round 337's verified create_v2 plan);
//  - pool-create: judged, read back against the vaults,
//    recorded with its full state; the Senda price flips to
//    the recorded pool; refusals by name (venue not built,
//    pool exists, underfunded legs);
//  - trade: buy + sell through the pool at the program's own
//    math, the house fee leg (0.10% of the received asset)
//    landing at the house fee account;
//  - the exemption: a house-marked account launches and
//    trades with the fee WAIVED — shown in the record with
//    the rule named, chained (launch.fee_waived,
//    launch.trade_fee_waived with the would-have-been
//    amount), never a silent zero;
//  - pump: born on the curve on mainnet (stub semantics),
//    refused on devnet by name, refused with reserve
//    backing by name; top-ups refuse by name.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import {
  handleApi,
  initSchema,
  resetRpcPool,
  clearBalanceCache,
  type ApiRequest,
  type HandlerContext,
} from '../src/handler.js';
import {
  ixCpmmInitialize,
  ixCpmmSwapBaseInput,
  ixPumpCreateV2,
  cpmmPoolState,
  cpmmVault,
  pumpBondingCurve,
  pumpMintAuthority,
  parseSolanaTransaction,
  solanaMessageInstructions,
  associatedTokenAddress,
  base58Encode,
  base58Decode,
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  RAYDIUM_CPMM,
  WSOL_MINT,
  PUMP_PROGRAM_ID,
} from '../src/crypto.js';

const OPERATOR = 'test-operator-token';
const BLOCKHASH = '11111111111111111111111111111111';
const SIG_ANY = base58Encode(new Uint8Array(64).fill(0x61));
const SYSTEM_PROGRAM = '11111111111111111111111111111111';
const ATA_PROGRAM = 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL';
const CPMM_DEVNET = RAYDIUM_CPMM['devnet'];
const HOUSE_FEE_DEVNET = 'ChYxZvcWftABuyUaDMmT8nvuKZSpfRH1eWY6nKkdZxLf';
const TRADE_FEE_RATE = 2500n; // the devnet index-0 config's rate (0.25%)
const CREATE_POOL_FEE = 150_000_000n; // the devnet index-0 config's create_pool_fee

const hex = (u8: Uint8Array): string => Buffer.from(u8).toString('hex');

// ----------------------------------------------------------------
// The mini-chain stub (the flavors battery's, extended for
// venues): plain accounts for configs / pool states / curves,
// a seeded WSOL mint, CPMM initialize + swap semantics, pump
// create_v2 semantics, syncNative for the wrap.
interface MintState {
  decimals: number;
  supply: bigint;
  mintAuthority: string | null;
  freezeAuthority: string | null;
  program: string;
  atas: Map<string, { owner: string; amount: bigint }>;
}

interface StubState {
  balances: Map<string, number>;
  mints: Map<string, MintState>;
  plain: Map<string, { data: Buffer; owner: string }>;
  sends: string[];
}

function configBytes(tradeFeeRate: bigint, createPoolFee: bigint): Buffer {
  const b = Buffer.alloc(200);
  b.writeBigUInt64LE(tradeFeeRate, 12);
  b.writeBigUInt64LE(createPoolFee, 36);
  return b;
}

function freshState(): StubState {
  const state: StubState = { balances: new Map(), mints: new Map(), plain: new Map(), sends: [] };
  state.mints.set(WSOL_MINT, { decimals: 9, supply: 0n, mintAuthority: null, freezeAuthority: null, program: TOKEN_PROGRAM_ID, atas: new Map() });
  state.plain.set(CPMM_DEVNET.ammConfig, { data: configBytes(TRADE_FEE_RATE, CREATE_POOL_FEE), owner: CPMM_DEVNET.program });
  return state;
}

function ataAmount(state: StubState, mint: string, ata: string): bigint {
  return state.mints.get(mint)?.atas.get(ata)?.amount ?? 0n;
}

function applyTx(state: StubState, txB64: string): void {
  const parts = parseSolanaTransaction(txB64);
  const keys = parts.accountKeys.map((k) => base58Encode(k));
  const keyAt = (i: number): string => keys[i];
  const payer = keyAt(0);
  if (state.balances.has(payer)) {
    state.balances.set(payer, Math.max(0, (state.balances.get(payer) ?? 0) - 5000));
  }
  for (const ix of solanaMessageInstructions(parts)) {
    const prog = keyAt(ix.programIdIndex);
    const accts = ix.accountIndices.map(keyAt);
    const data = ix.data;
    if (prog === SYSTEM_PROGRAM && data.length >= 4) {
      const disc = Buffer.from(data.slice(0, 4)).readUInt32LE();
      if (disc === 0) {
        const created = accts[1];
        if (!state.mints.has(created)) {
          state.mints.set(created, { decimals: 0, supply: 0n, mintAuthority: null, freezeAuthority: null, program: TOKEN_2022_PROGRAM_ID, atas: new Map() });
        }
      } else if (disc === 2 && data.length >= 12) {
        const amount = Number(Buffer.from(data.slice(4, 12)).readBigUInt64LE());
        const [from, to] = accts;
        state.balances.set(from, (state.balances.get(from) ?? 0) - amount);
        state.balances.set(to, (state.balances.get(to) ?? 0) + amount);
      }
    } else if (prog === ATA_PROGRAM) {
      const [, ata, owner, mint] = accts;
      const m = state.mints.get(mint);
      if (m && !m.atas.has(ata)) m.atas.set(ata, { owner, amount: 0n });
    } else if (prog === CPMM_DEVNET.program || prog === RAYDIUM_CPMM['mainnet-beta'].program) {
      const discHex = hex(data.slice(0, 8));
      if (discHex === 'afaf6d1f0d989bed') {
        // initialize: [creator, config, authority, poolState,
        // mint0, mint1, lpMint, creatorT0, creatorT1,
        // creatorLp, vault0, vault1, feeAcc, observation, ...]
        const [, , authority, poolState, mint0, mint1, lpMint, cT0, cT1, cLp, v0, v1, , observation] = accts;
        const amount0 = Buffer.from(data.slice(8, 16)).readBigUInt64LE();
        const amount1 = Buffer.from(data.slice(16, 24)).readBigUInt64LE();
        const m0 = state.mints.get(mint0)!;
        const m1 = state.mints.get(mint1)!;
        m0.atas.get(cT0)!.amount -= amount0;
        m1.atas.get(cT1)!.amount -= amount1;
        m0.atas.set(v0, { owner: authority, amount: amount0 });
        m1.atas.set(v1, { owner: authority, amount: amount1 });
        if (!state.mints.has(lpMint)) {
          state.mints.set(lpMint, { decimals: 6, supply: 0n, mintAuthority: authority, freezeAuthority: null, program: TOKEN_PROGRAM_ID, atas: new Map() });
        }
        const lp = state.mints.get(lpMint)!;
        if (!lp.atas.has(cLp)) lp.atas.set(cLp, { owner: accts[0], amount: 0n });
        const lpOut = BigInt(Math.floor(Math.sqrt(Number(amount0 * amount1))));
        lp.atas.get(cLp)!.amount += lpOut;
        lp.supply += lpOut;
        state.plain.set(poolState, { data: Buffer.alloc(200), owner: prog });
        state.plain.set(observation, { data: Buffer.alloc(100), owner: prog });
        state.balances.set(accts[0], (state.balances.get(accts[0]) ?? 0) - Number(CREATE_POOL_FEE));
      } else if (discHex === '8fbe5adac41e33de') {
        // swap_base_input: [payer, authority, config,
        // poolState, inAta, outAta, inVault, outVault, ...,
        // inMint, outMint, observation]
        const inAta = accts[4], outAta = accts[5], inVault = accts[6], outVault = accts[7];
        const inMint = accts[10], outMint = accts[11];
        const amountIn = Buffer.from(data.slice(8, 16)).readBigUInt64LE();
        const minOut = Buffer.from(data.slice(16, 24)).readBigUInt64LE();
        const mIn = state.mints.get(inMint)!;
        const mOut = state.mints.get(outMint)!;
        const reserveIn = mIn.atas.get(inVault)!.amount;
        const reserveOut = mOut.atas.get(outVault)!.amount;
        const fee = (amountIn * TRADE_FEE_RATE) / 1_000_000n;
        const effIn = amountIn - fee;
        const out = (reserveOut * effIn) / (reserveIn + effIn);
        if (out < minOut) continue; // the program would fail the tx; the stub lands nothing
        mIn.atas.get(inAta)!.amount -= amountIn;
        mIn.atas.get(inVault)!.amount += amountIn;
        mOut.atas.get(outVault)!.amount -= out;
        if (!mOut.atas.has(outAta)) mOut.atas.set(outAta, { owner: accts[0], amount: 0n });
        mOut.atas.get(outAta)!.amount += out;
      }
    } else if (prog === PUMP_PROGRAM_ID) {
      // create_v2: [mint, mintAuthority, curve, abc, global,
      // creator, ...] — the whole supply lands on the curve.
      const [mint, mintAuthority, curve, abc] = accts;
      state.mints.set(mint, { decimals: 6, supply: 1_000_000_000_000_000n, mintAuthority, freezeAuthority: null, program: TOKEN_2022_PROGRAM_ID, atas: new Map() });
      state.mints.get(mint)!.atas.set(abc, { owner: curve, amount: 1_000_000_000_000_000n });
      state.plain.set(curve, { data: Buffer.alloc(150), owner: prog });
    } else if (prog === TOKEN_2022_PROGRAM_ID || prog === TOKEN_PROGRAM_ID) {
      if (data[0] === 17) {
        // SyncNative: the WSOL account's token balance becomes
        // its lamport balance.
        const m = state.mints.get(WSOL_MINT)!;
        const rec = m.atas.get(accts[0]);
        if (rec) rec.amount = BigInt(state.balances.get(accts[0]) ?? 0);
      } else if (data[0] === 12) {
        const m = state.mints.get(accts[1]);
        if (!m) continue;
        const amount = Buffer.from(data.slice(1, 9)).readBigUInt64LE();
        const src = m.atas.get(accts[0]);
        const dst = m.atas.get(accts[2]);
        if (src) src.amount -= amount;
        if (dst) dst.amount += amount;
      } else if (data[0] === 15 || data[0] === 8) {
        const m = state.mints.get(accts[1]);
        if (!m) continue;
        const amount = Buffer.from(data.slice(1, 9)).readBigUInt64LE();
        const ata = m.atas.get(accts[0]);
        if (ata) ata.amount -= amount;
        m.supply -= amount;
      } else {
        const m = state.mints.get(accts[0]);
        if (!m) continue;
        if (data[0] === 0 && data.length === 34 + 1) {
          m.decimals = data[1];
          m.mintAuthority = base58Encode(data.slice(2, 34));
          m.freezeAuthority = data[34] === 1 ? base58Encode(data.slice(35, 67)) : null;
        } else if (data[0] === 14 || data[0] === 7) {
          const amount = Buffer.from(data.slice(1, 9)).readBigUInt64LE();
          const ata = m.atas.get(accts[1]);
          if (ata) ata.amount += amount;
          m.supply += amount;
        } else if (data[0] === 6 && data[1] === 0) {
          m.mintAuthority = data[2] === 1 ? base58Encode(data.slice(3, 35)) : null;
        }
      }
    }
  }
}

function makeStub(state: StubState) {
  return (async (input: unknown, init?: { body?: unknown }) => {
    const bodyText = typeof init?.body === 'string' ? init.body : '';
    let parsed: unknown = null;
    try { parsed = JSON.parse(bodyText); } catch { /* not json */ }
    const rent = (space: number): number => (space + 128) * 6960;
    const resultFor = (method: string, params: unknown[]): unknown => {
      switch (method) {
        case 'getBalance': return { context: { slot: 1 }, value: state.balances.get(String(params[0])) ?? 0 };
        case 'getLatestBlockhash': return { context: { slot: 1 }, value: { blockhash: BLOCKHASH, lastValidBlockHeight: 9999 } };
        case 'getMinimumBalanceForRentExemption': return rent(Number(params[0]));
        case 'sendTransaction': {
          const txB64 = String(params[0]);
          state.sends.push(txB64);
          applyTx(state, txB64);
          return SIG_ANY;
        }
        case 'getTokenAccountsByOwner': {
          const owner = String(params[0]);
          const programId = (params[1] as { programId?: string })?.programId;
          const value: unknown[] = [];
          for (const [mint, m] of state.mints) {
            if (programId && programId !== m.program) continue;
            for (const [ata, rec] of m.atas) {
              if (rec.owner !== owner) continue;
              value.push({
                pubkey: ata,
                account: {
                  lamports: 2039280, owner: m.program,
                  data: { parsed: { type: 'account', info: { mint, tokenAmount: { amount: rec.amount.toString(), decimals: m.decimals, uiAmount: Number(rec.amount) / 10 ** m.decimals }, isInitialized: true } } },
                },
              });
            }
          }
          return { context: { slot: 1 }, value };
        }
        case 'getAccountInfo': {
          const addr = String(params[0]);
          const encoding = (params[1] as { encoding?: string })?.encoding;
          const plain = state.plain.get(addr);
          if (plain) {
            if (encoding === 'jsonParsed') return { context: { slot: 1 }, value: { lamports: 1000000, owner: plain.owner, data: { program: '', parsed: {}, space: plain.data.length } } };
            return { context: { slot: 1 }, value: { lamports: 1000000, owner: plain.owner, data: [plain.data.toString('base64'), 'base64'] } };
          }
          const m = state.mints.get(addr);
          if (m) {
            if (encoding === 'jsonParsed') {
              return {
                context: { slot: 1 },
                value: {
                  lamports: 1000000, owner: m.program,
                  data: { parsed: { type: 'mint', info: { decimals: m.decimals, supply: m.supply.toString(), mintAuthority: m.mintAuthority, freezeAuthority: m.freezeAuthority, isInitialized: true } } },
                },
              };
            }
            return { context: { slot: 1 }, value: { lamports: 1000000, owner: m.program, data: ['', 'base64'] } };
          }
          for (const [, mm] of state.mints) {
            const rec = mm.atas.get(addr);
            if (rec) {
              if (encoding === 'jsonParsed') {
                return {
                  context: { slot: 1 },
                  value: {
                    lamports: 2039280, owner: mm.program,
                    data: { parsed: { type: 'account', info: { tokenAmount: { amount: rec.amount.toString(), decimals: mm.decimals } } } },
                  },
                };
              }
              return { context: { slot: 1 }, value: { lamports: 2039280, owner: mm.program, data: ['', 'base64'] } };
            }
          }
          return { context: { slot: 1 }, value: null };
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

function makeCtx(state: StubState): { ctx: HandlerContext } {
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
    masterSecret: 'token-launch-test-master',
    operatorKey: OPERATOR,
    fetchFn: makeStub(state),
    dekCache: new Map(),
    purseSecret: '',
    relayUrl: 'https://relay.test',
  };
  return { ctx };
}

async function call(ctx: HandlerContext, method: string, path: string, opts: { body?: unknown; bearer?: string | null; query?: Record<string, string> } = {}) {
  const segments = path.split('/').filter(Boolean);
  const req: ApiRequest = {
    method, segments,
    body: opts.body ?? null,
    bearer: opts.bearer === null ? null : (opts.bearer ?? OPERATOR),
    ip: '203.0.113.9', query: opts.query ?? {}, idempotencyKey: null,
  };
  return handleApi(ctx, req);
}

async function mintAccount(ctx: HandlerContext, name = 'Venue Test'): Promise<{ key: string; accountId: string }> {
  const res = await call(ctx, 'POST', 'keys', { body: { account: name } });
  assert.equal(res.status, 201, JSON.stringify(res.value));
  const v = res.value as { api_key: string; account_id?: string; account?: { id: string } };
  return { key: v.api_key, accountId: v.account_id ?? v.account?.id ?? '' };
}

async function makeWallet(
  ctx: HandlerContext, key: string,
  spec: Record<string, unknown>,
): Promise<{ id: string; address: string }> {
  const res = await call(ctx, 'POST', 'wallets', { bearer: key, body: { acknowledge_unprotected: true, ...spec } });
  assert.equal(res.status, 201, JSON.stringify(res.value));
  return res.value as { id: string; address: string };
}

const POLICY = { spend_cap_raw: '100000000000' };

interface LaunchView {
  launch_id: string; mint: string; status: string; supply_raw: string;
  flavor: string;
  pool: { venue: string; address: string; created_via?: string } | null;
  house_fee: { waived: boolean; rule: string | null };
  authority: { mint: { mode: string; current: string | null } };
}

async function easyLaunch(ctx: HandlerContext, key: string, issuerId: string, name = 'Venue Coin', symbol = 'VNUE'): Promise<LaunchView> {
  const res = await call(ctx, 'POST', 'launch', {
    bearer: key,
    body: { mode: 'easy', wallet_id: issuerId, name, symbol, description: 'Born to trade.' },
  });
  assert.equal(res.status, 201, JSON.stringify(res.value));
  return (res.value as { launch: LaunchView }).launch;
}

async function auditEvents(ctx: HandlerContext, key: string, walletId: string): Promise<Array<{ event: string; data: Record<string, unknown> }>> {
  const res = await call(ctx, 'GET', `wallets/${walletId}/audit`, { bearer: key });
  assert.equal(res.status, 200, JSON.stringify(res.value));
  const v = res.value as {
    entries?: Array<{ event: string; detail?: Record<string, unknown>; data?: Record<string, unknown> }>;
    trail?: Array<{ event: string; detail?: Record<string, unknown>; data?: Record<string, unknown> }>;
  };
  const raw = v.entries ?? v.trail ?? [];
  return raw.map((e) => ({ event: e.event, data: (e.detail ?? e.data ?? {}) as Record<string, unknown> }));
}

// ----------------------------------------------------------------

test('venue builders: CPMM initialize + swap and pump create_v2 match the published layouts', () => {
  const creator = base58Encode(new Uint8Array(32).fill(0x21));
  const mint = base58Encode(new Uint8Array(32).fill(0x31));
  const init = ixCpmmInitialize({
    program: CPMM_DEVNET.program, creator, ammConfig: CPMM_DEVNET.ammConfig,
    token0Mint: mint, token1Mint: WSOL_MINT,
    token0Program: TOKEN_2022_PROGRAM_ID, token1Program: TOKEN_PROGRAM_ID,
    creatorToken0: base58Encode(new Uint8Array(32).fill(0x41)),
    creatorToken1: base58Encode(new Uint8Array(32).fill(0x42)),
    amount0: 400_000_000n, amount1: 50_000_000n, openTime: 0n, feeAccount: CPMM_DEVNET.feeAccount,
  });
  assert.equal(init.programId, CPMM_DEVNET.program);
  assert.equal(init.accounts.length, 20);
  // Anchor discriminator from the official IDL + the three u64 args.
  assert.equal(hex(init.data.slice(0, 8)), 'afaf6d1f0d989bed');
  assert.equal(Buffer.from(init.data.slice(8, 16)).readBigUInt64LE(), 400_000_000n);
  assert.equal(Buffer.from(init.data.slice(16, 24)).readBigUInt64LE(), 50_000_000n);
  // The pool state account is the IDL's PDA.
  assert.equal(init.accounts[3].pubkey, cpmmPoolState(CPMM_DEVNET.program, CPMM_DEVNET.ammConfig, mint, WSOL_MINT));
  assert.equal(init.accounts[10].pubkey, cpmmVault(CPMM_DEVNET.program, init.accounts[3].pubkey, mint));
  assert.equal(init.accounts[12].pubkey, CPMM_DEVNET.feeAccount);

  const swap = ixCpmmSwapBaseInput({
    program: CPMM_DEVNET.program, payer: creator, ammConfig: CPMM_DEVNET.ammConfig,
    poolState: init.accounts[3].pubkey,
    inputTokenAccount: base58Encode(new Uint8Array(32).fill(0x51)),
    outputTokenAccount: base58Encode(new Uint8Array(32).fill(0x52)),
    inputVault: cpmmVault(CPMM_DEVNET.program, init.accounts[3].pubkey, WSOL_MINT),
    outputVault: cpmmVault(CPMM_DEVNET.program, init.accounts[3].pubkey, mint),
    inputTokenProgram: TOKEN_PROGRAM_ID, outputTokenProgram: TOKEN_2022_PROGRAM_ID,
    inputMint: WSOL_MINT, outputMint: mint,
    amountIn: 10_000_000n, minimumAmountOut: 1n,
  });
  assert.equal(swap.accounts.length, 13);
  assert.equal(hex(swap.data.slice(0, 8)), '8fbe5adac41e33de');
  assert.equal(Buffer.from(swap.data.slice(8, 16)).readBigUInt64LE(), 10_000_000n);

  // pump create_v2, Round 337's verified layout: disc +
  // borsh(name, symbol, uri) + creator + mayhem byte 0.
  const pumpIx = ixPumpCreateV2({ creator, mint, name: 'Pump Coin', symbol: 'PUMP', uri: 'https://coffer.test/v1/token/x/metadata.json' });
  assert.equal(pumpIx.programId, PUMP_PROGRAM_ID);
  assert.equal(pumpIx.accounts.length, 16);
  assert.equal(hex(pumpIx.data.slice(0, 8)), 'd4904cec5f8b31b4');
  const expectData = Buffer.concat([
    Buffer.from('d4904cec5f8b31b4', 'hex'),
    Buffer.from([9, 0, 0, 0]), Buffer.from('Pump Coin'),
    Buffer.from([4, 0, 0, 0]), Buffer.from('PUMP'),
    Buffer.from([44, 0, 0, 0]), Buffer.from('https://coffer.test/v1/token/x/metadata.json'),
    Buffer.from(base58Decode(creator)),
    Buffer.from([0]),
  ]);
  assert.equal(hex(pumpIx.data), hex(new Uint8Array(expectData)));
  assert.equal(pumpIx.accounts[2].pubkey, pumpBondingCurve(mint));
  assert.equal(pumpIx.accounts[1].pubkey, pumpMintAuthority());
  assert.deepEqual([pumpIx.accounts[0].signer, pumpIx.accounts[5].signer], [true, true]);
});

test('pool-create + trade: born tradable, the house fee rides, read back at every step', async () => {
  const state = freshState();
  const { ctx } = makeCtx(state);
  const { key } = await mintAccount(ctx);
  const issuer = await makeWallet(ctx, key, { type: 'treasury', network: 'devnet', label: 'issuer', policy: POLICY });
  state.balances.set(issuer.address, 2_000_000_000);
  const launch = await easyLaunch(ctx, key, issuer.id);
  const mint = launch.mint;
  assert.equal(launch.house_fee.waived, false);

  // Venue refusals by name, before any pool exists.
  const orca = await call(ctx, 'POST', `launch/${launch.launch_id}/pool-create`, {
    bearer: key,
    body: { venue: 'orca', token_amount_raw: '1000', quote_amount_raw: '1000' },
  });
  assert.equal(orca.status, 400, JSON.stringify(orca.value));
  assert.equal((orca.value as { code: string }).code, 'LAUNCH_VENUE_NOT_BUILT');
  const underfunded = await call(ctx, 'POST', `launch/${launch.launch_id}/pool-create`, {
    bearer: key,
    body: { token_amount_raw: '2000000000000000', quote_amount_raw: '1000' },
  });
  assert.equal(underfunded.status, 400, JSON.stringify(underfunded.value));
  assert.equal((underfunded.value as { code: string }).code, 'LAUNCH_POOL_UNDERFUNDED');

  // Create the pool: 400 whole coins against 0.05 SOL.
  const created = await call(ctx, 'POST', `launch/${launch.launch_id}/pool-create`, {
    bearer: key,
    body: { token_amount_raw: '400000000', quote_amount_raw: '50000000', quote_asset: 'SOL' },
  });
  assert.equal(created.status, 201, JSON.stringify(created.value));
  const pool = (created.value as { pool: { venue: string; address: string; created_via: string } }).pool;
  assert.equal(pool.venue, 'raydium-cpmm');
  assert.equal(pool.created_via, 'coffer');
  const [t0, t1] = mint < WSOL_MINT ? [mint, WSOL_MINT] : [WSOL_MINT, mint];
  assert.equal(pool.address, cpmmPoolState(CPMM_DEVNET.program, CPMM_DEVNET.ammConfig, t0, t1));
  // The vaults hold exactly the initial deposits.
  const vaultCoin = cpmmVault(CPMM_DEVNET.program, pool.address, mint);
  const vaultSol = cpmmVault(CPMM_DEVNET.program, pool.address, WSOL_MINT);
  assert.equal(ataAmount(state, mint, vaultCoin), 400_000_000n);
  assert.equal(ataAmount(state, WSOL_MINT, vaultSol), 50_000_000n);
  // The Senda record now prices from the recorded pool.
  const senda = await call(ctx, 'GET', `senda/coins/${mint}`, { bearer: null });
  assert.equal((senda.value as { price: { state: string; pool_address: string } }).price.state, 'pool_recorded');
  assert.equal((senda.value as { price: { pool_address: string } }).price.pool_address, pool.address);
  // One pool per launch.
  const again = await call(ctx, 'POST', `launch/${launch.launch_id}/pool-create`, {
    bearer: key,
    body: { token_amount_raw: '1000', quote_amount_raw: '1000' },
  });
  assert.equal(again.status, 409, JSON.stringify(again.value));
  assert.equal((again.value as { code: string }).code, 'LAUNCH_POOL_EXISTS');

  // BUY: a second wallet puts 0.01 SOL in. The program's own
  // math: fee 0.25% of in, constant product on the vaults.
  const trader = await makeWallet(ctx, key, { type: 'trading', network: 'devnet', label: 'trader', policy: POLICY });
  state.balances.set(trader.address, 500_000_000);
  const amountIn = 10_000_000n;
  const tradeFee = (amountIn * TRADE_FEE_RATE) / 1_000_000n;
  const effIn = amountIn - tradeFee;
  const expectOut = (400_000_000n * effIn) / (50_000_000n + effIn);
  const expectHouseFee = (expectOut * 10n) / 10_000n;
  assert.ok(expectHouseFee > 0n);
  const bought = await call(ctx, 'POST', `launch/${launch.launch_id}/trade`, {
    bearer: key,
    body: { side: 'buy', amount_in_raw: amountIn.toString(), wallet_id: trader.id },
  });
  assert.equal(bought.status, 201, JSON.stringify(bought.value));
  const trade = (bought.value as { trade: { amount_out_raw: string; house_fee: { waived: boolean; amount_raw: string; to: string } } }).trade;
  assert.equal(trade.amount_out_raw, expectOut.toString());
  assert.equal(trade.house_fee.waived, false);
  assert.equal(trade.house_fee.amount_raw, expectHouseFee.toString());
  assert.equal(trade.house_fee.to, HOUSE_FEE_DEVNET);
  const traderCoinAta = associatedTokenAddress(trader.address, mint, TOKEN_2022_PROGRAM_ID);
  assert.equal(ataAmount(state, mint, traderCoinAta), expectOut - expectHouseFee);
  const feeAta = associatedTokenAddress(HOUSE_FEE_DEVNET, mint, TOKEN_2022_PROGRAM_ID);
  assert.equal(ataAmount(state, mint, feeAta), expectHouseFee);
  // The trade is chained on the trader's trail with its fee.
  const events = await auditEvents(ctx, key, trader.id);
  const tradeEvent = events.find((e) => e.event === 'launch.trade');
  assert.ok(tradeEvent, 'launch.trade is chained');
  assert.equal((tradeEvent!.data.house_fee as { amount_raw: string }).amount_raw, expectHouseFee.toString());

  // SELL half the position back: the quote side pays the fee.
  const sellIn = (expectOut - expectHouseFee) / 2n;
  const resInNow = ataAmount(state, mint, vaultCoin);
  const resOutNow = ataAmount(state, WSOL_MINT, vaultSol);
  const sellFee = (sellIn * TRADE_FEE_RATE) / 1_000_000n;
  const sellEff = sellIn - sellFee;
  const expectSellOut = (resOutNow * sellEff) / (resInNow + sellEff);
  const expectSellHouseFee = (expectSellOut * 10n) / 10_000n;
  const sold = await call(ctx, 'POST', `launch/${launch.launch_id}/trade`, {
    bearer: key,
    body: { side: 'sell', amount_in_raw: sellIn.toString(), wallet_id: trader.id },
  });
  assert.equal(sold.status, 201, JSON.stringify(sold.value));
  const traderWsolAta = associatedTokenAddress(trader.address, WSOL_MINT, TOKEN_PROGRAM_ID);
  assert.equal(ataAmount(state, WSOL_MINT, traderWsolAta), expectSellOut - expectSellHouseFee);
  const feeWsolAta = associatedTokenAddress(HOUSE_FEE_DEVNET, WSOL_MINT, TOKEN_PROGRAM_ID);
  assert.equal(ataAmount(state, WSOL_MINT, feeWsolAta), expectSellHouseFee);
});

test('the exemption: the house account launches and trades with the fee waived, shown and chained', async () => {
  const state = freshState();
  const { ctx } = makeCtx(state);
  const { key, accountId } = await mintAccount(ctx, 'House Ops');
  assert.ok(accountId, 'the keys response carries the account id');
  const mark = await call(ctx, 'POST', 'admin/house', { body: { account_id: accountId, house: true } });
  assert.equal(mark.status, 200, JSON.stringify(mark.value));

  const issuer = await makeWallet(ctx, key, { type: 'treasury', network: 'devnet', label: 'house issuer', policy: POLICY });
  state.balances.set(issuer.address, 2_000_000_000);
  const launch = await easyLaunch(ctx, key, issuer.id, 'House Coin', 'HOUS');
  // The record shows the exemption, with the rule named.
  assert.equal(launch.house_fee.waived, true);
  assert.equal(launch.house_fee.rule, 'HOUSE_ACCOUNT_FEE_EXEMPTION');
  // And it is chained at birth — not a silent zero.
  const issuerEvents = await auditEvents(ctx, key, issuer.id);
  const waived = issuerEvents.find((e) => e.event === 'launch.fee_waived');
  assert.ok(waived, 'launch.fee_waived is chained for the house launch');
  assert.equal(waived!.data.rule, 'HOUSE_ACCOUNT_FEE_EXEMPTION');

  const created = await call(ctx, 'POST', `launch/${launch.launch_id}/pool-create`, {
    bearer: key,
    body: { token_amount_raw: '400000000', quote_amount_raw: '50000000', quote_asset: 'SOL' },
  });
  assert.equal(created.status, 201, JSON.stringify(created.value));

  // The house trades its own pool: NO fee leg moves, and the
  // chained record shows the amount that would have been
  // taken, waived under the rule.
  const amountIn = 10_000_000n;
  const tradeFee = (amountIn * TRADE_FEE_RATE) / 1_000_000n;
  const effIn = amountIn - tradeFee;
  const expectOut = (400_000_000n * effIn) / (50_000_000n + effIn);
  const wouldHaveBeen = (expectOut * 10n) / 10_000n;
  assert.ok(wouldHaveBeen > 0n);
  const bought = await call(ctx, 'POST', `launch/${launch.launch_id}/trade`, {
    bearer: key,
    body: { side: 'buy', amount_in_raw: amountIn.toString(), wallet_id: issuer.id },
  });
  assert.equal(bought.status, 201, JSON.stringify(bought.value));
  const trade = (bought.value as { trade: { house_fee: { waived: boolean; rule: string; amount_raw: string; would_have_been_raw: string } } }).trade;
  assert.equal(trade.house_fee.waived, true);
  assert.equal(trade.house_fee.rule, 'HOUSE_ACCOUNT_FEE_EXEMPTION');
  assert.equal(trade.house_fee.amount_raw, '0');
  assert.equal(trade.house_fee.would_have_been_raw, wouldHaveBeen.toString());
  // The full output landed with the house trader — no leg left.
  const issuerCoinAta = associatedTokenAddress(issuer.address, launch.mint, TOKEN_2022_PROGRAM_ID);
  assert.equal(ataAmount(state, launch.mint, issuerCoinAta), 1_000_000_000_000_000n - 400_000_000n + expectOut);
  const feeAta = associatedTokenAddress(HOUSE_FEE_DEVNET, launch.mint, TOKEN_2022_PROGRAM_ID);
  assert.equal(ataAmount(state, launch.mint, feeAta), 0n);
  const events = await auditEvents(ctx, key, issuer.id);
  const feeWaived = events.find((e) => e.event === 'launch.trade_fee_waived');
  assert.ok(feeWaived, 'launch.trade_fee_waived is chained');
  assert.equal(feeWaived!.data.would_have_been_raw, wouldHaveBeen.toString());
});

test('pump venue: born on the curve (mainnet), refused on devnet and with reserve backing', async () => {
  const state = freshState();
  const { ctx } = makeCtx(state);
  const { key } = await mintAccount(ctx);
  const devIssuer = await makeWallet(ctx, key, { type: 'treasury', network: 'devnet', label: 'dev issuer', policy: POLICY });
  state.balances.set(devIssuer.address, 2_000_000_000);
  const devnetPump = await call(ctx, 'POST', 'launch', {
    bearer: key,
    body: { mode: 'easy', venue: 'pump', wallet_id: devIssuer.id, name: 'Dev Pump', symbol: 'DPMP', description: 'Never on devnet.' },
  });
  assert.equal(devnetPump.status, 400, JSON.stringify(devnetPump.value));
  assert.equal((devnetPump.value as { code: string }).code, 'LAUNCH_VENUE_NOT_ON_NETWORK');
  assert.equal(state.sends.length, 0);

  // Mainnet: the coin is born on the curve, registered, and
  // its record names the venue's authority shape.
  const issuer = await makeWallet(ctx, key, { type: 'treasury', network: 'mainnet-beta', label: 'pump issuer', policy: POLICY });
  state.balances.set(issuer.address, 2_000_000_000);
  const res = await call(ctx, 'POST', 'launch', {
    bearer: key,
    body: { mode: 'easy', venue: 'pump', wallet_id: issuer.id, name: 'Real Pump', symbol: 'RPMP', description: 'Born on the curve.' },
  });
  assert.equal(res.status, 201, JSON.stringify(res.value));
  const launch = (res.value as { launch: LaunchView }).launch;
  assert.equal(launch.status, 'live');
  assert.equal(launch.supply_raw, '1000000000000000');
  assert.equal(launch.pool?.venue, 'pump');
  assert.equal(launch.pool?.address, pumpBondingCurve(launch.mint));
  assert.equal(launch.authority.mint.mode, 'venue');
  assert.equal(launch.authority.mint.current, pumpMintAuthority());
  // The whole supply sits in the curve's token account.
  const abc = associatedTokenAddress(pumpBondingCurve(launch.mint), launch.mint, TOKEN_2022_PROGRAM_ID);
  assert.equal(ataAmount(state, launch.mint, abc), 1_000_000_000_000_000n);
  // Top-ups refuse by name — the venue holds the authority.
  const topup = await call(ctx, 'POST', `launch/${launch.launch_id}/mint`, { bearer: key, body: { amount_raw: '1000' } });
  assert.equal(topup.status, 409, JSON.stringify(topup.value));
  assert.equal((topup.value as { code: string }).code, 'LAUNCH_AUTHORITY_VENUE');
  // A pump launch with reserve backing refuses by name too.
  const reserve = await makeWallet(ctx, key, { type: 'treasury', network: 'mainnet-beta', label: 'reserve', policy: POLICY });
  state.balances.set(reserve.address, 2_000_000_000);
  const backedPump = await call(ctx, 'POST', 'launch', {
    bearer: key,
    body: { mode: 'easy', venue: 'pump', wallet_id: issuer.id, name: 'Backed Pump', symbol: 'BPMP', description: 'Refused.', backing: { kind: 'reserve', reserve_asset: 'SOL', reserve_wallet_id: reserve.id } },
  });
  assert.equal(backedPump.status, 400, JSON.stringify(backedPump.value));
  assert.equal((backedPump.value as { code: string }).code, 'LAUNCH_VENUE_BACKING');
});

test('venue doors run through MCP tools/call (pool-create + trade)', async () => {
  const state = freshState();
  const { ctx } = makeCtx(state);
  const { key } = await mintAccount(ctx);
  const issuer = await makeWallet(ctx, key, { type: 'treasury', network: 'devnet', label: 'issuer', policy: POLICY });
  state.balances.set(issuer.address, 2_000_000_000);
  const launch = await easyLaunch(ctx, key, issuer.id, 'MCP Coin', 'MCPC');
  const mcp = async (method: string, params: unknown) => {
    const res = await call(ctx, 'POST', 'mcp', {
      bearer: key,
      body: { jsonrpc: '2.0', id: 1, method, params },
    });
    assert.equal(res.status, 200, JSON.stringify(res.value));
    return (res.value as { result: unknown }).result;
  };
  const list = await mcp('tools/list', {}) as { tools: Array<{ name: string }> };
  assert.equal(list.tools.length, 147);  assert.ok(list.tools.some((t) => t.name === 'coffer_launch_pool_create'));
  assert.ok(list.tools.some((t) => t.name === 'coffer_launch_trade'));
  const created = await mcp('tools/call', {
    name: 'coffer_launch_pool_create',
    arguments: { launch_id: launch.launch_id, token_amount_raw: '400000000', quote_amount_raw: '50000000' },
  }) as { content: Array<{ text: string }> };
  const createdBody = JSON.parse(created.content[0].text) as { pool?: { venue: string } };
  assert.equal(createdBody.pool?.venue, 'raydium-cpmm');
  const traded = await mcp('tools/call', {
    name: 'coffer_launch_trade',
    arguments: { launch_id: launch.launch_id, side: 'buy', amount_in_raw: '10000000' },
  }) as { content: Array<{ text: string }> };
  const tradedBody = JSON.parse(traded.content[0].text) as { trade?: { amount_out_raw: string } };
  assert.ok(BigInt(tradedBody.trade?.amount_out_raw ?? '0') > 0n);
});
