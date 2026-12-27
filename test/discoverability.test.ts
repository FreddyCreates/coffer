// Discoverability pass (2026-12-24) — a launched or adopted
// coin must be FINDABLE and READABLE on Coffer's own doors:
//  - the public token page renders for an ADOPTED-shaped record
//    (bare-kind subject, no description, no image) — the exact
//    shape that 500'd in production before this pass;
//  - the distribution door records buckets and the page +
//    registry read each bucket's LIVE kept-state balance;
//  - the transfers door appends the settled-transfer ledger
//    (deduped by chain signature) and the page charts it with
//    per-transfer signature links + honest totals;
//  - the price state reads "unpriced — no market yet" while no
//    pool exists (no invented price anywhere);
//  - the public search (GET /v1/search?q=, the door behind
//    /.well-known/search?q=) finds the coin by name, symbol,
//    and mint, keyless;
//  - the metadata document carries external_url (+ the
//    whitepaper slot when one is recorded).
// Harness (chain stub, ctx, call) mirrors test/launch.test.ts.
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
void BLOCKHASH; void SIG_LAUNCH; void SIG_MINT; void USDC_DEVNET;
void solanaMessageInstructions; void associatedTokenAddress; void TOKEN_2022_PROGRAM_ID; void TOKEN_PROGRAM_ID; void base58Decode;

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

// ----------------------------------------------------------------
// The discoverability battery proper.

const MINT = 'G9b64YaNb9h6sEsSwXx4uZnm9qaFrm1t6maADYcdyH4m';
const SIG_A = base58Encode(new Uint8Array(64).fill(0x61));
const SIG_B = base58Encode(new Uint8Array(64).fill(0x62));
const SIG_C = base58Encode(new Uint8Array(64).fill(0x63));

async function adoptedLaunch(ctx: HandlerContext, key: string): Promise<{ launchId: string; homeId: string; bucketId: string }> {
  const home = await makeWallet(ctx, key, { type: 'treasury', network: 'devnet', label: 'SolSend Treasury' });
  const bucket = await makeWallet(ctx, key, { type: 'treasury', network: 'devnet', label: 'SolSend Creator Allocation' });
  // The ADOPTED shape, exactly as production carried it: bare-kind
  // subject, empty description, no image — the record whose token
  // page 500'd before this pass.
  const now = Date.now();
  ctx.sql.exec(
    `INSERT INTO launches(id, accountId, walletId, supplyWalletId, mint, network, name, symbol, decimals, supplyRaw, authorityMode, extensions, reserve, subject, description, image, uri, pool, status, signature, createdAt, updatedAt)
     VALUES(?, (SELECT accountId FROM wallets WHERE id = ?), ?, ?, ?, 'mainnet', 'SolSend', 'SOLSEND', 6, '1000000000000', 'revoked', '{}', NULL, '{"kind":"service"}', '', NULL, ?, NULL, 'live', NULL, ?, ?)`,
    'lnc_test_solsend', home.id, home.id, home.id, MINT,
    `https://coffer.pocketnova.app/v1/token/${MINT}/metadata.json`, now, now,
  );
  return { launchId: 'lnc_test_solsend', homeId: home.id, bucketId: bucket.id };
}

function seedKeptState(ctx: HandlerContext, walletId: string, accountId: string, amount: string): void {
  const now = Date.now();
  ctx.sql.exec(
    `INSERT INTO wallet_chain_state(walletId, accountId, network, lamports, tokensJson, coverageMode, chainState, slot, syncedAt, lastAttemptAt, lastError, attemptsJson, updatedAt)
     VALUES(?, ?, 'mainnet', 329600, ?, 'full-scan', 'has_history', 485487085, ?, ?, NULL, '[]', ?)`,
    walletId, accountId,
    JSON.stringify([{ mint: MINT, account: 'ata', amount, decimals: 6, uiAmount: Number(amount) / 1e6 }]),
    now, now, now,
  );
}

test('discoverability: adopted-shaped record renders its token page (the 500 regression)', async () => {
  const { ctx } = makeCtx(freshState());
  const key = await mintAccount(ctx);
  await adoptedLaunch(ctx, key);
  const page = await call(ctx, 'GET', `token/${MINT}`, { bearer: null });
  assert.equal(page.status, 200, JSON.stringify(page.value).slice(0, 400));
  const html = new TextDecoder().decode((page as unknown as { rawBody: Uint8Array }).rawBody);
  assert.match(html, /SolSend/);
  assert.match(html, /SOLSEND/);
  assert.match(html, /no pool and no market yet/);
  assert.match(html, /1,000,000 SOLSEND/);
});

test('discoverability: distribution + transfers doors feed the page, the registry, the search, the metadata', async () => {
  const { ctx } = makeCtx(freshState());
  const key = await mintAccount(ctx);
  const { launchId, homeId, bucketId } = await adoptedLaunch(ctx, key);
  const acctRows = ctx.sql.exec(`SELECT accountId FROM wallets WHERE id = ?`, homeId).toArray();
  const accountId = String(acctRows[0].accountId);
  seedKeptState(ctx, homeId, accountId, '300000000000');
  seedKeptState(ctx, bucketId, accountId, '250000000000');

  // The record-repair door fills the identity the adoption missed.
  const repair = await call(ctx, 'POST', `launch/${launchId}/record`, {
    bearer: key,
    body: { description: 'A transfer-volume instrument on the house rail.', image: 'https://coffer.pocketnova.app/img/solsend-logo.png' },
  });
  assert.equal(repair.status, 200, JSON.stringify(repair.value).slice(0, 300));

  // A stranger's wallet in a bucket refuses.
  const badDist = await call(ctx, 'POST', `launch/${launchId}/distribution`, {
    bearer: key, body: { buckets: [{ label: 'Nope', wallet_id: 'wal_does_not_exist' }] },
  });
  assert.ok(badDist.status >= 400, JSON.stringify(badDist.value).slice(0, 200));

  const dist = await call(ctx, 'POST', `launch/${launchId}/distribution`, {
    bearer: key,
    body: {
      buckets: [
        { label: 'Treasury', wallet_id: homeId, share_pct: 30 },
        { label: 'Creator', wallet_id: bucketId, share_pct: 25 },
      ],
    },
  });
  assert.equal(dist.status, 201, JSON.stringify(dist.value).slice(0, 300));
  const distView = (dist.value as { distribution: { buckets: { label: string; balance_raw: string | null }[] } }).distribution;
  assert.equal(distView.buckets[0].balance_raw, '300000000000');
  assert.equal(distView.buckets[1].balance_raw, '250000000000');

  // Transfers: seconds-epoch accepted, duplicates counted no-ops.
  const rows = [
    { network: 'mainnet', kind: 'distribution', amount_raw: '250000000000', signature: SIG_A, at: 1798136404, from_label: 'Treasury', to_label: 'Creator' },
    { network: 'mainnet-beta', kind: 'settle', amount_raw: '5000000000', signature: SIG_B, at: 1798140433000, from_label: 'Agent', to_label: 'Treasury' },
    { network: 'devnet', kind: 'pay', amount_raw: '10000000000', signature: SIG_C, at: 1798105184, from_label: 'Treasury', to_label: 'Counterparty' },
  ];
  const rec = await call(ctx, 'POST', `launch/${launchId}/transfers`, { bearer: key, body: { transfers: rows } });
  assert.equal(rec.status, 201, JSON.stringify(rec.value).slice(0, 300));
  assert.equal((rec.value as { inserted: number }).inserted, 3);
  const vol = (rec.value as { settled_volume: { total_raw: string; count: number; by_network: { network: string; total_raw: string }[] } }).settled_volume;
  assert.equal(vol.total_raw, '265000000000');
  assert.equal(vol.count, 3);
  const again = await call(ctx, 'POST', `launch/${launchId}/transfers`, { bearer: key, body: { transfers: rows } });
  assert.equal((again.value as { inserted: number; skipped: number }).inserted, 0);
  assert.equal((again.value as { inserted: number; skipped: number }).skipped, 3);

  // The page: distribution with live balances, the chart, the links.
  const page = await call(ctx, 'GET', `token/${MINT}`, { bearer: null });
  assert.equal(page.status, 200);
  const html = new TextDecoder().decode((page as unknown as { rawBody: Uint8Array }).rawBody);
  assert.match(html, /Distribution/);
  assert.match(html, /300,000 SOLSEND/);
  assert.match(html, /Settled transfer volume/);
  assert.match(html, /265,000 SOLSEND/);
  assert.match(html, /settled across 3 transfers/);
  assert.match(html, new RegExp(`solscan\\.io/tx/${SIG_A}`));
  assert.match(html, /<svg/);
  assert.match(html, /A transfer-volume instrument on the house rail\./);

  // The registry carries the same facts.
  const reg = await call(ctx, 'GET', 'launch/registry', { bearer: null });
  assert.equal(reg.status, 200);
  const entry = (reg.value as { launches: { mint: string; settled_volume: { total_raw: string }; distribution: { buckets: unknown[] } | null }[] }).launches.find((l) => l.mint === MINT)!;
  assert.equal(entry.settled_volume.total_raw, '265000000000');
  assert.equal(entry.distribution?.buckets.length, 2);

  // Public search: by symbol (either case), by name, by mint — keyless.
  for (const q of ['SOLSEND', 'solsend', 'SolSend', MINT]) {
    const found = await call(ctx, 'GET', 'search', { bearer: null, query: { q } });
    assert.equal(found.status, 200, q);
    assert.equal((found.value as { total: number }).total, 1, q);
    const hit = (found.value as { results: { token_page: string; settled_volume: { total_raw: string } }[] }).results[0];
    assert.match(hit.token_page, new RegExp(`/v1/token/${MINT}`));
    assert.equal(hit.settled_volume.total_raw, '265000000000');
  }
  const miss = await call(ctx, 'GET', 'search', { bearer: null, query: { q: 'no-such-coin' } });
  assert.equal((miss.value as { total: number }).total, 0);

  // The metadata document: full identity for wallets/explorers.
  const meta = await call(ctx, 'GET', `token/${MINT}/metadata.json`, { bearer: null });
  assert.equal(meta.status, 200);
  const doc = meta.value as { external_url?: string; image?: string; description?: string; extensions?: { coffer_launch?: { settled_volume?: { total_raw: string } } } };
  assert.match(String(doc.external_url), new RegExp(`/v1/token/${MINT}$`));
  assert.equal(doc.image, 'https://coffer.pocketnova.app/img/solsend-logo.png');
  assert.match(String(doc.description), /transfer-volume instrument/);
  assert.equal(doc.extensions?.coffer_launch?.settled_volume?.total_raw, '265000000000');

  // The Senda record keeps answering, now with the volume aboard.
  const senda = await call(ctx, 'GET', `senda/coins/${MINT}`, { bearer: null });
  assert.equal(senda.status, 200);
  assert.equal((senda.value as { settled_volume: { total_raw: string } }).settled_volume.total_raw, '265000000000');
});
