// Coffer — card doors battery (2026-11-27): rendered PNGs of the
// caller's own account data for agents working in chats. Pins: the
// badge-identity mirror against KILN's own derivation, PNG validity
// (signature, IHDR, real pixels — teal frame, dark field), auth
// discipline (no key 401, publishable refused, cross-account wallet
// 404), mode discipline (test key -> labeled sandbox twin; wallet
// card live-only), and the MCP image-content shape.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { inflateSync } from 'node:zlib';
import {
  handleApi,
  initSchema,
  type HandlerContext,
  type SqlExec,
  type ApiRequest,
} from '../src/handler.js';
import { badgeIdentity } from '../src/cards.js';

const MASTER = 'test-master-secret-not-production';
const OPERATOR = 'test-operator-key-not-production';

function makeCtx(): { ctx: HandlerContext; db: DatabaseSync } {
  const db = new DatabaseSync(':memory:');
  const sql: SqlExec = {
    exec(statement: string, ...params: unknown[]) {
      const stmt = db.prepare(statement);
      const rows = stmt.all(...(params as never[])) as Record<string, unknown>[];
      return { toArray: () => rows };
    },
  };
  initSchema(sql);
  return {
    ctx: {
      sql,
      masterSecret: MASTER,
      operatorKey: OPERATOR,
      // The read chain is refused fast and honestly in the battery:
      // balance legs render their unavailable line instead of waiting
      // out the rationing backoff.
      fetchFn: (async () => new Response('{"error":"down"}', { status: 503 })) as typeof fetch,
      dekCache: new Map(),
      purseSecret: '',
      relayUrl: 'https://relay.test',
    },
    db,
  };
}

async function call(
  ctx: HandlerContext,
  method: string,
  path: string,
  opts: { bearer?: string | null; body?: unknown; ip?: string } = {},
) {
  const segments = path.split('/').filter((s) => s !== '');
  const req: ApiRequest = {
    method,
    segments,
    body: opts.body ?? null,
    bearer: opts.bearer === undefined ? null : opts.bearer,
    ip: opts.ip ?? '203.0.113.10',
    query: {},
    idempotencyKey: null,
  };
  return handleApi(ctx, req);
}

async function signupKey(ctx: HandlerContext, name: string, ip: string): Promise<{ key: string; accountId: string }> {
  const res = await call(ctx, 'POST', 'signup', { body: { name }, ip });
  assert.equal(res.status, 201, JSON.stringify(res.value));
  const v = res.value as { api_key: string; account_id: string };
  return { key: v.api_key, accountId: v.account_id };
}

/** Decode a PNG just far enough to sample real pixels. */
function decodePixels(png: Uint8Array): { w: number; h: number; px: Uint8Array } {
  assert.deepEqual([...png.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10], 'PNG signature');
  let off = 8;
  let w = 0;
  let h = 0;
  const idat: Uint8Array[] = [];
  while (off < png.length) {
    const len = new DataView(png.buffer, png.byteOffset + off, 4).getUint32(0);
    const type = String.fromCharCode(...png.subarray(off + 4, off + 8));
    const data = png.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') {
      w = new DataView(png.buffer, png.byteOffset + off + 8, 4).getUint32(0);
      h = new DataView(png.buffer, png.byteOffset + off + 12, 4).getUint32(0);
      assert.equal(data[8], 8, 'bit depth 8');
      assert.equal(data[9], 2, 'color type RGB (opaque canvas)');
    }
    if (type === 'IDAT') idat.push(new Uint8Array(data));
    off += 12 + len;
  }
  const raw = inflateSync(Buffer.concat(idat.map((c) => Buffer.from(c))));
  const stride = w * 3;
  const px = new Uint8Array(stride * h);
  const prev = new Uint8Array(stride);
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)];
    const row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const out = px.subarray(y * stride, (y + 1) * stride);
    for (let i = 0; i < stride; i++) {
      const a = i >= 3 ? out[i - 3] : 0;
      const b = prev[i];
      const c = i >= 3 ? prev[i - 3] : 0;
      let pred = 0;
      if (f === 1) pred = a;
      else if (f === 2) pred = b;
      else if (f === 3) pred = (a + b) >> 1;
      else if (f === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        pred = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      out[i] = (row[i] + pred) & 0xff;
    }
    prev.set(out);
  }
  return { w, h, px };
}

function pixel(img: { w: number; px: Uint8Array }, x: number, y: number): [number, number, number] {
  const i = (y * img.w + x) * 3;
  return [img.px[i], img.px[i + 1], img.px[i + 2]];
}

test('badge identity mirrors the KILN badge derivation byte-for-byte in form', () => {
  // The passport lane's own numbers: coffer hue 184.33, kiln-blog
  // 178.82 (kiln-passport-cards CHECKPOINT) from kiln-badge.mjs's
  // seedBytes/hueOf. The mirror in cards.ts must land on the same
  // hues from the same identity strings.
  const coffer = badgeIdentity('repo', 'auro', 'coffer');
  assert.ok(Math.abs(coffer.hue - 184.33) < 0.6, `coffer hue ${coffer.hue}`);
  const blog = badgeIdentity('repo', 'auro', 'kiln-blog');
  assert.ok(Math.abs(blog.hue - 178.82) < 0.6, `kiln-blog hue ${blog.hue}`);
  assert.notDeepEqual([...coffer.seed], [...blog.seed], 'per-entity seeds differ');
});

test('cards: auth discipline — no key 401, publishable refused, unknown door guided 404', async () => {
  const { ctx } = makeCtx();
  const noKey = await call(ctx, 'GET', 'cards/account.png', {});
  assert.equal(noKey.status, 401);
  const { key } = await signupKey(ctx, 'Card Auth', '203.0.113.21');
  const minted = await call(ctx, 'POST', 'api-keys', { bearer: key, body: { kind: 'publishable', mode: 'live', name: 'pub' } });
  assert.equal(minted.status, 201, JSON.stringify(minted.value));
  const pubKey = (minted.value as { api_key: string }).api_key;
  const pub = await call(ctx, 'GET', 'cards/account.png', { bearer: pubKey });
  assert.equal(pub.status, 403);
  assert.equal((pub.value as { code?: string }).code, 'CARD_FORBIDDEN');
  const unknown = await call(ctx, 'GET', 'cards/nope.png', { bearer: key });
  assert.equal(unknown.status, 404);
  assert.equal((unknown.value as { code?: string }).code, 'CARD_NOT_FOUND');
});

test('cards: live account + usage + wallet cards render real PNGs of the account\'s own data', async () => {
  const { ctx } = makeCtx();
  const { key, accountId } = await signupKey(ctx, 'Card Owner', '203.0.113.22');
  const wMain = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'operational', label: 'Treasury' } });
  assert.equal(wMain.status, 201, JSON.stringify(wMain.value));
  const wDev = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'operational', label: 'Dev', network: 'devnet' } });
  assert.equal(wDev.status, 201, JSON.stringify(wDev.value));
  const walletId = (wMain.value as { id: string }).id;

  const acct = await call(ctx, 'GET', 'cards/account.png', { bearer: key });
  assert.equal(acct.status, 200, JSON.stringify(acct.value));
  assert.equal(acct.contentType, 'image/png');
  assert.ok(acct.rawBody && acct.rawBody.length > 5000, 'PNG has real weight');
  const sum = acct.value as { card: string; mode: string; wallets: { total: number; by_network: Record<string, number> } };
  assert.equal(sum.card, 'account');
  assert.equal(sum.mode, 'live');
  assert.equal(sum.wallets.total, 2);
  assert.equal(sum.wallets.by_network['mainnet-beta'], 1);
  assert.equal(sum.wallets.by_network['devnet'], 1);
  const img = decodePixels(acct.rawBody as Uint8Array);
  assert.equal(img.w, 1200);
  assert.equal(img.h, 630);
  // The teal double frame is really drawn (outer stroke at x=26).
  const [fr, fg, fb] = pixel(img, 26, 315);
  assert.ok(fg > 100 && fb > 85 && fg > fr, `frame pixel teal-ish, got ${fr},${fg},${fb}`);
  // The field is the badge near-black gradient, never a flat white.
  const [br, bg, bb] = pixel(img, 600, 300);
  assert.ok(br < 70 && bg < 70 && bb < 70, `field dark, got ${br},${bg},${bb}`);

  const usage = await call(ctx, 'GET', 'cards/usage.png', { bearer: key });
  assert.equal(usage.status, 200);
  assert.equal((usage.value as { card: string }).card, 'usage');
  decodePixels(usage.rawBody as Uint8Array);

  const wc = await call(ctx, 'GET', `cards/wallet/${walletId}.png`, { bearer: key });
  assert.equal(wc.status, 200, JSON.stringify(wc.value));
  assert.equal((wc.value as { card: string }).card, 'wallet');
  decodePixels(wc.rawBody as Uint8Array);

  // Another account's wallet id is a 404, never a render.
  const other = await signupKey(ctx, 'Card Stranger', '203.0.113.23');
  const cross = await call(ctx, 'GET', `cards/wallet/${walletId}.png`, { bearer: other.key });
  assert.equal(cross.status, 404);
  assert.equal(cross.rawBody, undefined);
  // And the stranger's own account card is a different picture.
  const otherCard = await call(ctx, 'GET', 'cards/account.png', { bearer: other.key });
  assert.equal(otherCard.status, 200);
  assert.notDeepEqual([...(otherCard.rawBody as Uint8Array)], [...(acct.rawBody as Uint8Array)]);
  assert.ok(accountId !== other.accountId);
});

test('cards: test key gets the labeled sandbox twin; wallet card refuses with the path named', async () => {
  const { ctx } = makeCtx();
  const { key } = await signupKey(ctx, 'Card Sandbox', '203.0.113.24');
  const minted = await call(ctx, 'POST', 'api-keys', { bearer: key, body: { kind: 'secret', mode: 'test', name: 'test key' } });
  assert.equal(minted.status, 201, JSON.stringify(minted.value));
  const testKey = (minted.value as { api_key: string }).api_key;
  const sbx = await call(ctx, 'POST', 'sandbox/sandboxes', { bearer: testKey, body: { name: 'card-sbx' } });
  assert.equal(sbx.status, 201, JSON.stringify(sbx.value));

  const acct = await call(ctx, 'GET', 'cards/account.png', { bearer: testKey });
  assert.equal(acct.status, 200, JSON.stringify(acct.value));
  const sum = acct.value as { mode: string; sandboxes: { active: number } };
  assert.equal(sum.mode, 'sandbox');
  assert.equal(sum.sandboxes.active, 1);
  const img = decodePixels(acct.rawBody as Uint8Array);
  // The sandbox banner band is drawn in amber at the top (the band
  // y 140..176: warm fill, amber border + text — every sample in the
  // band reads warm: red clearly above blue, unlike the teal field).
  let warm = 0;
  let total = 0;
  for (let x = 80; x < 480; x += 8) {
    const [r, g, b] = pixel(img, x, 158);
    total++;
    if (r > b + 12 && r >= g - 5) warm++;
  }
  assert.ok(warm > total * 0.7, `sandbox banner amber present (${warm}/${total} warm samples)`);

  const usage = await call(ctx, 'GET', 'cards/usage.png', { bearer: testKey });
  assert.equal(usage.status, 200);
  assert.equal((usage.value as { mode: string }).mode, 'sandbox');

  const wc = await call(ctx, 'GET', 'cards/wallet/wal_whatever.png', { bearer: testKey });
  assert.equal(wc.status, 404);
  assert.match((wc.value as { hint?: string }).hint ?? '', /sandbox/);
});

test('cards: MCP tools return real image content with a JSON companion', async () => {
  const { ctx } = makeCtx();
  const { key } = await signupKey(ctx, 'Card MCP', '203.0.113.25');
  const rpc = async (method: string, params: Record<string, unknown>) => {
    const res = await call(ctx, 'POST', 'mcp', { bearer: key, body: { jsonrpc: '2.0', id: 1, method, params } });
    assert.equal(res.status, 200, JSON.stringify(res.value));
    return res.value as { result: { tools?: { name: string }[]; content?: { type: string; data?: string; mimeType?: string; text?: string }[] } };
  };
  const list = await rpc('tools/list', {});
  const names = (list.result.tools ?? []).map((t) => t.name);
  for (const n of ['coffer_account_card', 'coffer_usage_card', 'coffer_wallet_card']) {
    assert.ok(names.includes(n), `tool ${n} listed`);
  }
  const called = await rpc('tools/call', { name: 'coffer_account_card', arguments: {} });
  const content = called.result.content ?? [];
  assert.equal(content[0].type, 'image');
  assert.equal(content[0].mimeType, 'image/png');
  const bytes = new Uint8Array(Buffer.from(content[0].data ?? '', 'base64'));
  assert.deepEqual([...bytes.subarray(0, 4)], [137, 80, 78, 71], 'image content is a PNG');
  const companion = JSON.parse(content[1].text ?? '{}') as { card: string };
  assert.equal(companion.card, 'account');
});

test('cards: wallet card with a READABLE balance renders it — and the chips never touch the stats row', async () => {
  // A healthy read chain this time: the stub answers the batched
  // JSON-RPC envelope (1.5 SOL, no token accounts) so the wallet
  // card takes its balance-success path — big line + coverage chip,
  // the tallest stack the layout carries. The first production
  // render of that stack put the chips ON the stats text; the
  // geometry pin below is the regression net.
  const { ctx } = makeCtx();
  ctx.fetchFn = (async (_url: unknown, init?: { body?: unknown }) => {
    const parsed = JSON.parse(String(init?.body ?? 'null')) as unknown;
    const answer = (id: number, method: string) => ({
      jsonrpc: '2.0',
      id,
      result: method === 'getBalance'
        ? { context: { slot: 1 }, value: 1_500_000_000 }
        : { context: { slot: 1 }, value: [] },
    });
    const body = Array.isArray(parsed)
      ? parsed.map((c) => answer(Number((c as { id: number }).id), String((c as { method: string }).method)))
      : answer(Number((parsed as { id?: number })?.id ?? 0), String((parsed as { method?: string })?.method ?? ''));
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  const { key } = await signupKey(ctx, 'Card Balance', '203.0.113.26');
  const w = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'operational', label: 'Funded', purpose: 'holds the float' } });
  assert.equal(w.status, 201, JSON.stringify(w.value));
  const walletId = (w.value as { id: string }).id;

  const wc = await call(ctx, 'GET', `cards/wallet/${walletId}.png`, { bearer: key });
  assert.equal(wc.status, 200, JSON.stringify(wc.value));
  const sum = wc.value as { balance?: string };
  assert.match(sum.balance ?? '', /full-scan/, 'summary carries the live coverage, not the unavailable note');
  assert.ok(wc.rawBody && wc.rawBody.length > 5000);
  const img = decodePixels(wc.rawBody);
  // Stats text lives at y 472..495. Chip fills are flat colors
  // (teal (10,26,24), plain (19,19,24), amber (32,25,9)) — none of
  // them may appear in the stats band: chips end above it.
  const fills = new Set(['10,26,24', '19,19,24', '32,25,9']);
  let stray = 0;
  for (let y = 458; y <= 505; y++) {
    for (let x = 60; x < img.w - 60; x++) {
      const [r, g, b] = pixel(img, x, y);
      if (fills.has(`${r},${g},${b}`)) stray++;
    }
  }
  assert.equal(stray, 0, 'no chip fill inside the stats band — chips and stats never overlap');
});
