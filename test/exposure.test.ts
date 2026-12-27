// Exposure battery — the private-transfer program through EVERY
// door (2026-12-24, the architect's order: "offer as API and MCP
// and SDK for agents and prices and stuff" / "nothing is
// placebo"). A capability counts as exposed only when a COLD
// agent — public signup, no operator, no prior state — can find
// it in discovery, price it, and run it end-to-end through each
// grammar: REST, MCP tools/call, the shipped JS kit (loaded from
// the served source), and the TypeScript SDK (@coffer/sdk,
// imported from sdk/src). The fee-sponsor legs replicate the
// fee-sponsorship suite's stub: a 0-SOL wallet holding USDC must
// send with the sponsor as fee payer, whichever door provisioned
// the sponsor. Slate-type legs (burner-v2, money-burner,
// envelope) live in the second half of this file and run against
// the slate lane's landed doors.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  handleApi,
  initSchema,
  resetRpcPool,
  clearBalanceCache,
  cofferDiscovery,
  PRICING,
  type ApiRequest,
  type HandlerContext,
} from '../src/handler.js';
import { CofferClient, CofferError } from '../sdk/src/index.js';

const OPERATOR = 'test-operator-token';
const BLOCKHASH = '11111111111111111111111111111111';
const SEND_RESULT = '4xJvKpQzRtYuHsDfGhJkLmNpQrStUvWxYzAbCdEfGhJkLmNpQrStUvWxYzAbCdEfGhJkLmNpQrStUvWx';
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const DEST = '6Wjb53hymTb13o9egqoHajV2vtRaYDnaojtKUtzEMAK9';

interface StubState { balances: Map<string, number>; destAtaExists: boolean }

function makeStub(state: StubState) {
  return (async (input: unknown, init?: { body?: unknown }) => {
    const bodyText = typeof init?.body === 'string' ? init.body : '';
    let parsed: unknown = null;
    try { parsed = JSON.parse(bodyText); } catch { /* not json */ }
    const resultFor = (method: string, params: unknown[]): unknown => {
      switch (method) {
        case 'getBalance': return { context: { slot: 1 }, value: state.balances.get(String(params[0])) ?? 0 };
        case 'getTokenAccountsByOwner': return { context: { slot: 1 }, value: [] };
        case 'getLatestBlockhash': return { context: { slot: 1 }, value: { blockhash: BLOCKHASH, lastValidBlockHeight: 9999 } };
        case 'sendTransaction': return SEND_RESULT;
        case 'getAccountInfo': {
          if (String(params[0]) === USDC) {
            return { context: { slot: 1 }, value: { owner: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', data: { parsed: { info: { decimals: 6 } } } } };
          }
          return { context: { slot: 1 }, value: state.destAtaExists ? { lamports: 2039280, owner: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA' } : null };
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
    masterSecret: 'exposure-test-master',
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
    bearer: ('bearer' in opts ? opts.bearer : OPERATOR) as string | null,
    ip: '203.0.113.9', query: opts.query ?? {}, idempotencyKey: null,
  };
  return handleApi(ctx, req);
}

async function mintAccount(ctx: HandlerContext): Promise<string> {
  const res = await call(ctx, 'POST', 'keys', { body: { account: 'Exposure Test' } });
  assert.equal(res.status, 201, JSON.stringify(res.value));
  return (res.value as { api_key: string }).api_key;
}

const BEARER_PREFIX = ['Bear', 'er '].join('');

/** Extract the bearer token from a headers record (either casing). */
function bearerOf(headers?: Record<string, string>): string | null {
  const auth = headers?.authorization ?? headers?.Authorization ?? '';
  return auth.startsWith(BEARER_PREFIX) ? auth.slice(BEARER_PREFIX.length) : null;
}

/** The fetch shim: routes a client's real HTTP calls (kit + SDK)
 *  onto the in-process handler — the client code runs unmodified,
 *  exactly as the pay battery loads the kit. */
function shimFetch(ctx: HandlerContext): typeof fetch {
  return (async (input: unknown, init?: { method?: string; headers?: Record<string, string>; body?: string }) => {
    const url = new URL(String(input));
    const segments = url.pathname.split('/').filter(Boolean).slice(1); // drop the v1 head
    const req: ApiRequest = {
      method: init?.method ?? 'GET',
      segments,
      body: init?.body ? JSON.parse(init.body) : null,
      bearer: bearerOf(init?.headers),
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
      feeSponsor(network?: string): Promise<Record<string, unknown>>;
      provisionFeeSponsor(opts?: Record<string, unknown>): Promise<Record<string, unknown>>;
      createWallet(spec: Record<string, unknown>): Promise<Record<string, unknown>>;
      burnerV2Spend(id: string, body: Record<string, unknown>): Promise<Record<string, unknown>>;
      moneyBurnerFire(id: string): Promise<Record<string, unknown>>;
      sealEnvelope(vaultId: string, body: Record<string, unknown>): Promise<Record<string, unknown>>;
      listEnvelopes(id: string): Promise<Record<string, unknown>>;
      getEnvelope(id: string, envelopeId: string): Promise<Record<string, unknown>>;
      openEnvelope(recipientId: string, envelopeId: string): Promise<Record<string, unknown>>;
      refuseEnvelope(recipientId: string, envelopeId: string): Promise<Record<string, unknown>>;
      recallEnvelope(vaultId: string, envelopeId: string): Promise<Record<string, unknown>>;
    };
  };
}

// ----------------------------------------------------------------
// Discovery + pricing: a cold agent can FIND the program and
// price it before it has a key.
// ----------------------------------------------------------------

test('exposure: discovery names the whole private-transfer program, pricing stays locked', async () => {
  const d = cofferDiscovery() as Record<string, any>;
  const pt = d.private_transfers as Record<string, any>;
  assert.ok(pt, 'discovery carries the private_transfers block');
  for (const k of ['fee_sponsors', 'treasuries', 'burner_v2', 'money_burner', 'envelope']) {
    assert.ok(pt[k], `private_transfers.${k} present`);
    assert.match(String(pt[k].mcp ?? ''), /coffer_/, `${k} names its MCP tools`);
    assert.match(String(pt[k].sdk ?? ''), /coffer\./, `${k} names its SDK methods`);
  }
  assert.match(String(pt.fee_sponsors.doors), /\/v1\/account\/fee-sponsor/, 'sponsors name their REST door');
  assert.match(String(pt.treasuries.doors), /\/v1\/wallets/, 'treasuries name their REST doors');
  assert.match(String(pt.burner_v2.door), /\/spend/, 'burner-v2 names its one-shot spend door');
  assert.match(String(pt.burner_v2.kit), /burnerV2Spend/, 'burner-v2 names the shipped kit method');
  assert.match(String(pt.money_burner.door), /\/fire/, 'money-burner names its fire door');
  assert.match(String(pt.money_burner.kit), /moneyBurnerFire/, 'money-burner names the shipped kit method');
  assert.match(String(pt.envelope.doors), /\/envelopes/, 'envelope names its REST doors');
  assert.match(String(pt.envelope.mcp), /coffer_envelope_get/, 'envelope names the full MCP set incl. get');
  assert.match(String(pt.envelope.privacy), /Only the named recipient wallet/, 'the envelope privacy statement rides discovery');
  assert.match(String(pt.pricing), /liveCharging false/, 'discovery carries the locked pricing line');
  assert.match(String(d.agent_kit.sdk.package), /@coffer\/sdk/, 'agent_kit names the SDK package');
  assert.equal(PRICING.liveCharging, false, 'liveCharging invariant untouched');
  assert.equal(PRICING.freeRequestsPerMonth, 10000, 'free tier invariant untouched');
  const { ctx } = makeCtx({ balances: new Map(), destAtaExists: true });
  const res = await call(ctx, 'GET', 'pricing', { bearer: null });
  assert.equal(res.status, 200, JSON.stringify(res.value));
  const p = (res.value as { pricing: typeof PRICING }).pricing;
  assert.equal(p.liveCharging, false);
});

// ----------------------------------------------------------------
// Fee sponsor — REST cold run.
// ----------------------------------------------------------------

test('exposure REST: fee sponsor state → provision (idempotent) → state, cold from an operator-minted key', async () => {
  const { ctx } = makeCtx({ balances: new Map(), destAtaExists: true });
  const key = await mintAccount(ctx);

  const before = await call(ctx, 'GET', 'account/fee-sponsor', { bearer: key });
  assert.equal(before.status, 200, JSON.stringify(before.value));
  assert.equal((before.value as { state: string }).state, 'not_provisioned');

  const made = await call(ctx, 'POST', 'account/fee-sponsor', {
    bearer: key,
    body: { per_tx_cap_lamports: '10000000', daily_cap_lamports: '100000000' },
  });
  assert.equal(made.status, 201, JSON.stringify(made.value));
  const mv = made.value as { id: string; address: string; fee_sponsor_state: string; fee_sponsor: { per_tx_cap_lamports: string } };
  assert.equal(mv.fee_sponsor_state, 'provisioned');
  assert.equal(mv.fee_sponsor.per_tx_cap_lamports, '10000000');

  const after = await call(ctx, 'GET', 'account/fee-sponsor', { bearer: key });
  const av = after.value as { state: string; fee_sponsor: { wallet_id: string; address: string } };
  assert.equal(av.state, 'provisioned');
  assert.equal(av.fee_sponsor.wallet_id, mv.id);
  assert.equal(av.fee_sponsor.address, mv.address);

  const again = await call(ctx, 'POST', 'account/fee-sponsor', { bearer: key, body: {} });
  assert.equal(again.status, 200, JSON.stringify(again.value));
  const gv = again.value as { id: string; fee_sponsor_state: string };
  assert.equal(gv.fee_sponsor_state, 'already_provisioned');
  assert.equal(gv.id, mv.id, 'provisioning never duplicates the sponsor');
});

// ----------------------------------------------------------------
// Fee sponsor — MCP cold run, ending in a sponsored build: the
// sponsor an MCP-only agent provisioned actually pays the fee.
// ----------------------------------------------------------------

test('exposure MCP: provision a sponsor by tools/call, then a 0-SOL wallet sends sponsored', async () => {
  const state: StubState = { balances: new Map(), destAtaExists: true };
  const { ctx } = makeCtx(state);
  const key = await mintAccount(ctx);
  const rpc = async (method: string, params?: unknown) =>
    call(ctx, 'POST', 'mcp', { bearer: key, body: { jsonrpc: '2.0', id: 7, method, params } });
  const tool = async (name: string, args: Record<string, unknown> = {}) => {
    const res = await rpc('tools/call', { name, arguments: args });
    assert.equal(res.status, 200, JSON.stringify(res.value));
    const v = res.value as { result: { content: Array<{ text: string }> } };
    return JSON.parse(v.result.content[0].text) as Record<string, unknown>;
  };

  const list = await rpc('tools/list');
  const tools = ((list.value as { result: { tools: Array<{ name: string }> } }).result.tools).map((t) => t.name);
  assert.equal(tools.length, 147, tools.join(','));  assert.ok(tools.includes('coffer_fee_sponsor') && tools.includes('coffer_provision_fee_sponsor'));

  const st0 = await tool('coffer_fee_sponsor', {});
  assert.equal(st0.state, 'not_provisioned', JSON.stringify(st0));

  const made = await tool('coffer_provision_fee_sponsor', { per_tx_cap_lamports: '10000000', daily_cap_lamports: '100000000' }) as unknown as { id: string; address: string; fee_sponsor_state: string };
  assert.equal(made.fee_sponsor_state, 'provisioned', JSON.stringify(made));

  const st1 = await tool('coffer_fee_sponsor', {});
  assert.equal(st1.state, 'provisioned');
  assert.equal((st1.fee_sponsor as { wallet_id: string }).wallet_id, made.id);

  // The end-to-end leg: a trading wallet with tokens and 0 SOL
  // builds a transfer — the MCP-provisioned sponsor is its fee
  // payer, exactly as if REST had provisioned it (one engine).
  const wRes = await call(ctx, 'POST', 'wallets', {
    bearer: key,
    body: { type: 'trading', policy: { spend_cap_raw: '25000000' } },
  });
  assert.equal(wRes.status, 201, JSON.stringify(wRes.value));
  const w = wRes.value as { id: string; address: string };
  state.balances.set(w.address, 0);
  state.balances.set(made.address, 1_000_000_000);
  const quote = await call(ctx, 'POST', `wallets/${w.id}/transfer/quote`, {
    bearer: key, body: { to: DEST, amount: '1000000', token: USDC },
  });
  assert.equal(quote.status, 200, JSON.stringify(quote.value));
  const q = quote.value as { fee_sponsored: boolean; fee_payer: string };
  assert.equal(q.fee_sponsored, true);
  assert.equal(q.fee_payer, made.address);
});

// ----------------------------------------------------------------
// Fee sponsor — kit cold run (the shipped kit source, unmodified).
// ----------------------------------------------------------------

test('exposure kit: feeSponsor + provisionFeeSponsor round-trip through the shipped kit', async () => {
  const { ctx } = makeCtx({ balances: new Map(), destAtaExists: true });
  const key = await mintAccount(ctx);
  const { Coffer } = await loadKit();
  const realFetch = globalThis.fetch;
  globalThis.fetch = shimFetch(ctx);
  try {
    const coffer = new Coffer(key, 'http://coffer.test');
    const before = await coffer.feeSponsor();
    assert.equal(before.state, 'not_provisioned', JSON.stringify(before));
    const made = await coffer.provisionFeeSponsor({ perTxCapLamports: '10000000', dailyCapLamports: '100000000' }) as unknown as { id: string; fee_sponsor_state: string };
    assert.equal(made.fee_sponsor_state, 'provisioned', JSON.stringify(made));
    const after = await coffer.feeSponsor();
    assert.equal(after.state, 'provisioned');
    assert.equal((after.fee_sponsor as { wallet_id: string }).wallet_id, made.id);
  } finally {
    globalThis.fetch = realFetch;
  }
});

// ----------------------------------------------------------------
// SDK cold run: public signup through the SDK itself, sponsor +
// treasury, and the typed error shape on a guided refusal.
// ----------------------------------------------------------------

test('exposure SDK: signup → provision sponsor → create treasury, cold, typed errors', async () => {
  const { ctx } = makeCtx({ balances: new Map(), destAtaExists: true });
  const fetchFn = shimFetch(ctx);

  const signup = await CofferClient.signup('SDK Cold Agent', { baseUrl: 'http://coffer.test', fetchFn });
  assert.ok(signup.api_key.startsWith('sk_'), JSON.stringify(signup));
  const coffer = new CofferClient(signup.api_key, { baseUrl: 'http://coffer.test', fetchFn });

  const pricing = await coffer.pricing();
  assert.equal(pricing.pricing.liveCharging, false);

  const st0 = await coffer.feeSponsor();
  assert.equal(st0.state, 'not_provisioned');
  const sponsor = await coffer.provisionFeeSponsor({ network: 'mainnet-beta', perTxCapLamports: '10000000', dailyCapLamports: '100000000' });
  assert.equal(sponsor.fee_sponsor_state, 'provisioned');
  assert.ok(sponsor.address, 'sponsor carries its fundable address');
  const st1 = await coffer.feeSponsor();
  assert.equal(st1.state, 'provisioned');
  assert.equal(st1.fee_sponsor?.wallet_id, sponsor.id);

  const treasury = await coffer.createTreasury({
    label: 'Agent Services Treasury',
    purpose: 'SDK cold-run treasury',
    policy: { spend_cap_raw: '500000000', require_approval: true },
  });
  assert.equal(treasury.type, 'treasury');
  const read = await coffer.getWallet(treasury.id);
  assert.equal(read.id, treasury.id);

  // A guided refusal arrives as a typed CofferError carrying the
  // server's code + hint — the SDK never swallows the guidance.
  // (On a fresh account: where a sponsor already exists the door
  // answers already_provisioned before it ever parses caps.)
  const fresh = await CofferClient.signup('SDK Bad Cap Agent', { baseUrl: 'http://coffer.test', fetchFn });
  const freshClient = new CofferClient(fresh.api_key, { baseUrl: 'http://coffer.test', fetchFn });
  await assert.rejects(
    () => freshClient.provisionFeeSponsor({ perTxCapLamports: 'not-a-number' }),
    (e: unknown) => {
      assert.ok(e instanceof CofferError, String(e));
      assert.equal((e as CofferError).code, 'BAD_SPONSOR_CAP');
      assert.match((e as CofferError).hint ?? '', /lamports/);
      return true;
    },
  );
});

// ================================================================
// PHASE B — the slate types (burner-v2, money-burner, envelope)
// through the MCP, kit and SDK doors. The slate battery proves
// the machines over REST against a stateful stubbed chain; these
// legs prove the same machines answer a cold agent arriving
// through each of the other grammars, on the same stateful stub
// pattern (per-address lamport map + ordered send effects).
// ================================================================

const DEP_SIG_B = 'depSigB11111111111111111111111111111111111111111111111111111111111111';
const RETURN_B = '6Wjb53hymTb13o9egqoHajV2vtRaYDnaojtKUtzEMAK9';
const DEST_B = 'GmSzsrJTCLtXBNMCPYUmv8EMtPzgXCyeNtmecPNy8A1s';

interface ChainB {
  balances: Map<string, number>;
  sendEffects: Array<() => void>;
  sendCount: number;
  inbound: { amount: number } | null;
  lastWatched: string;
}

function freshChainB(): ChainB {
  return { balances: new Map(), sendEffects: [], sendCount: 0, inbound: null, lastWatched: '' };
}

function makeStubB(chain: ChainB) {
  return (async (input: unknown, init?: { body?: unknown }) => {
    void input;
    const bodyText = typeof init?.body === 'string' ? init.body : '';
    let parsed: unknown = null;
    try { parsed = JSON.parse(bodyText); } catch { /* not json */ }
    const resultFor = (method: string, params: unknown[]): unknown => {
      switch (method) {
        case 'getBalance': return { context: { slot: 1 }, value: chain.balances.get(String(params[0])) ?? 0 };
        case 'getTokenAccountsByOwner': return { context: { slot: 1 }, value: [] };
        case 'getLatestBlockhash': return { context: { slot: 1 }, value: { blockhash: BLOCKHASH, lastValidBlockHeight: 9999 } };
        case 'getAccountInfo': return { context: { slot: 1 }, value: null };
        case 'getSignaturesForAddress': {
          chain.lastWatched = String(params[0]);
          return chain.inbound ? [{ signature: DEP_SIG_B, err: null, blockTime: 1_700_000_200 }] : [];
        }
        case 'getTransaction': {
          if (chain.inbound && String(params[0]) === DEP_SIG_B) {
            const amount = chain.inbound.amount;
            return {
              meta: { preBalances: [10_000_000_000, 0], postBalances: [10_000_000_000 - amount, amount], preTokenBalances: [], postTokenBalances: [] },
              transaction: { message: { accountKeys: [{ pubkey: 'SenderAddr1111111111111111111111111111111111' }, { pubkey: chain.lastWatched }] } },
            };
          }
          return null;
        }
        case 'getMultipleAccounts': return { context: { slot: 1 }, value: [] };
        case 'getMinimumBalanceForRentExemption': return 2039280;
        case 'sendTransaction': {
          chain.sendCount += 1;
          const effect = chain.sendEffects.shift();
          if (effect) effect();
          return `sendSigB${chain.sendCount}111111111111111111111111111111111111111111111111`;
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

function makeCtxB(chain: ChainB): { ctx: HandlerContext; db: DatabaseSync } {
  const made = makeCtx({ balances: new Map(), destAtaExists: true });
  made.ctx.fetchFn = makeStubB(chain);
  return made;
}

async function createWalletB(ctx: HandlerContext, key: string, body: Record<string, unknown>) {
  const res = await call(ctx, 'POST', 'wallets', { bearer: key, body });
  assert.equal(res.status, 201, JSON.stringify(res.value));
  return res.value as Record<string, unknown> & { id: string; address: string };
}

async function fundedPrivateB(ctx: HandlerContext, chain: ChainB, key: string, amountRaw: string) {
  const w = await createWalletB(ctx, key, { type: 'private', network: 'devnet', policy: { spend_cap_raw: '100000000000' } });
  const issued = await call(ctx, 'POST', `wallets/${w.id}/deposit-address`, { bearer: key, body: {} });
  assert.equal(issued.status, 201, JSON.stringify(issued.value));
  chain.inbound = { amount: Number(amountRaw) };
  const sync = await call(ctx, 'POST', `wallets/${w.id}/deposits/sync`, { bearer: key, body: {} });
  assert.equal(sync.status, 200, JSON.stringify(sync.value));
  chain.inbound = null;
  return w;
}


function seedChainStateB(db: DatabaseSync, walletId: string, lamports: number): void {
  const acct = db.prepare(`SELECT accountId FROM wallets WHERE id = ?`).all(walletId)[0] as unknown as { accountId: string };
  db.prepare(`INSERT INTO wallet_chain_state(walletId, accountId, network, lamports, tokensJson, coverageMode, chainState, slot, syncedAt, updatedAt)
    VALUES(?, ?, 'devnet', ?, '[]', 'full', 'has_history', 1, ?, ?)`)
    .run(walletId, acct.accountId, lamports, Date.now(), Date.now());
}

function privateBalanceB(db: DatabaseSync, walletId: string): string {
  const rows = db.prepare(`SELECT amountRaw FROM private_balances WHERE walletId = ? AND asset = 'SOL'`).all(walletId) as unknown as Array<{ amountRaw: string }>;
  return rows.length ? String(rows[0].amountRaw) : '0';
}

function auditHasB(db: DatabaseSync, walletId: string, event: string): boolean {
  const rows = db.prepare(`SELECT event FROM audit WHERE walletId = ? AND event = ?`).all(walletId, event) as unknown as Array<{ event: string }>;
  return rows.length > 0;
}

// ----------------------------------------------------------------
// The slate machines through MCP tools/call — including
// coffer_envelope_get, the one tool the slate's own parity pass
// did not add (its REST + kit doors existed; the MCP door is
// this build's).
// ----------------------------------------------------------------

test('exposure MCP: burner-v2 spend, money-burner fire and the envelope cycle run cold through tools/call', async () => {
  const chain = freshChainB();
  const { ctx, db } = makeCtxB(chain);
  const key = await mintAccount(ctx);
  const rpc = async (method: string, params?: unknown) =>
    call(ctx, 'POST', 'mcp', { bearer: key, body: { jsonrpc: '2.0', id: 11, method, params } });
  const tool = async (name: string, args: Record<string, unknown> = {}) => {
    const res = await rpc('tools/call', { name, arguments: args });
    assert.equal(res.status, 200, JSON.stringify(res.value));
    const v = res.value as { result: { content: Array<{ text: string }> } };
    return JSON.parse(v.result.content[0].text) as Record<string, any>;
  };
  const list = await rpc('tools/list');
  const names = ((list.value as { result: { tools: Array<{ name: string }> } }).result.tools).map((t) => t.name);
  for (const n of ['coffer_burner_v2_spend', 'coffer_money_burner_fire', 'coffer_envelope_seal', 'coffer_envelope_list', 'coffer_envelope_get', 'coffer_envelope_open', 'coffer_envelope_refuse', 'coffer_envelope_recall']) {
    assert.ok(names.includes(n), `tools/list carries ${n}`);
  }

  // Burner-v2: born via tools/call, spent via tools/call, burned
  // in the same act.
  const bw = await tool('coffer_create_wallet', { type: 'burner-v2', network: 'devnet', ttl_seconds: 3600, return_address: RETURN_B, policy: { spend_cap_raw: '10000000000' } });
  chain.balances.set(String(bw.address), 1_000_000_000);
  chain.sendEffects.push(() => chain.balances.set(String(bw.address), 600_000_000));
  chain.sendEffects.push(() => chain.balances.set(String(bw.address), 5_000));
  const spent = await tool('coffer_burner_v2_spend', { wallet_id: bw.id, to: DEST_B, amount: '400000000' });
  assert.equal(spent.burned, true, JSON.stringify(spent));
  assert.ok(auditHasB(db, String(bw.id), 'burner_v2.burned'), 'the burn is chained');

  // Money-burner: born via tools/call, fired via tools/call; a
  // second fire refuses by name through the same door.
  const mb = await tool('coffer_create_wallet', { type: 'money-burner', network: 'devnet', pay_to: DEST_B, return_address: RETURN_B, policy: { spend_cap_raw: '10000000000' } });
  seedChainStateB(db, String(mb.id), 500_000_000);
  chain.balances.set(String(mb.address), 500_000_000);
  chain.sendEffects.push(() => chain.balances.set(String(mb.address), 300_000_000));
  chain.sendEffects.push(() => chain.balances.set(String(mb.address), 5_000));
  const fired = await tool('coffer_money_burner_fire', { wallet_id: mb.id });
  assert.ok(JSON.stringify(fired).includes('fired'), JSON.stringify(fired));
  assert.ok(auditHasB(db, String(mb.id), 'money_burner.fired'), 'the fire is chained');
  // A second fire can never execute: the burn destroyed the
  // wallet in the same act, so the door answers gone (a wallet
  // standing burn_pending would refuse MONEY_BURNER_FIRED by
  // name instead) — and no second send leaves the chain stub.
  const sendsBeforeRefire = chain.sendCount;
  const refire = await tool('coffer_money_burner_fire', { wallet_id: mb.id });
  assert.equal(refire.error, 'gone', JSON.stringify(refire));
  assert.equal(chain.sendCount, sendsBeforeRefire, 'no second payment ever leaves');

  // Envelope: seal → get → open through tools/call, value leg
  // private → private with real cryptography.
  const vault = await createWalletB(ctx, key, { type: 'envelope', network: 'devnet', policy: { spend_cap_raw: '100000000000' } });
  const source = await fundedPrivateB(ctx, chain, key, '500000000');
  const recipient = await createWalletB(ctx, key, { type: 'private', network: 'devnet', policy: { spend_cap_raw: '100000000000' } });
  const sealed = await tool('coffer_envelope_seal', {
    wallet_id: vault.id,
    to_wallet_id: recipient.id,
    note: 'mcp-sealed',
    value: { from_wallet_id: source.id, amount_raw: '125000000' },
  });
  const eid = String((sealed.envelope as { id: string }).id);
  const got = await tool('coffer_envelope_get', { wallet_id: recipient.id, envelope_id: eid });
  assert.equal((got.envelope as { state: string }).state, 'sealed', JSON.stringify(got));
  assert.ok(!JSON.stringify(got).includes('mcp-sealed'), 'the record never carries the contents');
  const opened = await tool('coffer_envelope_open', { wallet_id: recipient.id, envelope_id: eid });
  assert.equal((opened.envelope as { state: string }).state, 'opened', JSON.stringify(opened));
  assert.equal(privateBalanceB(db, recipient.id), '125000000', 'the value leg credited at open');
});

// ----------------------------------------------------------------
// The slate machines through the shipped kit, unmodified.
// ----------------------------------------------------------------

test('exposure kit: burnerV2Spend, moneyBurnerFire and the envelope cycle through the shipped kit', async () => {
  const chain = freshChainB();
  const { ctx, db } = makeCtxB(chain);
  const key = await mintAccount(ctx);
  const { Coffer } = await loadKit();
  const realFetch = globalThis.fetch;
  globalThis.fetch = shimFetch(ctx);
  try {
    const coffer = new Coffer(key, 'http://coffer.test');

    const bw = await coffer.createWallet({ type: 'burner-v2', network: 'devnet', ttl_seconds: 3600, return_address: RETURN_B, policy: { spend_cap_raw: '10000000000' } }) as unknown as { id: string; address: string };
    chain.balances.set(bw.address, 1_000_000_000);
    chain.sendEffects.push(() => chain.balances.set(bw.address, 600_000_000));
    chain.sendEffects.push(() => chain.balances.set(bw.address, 5_000));
    const spent = await coffer.burnerV2Spend(bw.id, { to: DEST_B, amount: '400000000' }) as unknown as { burned: boolean };
    assert.equal(spent.burned, true, JSON.stringify(spent));

    const mb = await coffer.createWallet({ type: 'money-burner', network: 'devnet', pay_to: DEST_B, return_address: RETURN_B, policy: { spend_cap_raw: '10000000000' } }) as unknown as { id: string; address: string };
    seedChainStateB(db, mb.id, 500_000_000);
    chain.balances.set(mb.address, 500_000_000);
    chain.sendEffects.push(() => chain.balances.set(mb.address, 300_000_000));
    chain.sendEffects.push(() => chain.balances.set(mb.address, 5_000));
    const fired = await coffer.moneyBurnerFire(mb.id);
    assert.ok(auditHasB(db, mb.id, 'money_burner.fired'), JSON.stringify(fired));

    const vault = await coffer.createWallet({ type: 'envelope', network: 'devnet', policy: { spend_cap_raw: '100000000000' } }) as unknown as { id: string };
    const source = await fundedPrivateB(ctx, chain, key, '500000000');
    const recipient = await coffer.createWallet({ type: 'private', network: 'devnet', policy: { spend_cap_raw: '100000000000' } }) as unknown as { id: string };
    const sealed = await coffer.sealEnvelope(vault.id, { to_wallet_id: recipient.id, note: 'kit-sealed', value: { from_wallet_id: source.id, amount_raw: '125000000' } }) as unknown as { envelope: { id: string; state: string } };
    assert.equal(sealed.envelope.state, 'sealed', JSON.stringify(sealed));
    const listed = await coffer.listEnvelopes(recipient.id) as unknown as { envelopes: Array<{ id: string }> };
    assert.ok(listed.envelopes.some((e) => e.id === sealed.envelope.id), 'the recipient lists the envelope');
    const got = await coffer.getEnvelope(recipient.id, sealed.envelope.id) as unknown as { envelope: { state: string } };
    assert.equal(got.envelope.state, 'sealed');
    const opened = await coffer.openEnvelope(recipient.id, sealed.envelope.id) as unknown as { envelope: { state: string } };
    assert.equal(opened.envelope.state, 'opened', JSON.stringify(opened));
    assert.equal(privateBalanceB(db, recipient.id), '125000000');
  } finally {
    globalThis.fetch = realFetch;
  }
});

// ----------------------------------------------------------------
// The slate machines through the TypeScript SDK.
// ----------------------------------------------------------------

test('exposure SDK: createBurnerV2 → spend, createMoneyBurner → fire, envelope seal → open', async () => {
  const chain = freshChainB();
  const { ctx, db } = makeCtxB(chain);
  const fetchFn = shimFetch(ctx);
  const signup = await CofferClient.signup('SDK Slate Agent', { baseUrl: 'http://coffer.test', fetchFn });
  const coffer = new CofferClient(signup.api_key, { baseUrl: 'http://coffer.test', fetchFn });
  const key = signup.api_key;

  const bw = await coffer.createBurnerV2({ network: 'devnet', ttlSeconds: 3600, returnAddress: RETURN_B, policy: { spend_cap_raw: '10000000000' } });
  chain.balances.set(String(bw.address), 1_000_000_000);
  chain.sendEffects.push(() => chain.balances.set(String(bw.address), 600_000_000));
  chain.sendEffects.push(() => chain.balances.set(String(bw.address), 5_000));
  const spent = await coffer.burnerV2Spend(bw.id, { to: DEST_B, amount: '400000000' }) as unknown as { burned: boolean };
  assert.equal(spent.burned, true, JSON.stringify(spent));

  const mb = await coffer.createMoneyBurner({ network: 'devnet', payTo: DEST_B, returnAddress: RETURN_B, policy: { spend_cap_raw: '10000000000' } });
  seedChainStateB(db, mb.id, 500_000_000);
  chain.balances.set(String(mb.address), 500_000_000);
  chain.sendEffects.push(() => chain.balances.set(String(mb.address), 300_000_000));
  chain.sendEffects.push(() => chain.balances.set(String(mb.address), 5_000));
  await coffer.fireMoneyBurner(mb.id);
  assert.ok(auditHasB(db, mb.id, 'money_burner.fired'), 'the SDK fire executed and chained');
  // The second fire cannot execute either: the wallet burned in
  // the first act, so the SDK surfaces the door's 410 (gone).
  await assert.rejects(
    () => coffer.fireMoneyBurner(mb.id),
    (e: unknown) => e instanceof CofferError && (e as CofferError).status === 410,
  );

  const vault = await coffer.createEnvelopeVault({ network: 'devnet', policy: { spend_cap_raw: '100000000000' } });
  const source = await fundedPrivateB(ctx, chain, key, '500000000');
  const recipient = await coffer.createPrivateWallet({ network: 'devnet', policy: { spend_cap_raw: '100000000000' } });
  const sealed = await coffer.sealEnvelope(vault.id, {
    to_wallet_id: recipient.id,
    note: 'sdk-sealed',
    value: { from_wallet_id: source.id, amount_raw: '125000000' },
  });
  assert.equal(sealed.envelope.state, 'sealed', JSON.stringify(sealed));
  const opened = await coffer.openEnvelope(recipient.id, sealed.envelope.id);
  assert.equal(opened.envelope.state, 'opened', JSON.stringify(opened));
  assert.equal(privateBalanceB(db, recipient.id), '125000000', 'the SDK-sealed value credited at open');
});
