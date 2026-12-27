// Token launch — three flavors, one engine (2026-12-24).
// The token-launch pass deepens the launch service into its
// three named flavors and proves each against the same
// faithful mini-chain stub the launch battery uses (extended
// here with burns, checked transfers, native transfers and
// per-tx network fees — the read-backs run against what the
// transactions actually did, not a script):
//  - the BurnChecked builder's byte shape against the fixture
//    generated from @solana/spl-token's own client;
//  - EASY: one call (name, ticker, description) mints the
//    pump-pattern coin — 1B supply / 6 decimals, authority
//    revoked, flavor stamped, Senda-registered at birth;
//  - BACKED (SOL): the public proof door reads the reserve
//    and the supply side by side; redeem burns and releases
//    the reserve pro-rata, judged, with the record's supply
//    moving only on the burn's read-back;
//  - BACKED (USDC): the same engine over a classic-program
//    reserve asset — launch within, redeem releases USDC;
//  - the approval gate on redeem: a require_approval reserve
//    files and NOTHING burns until the master decides;
//  - the Senda seam: unverified launches are absent;
//  - every door: MCP tools, the kit, and the SDK each drive
//    the flavors end-to-end.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  handleApi,
  initSchema,
  resetRpcPool,
  clearBalanceCache,
  cofferDiscovery,
  LAUNCH_TYPES,
  type ApiRequest,
  type HandlerContext,
} from '../src/handler.js';
import {
  ixBurnChecked,
  parseSolanaTransaction,
  solanaMessageInstructions,
  associatedTokenAddress,
  base58Encode,
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
} from '../src/crypto.js';
import { CofferClient } from '../sdk/src/index.js';

const OPERATOR = 'test-operator-token';
const BLOCKHASH = '11111111111111111111111111111111';
const SIG_LAUNCH = base58Encode(new Uint8Array(64).fill(0x51));
const SIG_BURN = base58Encode(new Uint8Array(64).fill(0x53));
const SIG_RELEASE = base58Encode(new Uint8Array(64).fill(0x54));
const USDC_DEVNET = '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU';
const SYSTEM_PROGRAM = '11111111111111111111111111111111';
const ATA_PROGRAM = 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL';
// The launch battery's byte-fixture addresses (seeds 0x11/0x22).
const FIX_PAYER = 'F25s3DdjXdCxYBhh2z8FBusVEMT4b9bGNFVKJi3wFoF4';
const FIX_MINT = 'Bow1CGKGDB9mNxeWdw85E2aCthQ1oZX4oFEe7fYT17ew';
const FIX_ATA = 'Fsab4w4fLFJYueHp4UTUQqJC74VsUf8mmg6nceSfiSHE';

const hex = (u8: Uint8Array): string => Buffer.from(u8).toString('hex');

// ----------------------------------------------------------------
// The mini-chain stub (the launch battery's, extended): burn
// (8/15), transferChecked (12), native transfer (system disc
// 2), a per-mint program tag (Token-2022 vs classic), and a
// 5,000-lamport network fee charged to each transaction's fee
// payer — so the redeem legs' read-backs (which price the fee
// exactly) run against faithful arithmetic.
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
  // The network fee: the fee payer (first key) pays the base
  // fee when it carries a tracked balance.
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
    } else if (prog === TOKEN_2022_PROGRAM_ID || prog === TOKEN_PROGRAM_ID) {
      if (data[0] === 15 || data[0] === 8) {
        // BurnChecked / Burn: [account, mint, owner].
        const account = accts[0];
        const m = state.mints.get(accts[1]);
        if (!m) continue;
        const amount = Buffer.from(data.slice(1, 9)).readBigUInt64LE();
        const ata = m.atas.get(account);
        if (ata) ata.amount -= amount;
        m.supply -= amount;
      } else if (data[0] === 12) {
        // TransferChecked: [source, mint, dest, owner].
        const m = state.mints.get(accts[1]);
        if (!m) continue;
        const amount = Buffer.from(data.slice(1, 9)).readBigUInt64LE();
        const src = m.atas.get(accts[0]);
        const dst = m.atas.get(accts[2]);
        if (src) src.amount -= amount;
        if (dst) dst.amount += amount;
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
          return state.sigQueue.length ? state.sigQueue.shift() : SIG_LAUNCH;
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
          const m = state.mints.get(addr);
          if (m) {
            if (encoding === 'jsonParsed') {
              return {
                context: { slot: 1 },
                value: {
                  lamports: 1000000, owner: m.program,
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

async function mintAccount(ctx: HandlerContext): Promise<string> {
  const res = await call(ctx, 'POST', 'keys', { body: { account: 'Token Launch Test' } });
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
  launch_id: string; mint: string; status: string; supply_raw: string; decimals: number;
  flavor: string;
  backing: { kind: string };
  authority: { mint: { mode: string; current: string | null } };
  proof_url?: string;
  senda: { registered: boolean; record_url: string };
}

const POLICY = { spend_cap_raw: '100000000000' };

async function fundedIssuer(ctx: HandlerContext, key: string, state: StubState) {
  const issuer = await makeWallet(ctx, key, { type: 'treasury', network: 'devnet', label: 'issuer', policy: POLICY });
  state.balances.set(issuer.address, 50_000_000);
  return issuer;
}

// ----------------------------------------------------------------

test('burn builder: the BurnChecked byte shape matches the spl-token fixture', () => {
  const ix = ixBurnChecked(FIX_MINT, FIX_ATA, FIX_PAYER, '5000000', 6);
  assert.equal(ix.programId, TOKEN_2022_PROGRAM_ID);
  // disc 15 · u64le(5,000,000) · decimals 6 — cross-checked
  // against @solana/spl-token's createBurnCheckedInstruction.
  assert.equal(hex(ix.data), '0f404b4c000000000006');
  assert.deepEqual(ix.accounts.map((a) => a.pubkey), [FIX_ATA, FIX_MINT, FIX_PAYER]);
  assert.deepEqual(ix.accounts.map((a) => [a.signer, a.writable]), [[false, true], [false, true], [true, false]]);
});

test('easy flavor: one call mints the pump-pattern coin, registered at birth', async () => {
  const state = freshState();
  const { ctx } = makeCtx(state);
  const key = await mintAccount(ctx);
  const issuer = await fundedIssuer(ctx, key, state);

  // The quote depth of the same call: judged, itemized, and
  // nothing recorded.
  const quote = await call(ctx, 'POST', 'launch', {
    bearer: key,
    body: { mode: 'quote', easy: true, wallet_id: issuer.id, name: 'Easy Test Coin', symbol: 'EZTC', description: 'One call, one coin.' },
  });
  assert.equal(quote.status, 200, JSON.stringify(quote.value));
  assert.equal((quote.value as { plan: { supply_raw: string } }).plan.supply_raw, '1000000000000000');
  assert.equal(state.sends.length, 0);
  const emptyList = await call(ctx, 'GET', 'launch', { bearer: key });
  assert.equal((emptyList.value as { total: number }).total, 0);

  const res = await call(ctx, 'POST', 'launch', {
    bearer: key,
    body: { mode: 'easy', wallet_id: issuer.id, name: 'Easy Test Coin', symbol: 'EZTC', description: 'One call, one coin.' },
  });
  assert.equal(res.status, 201, JSON.stringify(res.value));
  const launch = (res.value as { launch: LaunchView }).launch;
  assert.equal(launch.status, 'live');
  assert.equal(launch.flavor, 'easy');
  // Pump's own numbers: 1B whole tokens at 6 decimals.
  assert.equal(launch.supply_raw, '1000000000000000');
  assert.equal(launch.decimals, 6);
  // The authority is revoked in the creation transaction.
  assert.equal(launch.authority.mint.mode, 'revoke');
  assert.equal(launch.authority.mint.current, null);
  assert.equal(launch.backing.kind, 'none');
  // Born registered: the launch view's Senda block + the
  // public registry carry the flavor.
  assert.equal(launch.senda.registered, true);
  const registry = await call(ctx, 'GET', 'launch/registry', { bearer: null });
  const entries = (registry.value as { launches: Array<{ mint: string; flavor: string; senda_url: string }> }).launches;
  const entry = entries.find((e) => e.mint === launch.mint);
  assert.ok(entry, 'the easy coin is in the public registry');
  assert.equal(entry!.flavor, 'easy');
  assert.match(entry!.senda_url, /\/v1\/senda\/coins\//);

  // The Senda record: identity + supply + flavor + the
  // honest unpriced state.
  const senda = await call(ctx, 'GET', `senda/coins/${launch.mint}`, { bearer: null });
  assert.equal(senda.status, 200, JSON.stringify(senda.value));
  const rec = senda.value as { schema: string; flavor: string; supply_ui: number; price: { state: string }; reserve_proof_url: string | null };
  assert.equal(rec.schema, 'coffer-senda-coin/1');
  assert.equal(rec.flavor, 'easy');
  assert.equal(rec.supply_ui, 1000000000);
  assert.equal(rec.price.state, 'unpriced');
  assert.equal(rec.reserve_proof_url, null);
});

test('backed flavor (SOL): the proof door reads side by side; redeem burns and releases pro-rata', async () => {
  const state = freshState();
  const { ctx } = makeCtx(state);
  const key = await mintAccount(ctx);
  const issuer = await fundedIssuer(ctx, key, state);
  const reserve = await makeWallet(ctx, key, { type: 'treasury', network: 'devnet', label: 'reserve', policy: POLICY });
  const holder = await makeWallet(ctx, key, { type: 'treasury', network: 'devnet', label: 'holder', policy: POLICY });
  state.balances.set(reserve.address, 50_000_000);
  state.balances.set(holder.address, 10_000_000);
  state.sigQueue = [SIG_LAUNCH, SIG_BURN, SIG_RELEASE];

  const res = await call(ctx, 'POST', 'launch', {
    bearer: key,
    body: {
      wallet_id: issuer.id, to_wallet_id: holder.id,
      name: 'Backed Test Coin', symbol: 'BKTC', description: 'One coin, real SOL behind it.',
      encapsulates: { kind: 'asset', name: 'Backed Test Coin' },
      decimals: 6, supply: '25',
      backing: { reserve_asset: 'SOL', reserve_wallet_id: reserve.id },
    },
  });
  assert.equal(res.status, 201, JSON.stringify(res.value));
  const launch = (res.value as { launch: LaunchView }).launch;
  assert.equal(launch.status, 'live');
  assert.equal(launch.flavor, 'backed');
  assert.ok(launch.proof_url, 'a backed launch view carries its proof door');
  assert.match(launch.proof_url!, /\/v1\/token\/.+\/proof$/);

  // The proof door — public, no key: reserve held and total
  // supply side by side, from the chain reads (the stub's
  // actual state), not the record's claims.
  const proof = await call(ctx, 'GET', `token/${launch.mint}/proof`, { bearer: null });
  assert.equal(proof.status, 200, JSON.stringify(proof.value));
  const doc = proof.value as {
    schema: string; flavor: string;
    proof: { reserve: { held_raw: string; asset: string }; coin: { supply_raw: string }; coverage: { state: string; ratio: number } } | null;
  };
  assert.equal(doc.schema, 'coffer-launch-proof/1');
  assert.equal(doc.flavor, 'backed');
  assert.equal(doc.proof!.reserve.asset, 'SOL');
  assert.equal(doc.proof!.reserve.held_raw, '50000000');
  assert.equal(doc.proof!.coin.supply_raw, '25000000');
  assert.equal(doc.proof!.coverage.state, 'fully_backed');
  assert.equal(doc.proof!.coverage.ratio, 2);

  // Redeem 5 whole coins (5,000,000 raw) of the 25 supply:
  // release = floor(50,000,000 × 5,000,000 / 25,000,000)
  // = 10,000,000 lamports to an external address.
  const redeem = await call(ctx, 'POST', `launch/${launch.launch_id}/redeem`, {
    bearer: key,
    body: { amount_raw: '5000000', from_wallet_id: holder.id, to_address: FIX_PAYER },
  });
  assert.equal(redeem.status, 201, JSON.stringify(redeem.value));
  const redeemed = (redeem.value as {
    launch: LaunchView;
    redeemed: { burned_raw: string; release_raw: string; release_asset: string; burn: { signature: string }; release: { signature: string } };
  });
  assert.equal(redeemed.redeemed.burned_raw, '5000000');
  assert.equal(redeemed.redeemed.release_raw, '10000000');
  assert.equal(redeemed.redeemed.release_asset, 'SOL');
  assert.equal(redeemed.redeemed.burn.signature, SIG_BURN);
  assert.equal(redeemed.redeemed.release.signature, SIG_RELEASE);
  // The record's supply moved on the burn's read-back.
  assert.equal(redeemed.launch.supply_raw, '20000000');
  // The chain state agrees: the reserve paid the release +
  // its own network fee; the destination holds the release.
  assert.equal(state.balances.get(reserve.address), 39_995_000);
  assert.equal(state.balances.get(FIX_PAYER), 10_000_000);
  assert.equal(state.mints.get(launch.mint)!.supply, 20_000_000n);

  // The proof after the redeem: still fully backed, at the
  // new numbers — read fresh again.
  const proof2 = await call(ctx, 'GET', `token/${launch.mint}/proof`, { bearer: null });
  const doc2 = proof2.value as { proof: { reserve: { held_raw: string }; coin: { supply_raw: string }; coverage: { state: string } } };
  assert.equal(doc2.proof.reserve.held_raw, '39995000');
  assert.equal(doc2.proof.coin.supply_raw, '20000000');
  assert.equal(doc2.proof.coverage.state, 'fully_backed');

  // A wallet holding none of the coin cannot burn any.
  const empty = await makeWallet(ctx, key, { type: 'treasury', network: 'devnet', label: 'empty', policy: POLICY });
  const under = await call(ctx, 'POST', `launch/${launch.launch_id}/redeem`, {
    bearer: key, body: { amount_raw: '1', from_wallet_id: empty.id },
  });
  assert.equal(under.status, 400, JSON.stringify(under.value));
  assert.equal((under.value as { code?: string }).code, 'LAUNCH_REDEEM_UNDERFUNDED');

  // An unbacked coin has no reserve to redeem against, and
  // its proof door says so with a null proof.
  const easy = await call(ctx, 'POST', 'launch', {
    bearer: key,
    body: { mode: 'easy', wallet_id: issuer.id, name: 'Plain Coin', symbol: 'PLNC', description: 'No reserve here.' },
  });
  assert.equal(easy.status, 201, JSON.stringify(easy.value));
  const easyLaunch = (easy.value as { launch: LaunchView }).launch;
  const noReserve = await call(ctx, 'POST', `launch/${easyLaunch.launch_id}/redeem`, {
    bearer: key, body: { amount_raw: '1' },
  });
  assert.equal(noReserve.status, 400, JSON.stringify(noReserve.value));
  assert.equal((noReserve.value as { code?: string }).code, 'LAUNCH_NOT_RESERVE_BACKED');
  const nullProof = await call(ctx, 'GET', `token/${easyLaunch.mint}/proof`, { bearer: null });
  assert.equal(nullProof.status, 200);
  assert.equal((nullProof.value as { proof: unknown }).proof, null);
  assert.equal((nullProof.value as { backing: { kind: string } }).backing.kind, 'none');

  // An unknown mint 404s at the proof door.
  const unknown = await call(ctx, 'GET', `token/${FIX_MINT}/proof`, { bearer: null });
  assert.equal(unknown.status, 404);
});

test('backed flavor (USDC): a classic-program reserve backs and releases through the same engine', async () => {
  const state = freshState();
  const { ctx } = makeCtx(state);
  const key = await mintAccount(ctx);
  const issuer = await fundedIssuer(ctx, key, state);
  const reserve = await makeWallet(ctx, key, { type: 'treasury', network: 'devnet', label: 'reserve', policy: POLICY });
  const holder = await makeWallet(ctx, key, { type: 'treasury', network: 'devnet', label: 'holder', policy: POLICY });
  state.balances.set(reserve.address, 10_000_000);
  state.balances.set(holder.address, 10_000_000);
  // The reserve wallet holds 3,000,000 raw devnet USDC.
  const reserveUsdcAta = associatedTokenAddress(reserve.address, USDC_DEVNET, TOKEN_PROGRAM_ID);
  state.mints.set(USDC_DEVNET, {
    decimals: 6, supply: 0n, mintAuthority: null, freezeAuthority: null,
    program: TOKEN_PROGRAM_ID,
    atas: new Map([[reserveUsdcAta, { owner: reserve.address, amount: 3_000_000n }]]),
  });

  const res = await call(ctx, 'POST', 'launch', {
    bearer: key,
    body: {
      wallet_id: issuer.id, to_wallet_id: holder.id,
      name: 'Dollar Backed Coin', symbol: 'DBKC', description: 'Backed by devnet USDC in the reserve wallet.',
      encapsulates: { kind: 'asset', name: 'Dollar Backed Coin' },
      decimals: 6, supply: '2',
      backing: { reserve_asset: 'USDC', reserve_wallet_id: reserve.id },
    },
  });
  assert.equal(res.status, 201, JSON.stringify(res.value));
  const launch = (res.value as { launch: LaunchView }).launch;
  assert.equal(launch.status, 'live');
  assert.equal(launch.flavor, 'backed');

  const proof = await call(ctx, 'GET', `token/${launch.mint}/proof`, { bearer: null });
  const doc = proof.value as { proof: { reserve: { held_raw: string; asset: string; mint: string }; coverage: { state: string } } };
  assert.equal(doc.proof.reserve.asset, 'USDC');
  assert.equal(doc.proof.reserve.mint, USDC_DEVNET);
  assert.equal(doc.proof.reserve.held_raw, '3000000');
  assert.equal(doc.proof.coverage.state, 'fully_backed');

  // Redeem 1 of the 2 coins: release = floor(3,000,000 ×
  // 1,000,000 / 2,000,000) = 1,500,000 USDC to the holder
  // (default destination — its USDC ATA is created in the
  // release transaction).
  const redeem = await call(ctx, 'POST', `launch/${launch.launch_id}/redeem`, {
    bearer: key, body: { amount_raw: '1000000', from_wallet_id: holder.id },
  });
  assert.equal(redeem.status, 201, JSON.stringify(redeem.value));
  const redeemed = (redeem.value as { redeemed: { release_raw: string; release_asset: string } }).redeemed;
  assert.equal(redeemed.release_raw, '1500000');
  assert.equal(redeemed.release_asset, 'USDC');
  const usdc = state.mints.get(USDC_DEVNET)!;
  assert.equal(usdc.atas.get(reserveUsdcAta)!.amount, 1_500_000n);
  const holderUsdcAta = associatedTokenAddress(holder.address, USDC_DEVNET, TOKEN_PROGRAM_ID);
  assert.equal(usdc.atas.get(holderUsdcAta)!.amount, 1_500_000n);
  assert.equal(state.mints.get(launch.mint)!.supply, 1_000_000n);

  const proof2 = await call(ctx, 'GET', `token/${launch.mint}/proof`, { bearer: null });
  const doc2 = proof2.value as { proof: { reserve: { held_raw: string }; coin: { supply_raw: string }; coverage: { state: string } } };
  assert.equal(doc2.proof.reserve.held_raw, '1500000');
  assert.equal(doc2.proof.coin.supply_raw, '1000000');
  assert.equal(doc2.proof.coverage.state, 'fully_backed');
});

test('redeem approval gate: a require_approval reserve files — nothing burns until the master decides', async () => {
  const state = freshState();
  const { ctx } = makeCtx(state);
  const master = await mintAccount(ctx);
  const issuer = await fundedIssuer(ctx, master, state);
  const reserve = await makeWallet(ctx, master, {
    type: 'treasury', network: 'devnet', label: 'reserve',
    policy: { spend_cap_raw: '100000000000', require_approval: true },
  });
  const holder = await makeWallet(ctx, master, { type: 'treasury', network: 'devnet', label: 'holder', policy: POLICY });
  state.balances.set(reserve.address, 50_000_000);
  state.balances.set(holder.address, 10_000_000);

  const res = await call(ctx, 'POST', 'launch', {
    bearer: master,
    body: {
      wallet_id: issuer.id, to_wallet_id: holder.id,
      name: 'Gated Backed Coin', symbol: 'GBKC', description: 'Its reserve requires approval to move.',
      encapsulates: { kind: 'asset', name: 'Gated Backed Coin' },
      decimals: 6, supply: '25',
      backing: { reserve_asset: 'SOL', reserve_wallet_id: reserve.id },
    },
  });
  assert.equal(res.status, 201, JSON.stringify(res.value));
  const launch = (res.value as { launch: LaunchView }).launch;
  assert.equal(state.sends.length, 1);

  // A scoped non-master key proposes the redeem: the reserve
  // wallet's gate files it — and NOTHING is burned or moved.
  const pairRes = await call(ctx, 'POST', 'api-keys', { bearer: master, body: { name: 'proposer', kind: 'secret', mode: 'live', scopes: ['sign', 'read'] } });
  assert.equal(pairRes.status, 201, JSON.stringify(pairRes.value));
  const pair = (pairRes.value as { api_key: string }).api_key;
  const filed = await call(ctx, 'POST', `launch/${launch.launch_id}/redeem`, {
    bearer: pair, body: { amount_raw: '5000000', from_wallet_id: holder.id },
  });
  assert.equal(filed.status, 202, JSON.stringify(filed.value));
  const requestId = (filed.value as { request_id: string }).request_id;
  assert.ok(requestId);
  assert.equal(state.sends.length, 1, 'no burn was submitted while the filing waits');
  assert.equal(state.mints.get(launch.mint)!.supply, 25_000_000n);
  assert.equal(state.balances.get(reserve.address), 50_000_000);

  // The master approves: the launch-redeem decision re-runs
  // the whole act — burn, read-back, release.
  const approve = await call(ctx, 'POST', `sign-requests/${requestId}/approve`, { bearer: master, body: {} });
  assert.equal(approve.status, 200, JSON.stringify(approve.value));
  assert.equal(state.mints.get(launch.mint)!.supply, 20_000_000n);
  assert.equal(state.balances.get(reserve.address), 39_995_000);
  const view = await call(ctx, 'GET', `launch/${launch.launch_id}`, { bearer: master });
  assert.equal((view.value as { launch: LaunchView }).launch.supply_raw, '20000000');
});

test('senda seam: an unverified launch is not a Senda coin', async () => {
  const state = freshState();
  state.verifySabotage = true; // the read-back disagrees — the launch never verifies
  const { ctx } = makeCtx(state);
  const key = await mintAccount(ctx);
  const issuer = await fundedIssuer(ctx, key, state);
  const res = await call(ctx, 'POST', 'launch', {
    bearer: key,
    body: { mode: 'easy', wallet_id: issuer.id, name: 'Ghost Coin', symbol: 'GHST', description: 'Submitted, never verified.' },
  });
  assert.equal(res.status, 201, JSON.stringify(res.value));
  const launch = (res.value as { launch: LaunchView }).launch;
  assert.equal(launch.status, 'submitted_unverified');
  assert.equal(launch.senda.registered, false);

  const list = await call(ctx, 'GET', 'senda/coins', { bearer: null });
  assert.equal(list.status, 200);
  const coins = (list.value as { coins: Array<{ mint: string }> }).coins;
  assert.ok(!coins.some((c) => c.mint === launch.mint), 'unverified mint is absent from the Senda list');
  const single = await call(ctx, 'GET', `senda/coins/${launch.mint}`, { bearer: null });
  assert.equal(single.status, 404);
  assert.equal((single.value as { code?: string }).code, 'SENDA_COIN_NOT_FOUND');
});

// ----------------------------------------------------------------
// Every door: MCP tools, the agent kit, the SDK.

const BEARER_PREFIX = ['Bear', 'er '].join('');

function shimFetch(ctx: HandlerContext): typeof fetch {
  return (async (input: unknown, init?: { method?: string; headers?: Record<string, string>; body?: string }) => {
    const url = new URL(String(input));
    const segments = url.pathname.split('/').filter(Boolean).slice(1); // drop the v1 head
    const auth = init?.headers?.authorization ?? init?.headers?.Authorization ?? '';
    const req: ApiRequest = {
      method: init?.method ?? 'GET',
      segments,
      body: init?.body ? JSON.parse(init.body) : null,
      bearer: auth.startsWith(BEARER_PREFIX) ? auth.slice(BEARER_PREFIX.length) : null,
      ip: '203.0.113.9',
      query: Object.fromEntries(url.searchParams.entries()),
      idempotencyKey: null,
    };
    const res = await handleApi(ctx, req);
    return new Response(JSON.stringify(res.value), { status: res.status, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
}

async function loadKit() {
  const kitSource = readFileSync(new URL('../../src/coffer-kit.txt', import.meta.url), 'utf8');
  const kitDir = mkdtempSync(join(tmpdir(), 'coffer-kit-'));
  const kitPath = join(kitDir, 'coffer.mjs');
  writeFileSync(kitPath, kitSource);
  return (await import(pathToFileURL(kitPath).href)) as {
    Coffer: new (apiKey: string, baseUrl: string) => {
      launchEasy(body: Record<string, unknown>): Promise<{ launch: LaunchView }>;
      launchRedeem(id: string, body: Record<string, unknown>): Promise<{ launch: LaunchView; redeemed: { release_raw: string } }>;
      launchProof(mint: string): Promise<{ proof: { coverage: { state: string } } | null }>;
      sendaCoins(): Promise<{ coins: Array<{ mint: string }> }>;
      sendaCoin(mint: string): Promise<{ mint: string; flavor: string }>;
    };
  };
}

test('mcp doors: easy, redeem, proof and senda run through tools/call (147 tools)', async () => {  const state = freshState();
  const { ctx } = makeCtx(state);
  const key = await mintAccount(ctx);
  const issuer = await fundedIssuer(ctx, key, state);
  const reserve = await makeWallet(ctx, key, { type: 'treasury', network: 'devnet', label: 'reserve', policy: POLICY });
  const holder = await makeWallet(ctx, key, { type: 'treasury', network: 'devnet', label: 'holder', policy: POLICY });
  state.balances.set(reserve.address, 50_000_000);
  state.balances.set(holder.address, 10_000_000);

  const rpc = async (method: string, params?: unknown) =>
    call(ctx, 'POST', 'mcp', { bearer: key, body: { jsonrpc: '2.0', id: 7, method, params } });
  const toolCall = async (name: string, args: Record<string, unknown>) => {
    const res = await rpc('tools/call', { name, arguments: args });
    const v = res.value as { result: { isError: boolean; content: { text: string }[] } };
    assert.equal(v.result.isError, false, `${name}: ${v.result.content[0].text}`);
    return JSON.parse(v.result.content[0].text) as Record<string, unknown>;
  };

  const list = await rpc('tools/list');
  const tools = (list.value as { result: { tools: { name: string }[] } }).result.tools;
  assert.equal(tools.length, 147, tools.map((t) => t.name).join(','));  for (const want of ['coffer_launch_easy', 'coffer_launch_redeem', 'coffer_launch_proof', 'coffer_senda_coins']) {
    assert.ok(tools.some((t) => t.name === want), `tool ${want} present`);
  }

  // Easy through MCP.
  const easy = await toolCall('coffer_launch_easy', { wallet_id: issuer.id, name: 'MCP Easy Coin', symbol: 'MECN', description: 'Minted through the MCP door.' });
  const easyLaunch = (easy as { launch: LaunchView }).launch;
  assert.equal(easyLaunch.status, 'live');
  assert.equal(easyLaunch.flavor, 'easy');
  assert.equal(easyLaunch.supply_raw, '1000000000000000');

  // A backed coin through REST, redeemed through MCP.
  const res = await call(ctx, 'POST', 'launch', {
    bearer: key,
    body: {
      wallet_id: issuer.id, to_wallet_id: holder.id,
      name: 'MCP Backed Coin', symbol: 'MBCN', description: 'Redeemed through the MCP door.',
      encapsulates: { kind: 'asset', name: 'MCP Backed Coin' },
      decimals: 6, supply: '25',
      backing: { reserve_asset: 'SOL', reserve_wallet_id: reserve.id },
    },
  });
  assert.equal(res.status, 201, JSON.stringify(res.value));
  const backed = (res.value as { launch: LaunchView }).launch;

  const redeemed = await toolCall('coffer_launch_redeem', { launch_id: backed.launch_id, amount_raw: '5000000', from_wallet_id: holder.id });
  assert.equal((redeemed as { redeemed: { release_raw: string } }).redeemed.release_raw, '10000000');
  assert.equal(state.mints.get(backed.mint)!.supply, 20_000_000n);

  // Proof + Senda through MCP.
  const proof = await toolCall('coffer_launch_proof', { mint: backed.mint });
  const proofDoc = proof as { proof: { reserve: { held_raw: string }; coverage: { state: string } } };
  assert.equal(proofDoc.proof.coverage.state, 'fully_backed');
  assert.equal(proofDoc.proof.reserve.held_raw, '39995000');
  const senda = await toolCall('coffer_senda_coins', { mint: backed.mint });
  assert.equal((senda as { schema: string }).schema, 'coffer-senda-coin/1');
  assert.equal((senda as { flavor: string }).flavor, 'backed');
  const sendaList = await toolCall('coffer_senda_coins', {});
  assert.ok((sendaList as { coins: Array<{ mint: string }> }).coins.some((c) => c.mint === easyLaunch.mint));
});

test('kit + sdk doors: a kit-only and an SDK-only agent each finish the flavors', async () => {
  const state = freshState();
  const { ctx } = makeCtx(state);
  const key = await mintAccount(ctx);
  const issuer = await fundedIssuer(ctx, key, state);
  const reserve = await makeWallet(ctx, key, { type: 'treasury', network: 'devnet', label: 'reserve', policy: POLICY });
  const holder = await makeWallet(ctx, key, { type: 'treasury', network: 'devnet', label: 'holder', policy: POLICY });
  state.balances.set(reserve.address, 50_000_000);
  state.balances.set(holder.address, 10_000_000);

  const { Coffer } = await loadKit();
  const kit = new Coffer(key, 'https://coffer.pocketnova.app');
  // The kit talks real HTTP; route it onto the in-process
  // handler by way of a fetch bridge at the global level the
  // kit uses.
  const realFetch = globalThis.fetch;
  globalThis.fetch = shimFetch(ctx) as typeof fetch;
  try {
    const easy = await kit.launchEasy({ wallet_id: issuer.id, name: 'Kit Easy Coin', symbol: 'KECN', description: 'Minted through the kit.' });
    assert.equal(easy.launch.status, 'live');
    assert.equal(easy.launch.flavor, 'easy');

    const sdk = new CofferClient(key, { fetchFn: shimFetch(ctx) as typeof fetch });
    const backed = await sdk.launchBacked({
      walletId: issuer.id, name: 'SDK Backed Coin', symbol: 'SBCN',
      description: 'Backed through the SDK.', supply: '25', decimals: 6,
      reserveAsset: 'SOL', reserveWalletId: reserve.id,
    }) as { launch: LaunchView };
    assert.equal(backed.launch.status, 'live');
    assert.equal(backed.launch.flavor, 'backed');

    // The SDK's supply went to the issuer (no to_wallet_id in
    // the helper) — redeem through the KIT against the SDK's
    // launch: the doors compose.
    const proof = await sdk.launchProof(backed.launch.mint) as { proof: { coverage: { state: string } } | null };
    assert.equal(proof.proof!.coverage.state, 'fully_backed');
    const redeemed = await kit.launchRedeem(backed.launch.launch_id, { amount_raw: '5000000' });
    assert.equal(redeemed.redeemed.release_raw, '10000000');
    assert.equal(redeemed.launch.supply_raw, '20000000');

    const sendaRec = await sdk.sendaCoin(backed.launch.mint) as { mint: string; flavor: string };
    assert.equal(sendaRec.flavor, 'backed');
    const kitList = await kit.sendaCoins();
    assert.ok(kitList.coins.some((c) => c.mint === easy.launch.mint));
    const kitProof = await kit.launchProof(backed.launch.mint);
    assert.equal(kitProof.proof!.coverage.state, 'fully_backed');
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('registry: the launch types live in the registry of record, derived into discovery + pricing', async () => {
  // The architect's registry ruling (2026-12-24): every
  // creatable type lives in ONE complete registry; the launch
  // types joined it in the same change that made them
  // creatable. The registry is LAUNCH_TYPES; the service layer
  // (discovery + the pricing door) derives from it — a flavor
  // the engine can stamp that is missing here fails this pin,
  // and so does a flavor named here the doors do not carry.
  assert.deepEqual(LAUNCH_TYPES.map((t) => t.flavor), ['backed', 'easy', 'standard']);
  for (const t of LAUNCH_TYPES) {
    assert.ok(t.creatable_via.includes('/v1/launch'), `${t.flavor} names its creation door`);
    assert.ok(t.doors.mcp.length > 0 && t.doors.kit.length > 0 && t.doors.sdk.length > 0, `${t.flavor} carries every door`);
  }
  const discovery = cofferDiscovery() as { launch: { types: unknown } };
  assert.deepEqual(discovery.launch.types, LAUNCH_TYPES, 'discovery derives its launch types from the registry, not a second list');

  const state = freshState();
  const { ctx } = makeCtx(state);
  const pricing = await call(ctx, 'GET', 'pricing', { bearer: null });
  assert.equal(pricing.status, 200, JSON.stringify(pricing.value).slice(0, 200));
  const lt = (pricing.value as { launch_types: Array<{ flavor: string }> }).launch_types;
  assert.deepEqual(lt.map((t) => t.flavor), ['backed', 'easy', 'standard'], 'the pricing door carries the launch registry');
});
