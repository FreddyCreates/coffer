// Token launch service (2026-12-23) — the house launch system
// built in as a service. The battery proves:
//  - the Token-2022 builder's BYTE SHAPE against fixtures
//    generated from the program authors' own clients
//    (@solana/spl-token + @solana/spl-token-metadata — the
//    Stocklana runner's installed libraries): instruction data,
//    program order, and the getMintLen-exact space math;
//  - a quote judges the terms (policy + reserve) and records
//    nothing, with the cost itemized (mint rent + token-account
//    rent + network fee);
//  - an in-policy devnet launch executes end to end: created +
//    supplied in one transaction, READ BACK and verified, then
//    REGISTERED — the wallet view's deposit addresses carry the
//    launched mint's ATA and the pay door resolves the token by
//    symbol with its real decimals;
//  - the acceptance gates: a submission whose read-back does
//    not confirm stands as submitted_unverified, never live,
//    and never registers;
//  - an over-cap launch refuses with the judge's reason chained
//    and nothing submitted;
//  - revoke vs retain read back as their authority truth; a
//    retained launch tops up through the mint door (supply
//    moves only on read-back), a revoked one refuses by name;
//  - reserve backing: an over-reserve launch refuses before
//    anything is signed; a backed launch within the reserve
//    executes;
//  - permanent_delegate refused by name; the retired bare
//    confidential_transfers flag now routes to the judged CT
//    terms (LAUNCH_CT_TERMS — the Aries pass; the CT battery
//    itself lives in test/launch-confidential.test.ts);
//  - a require_approval wallet files the launch as a sign
//    request; the master's approval executes it.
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
  buildToken2022MintPlan,
  token2022MintSpace,
  parseSolanaTransaction,
  solanaMessageInstructions,
  associatedTokenAddress,
  base58Encode,
  base58Decode,
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
} from '../src/crypto.js';

const OPERATOR = 'test-operator-token';
const BLOCKHASH = '11111111111111111111111111111111';
const SIG_LAUNCH = base58Encode(new Uint8Array(64).fill(0x51));
const SIG_MINT = base58Encode(new Uint8Array(64).fill(0x52));
const USDC_DEVNET = '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU';

// ----------------------------------------------------------------
// Byte fixtures (generated 2026-12-23 from @solana/spl-token +
// @solana/spl-token-metadata, the Stocklana runner's libraries).
const FIX_PAYER = 'F25s3DdjXdCxYBhh2z8FBusVEMT4b9bGNFVKJi3wFoF4'; // seed 0x11×32
const FIX_MINT = 'Bow1CGKGDB9mNxeWdw85E2aCthQ1oZX4oFEe7fYT17ew'; // seed 0x22×32
const FIX_ATA = 'Fsab4w4fLFJYueHp4UTUQqJC74VsUf8mmg6nceSfiSHE';

const hex = (u8: Uint8Array): string => Buffer.from(u8).toString('hex');
const u64leHex = (v: bigint): string => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(v);
  return b.toString('hex');
};

test('launch builder: byte shape + space math against the library fixtures', () => {
  assert.equal(associatedTokenAddress(FIX_PAYER, FIX_MINT, TOKEN_2022_PROGRAM_ID), FIX_ATA);
  const plan = buildToken2022MintPlan({
    payer: FIX_PAYER,
    mint: FIX_MINT,
    decimals: 6,
    supplyRaw: '1000000000000',
    supplyOwner: FIX_PAYER,
    mintAuthorityMode: 'revoke',
    freezeAuthority: null,
    transferFee: { bps: 50, maxFeeRaw: '1000000000000' },
    mintCloseAuthority: true,
    nonTransferable: false,
    metadata: { name: 'Launch Fixture Token', symbol: 'LFT', uri: 'https://example.com/lft.json' },
    mintRentLamports: 3596160,
    ataRentLamports: 2039280,
  });
  assert.equal(plan.space, 517);
  // The CreateAccount carries the FIXED-extension length
  // (166 + 112 transfer-fee + 36 mint-close + 68 pointer = 382),
  // NOT the final 517 — InitializeMint refuses the full size
  // (the SolSend pin, next test). Lamports stay the full rent.
  assert.equal(plan.createSpace, 382);
  const payerHex = hex(base58Decode(FIX_PAYER));
  const mintHex = hex(base58Decode(FIX_MINT));
  const ixs = plan.instructions;
  // 0: System createAccount — disc 0, lamports, space, owner.
  assert.equal(ixs[0].programId, '11111111111111111111111111111111');
  assert.equal(hex(ixs[0].data).slice(0, 8), '00000000');
  assert.equal(hex(ixs[0].data).slice(8, 24), u64leHex(3596160n));
  assert.equal(hex(ixs[0].data).slice(24, 40), u64leHex(382n));
  assert.equal(hex(ixs[0].data).slice(40), hex(base58Decode(TOKEN_2022_PROGRAM_ID)));
  // 1: TransferFeeConfig — disc [26,0], COption(auth) ×2, u16 bps, u64 maxFee.
  assert.equal(ixs[1].programId, TOKEN_2022_PROGRAM_ID);
  assert.equal(hex(ixs[1].data), '1a00' + '01' + payerHex + '01' + payerHex + '3200' + u64leHex(1000000000000n));
  // 2: MintCloseAuthority — disc 25, COption(authority).
  assert.equal(hex(ixs[2].data), '19' + '01' + payerHex);
  // 3: MetadataPointer — disc [39,0], authority + metadata address FLAT.
  assert.equal(hex(ixs[3].data), '2700' + payerHex + mintHex);
  // 4: InitializeMint — disc 0, decimals, mint authority, COption(freeze none).
  assert.equal(hex(ixs[4].data), '00' + '06' + payerHex + '00');
  assert.equal(ixs[4].accounts[1].pubkey, 'SysvarRent111111111111111111111111111111111');
  // 5: TokenMetadata initialize — executed by the Token-2022
  // program itself (the metadata lives inside the mint, under
  // the MetadataPointer), disc = sha256("spl_token_metadata:initialize")[..8].
  assert.equal(ixs[5].programId, TOKEN_2022_PROGRAM_ID);
  assert.equal(hex(ixs[5].data).slice(0, 16), 'd2e11ea258b84d8d');
  // 6: createATA — the ATA program, empty data, canonical keys.
  assert.equal(ixs[6].programId, 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL');
  assert.equal(ixs[6].data.length, 0);
  assert.equal(ixs[6].accounts[1].pubkey, FIX_ATA);
  // 7: MintToChecked — disc 14, u64 amount, u8 decimals.
  assert.equal(hex(ixs[7].data), '0e' + u64leHex(1000000000000n) + '06');
  // 8: SetAuthority revoke — disc 6, type 0 (MintTokens), COption none.
  assert.equal(hex(ixs[8].data), '060000');
  assert.equal(ixs.length, 9);

  // Space math (getMintLen-exact): bare mint, fee-only, NT-only.
  assert.equal(token2022MintSpace([], null), 82);
  assert.equal(token2022MintSpace(['transfer_fee_config'], null), 278);
  assert.equal(token2022MintSpace(['non_transferable'], null), 170);

  // A URI past the 64-byte inline cap rides an UpdateField (Uri=2).
  const longUri = 'https://example.com/' + 'x'.repeat(80) + '.json';
  const plan2 = buildToken2022MintPlan({
    payer: FIX_PAYER, mint: FIX_MINT, decimals: 6, supplyRaw: '1000',
    supplyOwner: FIX_PAYER, mintAuthorityMode: 'retain', freezeAuthority: FIX_PAYER,
    transferFee: null, mintCloseAuthority: false, nonTransferable: true,
    metadata: { name: 'N', symbol: 'S', uri: longUri },
    mintRentLamports: 1, ataRentLamports: 1,
  });
  const datas = plan2.instructions.map((i) => hex(i.data));
  const upd = datas.find((d) => d.startsWith('dde9312db5cadcc8'));
  assert.ok(upd, 'an UpdateField instruction carries the long URI');
  assert.equal(upd!.slice(16, 24), '02000000'); // field tag Uri as u32 LE
  // NonTransferable init is the single byte 32; freeze COption is some.
  assert.ok(datas.includes('20'));
  const initMint = plan2.instructions.find((i) => i.programId === TOKEN_2022_PROGRAM_ID && i.data[0] === 0 && i.data.length === 67);
  assert.ok(initMint);
  assert.equal(hex(initMint!.data).slice(-66), '01' + payerHex);
  // Retain mode: NO setAuthority instruction anywhere.
  assert.ok(!datas.some((d) => d === '060000'));
});

test('launch builder: CreateAccount space is the fixed-extension length, rent the full size (the SolSend pin)', () => {
  // THE PIN that would have caught the SolSend finding
  // (2026-12-24, HYLO): the engine once created the mint
  // account at the FULL final space and the real Token-2022
  // program refused it — InvalidAccountData at InitializeMint,
  // proven three times on devnet. The corrected construction
  // (the SolSend devnet twin, SOLSEND-LAUNCH-RECORD.md):
  // CreateAccount at the fixed-extension length, funded at
  // the full final size's rent; TokenMetadata Initialize
  // reallocates in-transaction. These assertions are on the
  // PLAN SHAPE — the stubbed chain cannot catch this class.
  const createSpaceOf = (plan: ReturnType<typeof buildToken2022MintPlan>): bigint => {
    const create = plan.instructions[0];
    assert.equal(create.programId, '11111111111111111111111111111111');
    return BigInt(Buffer.from(create.data).readBigUInt64LE(12));
  };
  const createLamportsOf = (plan: ReturnType<typeof buildToken2022MintPlan>): bigint =>
    BigInt(Buffer.from(plan.instructions[0].data).readBigUInt64LE(4));

  // The SolSend shape itself: mint-close authority + metadata
  // (name SolSend, symbol SOLSEND, the 97-byte on-mint URI).
  // Fixed length 270, final size 465, rent read live at the
  // twin's mint: 1,526,975 lamports for 465 bytes.
  const solsend = buildToken2022MintPlan({
    payer: FIX_PAYER, mint: FIX_MINT, decimals: 6, supplyRaw: '1000000000000',
    supplyOwner: FIX_PAYER, mintAuthorityMode: 'revoke', freezeAuthority: null,
    transferFee: null, mintCloseAuthority: true, nonTransferable: false,
    metadata: {
      name: 'SolSend', symbol: 'SOLSEND',
      uri: 'https://coffer.pocketnova.app/v1/token/G9b64YaNb9h6sEsSwXx4uZnm9qaFrm1t6maADYcdyH4m/metadata.json',
    },
    mintRentLamports: 1526975, ataRentLamports: 2039280,
  });
  assert.equal(solsend.space, 465);
  assert.equal(solsend.createSpace, 270);
  assert.equal(createSpaceOf(solsend), 270n);
  assert.equal(createLamportsOf(solsend), 1526975n);

  // The invariant across the extension matrix: with metadata,
  // the CreateAccount space is the fixed-extension length
  // (token2022MintSpace over the same set, metadata withheld)
  // and strictly below the final size; without metadata the
  // two lengths are one and the same.
  const combos: Array<{
    transferFee: { bps: number; maxFeeRaw: string } | null;
    mintCloseAuthority: boolean;
    nonTransferable: boolean;
    exts: string[];
  }> = [
    { transferFee: null, mintCloseAuthority: false, nonTransferable: false, exts: ['metadata_pointer'] },
    { transferFee: null, mintCloseAuthority: true, nonTransferable: false, exts: ['mint_close_authority', 'metadata_pointer'] },
    { transferFee: { bps: 25, maxFeeRaw: '1000' }, mintCloseAuthority: false, nonTransferable: false, exts: ['transfer_fee_config', 'metadata_pointer'] },
    { transferFee: { bps: 25, maxFeeRaw: '1000' }, mintCloseAuthority: true, nonTransferable: true, exts: ['transfer_fee_config', 'mint_close_authority', 'non_transferable', 'metadata_pointer'] },
  ];
  const meta = { name: 'Pin', symbol: 'PIN', uri: 'https://example.com/pin.json' };
  for (const c of combos) {
    const withMeta = buildToken2022MintPlan({
      payer: FIX_PAYER, mint: FIX_MINT, decimals: 6, supplyRaw: '1000',
      supplyOwner: FIX_PAYER, mintAuthorityMode: 'retain', freezeAuthority: null,
      transferFee: c.transferFee, mintCloseAuthority: c.mintCloseAuthority,
      nonTransferable: c.nonTransferable, metadata: meta,
      mintRentLamports: 1, ataRentLamports: 1,
    });
    assert.equal(withMeta.createSpace, token2022MintSpace(c.exts, null));
    assert.equal(createSpaceOf(withMeta), BigInt(token2022MintSpace(c.exts, null)));
    assert.ok(withMeta.createSpace < withMeta.space, 'metadata plans create below the final size');
    const bare = buildToken2022MintPlan({
      payer: FIX_PAYER, mint: FIX_MINT, decimals: 6, supplyRaw: '1000',
      supplyOwner: FIX_PAYER, mintAuthorityMode: 'retain', freezeAuthority: null,
      transferFee: c.transferFee, mintCloseAuthority: c.mintCloseAuthority,
      nonTransferable: c.nonTransferable, metadata: null,
      mintRentLamports: 1, ataRentLamports: 1,
    });
    assert.equal(bare.createSpace, bare.space);
    assert.equal(createSpaceOf(bare), BigInt(bare.space));
  }
});

test('launch builder: the multisig handover matches the library fixture', () => {
  // Fixture (generated from @solana/spl-token's
  // createInitializeMultisigInstruction): multisig account
  // 2btL…Zu8h (seed 0x33×32), signers from seeds 0x44/0x55/0x66,
  // threshold 2 → data hex '0202', keys [multisig(w), rent,
  // ...signers(ro)].
  const MSIG = '2btLJAAb1S3x6hZYdVyAePjqtQYi2ZBSRGy4569RZu8h';
  const SIGNERS = [
    'FVdnakemjhcemfWUgNR2AERbk5Pog7zJ1UF2LjbocBUj',
    'EMtq5F54UxgEwYx1bmZpRJXNodBPPqjFekwQZNjpzH3w',
    '4Yk9HoDSfJv9QcmJbLcXdWVgS7nfvdUqiVcvbSu8VBru',
  ];
  const plan = buildToken2022MintPlan({
    payer: FIX_PAYER, mint: FIX_MINT, decimals: 6, supplyRaw: '1000',
    supplyOwner: FIX_PAYER, mintAuthorityMode: 'multisig', freezeAuthority: null,
    transferFee: null, mintCloseAuthority: false, nonTransferable: false,
    metadata: null, mintRentLamports: 1461600, ataRentLamports: 2039280,
    multisig: { address: MSIG, signers: SIGNERS, required: 2, rentLamports: 2500000 },
  });
  const initMsig = plan.instructions.find((i) => i.programId === TOKEN_2022_PROGRAM_ID && i.data.length === 2 && i.data[0] === 2);
  assert.ok(initMsig, 'an InitializeMultisig instruction exists');
  assert.equal(hex(initMsig!.data), '0202');
  assert.equal(initMsig!.accounts[0].pubkey, MSIG);
  assert.equal(initMsig!.accounts[0].writable, true);
  assert.equal(initMsig!.accounts[1].pubkey, 'SysvarRent111111111111111111111111111111111');
  assert.deepEqual(initMsig!.accounts.slice(2).map((k) => k.pubkey), SIGNERS);
  // The multisig CreateAccount: 355 bytes, Token-2022-owned.
  const create = plan.instructions.find((i) => i.programId === '11111111111111111111111111111111' && i.accounts[1].pubkey === MSIG);
  assert.ok(create);
  assert.equal(hex(create!.data).slice(24, 40), u64leHex(355n));
  // The handover: SetAuthority MintTokens → COption(some multisig).
  const handover = plan.instructions[plan.instructions.length - 1];
  assert.equal(hex(handover.data), '0600' + '01' + hex(base58Decode(MSIG)));
});

// ----------------------------------------------------------------
// A faithful mini-chain stub: it parses submitted transactions
// semantically (create / initialize / mint-to / set-authority /
// create-ATA) and answers reads from what was actually built —
// the read-back verification runs against the transaction's own
// contents, not a script.
interface MintState {
  decimals: number;
  supply: bigint;
  mintAuthority: string | null;
  freezeAuthority: string | null;
  atas: Map<string, { owner: string; amount: bigint }>;
}

interface StubState {
  balances: Map<string, number>;
  mints: Map<string, MintState>;
  sends: string[];
  sigQueue: string[];
  verifySabotage: boolean;
}

function freshState(): StubState {
  return { balances: new Map(), mints: new Map(), sends: [], sigQueue: [], verifySabotage: false };
}

function applyTx(state: StubState, txB64: string): void {
  const parts = parseSolanaTransaction(txB64);
  const keys = parts.accountKeys.map((k) => base58Encode(k));
  const keyAt = (i: number): string => keys[i];
  for (const ix of solanaMessageInstructions(parts)) {
    const prog = keyAt(ix.programIdIndex);
    const accts = ix.accountIndices.map(keyAt);
    const data = ix.data;
    if (prog === '11111111111111111111111111111111' && data.length >= 4 && data[0] === 0 && data[1] === 0 && data[2] === 0 && data[3] === 0) {
      // System createAccount: the new account starts as a mint shell.
      const created = accts[1];
      if (!state.mints.has(created)) {
        state.mints.set(created, { decimals: 0, supply: 0n, mintAuthority: null, freezeAuthority: null, atas: new Map() });
      }
    } else if (prog === 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL') {
      const [funder, ata, owner, mint] = accts;
      void funder;
      const m = state.mints.get(mint);
      if (m && !m.atas.has(ata)) m.atas.set(ata, { owner, amount: 0n });
    } else if (prog === TOKEN_2022_PROGRAM_ID || prog === TOKEN_PROGRAM_ID) {
      const mint = accts[0];
      const m = state.mints.get(mint);
      if (!m) continue;
      if (data[0] === 0 && data.length === 34 + 1) {
        // InitializeMint (classic layout in our builder: disc,
        // decimals, authority 32, freeze COption).
        m.decimals = data[1];
        m.mintAuthority = base58Encode(data.slice(2, 34));
        m.freezeAuthority = data[34] === 1 ? base58Encode(data.slice(35, 67)) : null;
      } else if (data[0] === 14) {
        // MintToChecked: amount u64 at 1..9, dest is accounts[1].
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
        // SetAuthority MintTokens: COption none → revoked.
        m.mintAuthority = data[2] === 1 ? base58Encode(data.slice(3, 35)) : null;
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
          return state.sigQueue.length ? state.sigQueue.shift() : SIG_LAUNCH;
        }
        case 'getTokenAccountsByOwner': {
          const owner = String(params[0]);
          const programId = (params[1] as { programId?: string })?.programId;
          const value: unknown[] = [];
          for (const [mint, m] of state.mints) {
            const isT22 = true; // every stub mint is Token-2022
            if (programId === TOKEN_2022_PROGRAM_ID && !isT22) continue;
            if (programId === TOKEN_PROGRAM_ID && isT22) continue;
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
        case 'getAccountInfo': {
          const addr = String(params[0]);
          const encoding = (params[1] as { encoding?: string })?.encoding;
          const m = state.mints.get(addr);
          if (m) {
            if (encoding === 'jsonParsed') {
              return {
                context: { slot: 1 },
                value: {
                  lamports: 1000000, owner: TOKEN_2022_PROGRAM_ID,
                  data: {
                    parsed: {
                      type: 'mint',
                      info: {
                        decimals: m.decimals,
                        supply: (state.verifySabotage ? m.supply + 1n : m.supply).toString(),
                        mintAuthority: m.mintAuthority,
                        freezeAuthority: m.freezeAuthority,
                        isInitialized: true,
                      },
                    },
                  },
                },
              };
            }
            return { context: { slot: 1 }, value: { lamports: 1000000, owner: TOKEN_2022_PROGRAM_ID, data: ['', 'base64'] } };
          }
          for (const [, mm] of state.mints) {
            const rec = mm.atas.get(addr);
            if (rec) {
              if (encoding === 'jsonParsed') {
                return {
                  context: { slot: 1 },
                  value: {
                    lamports: 2039280, owner: TOKEN_2022_PROGRAM_ID,
                    data: { parsed: { type: 'account', info: { tokenAmount: { amount: rec.amount.toString(), decimals: mm.decimals } } } },
                  },
                };
              }
              return { context: { slot: 1 }, value: { lamports: 2039280, owner: TOKEN_2022_PROGRAM_ID, data: ['', 'base64'] } };
            }
          }
          if (addr === USDC_DEVNET) {
            return { context: { slot: 1 }, value: { owner: TOKEN_PROGRAM_ID, data: { parsed: { info: { decimals: 6 } } } } };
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
    masterSecret: 'launch-test-master',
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

async function mintAccount(ctx: HandlerContext): Promise<string> {
  const res = await call(ctx, 'POST', 'keys', { body: { account: 'Launch Test' } });
  assert.equal(res.status, 201, JSON.stringify(res.value));
  return (res.value as { api_key: string }).api_key;
}

async function makeWallet(
  ctx: HandlerContext, key: string,
  spec: Record<string, unknown>,
): Promise<{ id: string; address: string }> {
  const res = await call(ctx, 'POST', 'wallets', { bearer: key, body: { acknowledge_unprotected: true, ...spec } });
  assert.equal(res.status, 201, JSON.stringify(res.value));
  return res.value as { id: string; address: string };
}

interface LaunchView {
  launch_id: string; mint: string; status: string; supply_raw: string;
  signature?: string; discoverability: { coffer_registry: string };
  authority: { mint: { mode: string; current: string | null } };
}

const LAUNCH_BODY = {
  name: 'Harbor Test Token', symbol: 'HTT', uri: 'https://example.com/htt.json',
  decimals: 6, supply: '1000000',
  description: 'A test token for the launch battery.',
  encapsulates: { kind: 'asset', name: 'Harbor Test Token' },
};

test('launch: quote judges and records nothing; execution lands live + registered', async () => {
  const state = freshState();
  const { ctx } = makeCtx(state);
  const key = await mintAccount(ctx);
  const issuer = await makeWallet(ctx, key, { type: 'treasury', network: 'devnet', label: 'issuer', policy: { spend_cap_raw: '100000000' } });
  state.balances.set(issuer.address, 50_000_000);

  const quote = await call(ctx, 'POST', 'launch', { bearer: key, body: { ...LAUNCH_BODY, wallet_id: issuer.id, mode: 'quote' } });
  assert.equal(quote.status, 200, JSON.stringify(quote.value));
  const plan = (quote.value as { plan: { cost: { total_lamports: number; mint_rent_lamports: number; ata_rent_lamports: number; network_fee_lamports: number }; supply_raw: string } }).plan;
  assert.equal(plan.supply_raw, '1000000000000');
  assert.equal(plan.cost.network_fee_lamports, 10000);
  assert.equal(plan.cost.total_lamports, plan.cost.mint_rent_lamports + plan.cost.ata_rent_lamports + 10000);
  assert.equal(state.sends.length, 0);
  const emptyList = await call(ctx, 'GET', 'launch', { bearer: key });
  assert.equal((emptyList.value as { total: number }).total, 0);

  const res = await call(ctx, 'POST', 'launch', { bearer: key, body: { ...LAUNCH_BODY, wallet_id: issuer.id } });
  assert.equal(res.status, 201, JSON.stringify(res.value));
  const launch = (res.value as { launch: LaunchView }).launch;
  assert.equal(launch.status, 'live');
  assert.equal(launch.authority.mint.mode, 'revoke');
  assert.equal(launch.authority.mint.current, null);
  assert.equal(launch.signature, SIG_LAUNCH);
  assert.equal(state.sends.length, 1);
  // The submitted transaction is signed by BOTH the issuer and
  // the mint keypair (2 signature slots, neither zero).
  const wire = Buffer.from(state.sends[0], 'base64');
  const sigCount = wire[0];
  assert.equal(sigCount, 2);
  for (let i = 0; i < sigCount; i++) {
    const sig = wire.subarray(1 + i * 64, 1 + (i + 1) * 64);
    assert.ok(sig.some((b) => b !== 0), `signature slot ${i} is signed`);
  }

  // Registration: the wallet view's deposit addresses carry the
  // launched mint's ATA, and the balance read names the symbol.
  const view = await call(ctx, 'GET', `wallets/${issuer.id}`, { bearer: key });
  assert.equal(view.status, 200, JSON.stringify(view.value));
  const addrs = (view.value as { deposit_addresses: { token_accounts: Array<{ mint?: string; symbol?: string }> } }).deposit_addresses.token_accounts;
  assert.ok(addrs.some((d) => d.mint === launch.mint), 'launched mint ATA in deposit addresses');

  // The pay door resolves the launched token by symbol with its
  // real decimals (quote only — nothing moves).
  const payQuote = await call(ctx, 'POST', 'pay', {
    bearer: key,
    body: { from: issuer.id, to: { kind: 'address', chain: 'solana', address: issuer.address, network: 'devnet' }, amount: '5000000', asset: 'HTT', mode: 'quote' },
  });
  assert.equal(payQuote.status, 200, JSON.stringify(payQuote.value));
  const pPlan = (payQuote.value as { plan: { payment: { asset: string; ui_amount: number | null } } }).plan;
  assert.equal(pPlan.payment.asset, 'HTT');
  // ui_amount 5 for 5,000,000 raw — the launched mint's real
  // decimals (6) resolved the payment, not a null.
  assert.equal(pPlan.payment.ui_amount, 5);
});

test('launch: an unconfirmed read-back stands submitted_unverified and never registers', async () => {
  const state = freshState();
  state.verifySabotage = true; // the chain read-back disagrees on supply
  const { ctx } = makeCtx(state);
  const key = await mintAccount(ctx);
  const issuer = await makeWallet(ctx, key, { type: 'treasury', network: 'devnet', label: 'issuer', policy: { spend_cap_raw: '100000000' } });
  state.balances.set(issuer.address, 50_000_000);
  const res = await call(ctx, 'POST', 'launch', { bearer: key, body: { ...LAUNCH_BODY, wallet_id: issuer.id } });
  assert.equal(res.status, 201, JSON.stringify(res.value));
  const launch = (res.value as { launch: LaunchView }).launch;
  assert.equal(launch.status, 'submitted_unverified');
  assert.match(launch.discoverability.coffer_registry, /registers at verification/);
  const view = await call(ctx, 'GET', `wallets/${issuer.id}`, { bearer: key });
  const addrs = (view.value as { deposit_addresses: { token_accounts: Array<{ mint?: string }> } }).deposit_addresses.token_accounts;
  assert.ok(!addrs.some((d) => d.mint === launch.mint), 'unverified mint is NOT registered');
});

test('launch: over-cap refuses chained, nothing submitted; refused extensions by name', async () => {
  const state = freshState();
  const { ctx } = makeCtx(state);
  const key = await mintAccount(ctx);
  const issuer = await makeWallet(ctx, key, { type: 'treasury', network: 'devnet', label: 'issuer', policy: { spend_cap_raw: '1000' } });
  state.balances.set(issuer.address, 50_000_000);
  const res = await call(ctx, 'POST', 'launch', { bearer: key, body: { ...LAUNCH_BODY, wallet_id: issuer.id } });
  assert.equal(res.status, 403, JSON.stringify(res.value));
  assert.equal((res.value as { code?: string }).code, 'WALLET_POLICY_CAP');
  assert.equal(state.sends.length, 0);

  const rich = await makeWallet(ctx, key, { type: 'treasury', network: 'devnet', label: 'rich', policy: { spend_cap_raw: '100000000' } });
  state.balances.set(rich.address, 50_000_000);
  const pd = await call(ctx, 'POST', 'launch', { bearer: key, body: { ...LAUNCH_BODY, wallet_id: rich.id, permanent_delegate: true } });
  assert.equal(pd.status, 400);
  assert.equal((pd.value as { code?: string }).code, 'LAUNCH_EXTENSION_REFUSED');
  const ct = await call(ctx, 'POST', 'launch', { bearer: key, body: { ...LAUNCH_BODY, wallet_id: rich.id, confidential_transfers: true } });
  assert.equal(ct.status, 400);
  assert.equal((ct.value as { code?: string }).code, 'LAUNCH_CT_TERMS');
  assert.equal(state.sends.length, 0);
});

test('launch: retain tops up under the judges; revoke refuses the top-up by name', async () => {
  const state = freshState();
  const { ctx } = makeCtx(state);
  const key = await mintAccount(ctx);
  const issuer = await makeWallet(ctx, key, { type: 'treasury', network: 'devnet', label: 'issuer', policy: { spend_cap_raw: '100000000' } });
  state.balances.set(issuer.address, 50_000_000);
  state.sigQueue = [SIG_LAUNCH, SIG_MINT];

  const res = await call(ctx, 'POST', 'launch', { bearer: key, body: { ...LAUNCH_BODY, wallet_id: issuer.id, mint_authority: 'retain', supply: '500' } });
  assert.equal(res.status, 201, JSON.stringify(res.value));
  const launch = (res.value as { launch: LaunchView }).launch;
  assert.equal(launch.status, 'live');
  assert.equal(launch.authority.mint.current, issuer.address);
  assert.equal(launch.supply_raw, '500000000');

  const top = await call(ctx, 'POST', `launch/${launch.launch_id}/mint`, { bearer: key, body: { amount_raw: '250000000' } });
  assert.equal(top.status, 201, JSON.stringify(top.value));
  assert.equal((top.value as { launch: LaunchView }).launch.supply_raw, '750000000');

  // A revoked launch: fixed supply, the top-up refuses by name.
  const res2 = await call(ctx, 'POST', 'launch', { bearer: key, body: { ...LAUNCH_BODY, wallet_id: issuer.id, symbol: 'FIX', supply: '10' } });
  assert.equal(res2.status, 201, JSON.stringify(res2.value));
  const fixed = (res2.value as { launch: LaunchView }).launch;
  const top2 = await call(ctx, 'POST', `launch/${fixed.launch_id}/mint`, { bearer: key, body: { amount_raw: '1' } });
  assert.equal(top2.status, 409);
  assert.equal((top2.value as { code?: string }).code, 'LAUNCH_AUTHORITY_REVOKED');
});

test('launch: reserve backing caps the supply at what the reserve actually holds', async () => {
  const state = freshState();
  const { ctx } = makeCtx(state);
  const key = await mintAccount(ctx);
  const issuer = await makeWallet(ctx, key, { type: 'treasury', network: 'devnet', label: 'issuer', policy: { spend_cap_raw: '100000000' } });
  const reserveWallet = await makeWallet(ctx, key, { type: 'treasury', network: 'devnet', label: 'reserve' });
  state.balances.set(issuer.address, 50_000_000);
  // The reserve holds 2,000,000 lamports of SOL (the reserve asset).
  state.balances.set(reserveWallet.address, 2_000_000);

  const over = await call(ctx, 'POST', 'launch', {
    bearer: key,
    body: { ...LAUNCH_BODY, wallet_id: issuer.id, supply: '3', decimals: 6, backing: { reserve_asset: 'SOL', reserve_wallet_id: reserveWallet.id } },
  });
  // supply_raw 3,000,000 > reserve 2,000,000 → refused before signing.
  assert.equal(over.status, 400, JSON.stringify(over.value));
  assert.equal((over.value as { code?: string }).code, 'LAUNCH_OVER_RESERVE');
  assert.equal(state.sends.length, 0);

  const within = await call(ctx, 'POST', 'launch', {
    bearer: key,
    body: { ...LAUNCH_BODY, wallet_id: issuer.id, supply: '2', decimals: 6, backing: { reserve_asset: 'SOL', reserve_wallet_id: reserveWallet.id } },
  });
  assert.equal(within.status, 201, JSON.stringify(within.value));
  assert.equal((within.value as { launch: LaunchView }).launch.status, 'live');
});

test('launch: the identity package + subject are mandatory; backing is always stated', async () => {
  const state = freshState();
  const { ctx } = makeCtx(state);
  const key = await mintAccount(ctx);
  const issuer = await makeWallet(ctx, key, { type: 'treasury', network: 'devnet', label: 'issuer', policy: { spend_cap_raw: '100000000' } });
  state.balances.set(issuer.address, 50_000_000);

  const noDesc = await call(ctx, 'POST', 'launch', { bearer: key, body: { name: 'X Token', symbol: 'XTK', supply: '10', encapsulates: { kind: 'asset' }, wallet_id: issuer.id } });
  assert.equal(noDesc.status, 400);
  assert.equal((noDesc.value as { code?: string }).code, 'LAUNCH_IDENTITY_INCOMPLETE');

  const noSubject = await call(ctx, 'POST', 'launch', { bearer: key, body: { name: 'X Token', symbol: 'XTK', supply: '10', description: 'd', wallet_id: issuer.id } });
  assert.equal(noSubject.status, 400);
  assert.equal((noSubject.value as { code?: string }).code, 'LAUNCH_SUBJECT_MISSING');

  const agentNoDoors = await call(ctx, 'POST', 'launch', {
    bearer: key,
    body: { ...LAUNCH_BODY, wallet_id: issuer.id, encapsulates: { kind: 'agent', name: 'Doorless Agent' } },
  });
  assert.equal(agentNoDoors.status, 400);
  assert.equal((agentNoDoors.value as { code?: string }).code, 'LAUNCH_SUBJECT_INCOMPLETE');
  assert.equal(state.sends.length, 0);

  // A declared-claim backing records as declared; the reserve
  // block stays null (nothing is held, and the record says so).
  const claimed = await call(ctx, 'POST', 'launch', {
    bearer: key,
    body: {
      ...LAUNCH_BODY, wallet_id: issuer.id, symbol: 'CLM',
      encapsulates: { kind: 'agent', name: 'Harbor Agent', doors: ['https://agent.example.com/serve'] },
      backing: { kind: 'revenue_claim', note: 'A claim on the agent\u2019s service revenue, declared by the issuer.' },
    },
  });
  assert.equal(claimed.status, 201, JSON.stringify(claimed.value));
  const cl = (claimed.value as { launch: { backing: { kind: string }; reserve: unknown; encapsulates: { kind: string; doors?: string[] } } }).launch;
  assert.equal(cl.backing.kind, 'revenue_claim');
  assert.equal(cl.reserve, null);
  assert.equal(cl.encapsulates.kind, 'agent');
  assert.deepEqual(cl.encapsulates.doors, ['https://agent.example.com/serve']);

  // No backing named at all → the stated zero case, on the record.
  const unbacked = await call(ctx, 'POST', 'launch', { bearer: key, body: { ...LAUNCH_BODY, wallet_id: issuer.id, symbol: 'NON' } });
  assert.equal(unbacked.status, 201, JSON.stringify(unbacked.value));
  assert.equal((unbacked.value as { launch: { backing: { kind: string } } }).launch.backing.kind, 'none');
});

test('launch: the public token doors — page, metadata, mark, registry, updates, pool', async () => {
  const state = freshState();
  const { ctx } = makeCtx(state);
  const key = await mintAccount(ctx);
  const issuer = await makeWallet(ctx, key, { type: 'treasury', network: 'devnet', label: 'issuer', policy: { spend_cap_raw: '100000000' } });
  state.balances.set(issuer.address, 50_000_000);
  const res = await call(ctx, 'POST', 'launch', { bearer: key, body: { ...LAUNCH_BODY, wallet_id: issuer.id } });
  assert.equal(res.status, 201, JSON.stringify(res.value));
  const launch = (res.value as { launch: LaunchView & { launch_id: string; supply_ata: string } }).launch;

  // Metadata document — public, no key.
  const meta = await call(ctx, 'GET', `token/${launch.mint}/metadata.json`, { bearer: null });
  assert.equal(meta.status, 200, JSON.stringify(meta.value));
  const doc = meta.value as { name: string; symbol: string; description: string; image: string };
  assert.equal(doc.name, 'Harbor Test Token');
  assert.equal(doc.symbol, 'HTT');
  assert.match(doc.image, /\/v1\/token\/.+\/image\.svg$/);

  // The generated mark — raw SVG carrying the symbol.
  const mark = await call(ctx, 'GET', `token/${launch.mint}/image.svg`, { bearer: null });
  assert.equal(mark.status, 200);
  assert.equal(mark.contentType, 'image/svg+xml');
  assert.match(new TextDecoder().decode(mark.rawBody), /HTT/);

  // The token page — raw HTML naming the token + its backing state.
  const page = await call(ctx, 'GET', `token/${launch.mint}`, { bearer: null });
  assert.equal(page.status, 200);
  assert.equal(page.contentType, 'text/html; charset=utf-8');
  const html = new TextDecoder().decode(page.rawBody);
  assert.match(html, /Harbor Test Token/);
  assert.match(html, /Explicitly unbacked/);

  // A project update lands on the record and the page.
  const upd = await call(ctx, 'POST', `launch/${launch.launch_id}/updates`, { bearer: key, body: { text: 'v2 of the harbor is live.' } });
  assert.equal(upd.status, 201, JSON.stringify(upd.value));
  const page2 = await call(ctx, 'GET', `token/${launch.mint}`, { bearer: null });
  assert.match(new TextDecoder().decode(page2.rawBody), /v2 of the harbor is live/);

  // The pool record: an address that reads back records; one
  // that does not refuses by name.
  const bogus = await call(ctx, 'POST', `launch/${launch.launch_id}/pool`, { bearer: key, body: { venue: 'raydium', pool_address: '6Wjb53hymTb13o9egqoHajV2vtRaYDnaojtKUtzEMAK9' } });
  assert.equal(bogus.status, 400);
  assert.equal((bogus.value as { code?: string }).code, 'LAUNCH_POOL_UNREAD');
  const pooled = await call(ctx, 'POST', `launch/${launch.launch_id}/pool`, { bearer: key, body: { venue: 'raydium', pool_address: launch.supply_ata } });
  assert.equal(pooled.status, 201, JSON.stringify(pooled.value));
  assert.equal(((pooled.value as { launch: { pool: { venue: string } } }).launch.pool.venue), 'raydium');

  // The public registry lists the live launch by mint.
  const registry = await call(ctx, 'GET', 'launch/registry', { bearer: null });
  assert.equal(registry.status, 200);
  const entries = (registry.value as { launches: Array<{ mint: string; pool: { venue: string } | null }> }).launches;
  assert.ok(entries.some((e) => e.mint === launch.mint && e.pool?.venue === 'raydium'));
});

test('launch: the image door redirects to a launcher-supplied image', async () => {
  const state = freshState();
  const { ctx } = makeCtx(state);
  const key = await mintAccount(ctx);
  const issuer = await makeWallet(ctx, key, { type: 'treasury', network: 'devnet', label: 'issuer', policy: { spend_cap_raw: '100000000' } });
  state.balances.set(issuer.address, 50_000_000);
  const SUPPLIED = 'https://example.com/harbor-logo.png';
  const res = await call(ctx, 'POST', 'launch', { bearer: key, body: { ...LAUNCH_BODY, wallet_id: issuer.id, image: SUPPLIED } });
  assert.equal(res.status, 201, JSON.stringify(res.value));
  const launch = (res.value as { launch: LaunchView }).launch;

  // The metadata document names the supplied image (unchanged).
  const meta = await call(ctx, 'GET', `token/${launch.mint}/metadata.json`, { bearer: null });
  assert.equal(meta.status, 200, JSON.stringify(meta.value));
  assert.equal((meta.value as { image: string }).image, SUPPLIED);

  // The image door itself: a 302 to the supplied URL — the answer
  // an explorer that cached this door as the token's icon follows
  // to the real logo (the SolSend case). Never a refusal.
  const icon = await call(ctx, 'GET', `token/${launch.mint}/image.svg`, { bearer: null });
  assert.equal(icon.status, 302, JSON.stringify(icon.value));
  assert.equal(icon.headers?.location, SUPPLIED);
});

test('launch: simple mode interviews for exactly the missing fields, then deploys', async () => {
  const state = freshState();
  const { ctx } = makeCtx(state);
  const key = await mintAccount(ctx);
  const issuer = await makeWallet(ctx, key, { type: 'treasury', network: 'devnet', label: 'issuer', policy: { spend_cap_raw: '100000000' } });
  state.balances.set(issuer.address, 50_000_000);

  const partial = await call(ctx, 'POST', 'launch', {
    bearer: key,
    body: { mode: 'simple', wallet_id: issuer.id, encapsulates: { kind: 'software', name: 'HarborSoft' }, name: 'HarborSoft Token' },
  });
  assert.equal(partial.status, 200, JSON.stringify(partial.value));
  const interview = partial.value as { state: string; missing: string[] };
  assert.equal(interview.state, 'interview');
  assert.deepEqual([...interview.missing].sort(), ['description', 'supply', 'symbol']);
  assert.equal(state.sends.length, 0);

  const complete = await call(ctx, 'POST', 'launch', {
    bearer: key,
    body: {
      mode: 'simple', wallet_id: issuer.id, encapsulates: { kind: 'software', name: 'HarborSoft' },
      name: 'HarborSoft Token', symbol: 'HST', description: 'The HarborSoft product, tokenized.', supply: '1000',
    },
  });
  assert.equal(complete.status, 201, JSON.stringify(complete.value));
  assert.equal((complete.value as { launch: LaunchView }).launch.status, 'live');
  assert.equal(state.sends.length, 1);
});

test('launch: multisig authority hands over in the creation tx; the door cannot mint after', async () => {
  const state = freshState();
  const { ctx } = makeCtx(state);
  const key = await mintAccount(ctx);
  const issuer = await makeWallet(ctx, key, { type: 'treasury', network: 'devnet', label: 'issuer', policy: { spend_cap_raw: '100000000' } });
  state.balances.set(issuer.address, 50_000_000);
  const res = await call(ctx, 'POST', 'launch', {
    bearer: key,
    body: {
      ...LAUNCH_BODY, wallet_id: issuer.id, symbol: 'MSG',
      mint_authority: 'multisig',
      multisig: { signers: ['F25s3DdjXdCxYBhh2z8FBusVEMT4b9bGNFVKJi3wFoF4', '6Wjb53hymTb13o9egqoHajV2vtRaYDnaojtKUtzEMAK9'], required: 2 },
    },
  });
  assert.equal(res.status, 201, JSON.stringify(res.value));
  const launch = (res.value as { launch: LaunchView & { launch_id: string } }).launch;
  assert.equal(launch.status, 'live');
  assert.equal(launch.authority.mint.mode, 'multisig');
  assert.ok(launch.authority.mint.current, 'the multisig account is the read-back authority');
  // Three signature slots: issuer + mint + the multisig account.
  const wire = Buffer.from(state.sends[0], 'base64');
  assert.equal(wire[0], 3);
  const top = await call(ctx, 'POST', `launch/${launch.launch_id}/mint`, { bearer: key, body: { amount_raw: '1' } });
  assert.equal(top.status, 409);
  assert.equal((top.value as { code?: string }).code, 'LAUNCH_AUTHORITY_EXTERNAL');
});

test('launch: a require_approval wallet files; the master approval executes', async () => {
  const state = freshState();
  const { ctx } = makeCtx(state);
  const master = await mintAccount(ctx);
  const issuer = await makeWallet(ctx, master, {
    type: 'treasury', network: 'devnet', label: 'issuer',
    policy: { spend_cap_raw: '100000000', require_approval: true },
  });
  state.balances.set(issuer.address, 50_000_000);
  // A scoped non-master key proposes; the filing waits.
  const pairRes = await call(ctx, 'POST', 'api-keys', { bearer: master, body: { name: 'proposer', kind: 'secret', mode: 'live', scopes: ['sign', 'read'] } });
  assert.equal(pairRes.status, 201, JSON.stringify(pairRes.value));
  const pair = (pairRes.value as { api_key: string }).api_key;
  const res = await call(ctx, 'POST', 'launch', { bearer: pair, body: { ...LAUNCH_BODY, wallet_id: issuer.id } });
  assert.equal(res.status, 202, JSON.stringify(res.value));
  const requestId = (res.value as { request_id: string }).request_id;
  assert.ok(requestId);
  assert.equal(state.sends.length, 0);
  // The proposer cannot approve its own filing.
  const selfApprove = await call(ctx, 'POST', `sign-requests/${requestId}/approve`, { bearer: pair, body: {} });
  assert.equal(selfApprove.status, 403, JSON.stringify(selfApprove.value));
  const approve = await call(ctx, 'POST', `sign-requests/${requestId}/approve`, { bearer: master, body: {} });
  assert.equal(approve.status, 200, JSON.stringify(approve.value));
  assert.equal(state.sends.length, 1);
  const list = await call(ctx, 'GET', 'launch', { bearer: master });
  assert.equal((list.value as { total: number }).total, 1);
  assert.equal((list.value as { launches: LaunchView[] }).launches[0].status, 'live');
});
