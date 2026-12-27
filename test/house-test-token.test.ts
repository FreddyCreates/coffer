// House test token (2026-12-23): CTT — Coffer Test Token, the
// house's fixed-supply Token-2022 test asset (minted by the house
// machinery, ItsNotAILABS/Stocklana scripts/launch) — is registered
// in Coffer's tracked mints on BOTH networks under ONE address, so
// deposit detection watches its token accounts on every wallet and
// the verified-deposit-address set names it. Pins:
//   - the registry entries (address, symbol, decimals, program) on
//     the devnet set and the house set, exactly once each;
//   - trackedMintsForNetwork carries it on devnet AND mainnet;
//   - a wallet's born deposit addresses include the CTT token
//     account, derived under the Token-2022 program, on both
//     networks.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import {
  handleApi,
  initSchema,
  cofferDiscovery,
  TRACKED_MINTS,
  DEVNET_MINTS,
  HOUSE_MINTS,
  trackedMintsForNetwork,
  type HandlerContext,
  type ApiRequest,
} from '../src/handler.js';
import { associatedTokenAddress, TOKEN_2022_PROGRAM_ID } from '../src/crypto.js';

const CTT = '59SabnD3KYdVKqdut2brukQJwWE79uUHbCZNMg1AuW6R';
const MASTER = 'house-test-token-master';
const OPERATOR = 'house-test-token-operator';

const deadFetch = (async () => new Response('down', { status: 429 })) as unknown as typeof fetch;

function makeCtx(): { ctx: HandlerContext } {
  const db = new DatabaseSync(':memory:');
  const sql = {
    exec: (query: string, ...params: unknown[]) => {
      const stmt = db.prepare(query);
      const isRead = /^\s*(SELECT|WITH|PRAGMA)/i.test(query);
      const rows = isRead || /\bRETURNING\b/i.test(query)
        ? (stmt.all(...(params as never[])) as Record<string, unknown>[])
        : (stmt.run(...(params as never[])), [] as Record<string, unknown>[]);
      return { toArray: () => rows };
    },
  };
  initSchema(sql as never);
  return {
    ctx: {
      sql: sql as never,
      masterSecret: MASTER,
      operatorKey: OPERATOR,
      fetchFn: deadFetch,
      dekCache: new Map(),
      purseSecret: '',
      relayUrl: '',
    },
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
    ip: `10.9.0.${(ipCounter++ % 200) + 1}`,
    query,
  };
  return handleApi(ctx, req);
}

test('CTT is registered once per network, Token-2022, 6 decimals, one address', () => {
  const dev = DEVNET_MINTS.filter((m) => m.mint === CTT);
  assert.equal(dev.length, 1);
  assert.deepEqual(dev[0], { mint: CTT, symbol: 'CTT', decimals: 6, program: 'token-2022' });
  const house = HOUSE_MINTS.filter((m) => m.mint === CTT);
  assert.equal(house.length, 1);
  assert.deepEqual(house[0], dev[0]);
  assert.equal(TRACKED_MINTS.some((m) => m.mint === CTT), false, 'the generated Jupiter index stays untouched');
  assert.equal(trackedMintsForNetwork('devnet').filter((m) => m.mint === CTT).length, 1);
  assert.equal(trackedMintsForNetwork('mainnet-beta').filter((m) => m.mint === CTT).length, 1);
  assert.equal(trackedMintsForNetwork('mainnet-beta').length, TRACKED_MINTS.length + HOUSE_MINTS.length);
});

test('wallets are born with a CTT deposit token account on both networks', async () => {
  const { ctx } = makeCtx();
  const res = await call(ctx, 'POST', 'signup', { body: { name: 'CTT registry test' } });
  assert.equal(res.status, 201, JSON.stringify(res.value));
  const key = (res.value as { api_key: string }).api_key;

  for (const network of ['devnet', undefined] as const) {
    const w = await call(ctx, 'POST', 'wallets', {
      bearer: key,
      body: { type: 'operational', ...(network ? { network } : {}) },
    });
    assert.equal(w.status, 201, JSON.stringify(w.value));
    const { id, address } = w.value as { id: string; address: string };
    const view = await call(ctx, 'GET', `wallets/${id}`, { bearer: key });
    assert.equal(view.status, 200, JSON.stringify(view.value));
    const accounts = (view.value as { deposit_addresses: { token_accounts: Array<{ mint: string; symbol: string; ata: string }> } })
      .deposit_addresses.token_accounts;
    const ctt = accounts.find((t) => t.mint === CTT);
    assert.ok(ctt, `CTT token account present on ${network ?? 'mainnet-beta'}`);
    assert.equal(ctt.symbol, 'CTT');
    assert.equal(ctt.ata, associatedTokenAddress(address, CTT, TOKEN_2022_PROGRAM_ID));
  }
});

test('house test token: the discovery block carries the canonical identity', () => {
  // CTT's identity of record (2026-12-23): the mint carries no
  // on-chain metadata and none can be created (mint authority
  // revoked), so the discovery block — the document every door
  // that describes Coffer reads — must carry the one canonical
  // identity: name, symbol, mint, logo, page, identity JSON,
  // explorer, and the metadata fact stated plainly.
  const d = cofferDiscovery() as Record<string, any>;
  const block = d.house_test_token;
  assert.ok(block, 'discovery carries the house_test_token block');
  assert.equal(block.name, 'Coffer Test Token');
  assert.equal(block.symbol, 'CTT');
  assert.equal(block.mint, CTT);
  assert.equal(block.decimals, 6);
  assert.equal(block.logo, 'https://coffer.pocketnova.app/img/ctt-logo.png');
  assert.equal(block.page, 'https://coffer.pocketnova.app/ctt');
  assert.equal(block.token_json, 'https://coffer.pocketnova.app/ctt/token.json');
  assert.equal(block.explorer, `https://solscan.io/token/${CTT}`);
  assert.match(block.metadata, /no on-chain metadata/i);
  assert.match(block.summary, /not for sale/i);
});
