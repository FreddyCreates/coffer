// Confidential Transfer launches (the Aries pass, TOKEN3-DESIGN
// §5) — the launchpad's confidential class as reusable machinery.
// The battery proves:
//  - the builder's CT byte shape + space math: the
//    InitializeConfidentialTransferMint instruction (disc
//    [27, 0], flat authority, PodBool auto-approve, flat auditor
//    pubkey), the UpdateMint rotation instruction (disc [27, 1]),
//    the CT mint extension at 65 B and CT token accounts at
//    465 B — priced into the launch judge, never a bare-165
//    constant;
//  - the judged terms: a CT launch REQUIRES its house auditor
//    key (missing → LAUNCH_CT_AUDITOR_REQUIRED; all-zero /
//    malformed → LAUNCH_CT_BAD_AUDITOR); the retired bare
//    confidential_transfers flag routes to the terms
//    (LAUNCH_CT_TERMS); the easy flavor refuses CT by name; a
//    reserve-backed CT launch refuses by name; a fee'd CT
//    launch refuses by name;
//  - a standard CT launch executes end to end through the real
//    door: created + supplied in one transaction, READ BACK
//    against the mint's own ConfidentialTransferMint state
//    (auditor, authority, auto-approve) before it counts as
//    live, and registered;
//  - auditor rotation: the CT authority signs the program's
//    UpdateMint, the record moves ONLY on the chain read-back,
//    the rotation is appended to the record; a rotation never
//    removes the auditor (all-zero refuses), a same-key
//    rotation is a named no-op, and a non-CT launch has no
//    auditor to rotate.
// The ElGamal derivation itself (solana-zk-sdk, off-door) is
// proven by the devnet fire, not by this stub battery: here the
// auditor pubkeys are fixed 32-byte values standing in for
// derived keys, exactly as the door sees them.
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
  token2022AccountSpace,
  ixUpdateConfidentialTransferMint,
  parseSolanaTransaction,
  solanaMessageInstructions,
  base58Encode,
  base58Decode,
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
} from '../src/crypto.js';

const OPERATOR = 'test-operator-token';
const BLOCKHASH = '11111111111111111111111111111111';
const SIG_LAUNCH = base58Encode(new Uint8Array(64).fill(0x61));
const SIG_ROTATE = base58Encode(new Uint8Array(64).fill(0x62));
const SIG_PLAIN = base58Encode(new Uint8Array(64).fill(0x63));
const USDC_DEVNET = '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU';

// Fixed auditor pubkeys: base58 of 32 raw bytes, as a derived
// ElGamal pubkey arrives at the door. NOT Solana addresses.
const AUDITOR_ONE = base58Encode(new Uint8Array(32).fill(0x11));
const AUDITOR_TWO = base58Encode(new Uint8Array(32).fill(0x22));
const AUDITOR_ZERO = base58Encode(new Uint8Array(32));

const FIX_PAYER = 'F25s3DdjXdCxYBhh2z8FBusVEMT4b9bGNFVKJi3wFoF4'; // seed 0x11×32
const FIX_MINT = 'Bow1CGKGDB9mNxeWdw85E2aCthQ1oZX4oFEe7fYT17ew'; // seed 0x22×32

const hex = (u8: Uint8Array): string => Buffer.from(u8).toString('hex');

test('CT builder: byte shape + space math for the confidential class', () => {
  // Account space: bare 165; the NT marker adds its TLV frame
  // only; a CT mint's accounts are 465 (165 + 1 + 4 + 295).
  assert.equal(token2022AccountSpace([]), 165);
  assert.equal(token2022AccountSpace(['non_transferable']), 170);
  assert.equal(token2022AccountSpace(['confidential_transfer_mint']), 465);
  assert.equal(token2022AccountSpace(['confidential_transfer_mint', 'non_transferable']), 469);

  const meta = { name: 'Aries', symbol: 'ARIES', uri: 'https://example.com/aries.json' };
  // Mint space: fixed CT length 303 (166 + 69 CT + 68 pointer),
  // final 427 with the packed metadata riding it.
  assert.equal(token2022MintSpace(['confidential_transfer_mint', 'metadata_pointer'], null), 303);
  assert.equal(token2022MintSpace(['confidential_transfer_mint', 'metadata_pointer'], meta), 427);

  const plan = buildToken2022MintPlan({
    payer: FIX_PAYER, mint: FIX_MINT, decimals: 6, supplyRaw: '1000000000000',
    supplyOwner: FIX_PAYER, mintAuthorityMode: 'revoke', freezeAuthority: null,
    transferFee: null, mintCloseAuthority: false, nonTransferable: false,
    confidentialTransfer: { authority: FIX_PAYER, autoApproveNewAccounts: true, auditorElgamalPubkey: AUDITOR_ONE },
    metadata: meta,
    mintRentLamports: 3596160, ataRentLamports: 4127280,
  });
  assert.equal(plan.space, 427);
  assert.equal(plan.createSpace, 303);
  const payerHex = hex(base58Decode(FIX_PAYER));
  // 0 create · 1 CT init · 2 metadata pointer · 3 InitializeMint
  // · 4 metadata initialize · 5 ATA · 6 MintToChecked · 7 revoke.
  const ctIx = plan.instructions[1];
  assert.equal(ctIx.programId, TOKEN_2022_PROGRAM_ID);
  assert.equal(hex(ctIx.data), '1b00' + payerHex + '01' + '11'.repeat(32));
  assert.equal(ctIx.accounts.length, 1);
  assert.equal(ctIx.accounts[0].pubkey, FIX_MINT);
  assert.equal(ctIx.accounts[0].writable, true);
  assert.equal(plan.instructions.length, 8);

  // The rotation instruction: disc [27, 1], flat new authority,
  // PodBool, flat new auditor; keys [mint(w), authority(signer)].
  const upd = ixUpdateConfidentialTransferMint({
    mint: FIX_MINT, authority: FIX_PAYER, newAuthority: FIX_PAYER,
    autoApproveNewAccounts: false, newAuditorElgamalPubkey: AUDITOR_TWO,
  });
  assert.equal(upd.programId, TOKEN_2022_PROGRAM_ID);
  assert.equal(hex(upd.data), '1b01' + payerHex + '00' + '22'.repeat(32));
  assert.deepEqual(
    upd.accounts.map((a) => [a.pubkey, a.signer, a.writable]),
    [[FIX_MINT, false, true], [FIX_PAYER, true, false]],
  );
  // A malformed auditor pubkey never reaches the wire.
  assert.throws(() => buildToken2022MintPlan({
    payer: FIX_PAYER, mint: FIX_MINT, decimals: 6, supplyRaw: '1',
    supplyOwner: FIX_PAYER, mintAuthorityMode: 'revoke', freezeAuthority: null,
    transferFee: null, mintCloseAuthority: false, nonTransferable: false,
    confidentialTransfer: { authority: FIX_PAYER, autoApproveNewAccounts: true, auditorElgamalPubkey: FIX_PAYER.slice(0, 20) },
    metadata: null, mintRentLamports: 1, ataRentLamports: 1,
  }), /exactly 32 bytes/);
});

// ----------------------------------------------------------------
// The mini-chain stub, extended for the CT class: it applies the
// CT init + update instructions to the mint's confidential
// state and serves that state in the jsonParsed extension list,
// so the read-back verification runs against what the
// transaction actually carried.
interface CtState { authority: string; autoApproveNewAccounts: boolean; auditorElgamalPubkey: string }

interface MintState {
  decimals: number;
  supply: bigint;
  mintAuthority: string | null;
  freezeAuthority: string | null;
  atas: Map<string, { owner: string; amount: bigint }>;
  ct: CtState | null;
}

interface StubState {
  balances: Map<string, number>;
  mints: Map<string, MintState>;
  sends: string[];
  sigQueue: string[];
}

function freshState(): StubState {
  return { balances: new Map(), mints: new Map(), sends: [], sigQueue: [] };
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
      const created = accts[1];
      if (!state.mints.has(created)) {
        state.mints.set(created, { decimals: 0, supply: 0n, mintAuthority: null, freezeAuthority: null, atas: new Map(), ct: null });
      }
    } else if (prog === 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL') {
      const [, ata, owner, mint] = accts;
      const m = state.mints.get(mint);
      if (m && !m.atas.has(ata)) m.atas.set(ata, { owner, amount: 0n });
    } else if (prog === TOKEN_2022_PROGRAM_ID || prog === TOKEN_PROGRAM_ID) {
      const mint = accts[0];
      const m = state.mints.get(mint);
      if (!m) continue;
      if (data[0] === 27 && data[1] === 0 && data.length === 67) {
        // InitializeConfidentialTransferMint: authority 2..34,
        // auto-approve byte 34, auditor 35..67.
        m.ct = {
          authority: base58Encode(data.slice(2, 34)),
          autoApproveNewAccounts: data[34] === 1,
          auditorElgamalPubkey: base58Encode(data.slice(35, 67)),
        };
      } else if (data[0] === 27 && data[1] === 1 && data.length === 67) {
        // UpdateMint (rotation): same flat layout.
        if (m.ct) {
          m.ct = {
            authority: base58Encode(data.slice(2, 34)),
            autoApproveNewAccounts: data[34] === 1,
            auditorElgamalPubkey: base58Encode(data.slice(35, 67)),
          };
        }
      } else if (data[0] === 0 && data.length === 34 + 1) {
        m.decimals = data[1];
        m.mintAuthority = base58Encode(data.slice(2, 34));
        m.freezeAuthority = data[34] === 1 ? base58Encode(data.slice(35, 67)) : null;
      } else if (data[0] === 14 || data[0] === 7) {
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
            if (programId === TOKEN_PROGRAM_ID) continue;
            for (const [ata, rec] of m.atas) {
              if (rec.owner !== owner) continue;
              value.push({
                pubkey: ata,
                account: {
                  lamports: 4127280, owner: TOKEN_2022_PROGRAM_ID,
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
                        supply: m.supply.toString(),
                        mintAuthority: m.mintAuthority,
                        freezeAuthority: m.freezeAuthority,
                        isInitialized: true,
                        extensions: m.ct
                          ? [{
                            extension: 'confidentialTransferMint',
                            state: {
                              authority: m.ct.authority,
                              autoApproveNewAccounts: m.ct.autoApproveNewAccounts,
                              auditorElgamalPubkey: m.ct.auditorElgamalPubkey,
                            },
                          }]
                          : [],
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
                    lamports: 4127280, owner: TOKEN_2022_PROGRAM_ID,
                    data: { parsed: { type: 'account', info: { tokenAmount: { amount: rec.amount.toString(), decimals: mm.decimals } } } },
                  },
                };
              }
              return { context: { slot: 1 }, value: { lamports: 4127280, owner: TOKEN_2022_PROGRAM_ID, data: ['', 'base64'] } };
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
    masterSecret: 'launch-ct-test-master',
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
  const res = await call(ctx, 'POST', 'keys', { body: { account: 'CT Launch Test' } });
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

interface CtView {
  authority: string;
  auto_approve_new_accounts: boolean;
  auditor_elgamal_pubkey: string;
  auditor_signer_wallet_id: string | null;
  auditor_rotations?: Array<{ auditor_elgamal_pubkey: string; previous_auditor_elgamal_pubkey: string }>;
}

interface LaunchView {
  launch_id: string; mint: string; status: string; supply_raw: string;
  signature?: string;
  extensions?: { confidential_transfer?: CtView };
}

const CT_BODY = {
  name: 'Aries', symbol: 'ARIES', uri: 'https://example.com/aries.json',
  decimals: 6, supply: '1000000',
  description: 'A confidential-transfer test token for the launch battery.',
  encapsulates: { kind: 'asset', name: 'Aries' },
};

const codeOf = (res: { value: unknown }): string | undefined => (res.value as { code?: string }).code;

test('CT launch: the judged terms refuse by name before anything signs', async () => {
  const state = freshState();
  const { ctx } = makeCtx(state);
  const key = await mintAccount(ctx);
  const issuer = await makeWallet(ctx, key, { type: 'treasury', network: 'devnet', label: 'issuer', policy: { spend_cap_raw: '100000000' } });
  const signer = await makeWallet(ctx, key, { type: 'treasury', network: 'devnet', label: 'auditor signer', policy: { spend_cap_raw: '0' } });
  const reserveWallet = await makeWallet(ctx, key, { type: 'treasury', network: 'devnet', label: 'reserve' });
  state.balances.set(issuer.address, 50_000_000);
  state.balances.set(reserveWallet.address, 50_000_000);
  const ct = { auditor_elgamal_pubkey: AUDITOR_ONE, auditor_signer_wallet_id: signer.id, authority: issuer.address };

  // The retired bare flag routes to the judged terms.
  const legacy = await call(ctx, 'POST', 'launch', { bearer: key, body: { ...CT_BODY, wallet_id: issuer.id, mode: 'quote', confidential_transfers: true } });
  assert.equal(legacy.status, 400, JSON.stringify(legacy.value));
  assert.equal(codeOf(legacy), 'LAUNCH_CT_TERMS');

  // The auditor is REQUIRED — missing, all-zero, and malformed
  // each refuse by their own name.
  const missing = await call(ctx, 'POST', 'launch', { bearer: key, body: { ...CT_BODY, wallet_id: issuer.id, mode: 'quote', confidential_transfer: {} } });
  assert.equal(missing.status, 400, JSON.stringify(missing.value));
  assert.equal(codeOf(missing), 'LAUNCH_CT_AUDITOR_REQUIRED');
  const zero = await call(ctx, 'POST', 'launch', { bearer: key, body: { ...CT_BODY, wallet_id: issuer.id, mode: 'quote', confidential_transfer: { auditor_elgamal_pubkey: AUDITOR_ZERO } } });
  assert.equal(zero.status, 400, JSON.stringify(zero.value));
  assert.equal(codeOf(zero), 'LAUNCH_CT_BAD_AUDITOR');
  const short = await call(ctx, 'POST', 'launch', { bearer: key, body: { ...CT_BODY, wallet_id: issuer.id, mode: 'quote', confidential_transfer: { auditor_elgamal_pubkey: AUDITOR_ONE.slice(0, 24) } } });
  assert.equal(short.status, 400, JSON.stringify(short.value));
  assert.equal(codeOf(short), 'LAUNCH_CT_BAD_AUDITOR');

  // A fee'd CT launch refuses (the CT fee extensions are not
  // adopted).
  const feed = await call(ctx, 'POST', 'launch', { bearer: key, body: { ...CT_BODY, wallet_id: issuer.id, mode: 'quote', transfer_fee_bps: 25, transfer_fee_max_raw: '1000', confidential_transfer: ct } });
  assert.equal(feed.status, 400, JSON.stringify(feed.value));
  assert.equal(codeOf(feed), 'LAUNCH_CT_FEE');

  // The easy flavor refuses CT by name.
  const easy = await call(ctx, 'POST', 'launch', { bearer: key, body: { ...CT_BODY, wallet_id: issuer.id, mode: 'easy', confidential_transfer: ct } });
  assert.equal(easy.status, 400, JSON.stringify(easy.value));
  assert.equal(codeOf(easy), 'LAUNCH_CT_EASY_REFUSED');

  // A reserve-backed CT launch refuses by name.
  const backed = await call(ctx, 'POST', 'launch', {
    bearer: key,
    body: { ...CT_BODY, wallet_id: issuer.id, mode: 'quote', confidential_transfer: ct, backing: { reserve_asset: 'SOL', reserve_wallet_id: reserveWallet.id } },
  });
  assert.equal(backed.status, 400, JSON.stringify(backed.value));
  assert.equal(codeOf(backed), 'LAUNCH_CT_BACKED_REFUSED');

  assert.equal(state.sends.length, 0);
});

test('CT launch: executes live with the CT read-back, then rotates its auditor', async () => {
  const state = freshState();
  state.sigQueue = [SIG_LAUNCH, SIG_ROTATE, SIG_PLAIN];
  const { ctx } = makeCtx(state);
  const key = await mintAccount(ctx);
  const issuer = await makeWallet(ctx, key, { type: 'treasury', network: 'devnet', label: 'issuer', policy: { spend_cap_raw: '100000000' } });
  const signer = await makeWallet(ctx, key, { type: 'treasury', network: 'devnet', label: 'auditor signer', policy: { spend_cap_raw: '0' } });
  const signerTwo = await makeWallet(ctx, key, { type: 'treasury', network: 'devnet', label: 'auditor signer two', policy: { spend_cap_raw: '0' } });
  state.balances.set(issuer.address, 50_000_000);
  const ct = { auditor_elgamal_pubkey: AUDITOR_ONE, auditor_signer_wallet_id: signer.id, authority: issuer.address, auto_approve_new_accounts: true };

  // The quote prices the CT class from the chain's own rent
  // answers: mint space 463 (CT + pointer + close authority +
  // metadata), ATA space 465 — never the bare-165 constant.
  const quote = await call(ctx, 'POST', 'launch', { bearer: key, body: { ...CT_BODY, wallet_id: issuer.id, mode: 'quote', confidential_transfer: ct } });
  assert.equal(quote.status, 200, JSON.stringify(quote.value));
  const plan = (quote.value as {
    plan: {
      extensions: { confidential_transfer?: CtView };
      cost: { mint_space_bytes: number; ata_space_bytes: number; mint_rent_lamports: number; ata_rent_lamports: number; total_lamports: number };
    };
  }).plan;
  assert.equal(plan.extensions.confidential_transfer?.auditor_elgamal_pubkey, AUDITOR_ONE);
  assert.equal(plan.extensions.confidential_transfer?.auditor_signer_wallet_id, signer.id);
  assert.equal(plan.cost.mint_space_bytes, 463);
  assert.equal(plan.cost.ata_space_bytes, 465);
  assert.equal(plan.cost.mint_rent_lamports, (463 + 128) * 6960);
  assert.equal(plan.cost.ata_rent_lamports, (465 + 128) * 6960);
  assert.equal(plan.cost.total_lamports, plan.cost.mint_rent_lamports + plan.cost.ata_rent_lamports + 10000);
  assert.equal(state.sends.length, 0);

  // Execution: live only because the mint read back carrying
  // the CT state the terms named.
  const res = await call(ctx, 'POST', 'launch', { bearer: key, body: { ...CT_BODY, wallet_id: issuer.id, confidential_transfer: ct } });
  assert.equal(res.status, 201, JSON.stringify(res.value));
  const launch = (res.value as { launch: LaunchView }).launch;
  assert.equal(launch.status, 'live');
  assert.equal(launch.supply_raw, '1000000000000');
  assert.equal(launch.extensions?.confidential_transfer?.auditor_elgamal_pubkey, AUDITOR_ONE);
  assert.equal(launch.extensions?.confidential_transfer?.authority, issuer.address);
  assert.equal(launch.extensions?.confidential_transfer?.auto_approve_new_accounts, true);
  assert.equal(state.sends.length, 1);
  const stubMint = state.mints.get(launch.mint);
  assert.equal(stubMint?.ct?.auditorElgamalPubkey, AUDITOR_ONE);

  // Rotation refusals first: removal and no-op refuse by name
  // and sign nothing.
  const remove = await call(ctx, 'POST', `launch/${launch.launch_id}/auditor-rotate`, { bearer: key, body: { auditor_elgamal_pubkey: AUDITOR_ZERO } });
  assert.equal(remove.status, 400, JSON.stringify(remove.value));
  assert.equal(codeOf(remove), 'LAUNCH_CT_BAD_AUDITOR');
  const noop = await call(ctx, 'POST', `launch/${launch.launch_id}/auditor-rotate`, { bearer: key, body: { auditor_elgamal_pubkey: AUDITOR_ONE } });
  assert.equal(noop.status, 400, JSON.stringify(noop.value));
  assert.equal(codeOf(noop), 'LAUNCH_CT_ROTATE_NOOP');
  assert.equal(state.sends.length, 1);

  // The rotation itself: the record moves on the read-back and
  // the rotation is appended, chained to the old key.
  const rot = await call(ctx, 'POST', `launch/${launch.launch_id}/auditor-rotate`, {
    bearer: key,
    body: { auditor_elgamal_pubkey: AUDITOR_TWO, auditor_signer_wallet_id: signerTwo.id },
  });
  assert.equal(rot.status, 201, JSON.stringify(rot.value));
  assert.equal((rot.value as { signature?: string }).signature, SIG_ROTATE);
  const rotated = (rot.value as { launch: LaunchView }).launch;
  assert.equal(rotated.extensions?.confidential_transfer?.auditor_elgamal_pubkey, AUDITOR_TWO);
  assert.equal(rotated.extensions?.confidential_transfer?.auditor_signer_wallet_id, signerTwo.id);
  const rotations = rotated.extensions?.confidential_transfer?.auditor_rotations ?? [];
  assert.equal(rotations.length, 1);
  assert.equal(rotations[0].previous_auditor_elgamal_pubkey, AUDITOR_ONE);
  assert.equal(rotations[0].auditor_elgamal_pubkey, AUDITOR_TWO);
  assert.equal(state.mints.get(launch.mint)?.ct?.auditorElgamalPubkey, AUDITOR_TWO);
  assert.equal(state.sends.length, 2);

  // A public launch has no auditor to rotate.
  const plain = await call(ctx, 'POST', 'launch', { bearer: key, body: { ...CT_BODY, wallet_id: issuer.id, symbol: 'PLN', name: 'Plain Token', encapsulates: { kind: 'asset', name: 'Plain Token' } } });
  assert.equal(plain.status, 201, JSON.stringify(plain.value));
  const plainLaunch = (plain.value as { launch: LaunchView }).launch;
  const absent = await call(ctx, 'POST', `launch/${plainLaunch.launch_id}/auditor-rotate`, { bearer: key, body: { auditor_elgamal_pubkey: AUDITOR_TWO } });
  assert.equal(absent.status, 400, JSON.stringify(absent.value));
  assert.equal(codeOf(absent), 'LAUNCH_CT_ABSENT');
  assert.equal(state.sends.length, 3);
});
