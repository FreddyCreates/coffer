// Launch adoption (2026-12-24, the route-table gap the
// SolSend mainnet launch found): a mint created OUTSIDE
// Coffer has no launch record, so the public read doors —
// the token page, the metadata document the mint's own URI
// points at, the reserve-proof door, the Senda coin records
// — answered LAUNCH_NOT_FOUND for a real, live mint. The
// battery proves the adopt door: the record is built
// ENTIRELY from a chain read-back (caller-supplied identity
// claims are IGNORED when the mint carries its own
// metadata), a metadata-less mint takes a declared identity
// stamped as declared, re-adoption refuses 409, an
// unreadable mint refuses 422 and records nothing, and the
// public doors serve the adopted mint without a key.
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

const OPERATOR = 'test-operator-token';
const BLOCKHASH = '11111111111111111111111111111111';
const MINT_META = 'G9b64YaNb9h6sEsSwXx4uZnm9qaFrm1t6maADYcdyH4m';
const MINT_EXT = '4ExtCoinMint11111111111111111111111111111111';
const EXT_URI = 'https://example.org/token/ext.json';
const EXT_IMAGE = 'https://example.org/token/ext-logo.png';
const MINT_BARE = '59SabnD3KYdVKqdut2brukQJwWE79uUHbCZNMg1AuW6R';
const MINT_GONE = '4Nd1mPzSKKSdijVpUrzJ6VyVEWsVzF7BwHkCdGbJ2kFn';

function mintInfo(mint: string): Record<string, unknown> | null {
  if (mint === MINT_META) {
    return {
      decimals: 6, supply: '1000000000000', mintAuthority: null, freezeAuthority: null, isInitialized: true,
      extensions: [
        { extension: 'metadataPointer', state: { authority: 'C6gSqoQGP48VgDf5BJnxcMcgkiVFXQ3hKDn4g58qLLDy', metadataAddress: MINT_META } },
        { extension: 'mintCloseAuthority', state: { closeAuthority: 'C6gSqoQGP48VgDf5BJnxcMcgkiVFXQ3hKDn4g58qLLDy' } },
        { extension: 'tokenMetadata', state: { mint: MINT_META, name: 'SolSend', symbol: 'SOLSEND', uri: `https://coffer.pocketnova.app/v1/token/${MINT_META}/metadata.json`, updateAuthority: 'C6gSqoQGP48VgDf5BJnxcMcgkiVFXQ3hKDn4g58qLLDy', additionalMetadata: [] } },
      ],
    };
  }
  if (mint === MINT_EXT) {
    return {
      decimals: 6, supply: '1000000000000', mintAuthority: null, freezeAuthority: null, isInitialized: true,
      extensions: [
        { extension: 'metadataPointer', state: { authority: 'C6gSqoQGP48VgDf5BJnxcMcgkiVFXQ3hKDn4g58qLLDy', metadataAddress: MINT_EXT } },
        { extension: 'tokenMetadata', state: { mint: MINT_EXT, name: 'ExtCoin', symbol: 'EXT', uri: EXT_URI, updateAuthority: 'C6gSqoQGP48VgDf5BJnxcMcgkiVFXQ3hKDn4g58qLLDy', additionalMetadata: [] } },
      ],
    };
  }
  if (mint === MINT_BARE) {
    return { decimals: 6, supply: '1000000000000', mintAuthority: null, freezeAuthority: null, isInitialized: true };
  }
  return null;
}

function makeStub() {
  return (async (input: unknown, init?: { body?: unknown }) => {
    const bodyText = typeof init?.body === 'string' ? init.body : '';
    let parsed: unknown = null;
    try { parsed = JSON.parse(bodyText); } catch { /* not json */ }
    const resultFor = (method: string, params: unknown[]): unknown => {
      switch (method) {
        case 'getBalance': return { context: { slot: 1 }, value: 0 };
        case 'getTokenAccountsByOwner': return { context: { slot: 1 }, value: [] };
        case 'getLatestBlockhash': return { context: { slot: 1 }, value: { blockhash: BLOCKHASH, lastValidBlockHeight: 9999 } };
        case 'getAccountInfo': {
          const info = mintInfo(String(params[0]));
          return { context: { slot: 1 }, value: info ? { data: { parsed: { info } }, owner: 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb' } : null };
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

function makeCtx(): { ctx: HandlerContext } {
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
    masterSecret: 'adopt-test-master',
    operatorKey: OPERATOR,
    fetchFn: makeStub(),
    dekCache: new Map(),
    purseSecret: '',
    relayUrl: 'https://relay.test',
  };
  return { ctx };
}

async function call(ctx: HandlerContext, method: string, path: string, opts: { body?: unknown; bearer?: string | null } = {}) {
  const segments = path.split('/').filter(Boolean);
  const req: ApiRequest = {
    method, segments,
    body: opts.body ?? null,
    bearer: opts.bearer === undefined ? OPERATOR : opts.bearer,
    ip: '203.0.113.9', query: {}, idempotencyKey: null,
  };
  return handleApi(ctx, req);
}

async function boot(ctx: HandlerContext): Promise<{ key: string; walletId: string }> {
  const res = await call(ctx, 'POST', 'keys', { body: { account: 'Adopt Test' } });
  assert.equal(res.status, 201, JSON.stringify(res.value));
  const key = (res.value as { api_key: string }).api_key;
  const w = await call(ctx, 'POST', 'wallets', {
    bearer: key,
    body: { type: 'treasury', acknowledge_unprotected: true },
  });
  assert.equal(w.status, 201, JSON.stringify(w.value));
  return { key, walletId: (w.value as { id: string }).id };
}

test('adopt: the record is built from the chain read-back — caller identity claims are ignored', async () => {
  const { ctx } = makeCtx();
  const { key, walletId } = await boot(ctx);
  const res = await call(ctx, 'POST', 'launch/adopt', {
    bearer: key,
    body: { mint: MINT_META, wallet_id: walletId, name: 'Forged Name', symbol: 'FAKE', subject: { kind: 'service' } },
  });
  assert.equal(res.status, 201, JSON.stringify(res.value));
  const v = res.value as { launch: Record<string, unknown>; adopted: { metadata_source: string; read_back: Record<string, unknown> } };
  assert.equal(v.launch.name, 'SolSend', 'the name is the mint\'s own, not the caller\'s claim');
  assert.equal(v.launch.symbol, 'SOLSEND');
  assert.equal(v.launch.supply_raw, '1000000000000');
  assert.equal(v.launch.decimals, 6);
  assert.equal(v.launch.status, 'live');
  assert.equal(v.adopted.metadata_source, 'onchain');
  assert.equal(v.adopted.read_back.mint_authority, null);
});

test('adopt: the public doors serve the adopted mint — metadata, proof, Senda records, no key', async () => {
  const { ctx } = makeCtx();
  const { key, walletId } = await boot(ctx);
  const res = await call(ctx, 'POST', 'launch/adopt', { bearer: key, body: { mint: MINT_META, wallet_id: walletId } });
  assert.equal(res.status, 201, JSON.stringify(res.value));

  const meta = await call(ctx, 'GET', `token/${MINT_META}/metadata.json`, { bearer: null });
  assert.equal(meta.status, 200, JSON.stringify(meta.value));
  assert.equal((meta.value as { name: string }).name, 'SolSend');
  assert.equal((meta.value as { symbol: string }).symbol, 'SOLSEND');

  const proof = await call(ctx, 'GET', `token/${MINT_META}/proof`, { bearer: null });
  assert.equal(proof.status, 200, JSON.stringify(proof.value));
  const p = proof.value as { schema: string; proof: unknown; backing: { kind: string } };
  assert.equal(p.schema, 'coffer-launch-proof/1');
  assert.equal(p.backing.kind, 'none');
  assert.equal(p.proof, null, 'an unbacked coin\'s proof is honestly null, with the note');

  const coins = await call(ctx, 'GET', 'senda/coins', { bearer: null });
  assert.equal(coins.status, 200, JSON.stringify(coins.value));
  assert.ok(JSON.stringify(coins.value).includes(MINT_META), 'the Senda list carries the adopted mint');
  const coin = await call(ctx, 'GET', `senda/coins/${MINT_META}`, { bearer: null });
  assert.equal(coin.status, 200, JSON.stringify(coin.value));
});

test('adopt: an external metadata URI donates its image + description to the record (the SolSend logo miss)', async () => {
  const { ctx } = makeCtx();
  // The external metadata document the mint's URI names — the
  // identity every explorer reads. Adoption must inherit its
  // image, or the served metadata document falls back to the
  // generated initials mark and the coin shows no logo.
  const rpcFetch = ctx.fetchFn;
  ctx.fetchFn = (async (input: unknown, init?: { body?: unknown }) => {
    if (String(input) === EXT_URI) {
      return new Response(JSON.stringify({ name: 'ExtCoin', symbol: 'EXT', description: 'The external coin.', image: EXT_IMAGE }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return rpcFetch(input as never, init as never);
  }) as unknown as typeof fetch;
  const { key, walletId } = await boot(ctx);
  const res = await call(ctx, 'POST', 'launch/adopt', { bearer: key, body: { mint: MINT_EXT, wallet_id: walletId } });
  assert.equal(res.status, 201, JSON.stringify(res.value));
  const v = res.value as { launch: Record<string, unknown>; adopted: { image_inherited_from: string | null } };
  assert.equal(v.adopted.image_inherited_from, EXT_URI);
  const img = v.launch.image as { source: string; url: string };
  assert.equal(img.source, 'supplied');
  assert.equal(img.url, EXT_IMAGE, 'the record carries the external document\u2019s image');
  assert.equal(v.launch.description, 'The external coin.');

  const meta = await call(ctx, 'GET', `token/${MINT_EXT}/metadata.json`, { bearer: null });
  assert.equal(meta.status, 200, JSON.stringify(meta.value));
  assert.equal((meta.value as { image: string }).image, EXT_IMAGE, 'the served metadata document names the real logo, not the generated mark');
});

test('record: the repair door fixes a record born without its identity (the SolSend case)', async () => {
  const { ctx } = makeCtx();
  const { key, walletId } = await boot(ctx);
  // Adopted exactly as SolSend was: no image, no description
  // in the call — the record is born wearing the generated mark.
  const res = await call(ctx, 'POST', 'launch/adopt', { bearer: key, body: { mint: MINT_META, wallet_id: walletId, subject: { kind: 'service' } } });
  assert.equal(res.status, 201, JSON.stringify(res.value));
  const launchId = (res.value as { launch: { launch_id: string } }).launch.launch_id;

  const before = await call(ctx, 'GET', `token/${MINT_META}/metadata.json`, { bearer: null });
  assert.equal(before.status, 200);
  assert.equal((before.value as { image: string }).image, `https://coffer.pocketnova.app/v1/token/${MINT_META}/image.svg`, 'before repair: the generated mark');
  assert.equal((before.value as { description: string }).description, '');

  const empty = await call(ctx, 'POST', `launch/${launchId}/record`, { bearer: key, body: {} });
  assert.equal(empty.status, 400, JSON.stringify(empty.value));
  assert.equal((empty.value as { code: string }).code, 'LAUNCH_RECORD_EMPTY');
  // The G3 pass (2026-12-27): the whitepaper field is held
  // now — this call used to refuse LAUNCH_RECORD_FIELD_UNHELD
  // even though every serving surface already read the field.
  const papered = await call(ctx, 'POST', `launch/${launchId}/record`, { bearer: key, body: { whitepaper: 'https://example.org/paper.pdf' } });
  assert.equal(papered.status, 200, JSON.stringify(papered.value));
  assert.equal((papered.value as { launch: { whitepaper: string | null } }).launch.whitepaper, 'https://example.org/paper.pdf');
  const badImage = await call(ctx, 'POST', `launch/${launchId}/record`, { bearer: key, body: { image: 'not-a-url' } });
  assert.equal(badImage.status, 400, JSON.stringify(badImage.value));
  assert.equal((badImage.value as { code: string }).code, 'LAUNCH_RECORD_BAD_IMAGE');

  const fixed = await call(ctx, 'POST', `launch/${launchId}/record`, {
    bearer: key,
    body: { image: 'https://coffer.pocketnova.app/img/solsend-logo.png', description: 'The transfer-volume coin of the house rails.' },
  });
  assert.equal(fixed.status, 200, JSON.stringify(fixed.value));
  const fv = fixed.value as { launch: { image: { source: string; url: string }; description: string } };
  assert.equal(fv.launch.image.source, 'supplied');
  assert.equal(fv.launch.image.url, 'https://coffer.pocketnova.app/img/solsend-logo.png');
  assert.equal(fv.launch.description, 'The transfer-volume coin of the house rails.');

  const after = await call(ctx, 'GET', `token/${MINT_META}/metadata.json`, { bearer: null });
  assert.equal(after.status, 200);
  assert.equal((after.value as { image: string }).image, 'https://coffer.pocketnova.app/img/solsend-logo.png', 'after repair: the real logo');
  assert.equal((after.value as { description: string }).description, 'The transfer-volume coin of the house rails.');
  assert.equal((after.value as { whitepaper?: string }).whitepaper, 'https://example.org/paper.pdf', 'the metadata document carries the paper the record door set');

  // The image door for a supplied-image record: a 302 to the
  // supplied URL — the answer that heals every explorer holding
  // this door as the token's icon (Solscan holds it for SolSend).
  const icon = await call(ctx, 'GET', `token/${MINT_META}/image.svg`, { bearer: null });
  assert.equal(icon.status, 302, JSON.stringify(icon.value));
  assert.equal(icon.headers?.location, 'https://coffer.pocketnova.app/img/solsend-logo.png');
});

test('adopt: re-adoption refuses 409; a metadata-less mint needs a declared identity; an unreadable mint records nothing', async () => {
  const { ctx } = makeCtx();
  const { key, walletId } = await boot(ctx);
  const first = await call(ctx, 'POST', 'launch/adopt', { bearer: key, body: { mint: MINT_META, wallet_id: walletId } });
  assert.equal(first.status, 201);
  const again = await call(ctx, 'POST', 'launch/adopt', { bearer: key, body: { mint: MINT_META, wallet_id: walletId } });
  assert.equal(again.status, 409, JSON.stringify(again.value));
  assert.equal((again.value as { code: string }).code, 'LAUNCH_ALREADY_RECORDED');

  const bareNoId = await call(ctx, 'POST', 'launch/adopt', { bearer: key, body: { mint: MINT_BARE, wallet_id: walletId } });
  assert.equal(bareNoId.status, 400, JSON.stringify(bareNoId.value));
  assert.equal((bareNoId.value as { code: string }).code, 'LAUNCH_ADOPT_METADATA_MISSING');

  const bare = await call(ctx, 'POST', 'launch/adopt', { bearer: key, body: { mint: MINT_BARE, wallet_id: walletId, name: 'Coffer Test Token', symbol: 'CTT' } });
  assert.equal(bare.status, 201, JSON.stringify(bare.value));
  assert.equal((bare.value as { adopted: { metadata_source: string } }).adopted.metadata_source, 'declared');

  const gone = await call(ctx, 'POST', 'launch/adopt', { bearer: key, body: { mint: MINT_GONE, wallet_id: walletId } });
  assert.equal(gone.status, 422, JSON.stringify(gone.value));
  assert.equal((gone.value as { code: string }).code, 'LAUNCH_ADOPT_UNREAD');
  const list = await call(ctx, 'GET', 'launch', { bearer: key });
  assert.equal((list.value as { total: number }).total, 2, 'only the two proven adoptions stand recorded');
});

test('adopt: the MCP door runs it too', async () => {
  const { ctx } = makeCtx();
  const { key, walletId } = await boot(ctx);
  const rpc = await call(ctx, 'POST', 'mcp', {
    bearer: key,
    body: { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'coffer_launch_adopt', arguments: { mint: MINT_META, wallet_id: walletId } } },
  });
  assert.equal(rpc.status, 200, JSON.stringify(rpc.value));
  assert.ok(JSON.stringify(rpc.value).includes('SolSend'), 'the MCP adoption carries the chain-read record');
});

test('record: the whitepaper write door (G3) — set, served everywhere, validated, owner-only, clearable', async () => {
  const { ctx } = makeCtx();
  const { key, walletId } = await boot(ctx);
  const res = await call(ctx, 'POST', 'launch/adopt', { bearer: key, body: { mint: MINT_META, wallet_id: walletId } });
  assert.equal(res.status, 201, JSON.stringify(res.value));
  const launchId = (res.value as { launch: { launch_id: string } }).launch.launch_id;
  const PAPER = 'https://coffer.pocketnova.app/whitepaper/solsend.pdf';

  // Unset: the launch view says null, the metadata document
  // carries no whitepaper key at all (additive — nothing
  // breaks), and the Senda record says null.
  const before = await call(ctx, 'GET', `launch/${launchId}`, { bearer: key });
  assert.equal(before.status, 200, JSON.stringify(before.value));
  assert.equal((before.value as { launch: { whitepaper: string | null } }).launch.whitepaper, null);
  const metaBefore = await call(ctx, 'GET', `token/${MINT_META}/metadata.json`, { bearer: null });
  assert.equal(metaBefore.status, 200);
  assert.ok(!('whitepaper' in (metaBefore.value as Record<string, unknown>)), 'no whitepaper key before one is set');
  const coinBefore = await call(ctx, 'GET', `senda/coins/${MINT_META}`, { bearer: null });
  assert.equal(coinBefore.status, 200, JSON.stringify(coinBefore.value));
  assert.equal((coinBefore.value as { whitepaper: string | null }).whitepaper, null);

  // Invalid values refuse by name and write nothing.
  const http = await call(ctx, 'POST', `launch/${launchId}/record`, { bearer: key, body: { whitepaper: 'http://example.org/paper.pdf' } });
  assert.equal(http.status, 400, JSON.stringify(http.value));
  assert.equal((http.value as { code: string }).code, 'LAUNCH_RECORD_BAD_WHITEPAPER');
  const notUrl = await call(ctx, 'POST', `launch/${launchId}/record`, { bearer: key, body: { whitepaper: 'not-a-url' } });
  assert.equal(notUrl.status, 400, JSON.stringify(notUrl.value));
  assert.equal((notUrl.value as { code: string }).code, 'LAUNCH_RECORD_BAD_WHITEPAPER');
  const tooLong = await call(ctx, 'POST', `launch/${launchId}/record`, { bearer: key, body: { whitepaper: `https://example.org/${'a'.repeat(512)}` } });
  assert.equal(tooLong.status, 400, 'over the 512 cap refuses');

  // Another account's key cannot touch the record.
  const stranger = await boot(ctx);
  const foreign = await call(ctx, 'POST', `launch/${launchId}/record`, { bearer: stranger.key, body: { whitepaper: PAPER } });
  assert.equal(foreign.status, 404, JSON.stringify(foreign.value));
  assert.equal((foreign.value as { code: string }).code, 'LAUNCH_NOT_FOUND');

  // Set: the door answers with the record carrying it, and
  // every serving surface reads it back.
  const set = await call(ctx, 'POST', `launch/${launchId}/record`, { bearer: key, body: { whitepaper: PAPER } });
  assert.equal(set.status, 200, JSON.stringify(set.value));
  assert.equal((set.value as { launch: { whitepaper: string | null } }).launch.whitepaper, PAPER);
  const after = await call(ctx, 'GET', `launch/${launchId}`, { bearer: key });
  assert.equal((after.value as { launch: { whitepaper: string | null } }).launch.whitepaper, PAPER);
  const metaAfter = await call(ctx, 'GET', `token/${MINT_META}/metadata.json`, { bearer: null });
  assert.equal((metaAfter.value as { whitepaper?: string }).whitepaper, PAPER);
  const coinAfter = await call(ctx, 'GET', `senda/coins/${MINT_META}`, { bearer: null });
  assert.equal((coinAfter.value as { whitepaper: string | null }).whitepaper, PAPER);

  // The MCP mirror carries it too.
  const PAPER2 = 'https://example.org/papers/solsend-v2.pdf';
  const rpc = await call(ctx, 'POST', 'mcp', {
    bearer: key,
    body: { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'coffer_launch_update_record', arguments: { launch_id: launchId, whitepaper: PAPER2 } } },
  });
  assert.equal(rpc.status, 200, JSON.stringify(rpc.value));
  const afterMcp = await call(ctx, 'GET', `launch/${launchId}`, { bearer: key });
  assert.equal((afterMcp.value as { launch: { whitepaper: string | null } }).launch.whitepaper, PAPER2, 'the MCP-set paper reads back');

  // Clear: null removes it — the view says null and the
  // metadata document drops the key again.
  const cleared = await call(ctx, 'POST', `launch/${launchId}/record`, { bearer: key, body: { whitepaper: null } });
  assert.equal(cleared.status, 200, JSON.stringify(cleared.value));
  assert.equal((cleared.value as { launch: { whitepaper: string | null } }).launch.whitepaper, null);
  const metaCleared = await call(ctx, 'GET', `token/${MINT_META}/metadata.json`, { bearer: null });
  assert.ok(!('whitepaper' in (metaCleared.value as Record<string, unknown>)), 'the key is gone after clearing');
});
