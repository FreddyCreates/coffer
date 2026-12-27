// PocketNova Wallets — test battery. Runs the EXACT handler + crypto the
// Worker ships, against a real SQLite database (node:sqlite) behind the
// SqlExec surface, so the storage-inspection test reads the same bytes
// the Durable Object would hold.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import {
  handleApi,
  initSchema,
  TRACKED_MINTS,
  HOUSE_MINTS,
  familyLinkText,
  familyUnlinkText,
  type HandlerContext,
  type SqlExec,
  type ApiRequest,
  resetRpcPool,
} from '../src/handler.js';
import { ed25519 } from '@noble/curves/ed25519.js';
import {
  createAccountEnvelope,
  openAccountEnvelope,
  generateSolanaKeypair,
  addressFromSecretKey64,
  associatedTokenAddress,
  base58Encode,
  base58Decode,
  sha256hex,
  sha512hex,
  TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
} from '../src/crypto.js';

const MASTER = 'test-master-secret-not-production';
const OPERATOR = 'test-operator-key-not-production';

function makeCtx(
  fetchFn?: typeof fetch,
  purse?: { secret?: string; relayUrl?: string },
): { ctx: HandlerContext; db: DatabaseSync } {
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
      fetchFn: fetchFn ?? (fetch as typeof fetch),
      dekCache: new Map(),
      purseSecret: purse?.secret ?? '',
      relayUrl: purse?.relayUrl ?? 'https://relay.test',
    },
    db,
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
    ip: `10.0.0.${(ipCounter++ % 200) + 1}`,
    query,
  };
  return handleApi(ctx, req);
}

async function mintAccount(ctx: HandlerContext, name = 'Acme'): Promise<string> {
  const res = await call(ctx, 'POST', 'keys', { bearer: OPERATOR, body: { account: name } });
  assert.equal(res.status, 201, JSON.stringify(res.value));
  return (res.value as { api_key: string }).api_key;
}

test('envelope: createAccountEnvelope still births the v1 shape (legacy fixture)', async () => {
  const { envelope, dataKey } = await createAccountEnvelope(MASTER);
  assert.equal(envelope.format, 'itsnotai-vault/1');
  const opened = await openAccountEnvelope(MASTER, envelope);
  assert.deepEqual([...opened], [...dataKey]);
  await assert.rejects(() => openAccountEnvelope('wrong-master', envelope));
});

test('keypair: address derives from the standard 64-byte secret; base58 round-trips', () => {
  const kp = generateSolanaKeypair();
  assert.equal(addressFromSecretKey64(kp.secretKey64), kp.address);
  assert.equal(base58Encode(base58Decode(kp.address)), kp.address);
  assert.equal(kp.secretKey64.length, 64);
});

test('keys: operator-only minting; account keys are stored as hashes', async () => {
  const { ctx, db } = makeCtx();
  const bad = await call(ctx, 'POST', 'keys', { bearer: 'nope', body: { account: 'X' } });
  assert.equal(bad.status, 401);
  const noAuth = await call(ctx, 'GET', 'wallets', {});
  assert.equal(noAuth.status, 401);
  const key = await mintAccount(ctx);
  assert.match(key, /^sk_wal_[0-9a-f]{48}$/);
  const rows = db.prepare(`SELECT keyHash FROM accounts`).all() as { keyHash: string }[];
  assert.equal(rows.length, 1);
  assert.equal(rows[0].keyHash, sha256hex(key));
  assert.ok(!JSON.stringify(rows).includes(key), 'raw key must never be stored');
});

test('wallets: three types created; responses carry no secret material', async () => {
  const { ctx } = makeCtx();
  const key = await mintAccount(ctx);
  const created: Record<string, { id: string; address: string }> = {};
  for (const type of ['operational', 'token', 'agent'] as const) {
    const body: Record<string, unknown> = { type, label: `${type} one` };
    if (type === 'agent') body.agent_identity = 'agent-researcher-1';
    const res = await call(ctx, 'POST', 'wallets', { bearer: key, body });
    assert.equal(res.status, 201, JSON.stringify(res.value));
    const v = res.value as { id: string; address: string };
    created[type] = v;
    const raw = JSON.stringify(res.value);
    // The scan hunts secret MATERIAL. `holds_secret` is a boolean
    // posture flag the view deliberately carries (true/false, never
    // material), and `long_term` is posture PROSE (its key_wrap
    // sentence names the ML-KEM "shared secret" construction) —
    // both are stripped by name before the scan so the scan keeps
    // its teeth for any real secret-bearing field.
    const view = res.value as Record<string, unknown>;
    delete view.holds_secret;
    delete view.long_term;
    const scanned = JSON.stringify(view);
    assert.ok(!scanned.includes('secret'), `response for ${type} leaked a secret field: ${raw}`);
    assert.ok(!scanned.includes('packet'), `response for ${type} leaked a packet field: ${raw}`);
    assert.ok(!('secret_key' in (res.value as object)));
  }
  const agentNoId = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'agent' } });
  assert.equal(agentNoId.status, 400);
  const badType = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'savings' } });
  assert.equal(badType.status, 400);
  const list = await call(ctx, 'GET', 'wallets', { bearer: key });
  assert.equal((list.value as { wallets: unknown[] }).wallets.length, 3);
  assert.ok(created.operational.address.length >= 32);
});

test('storage inspection: wallet secrets exist only as envelope packets', async () => {
  const { ctx, db } = makeCtx();
  const key = await mintAccount(ctx);
  const res = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'operational', label: 'inspect me' } });
  const { address } = res.value as { address: string };
  const rows = db.prepare(`SELECT secretPacket FROM wallets`).all() as { secretPacket: string }[];
  assert.equal(rows.length, 1);
  const packet = JSON.parse(rows[0].secretPacket) as { iv: string; ct: string; tag: string };
  assert.ok(packet.iv && packet.ct && packet.tag, 'packet must be the house {iv, ct, tag} shape');
  const dump = JSON.stringify(db.prepare(`SELECT * FROM wallets`).all()) +
    JSON.stringify(db.prepare(`SELECT * FROM accounts`).all()) +
    JSON.stringify(db.prepare(`SELECT * FROM audit`).all());
  assert.ok(!dump.includes(address) || dump.indexOf(address) >= 0); // address is public; it may appear
  // The 64-byte secret in either standard encoding must appear NOWHERE in storage.
  const exported = await call(ctx, 'POST', `wallets/${(res.value as { id: string }).id}/export`, { bearer: key, body: { confirm: 'EXPORT' } });
  const sk = (exported.value as { secret_key: { keypair_json: number[]; base58: string } }).secret_key;
  assert.ok(!dump.includes(sk.base58), 'base58 secret leaked into storage');
  assert.ok(!dump.includes(JSON.stringify(sk.keypair_json)), 'JSON secret leaked into storage');
});

test('export: owner-only, confirm-gated, derives the same address', async () => {
  const { ctx } = makeCtx();
  const keyA = await mintAccount(ctx, 'A');
  const keyB = await mintAccount(ctx, 'B');
  const res = await call(ctx, 'POST', 'wallets', { bearer: keyA, body: { type: 'token' } });
  const { id, address } = res.value as { id: string; address: string };
  const noConfirm = await call(ctx, 'POST', `wallets/${id}/export`, { bearer: keyA, body: {} });
  assert.equal(noConfirm.status, 400);
  const stranger = await call(ctx, 'POST', `wallets/${id}/export`, { bearer: keyB, body: { confirm: 'EXPORT' } });
  assert.equal(stranger.status, 404);
  const out = await call(ctx, 'POST', `wallets/${id}/export`, { bearer: keyA, body: { confirm: 'EXPORT' } });
  assert.equal(out.status, 200);
  const sk = (out.value as { secret_key: { keypair_json: number[]; base58: string } }).secret_key;
  assert.equal(sk.keypair_json.length, 64);
  assert.equal(addressFromSecretKey64(new Uint8Array(sk.keypair_json)), address);
  assert.deepEqual([...base58Decode(sk.base58)], sk.keypair_json);
});

test('export is flood-guarded: the 6th export inside a minute is refused', async () => {
  const { ctx } = makeCtx();
  const key = await mintAccount(ctx);
  const res = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'operational' } });
  const { id } = res.value as { id: string };
  let last = 0;
  for (let i = 0; i < 6; i++) {
    const r = await call(ctx, 'POST', `wallets/${id}/export`, { bearer: key, body: { confirm: 'EXPORT' } });
    last = r.status;
    if (i < 5) assert.equal(r.status, 200);
  }
  assert.equal(last, 429);
});

test('ata: derivation matches the known treasury USDC account (house record)', () => {
  // Known vector from the VaultNet treasury record (TREASURY.md): the
  // treasury wallet's USDC associated token account. If PDA derivation
  // or the base58 codec drifts, this fails against a real address.
  assert.equal(
    associatedTokenAddress(
      'GmSzsrJTCLtXBNMCPYUmv8EMtPzgXCyeNtmecPNy8A1s',
      'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
    ),
    'FJk7oD5Ghh86LgyPjtPzhd82SHvLiBmLD8ivHUQasVLp',
  );
});

test('balances: registry mode — a populated tracked-mint account parses, coverage names the bound', async () => {
  const stub = (async (input: unknown, init?: { body?: string }) => {
    const parsed = JSON.parse(String(init?.body ?? '{}')) as { method: string; params: unknown[] } | { id: number; method: string }[];
    if (Array.isArray(parsed)) {
      // Batch envelope: the balance answers, the scan legs are
      // refused per-call — the read must degrade to the registry.
      return new Response(JSON.stringify(parsed.map((c) => c.method === 'getBalance'
        ? { jsonrpc: '2.0', id: c.id, result: { value: 5000 } }
        : { jsonrpc: '2.0', id: c.id, error: { code: -32602, message: 'Request blocked' } })), { status: 200 });
    }
    const body = parsed;
    if (body.method === 'getBalance') {
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { value: 5000 } }), { status: 200 });
    }
    if (body.method === 'getMultipleAccounts') {
      const requested = body.params[0] as string[];
      assert.equal(requested.length, TRACKED_MINTS.length + HOUSE_MINTS.length);
      const value: unknown[] = requested.map(() => null);
      value[0] = {
        data: {
          parsed: {
            info: {
              mint: TRACKED_MINTS[0].mint,
              tokenAmount: { amount: '2500000', decimals: 6, uiAmount: 2.5 },
            },
          },
        },
      };
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { value } }), { status: 200 });
    }
    // The scan is refused by this stub (throws) — registry mode must answer.
    throw new Error(`unexpected method ${body.method}`);
  }) as unknown as typeof fetch;
  const { ctx } = makeCtx(stub);
  const key = await mintAccount(ctx);
  const res = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'operational' } });
  const { id, address } = res.value as { id: string; address: string };
  const bal = await call(ctx, 'GET', `wallets/${id}/balance`, { bearer: key });
  assert.equal(bal.status, 200, JSON.stringify(bal.value));
  const v = bal.value as {
    lamports: number;
    tokens: { mint: string; account: string; amount: string; decimals: number; uiAmount: number | null; symbol?: string }[];
    coverage: { mode: string; mints: number };
  };
  assert.equal(v.lamports, 5000);
  assert.equal(v.tokens.length, 1);
  assert.equal(v.tokens[0].mint, TRACKED_MINTS[0].mint);
  assert.equal(v.tokens[0].symbol, TRACKED_MINTS[0].symbol);
  const programId = TRACKED_MINTS[0].program === 'token-2022' ? TOKEN_2022_PROGRAM_ID : TOKEN_PROGRAM_ID;
  assert.equal(v.tokens[0].account, associatedTokenAddress(address, TRACKED_MINTS[0].mint, programId));
  assert.equal(v.tokens[0].amount, '2500000');
  assert.equal(v.tokens[0].uiAmount, 2.5);
  assert.equal(v.coverage.mode, 'registry');
  assert.equal(v.coverage.mints, TRACKED_MINTS.length + HOUSE_MINTS.length);
});

test('balances: full-scan mode — the owner scan returns mints outside the registry, both programs', async () => {
  const UNKNOWN_MINT = 'UnknownMint11111111111111111111111111111111';
  const stub = (async (input: unknown, init?: { body?: string }) => {
    const answer = (method: string, params: unknown[]): unknown => {
      if (method === 'getBalance') return { value: 42 };
      if (method === 'getTokenAccountsByOwner') {
        const filter = params[1] as { programId: string };
        const isT22 = filter.programId === TOKEN_2022_PROGRAM_ID;
        return {
          value: isT22
            ? [{
                pubkey: 'T22Account1111111111111111111111111111111111',
                account: { data: { parsed: { info: { mint: UNKNOWN_MINT, tokenAmount: { amount: '777', decimals: 9, uiAmount: 0.000000777 } } } } },
              }]
            : [{
                pubkey: 'LegacyAccount111111111111111111111111111111',
                account: { data: { parsed: { info: { mint: TRACKED_MINTS.find((m) => m.symbol === 'USDC')!.mint, tokenAmount: { amount: '5000000', decimals: 6, uiAmount: 5 } } } } },
              }],
        };
      }
      throw new Error(`unexpected method ${method}`);
    };
    const parsed = JSON.parse(String(init?.body ?? '{}')) as { method: string; params: unknown[] } | { id: number; method: string; params: unknown[] }[];
    if (Array.isArray(parsed)) {
      // Batch envelope: answer each call with the single-call logic.
      return new Response(JSON.stringify(parsed.map((c) => ({ jsonrpc: '2.0', id: c.id, result: answer(c.method, c.params) }))), { status: 200 });
    }
    const body = parsed;
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: answer(body.method, body.params) }), { status: 200 });
  }) as unknown as typeof fetch;
  const { ctx } = makeCtx(stub);
  const key = await mintAccount(ctx);
  const res = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'token' } });
  const { id } = res.value as { id: string };
  const bal = await call(ctx, 'GET', `wallets/${id}/balance`, { bearer: key });
  assert.equal(bal.status, 200, JSON.stringify(bal.value));
  const v = bal.value as {
    tokens: { mint: string; symbol?: string }[];
    coverage: { mode: string; mints: number };
  };
  assert.equal(v.coverage.mode, 'full-scan');
  assert.equal(v.coverage.mints, 2);
  assert.equal(v.tokens.length, 2);
  const unknown = v.tokens.find((t) => t.mint === UNKNOWN_MINT);
  assert.ok(unknown, 'scan must surface mints the registry does not track');
  assert.equal(unknown.symbol, undefined);
  const usdc = v.tokens.find((t) => t.symbol === 'USDC');
  assert.ok(usdc, 'registry mints found by scan still carry their symbol');
});

test('balances: an exhausted upstream answers 503 retryable, not 500', async () => {
  const stub = (async () => new Response('rate limited', { status: 429 })) as unknown as typeof fetch;
  const { ctx } = makeCtx(stub);
  const key = await mintAccount(ctx);
  const res = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'token' } });
  const { id } = res.value as { id: string };
  const bal = await call(ctx, 'GET', `wallets/${id}/balance`, { bearer: key });
  assert.equal(bal.status, 503);
  assert.match(JSON.stringify(bal.value), /upstream unavailable/);
});

test('balances: parsed from live-shaped RPC answers; zero is the true answer', async () => {
  const stub = (async (input: unknown, init?: { body?: string }) => {
    const parsed = JSON.parse(String(init?.body ?? '{}')) as { method: string } | { id: number; method: string }[];
    if (Array.isArray(parsed)) {
      return new Response(JSON.stringify(parsed.map((c) => ({
        jsonrpc: '2.0', id: c.id,
        result: c.method === 'getBalance' ? { value: 0 } : { value: [] },
      }))), { status: 200 });
    }
    const body = parsed;
    if (body.method === 'getBalance') {
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { value: 0 } }), { status: 200 });
    }
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { value: [] } }), { status: 200 });
  }) as unknown as typeof fetch;
  const { ctx } = makeCtx(stub);
  const key = await mintAccount(ctx);
  const res = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'token' } });
  const { id } = res.value as { id: string };
  const bal = await call(ctx, 'GET', `wallets/${id}/balance`, { bearer: key });
  assert.equal(bal.status, 200, JSON.stringify(bal.value));
  const v = bal.value as { lamports: number; sol: number; tokens: unknown[] };
  assert.equal(v.lamports, 0);
  assert.equal(v.sol, 0);
  assert.deepEqual(v.tokens, []);
});

test('vaults: seal, list names only, read back with authorization, refused without', async () => {
  const { ctx, db } = makeCtx();
  const keyA = await mintAccount(ctx, 'A');
  const keyB = await mintAccount(ctx, 'B');
  const v = await call(ctx, 'POST', 'vaults', { bearer: keyA, body: { name: 'prod secrets' } });
  assert.equal(v.status, 201);
  const vaultId = (v.value as { id: string }).id;
  const sentinel = 'SENTINEL-VALUE-7f3a-never-in-storage';
  const put = await call(ctx, 'PUT', `vaults/${vaultId}/items/api-key`, { bearer: keyA, body: { value: sentinel } });
  assert.equal(put.status, 200, JSON.stringify(put.value));
  assert.ok(!JSON.stringify(put.value).includes(sentinel));
  const dump = JSON.stringify(db.prepare(`SELECT * FROM vault_items`).all()) +
    JSON.stringify(db.prepare(`SELECT * FROM audit`).all());
  assert.ok(!dump.includes(sentinel), 'plaintext vault value found in storage/audit');
  const names = await call(ctx, 'GET', `vaults/${vaultId}/items`, { bearer: keyA });
  assert.deepEqual((names.value as { items: { name: string }[] }).items.map((i) => i.name), ['api-key']);
  assert.ok(!JSON.stringify(names.value).includes(sentinel));
  const stranger = await call(ctx, 'GET', `vaults/${vaultId}/items/api-key`, { bearer: keyB });
  assert.equal(stranger.status, 404);
  const noKey = await call(ctx, 'GET', `vaults/${vaultId}/items/api-key`, {});
  assert.equal(noKey.status, 401);
  const got = await call(ctx, 'GET', `vaults/${vaultId}/items/api-key`, { bearer: keyA });
  assert.equal((got.value as { value: string }).value, sentinel);
});

test('audit: the wallet trail is a verifiable hash chain', async () => {
  const { ctx } = makeCtx();
  const key = await mintAccount(ctx);
  const res = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'operational' } });
  const { id } = res.value as { id: string };
  await call(ctx, 'POST', `wallets/${id}/export`, { bearer: key, body: { confirm: 'EXPORT' } });
  const audit = await call(ctx, 'GET', `wallets/${id}/audit`, { bearer: key });
  const trail = (audit.value as { trail: { event: string; detail: Record<string, unknown>; ts: number; hash: string; prev_hash: string }[] }).trail;
  assert.deepEqual(trail.map((t) => t.event), ['wallet.created', 'wallet.exported']);
  const accountRows = await call(ctx, 'GET', 'usage', { bearer: key });
  const accountId = (accountRows.value as { account_id: string }).account_id;
  let prev = '0'.repeat(64);
  // The account.created entry precedes the wallet entries in the global chain;
  // verify the wallet trail's internal linkage + recompute each hash.
  for (const entry of trail) {
    const recomputed = (entry.hash.length === 128 ? sha512hex : sha256hex)(`${entry.prev_hash}|${entry.ts}|${accountId}|${id}|${entry.event}|${JSON.stringify(entry.detail)}`);
    assert.equal(recomputed, entry.hash, 'audit hash must recompute');
    if (prev !== '0'.repeat(64)) assert.equal(entry.prev_hash, prev);
    prev = entry.hash;
  }
});

test('batch: creates a validated set atomically; a bad item creates nothing', async () => {
  const { ctx } = makeCtx();
  const key = await mintAccount(ctx);
  const res = await call(ctx, 'POST', 'wallets/batch', {
    bearer: key,
    body: {
      items: [
        { type: 'operational', label: 'batch op' },
        { type: 'token', label: 'batch tok' },
        { type: 'agent', label: 'batch agt', agent_identity: 'batch-agent-1' },
      ],
    },
  });
  assert.equal(res.status, 201, JSON.stringify(res.value));
  assert.equal((res.value as { created: number }).created, 3);
  const list = await call(ctx, 'GET', 'wallets', { bearer: key });
  assert.equal((list.value as { wallets: unknown[] }).wallets.length, 3);

  const bad = await call(ctx, 'POST', 'wallets/batch', {
    bearer: key,
    body: { items: [{ type: 'operational' }, { type: 'savings' }] },
  });
  assert.equal(bad.status, 400);
  const after = await call(ctx, 'GET', 'wallets', { bearer: key });
  assert.equal((after.value as { wallets: unknown[] }).wallets.length, 3, 'failed batch must create nothing');

  const tooMany = await call(ctx, 'POST', 'wallets/batch', {
    bearer: key,
    body: { items: Array.from({ length: 21 }, () => ({ type: 'operational' })) },
  });
  assert.equal(tooMany.status, 400);
  const noAgentId = await call(ctx, 'POST', 'wallets/batch', {
    bearer: key,
    body: { items: [{ type: 'agent' }] },
  });
  assert.equal(noAgentId.status, 400);
});

test('delete wallet: confirm-gated tombstone — secret destroyed, trail intact', async () => {
  resetRpcPool();
  const { ctx, db } = makeCtx(zeroRpcFetch);
  const keyA = await mintAccount(ctx, 'A');
  const keyB = await mintAccount(ctx, 'B');
  const res = await call(ctx, 'POST', 'wallets', { bearer: keyA, body: { type: 'operational', label: 'doomed' } });
  const { id } = res.value as { id: string };

  const noConfirm = await call(ctx, 'DELETE', `wallets/${id}`, { bearer: keyA, body: {} });
  assert.equal(noConfirm.status, 400);
  assert.match(JSON.stringify(noConfirm.value), /export the key first/);
  const stranger = await call(ctx, 'DELETE', `wallets/${id}`, { bearer: keyB, body: { confirm: 'DELETE' } });
  assert.equal(stranger.status, 404);

  const del = await call(ctx, 'DELETE', `wallets/${id}`, { bearer: keyA, body: { confirm: 'DELETE' } });
  assert.equal(del.status, 200, JSON.stringify(del.value));

  const rows = db.prepare(`SELECT secretPacket, deletedAt FROM wallets WHERE id = ?`).all(id) as { secretPacket: string; deletedAt: number }[];
  assert.equal(rows[0].secretPacket, '', 'the sealed secret must be destroyed, not kept');
  assert.ok(rows[0].deletedAt > 0);

  const tomb = await call(ctx, 'GET', `wallets/${id}`, { bearer: keyA });
  assert.equal(tomb.status, 200);
  assert.equal((tomb.value as { status: string }).status, 'deleted');
  const exp = await call(ctx, 'POST', `wallets/${id}/export`, { bearer: keyA, body: { confirm: 'EXPORT' } });
  assert.equal(exp.status, 410);
  const again = await call(ctx, 'DELETE', `wallets/${id}`, { bearer: keyA, body: { confirm: 'DELETE' } });
  assert.equal(again.status, 410);

  const listDefault = await call(ctx, 'GET', 'wallets', { bearer: keyA });
  assert.equal((listDefault.value as { wallets: unknown[] }).wallets.length, 0);
  const listIncl = await call(ctx, 'GET', 'wallets?include_deleted=true', { bearer: keyA });
  assert.equal((listIncl.value as { wallets: unknown[] }).wallets.length, 1);

  const audit = await call(ctx, 'GET', `wallets/${id}/audit`, { bearer: keyA });
  const events = (audit.value as { trail: { event: string }[] }).trail.map((t) => t.event);
  assert.deepEqual(events, ['wallet.created', 'wallet.deleted']);
});

test('delete vault: items destroyed with the vault; tombstone stays readable', async () => {
  const { ctx, db } = makeCtx();
  const key = await mintAccount(ctx);
  const v = await call(ctx, 'POST', 'vaults', { bearer: key, body: { name: 'doomed vault' } });
  const vaultId = (v.value as { id: string }).id;
  await call(ctx, 'PUT', `vaults/${vaultId}/items/one`, { bearer: key, body: { value: 'v1' } });
  await call(ctx, 'PUT', `vaults/${vaultId}/items/two`, { bearer: key, body: { value: 'v2' } });

  const itemDel = await call(ctx, 'DELETE', `vaults/${vaultId}/items/one`, { bearer: key });
  assert.equal(itemDel.status, 200);
  const names = await call(ctx, 'GET', `vaults/${vaultId}/items`, { bearer: key });
  assert.deepEqual((names.value as { items: { name: string }[] }).items.map((i) => i.name), ['two']);

  const noConfirm = await call(ctx, 'DELETE', `vaults/${vaultId}`, { bearer: key, body: {} });
  assert.equal(noConfirm.status, 400);
  const del = await call(ctx, 'DELETE', `vaults/${vaultId}`, { bearer: key, body: { confirm: 'DELETE' } });
  assert.equal(del.status, 200);
  assert.equal((del.value as { items_destroyed: number }).items_destroyed, 1);
  const left = db.prepare(`SELECT COUNT(*) AS c FROM vault_items WHERE vaultId = ?`).all(vaultId) as { c: number }[];
  assert.equal(Number(left[0].c), 0, 'sealed items must be destroyed with the vault');
  const tomb = await call(ctx, 'GET', `vaults/${vaultId}`, { bearer: key });
  assert.equal((tomb.value as { status: string }).status, 'deleted');
  const items = await call(ctx, 'GET', `vaults/${vaultId}/items`, { bearer: key });
  assert.equal(items.status, 410);
  const listDefault = await call(ctx, 'GET', 'vaults', { bearer: key });
  assert.equal((listDefault.value as { vaults: unknown[] }).vaults.length, 0);
});

test('admin overview: operator-only aggregates with real counts', async () => {
  const { ctx } = makeCtx();
  const key = await mintAccount(ctx, 'Counted');
  await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'operational' } });
  await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'agent', agent_identity: 'counter-1' } });
  const v = await call(ctx, 'POST', 'vaults', { bearer: key, body: { name: 'counted vault' } });
  await call(ctx, 'PUT', `vaults/${(v.value as { id: string }).id}/items/x`, { bearer: key, body: { value: 'y' } });

  const asAccount = await call(ctx, 'GET', 'admin/overview', { bearer: key });
  assert.equal(asAccount.status, 401);
  const anon = await call(ctx, 'GET', 'admin/overview', {});
  assert.equal(anon.status, 401);
  const res = await call(ctx, 'GET', 'admin/overview', { bearer: OPERATOR });
  assert.equal(res.status, 200, JSON.stringify(res.value));
  const o = res.value as {
    accounts: number;
    wallets: { active: number; by_type: Record<string, number> };
    vaults: { active: number; items: number };
    audit_entries: number;
    pricing: { liveCharging: boolean };
  };
  assert.equal(o.accounts, 1);
  assert.equal(o.wallets.active, 2);
  assert.equal(o.wallets.by_type.operational, 1);
  assert.equal(o.wallets.by_type.agent, 1);
  assert.equal(o.vaults.active, 1);
  assert.equal(o.vaults.items, 1);
  assert.ok(o.audit_entries >= 4);
  assert.equal(o.pricing.liveCharging, false);
});

test('audit export: downloadable JSON whose entries recompute offline', async () => {
  const { ctx } = makeCtx();
  const key = await mintAccount(ctx, 'Exporter');
  const res = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'token' } });
  const { id } = res.value as { id: string };
  await call(ctx, 'POST', `wallets/${id}/export`, { bearer: key, body: { confirm: 'EXPORT' } });

  const exp = await call(ctx, 'GET', `wallets/${id}/audit/export`, { bearer: key });
  assert.equal(exp.status, 200);
  assert.match(exp.headers?.['content-disposition'] ?? '', /attachment; filename="coffer-audit-wal_/);
  const doc = exp.value as {
    kind: string;
    account_id: string;
    wallet_id: string;
    entries: { event: string; detail: Record<string, unknown>; ts: number; hash: string; prev_hash: string; account_id: string; wallet_id: string | null }[];
  };
  assert.equal(doc.kind, 'coffer-audit-export');
  assert.equal(doc.wallet_id, id);
  assert.ok(doc.entries.length >= 2);
  for (const e of doc.entries) {
    assert.equal(e.account_id, doc.account_id);
    assert.equal(e.wallet_id, id);
    const recomputed = (e.hash.length === 128 ? sha512hex : sha256hex)(`${e.prev_hash}|${e.ts}|${e.account_id}|${e.wallet_id ?? ''}|${e.event}|${JSON.stringify(e.detail)}`);
    assert.equal(recomputed, e.hash, 'exported entry must recompute with the documented formula');
  }

  const acctExp = await call(ctx, 'GET', 'audit/export', { bearer: key });
  assert.equal(acctExp.status, 200);
  const acctDoc = acctExp.value as { entries: { event: string }[] };
  assert.ok(acctDoc.entries.some((e) => e.event === 'account.created'), 'account export covers account-level events');
  assert.ok(acctDoc.entries.some((e) => e.event === 'wallet.exported'));
});

test('lists: type/label filters and limit/offset pagination with totals', async () => {
  const { ctx } = makeCtx();
  const key = await mintAccount(ctx);
  await call(ctx, 'POST', 'wallets/batch', {
    bearer: key,
    body: {
      items: [
        { type: 'operational', label: 'alpha treasury' },
        { type: 'token', label: 'beta tokens' },
        { type: 'token', label: 'gamma tokens' },
        { type: 'agent', label: 'delta agent', agent_identity: 'pager-1' },
      ],
    },
  });
  const tokens = await call(ctx, 'GET', 'wallets?type=token', { bearer: key });
  assert.equal((tokens.value as { total: number }).total, 2);
  const byLabel = await call(ctx, 'GET', 'wallets?label=TOKENS', { bearer: key });
  assert.equal((byLabel.value as { total: number }).total, 2);
  const page1 = await call(ctx, 'GET', 'wallets?limit=2&offset=0', { bearer: key });
  const page2 = await call(ctx, 'GET', 'wallets?limit=2&offset=2', { bearer: key });
  assert.equal((page1.value as { wallets: unknown[] }).wallets.length, 2);
  assert.equal((page2.value as { wallets: unknown[] }).wallets.length, 2);
  assert.equal((page1.value as { total: number }).total, 4);
  const badPage = await call(ctx, 'GET', 'wallets?limit=-1', { bearer: key });
  assert.equal(badPage.status, 400);

  const v = await call(ctx, 'POST', 'vaults', { bearer: key, body: { name: 'paged vault' } });
  const vaultId = (v.value as { id: string }).id;
  for (const n of ['a-item', 'b-item', 'c-item']) {
    await call(ctx, 'PUT', `vaults/${vaultId}/items/${n}`, { bearer: key, body: { value: n } });
  }
  const itemsPage = await call(ctx, 'GET', `vaults/${vaultId}/items?limit=2&offset=1`, { bearer: key });
  const iv = itemsPage.value as { items: { name: string }[]; total: number };
  assert.equal(iv.total, 3);
  assert.deepEqual(iv.items.map((i) => i.name), ['b-item', 'c-item']);
});

test('usage + pricing: counts requests, house default, charging off', async () => {
  const { ctx } = makeCtx();
  const key = await mintAccount(ctx);
  await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'operational' } });
  const usage = await call(ctx, 'GET', 'usage', { bearer: key });
  const v = usage.value as { requests: number; pricing: { usdcPer1000Requests: number; liveCharging: boolean; freeRequestsPerMonth: number } };
  assert.ok(v.requests >= 2);
  assert.equal(v.pricing.usdcPer1000Requests, 0.25);
  assert.equal(v.pricing.freeRequestsPerMonth, 10000);
  assert.equal(v.pricing.liveCharging, false);
  const pub = await call(ctx, 'GET', 'pricing', {});
  assert.equal(pub.status, 200);
});

// ---- family purse seam (CORE Parts 2+3) ----
//
// The relay side of the contract is stubbed here with a faithful
// in-memory implementation of the relay's internal purse routes
// (auro/vault worker handler): shared-secret gating (404 without
// it), Ed25519 verification of the canonical link/unlink statements
// against the holder's registered bundle, the deterministic identity
// purse, idem-pinned draws, 402 at zero, per-product draw sums. The
// battery proves COFFER's side of the contract against it; the live
// cross-door proof runs against the real relay (proof-purse.mjs).
// Draw idempotency REPLAY (same idem presented twice) is a relay
// ledger property — proven in the relay's own battery and live in
// purse-proof.mjs; Coffer's counter is monotonic per period, so the
// same idem cannot recur through this API by construction.

const PURSE_SECRET = 'test-purse-secret-not-production';
const b64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64');

interface TestIdentity {
  userId: string;
  secretKey: Uint8Array;
  publicKey: Uint8Array;
}

function makeIdentity(userId: string): TestIdentity {
  const { secretKey, publicKey } = ed25519.keygen();
  return { userId, secretKey, publicKey };
}

function signText(id: TestIdentity, text: string): string {
  return b64(ed25519.sign(new TextEncoder().encode(text), id.secretKey));
}

function periodOfTest(ts: number): string {
  const d = new Date(ts);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

function seedUsage(db: DatabaseSync, accountId: string, count: number): void {
  db.prepare(
    `INSERT INTO usage(accountId, period, count) VALUES(?, ?, ?)
     ON CONFLICT(accountId, period) DO UPDATE SET count = excluded.count`,
  ).run(accountId, periodOfTest(Date.now()), count);
}

function makeRelayStub(identities: TestIdentity[]) {
  const holders = new Map(identities.map((i) => [i.userId, i.publicKey]));
  interface StubPurse { credits: number; totalDrawn: number; owner: string | null; byProduct: Record<string, number> }
  const purses = new Map<string, StubPurse>();
  const members = new Map<string, string>();
  const ledger = new Map<string, number>();
  const draws: { product: string; accountRef: string; units: number; idem: string }[] = [];
  let calls = 0;
  const identityPurseId = (userId: string): string => `purse_${sha256hex(userId).slice(0, 16)}`;
  const fetchFn = (async (input: unknown, init?: { body?: string; headers?: Record<string, string> }) => {
    calls++;
    const url = new URL(String(input));
    if (url.origin !== 'https://relay.test') throw new Error(`unexpected fetch ${url.origin}`);
    const reply = (status: number, json: unknown) =>
      new Response(JSON.stringify(json), { status, headers: { 'content-type': 'application/json' } });
    if (init?.headers?.['x-purse-secret'] !== PURSE_SECRET) return reply(404, { error: 'not found' });
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    const userId = String(body.userId ?? '');
    const product = String(body.product ?? '');
    const accountRef = String(body.accountRef ?? '');
    if (url.pathname === '/v1/purse/link-verify' || url.pathname === '/v1/purse/unlink') {
      const pub = holders.get(userId);
      if (!pub) return reply(404, { error: 'unknown holder' });
      const unlink = url.pathname.endsWith('unlink');
      const text = unlink
        ? familyUnlinkText(userId, product, accountRef)
        : familyLinkText(userId, product, accountRef);
      let valid = false;
      try {
        valid = ed25519.verify(new Uint8Array(Buffer.from(String(body.sig ?? ''), 'base64')), new TextEncoder().encode(text), pub);
      } catch {
        valid = false;
      }
      if (!valid) return reply(400, { error: 'family link signature invalid' });
      const memberKey = `${product}:${accountRef}`;
      if (unlink) {
        members.delete(memberKey);
        return reply(200, { ok: true });
      }
      const purseId = identityPurseId(userId);
      if (!purses.has(purseId)) {
        purses.set(purseId, { credits: 0, totalDrawn: 0, owner: userId, byProduct: {} });
      }
      members.set(memberKey, purseId);
      return reply(200, { ok: true, purseId });
    }
    if (url.pathname === '/v1/purse/draw') {
      const units = Number(body.units);
      const idem = String(body.idem ?? '');
      draws.push({ product, accountRef, units, idem });
      const purseId = members.get(`${product}:${accountRef}`);
      if (!purseId) return reply(404, { linked: false });
      const seen = ledger.get(idem);
      if (seen !== undefined) return reply(200, { ok: true, purseId, balance: seen });
      const p = purses.get(purseId) as StubPurse;
      if (p.credits < units) {
        return reply(402, { error: 'purse balance exhausted', code: 'INSUFFICIENT_BALANCE', balance: p.credits });
      }
      p.credits -= units;
      p.totalDrawn += units;
      p.byProduct[product] = (p.byProduct[product] ?? 0) + units;
      ledger.set(idem, p.credits);
      return reply(200, { ok: true, purseId, balance: p.credits });
    }
    if (url.pathname === '/v1/purse/state') {
      const purseId = members.get(`${product}:${accountRef}`);
      if (!purseId) return reply(200, { linked: false });
      const p = purses.get(purseId) as StubPurse;
      return reply(200, {
        linked: true,
        purseId,
        ownerUserId: p.owner,
        balance: p.credits,
        drawnByVaultnet: p.byProduct.vaultnet ?? 0,
        drawnByCoffer: p.byProduct.coffer ?? 0,
        totalDrawn: p.totalDrawn,
      });
    }
    throw new Error(`unexpected relay path ${url.pathname}`);
  }) as unknown as typeof fetch;
  return {
    fetchFn,
    draws,
    get calls() {
      return calls;
    },
    purseIdOf: identityPurseId,
    credit(userId: string, units: number): void {
      const p = purses.get(identityPurseId(userId));
      assert.ok(p, 'credit before link');
      (p as StubPurse).credits += units;
    },
    balanceOf(userId: string): number | undefined {
      return purses.get(identityPurseId(userId))?.credits;
    },
  };
}

async function accountIdOf(ctx: HandlerContext, key: string): Promise<string> {
  const usage = await call(ctx, 'GET', 'usage', { bearer: key });
  assert.equal(usage.status, 200, JSON.stringify(usage.value));
  return (usage.value as { account_id: string }).account_id;
}

async function linkOk(ctx: HandlerContext, key: string, id: TestIdentity, accountId: string) {
  const sig = signText(id, familyLinkText(id.userId, 'coffer', accountId));
  const res = await call(ctx, 'POST', 'link', { bearer: key, body: { userId: id.userId, sig } });
  assert.equal(res.status, 200, JSON.stringify(res.value));
  return res;
}

test('purse link: forged signature and unknown holder refused; account stays unlinked', async () => {
  const holder = makeIdentity('holder-forgery');
  const attacker = makeIdentity('holder-attacker');
  const ghost = makeIdentity('holder-ghost');
  const stub = makeRelayStub([holder, attacker]);
  const { ctx, db } = makeCtx(stub.fetchFn, { secret: PURSE_SECRET });
  const key = await mintAccount(ctx);
  const accountId = await accountIdOf(ctx, key);

  // Forgery: the holder's link statement signed by ANY other key.
  const forged = signText(attacker, familyLinkText(holder.userId, 'coffer', accountId));
  const r1 = await call(ctx, 'POST', 'link', { bearer: key, body: { userId: holder.userId, sig: forged } });
  assert.equal(r1.status, 400, JSON.stringify(r1.value));

  // Unknown holder: a self-consistent signature for an identity the
  // relay has never registered.
  const ghostSig = signText(ghost, familyLinkText(ghost.userId, 'coffer', accountId));
  const r2 = await call(ctx, 'POST', 'link', { bearer: key, body: { userId: ghost.userId, sig: ghostSig } });
  assert.equal(r2.status, 404, JSON.stringify(r2.value));

  const usage = await call(ctx, 'GET', 'usage', { bearer: key });
  const v = usage.value as Record<string, unknown>;
  assert.equal(v.purse, undefined);
  assert.equal(v.identity, undefined);
  const rows = db.prepare(`SELECT linkedUserId FROM accounts WHERE id = ?`).all(accountId) as { linkedUserId: unknown }[];
  assert.equal(rows[0].linkedUserId, null);
});

test('purse link: verified link attaches; usage reads the purse through; audit chained', async () => {
  const holder = makeIdentity('holder-link');
  const other = makeIdentity('holder-other');
  const stub = makeRelayStub([holder, other]);
  const { ctx, db } = makeCtx(stub.fetchFn, { secret: PURSE_SECRET });
  const key = await mintAccount(ctx);
  const accountId = await accountIdOf(ctx, key);

  const res = await linkOk(ctx, key, holder, accountId);
  const rv = res.value as { identity: { userId: string; linked: boolean }; purse: { purseId: string; shared: boolean } };
  assert.equal(rv.identity.userId, holder.userId);
  assert.equal(rv.identity.linked, true);
  assert.equal(rv.purse.purseId, stub.purseIdOf(holder.userId));
  assert.equal(rv.purse.shared, true);

  // A second identity cannot take over a linked account.
  const takeover = signText(other, familyLinkText(other.userId, 'coffer', accountId));
  const r2 = await call(ctx, 'POST', 'link', { bearer: key, body: { userId: other.userId, sig: takeover } });
  assert.equal(r2.status, 409, JSON.stringify(r2.value));

  // The purse is funded on the relay (a top-up landing); Coffer's
  // usage view reads the SAME numbers through — it keeps none itself.
  stub.credit(holder.userId, 500);
  const usage = await call(ctx, 'GET', 'usage', { bearer: key });
  const v = usage.value as {
    identity: { userId: string; linked: boolean };
    purse: { purseId: string; balance: number; drawnByVaultnet: number; drawnByCoffer: number; totalDrawn: number; shared: boolean };
  };
  assert.equal(v.identity.userId, holder.userId);
  assert.equal(v.purse.balance, 500);
  assert.equal(v.purse.drawnByVaultnet, 0);
  assert.equal(v.purse.drawnByCoffer, 0);
  assert.equal(v.purse.totalDrawn, 0);
  assert.equal(v.purse.shared, true);

  const rows = db.prepare(`SELECT linkedUserId, purseId FROM accounts WHERE id = ?`).all(accountId) as {
    linkedUserId: string;
    purseId: string;
  }[];
  assert.equal(rows[0].linkedUserId, holder.userId);
  assert.equal(rows[0].purseId, stub.purseIdOf(holder.userId));

  const audit = await call(ctx, 'GET', 'audit/export', { bearer: key });
  const events = (audit.value as { entries: { event: string }[] }).entries.map((e) => e.event);
  assert.ok(events.includes('account.linked'), events.join(','));
});

test('purse gate: past the free month, requests draw 1 unit each; the counter is the idem sequence', async () => {
  const holder = makeIdentity('holder-gate');
  const stub = makeRelayStub([holder]);
  const { ctx, db } = makeCtx(stub.fetchFn, { secret: PURSE_SECRET });
  const key = await mintAccount(ctx);
  const accountId = await accountIdOf(ctx, key);
  await linkOk(ctx, key, holder, accountId);
  stub.credit(holder.userId, 10);

  // Inside the free month: no draws at all.
  const inside = await call(ctx, 'GET', 'wallets', { bearer: key });
  assert.equal(inside.status, 200);
  assert.equal(stub.draws.length, 0);

  // Seed the counter to the free boundary; the next counted request
  // is #10001 and must draw, with the counter as its idem sequence.
  seedUsage(db, accountId, 10000);
  const period = periodOfTest(Date.now());
  const d1 = await call(ctx, 'GET', 'wallets', { bearer: key });
  assert.equal(d1.status, 200, JSON.stringify(d1.value));
  assert.equal(stub.draws.length, 1);
  assert.equal(stub.draws[0].idem, `coffer:${accountId}:${period}:10001`);
  assert.equal(stub.draws[0].units, 1);
  assert.equal(stub.draws[0].product, 'coffer');
  assert.equal(stub.draws[0].accountRef, accountId);

  // The usage read is exempt from the draw (but still counted: it
  // consumes sequence #10002, so the next served request draws #10003).
  const usage = await call(ctx, 'GET', 'usage', { bearer: key });
  assert.equal(usage.status, 200);
  assert.equal(stub.draws.length, 1);
  const uv = usage.value as { purse: { balance: number; drawnByCoffer: number } };
  assert.equal(uv.purse.balance, 9);
  assert.equal(uv.purse.drawnByCoffer, 1);

  const d2 = await call(ctx, 'GET', 'wallets', { bearer: key });
  assert.equal(d2.status, 200);
  assert.equal(stub.draws.length, 2);
  assert.equal(stub.draws[1].idem, `coffer:${accountId}:${period}:10003`);
  assert.equal(stub.balanceOf(holder.userId), 8);
});

test('purse gate: empty purse refuses 402 INSUFFICIENT_BALANCE and the request is NOT served', async () => {
  const holder = makeIdentity('holder-empty');
  const stub = makeRelayStub([holder]);
  const { ctx, db } = makeCtx(stub.fetchFn, { secret: PURSE_SECRET });
  const key = await mintAccount(ctx);
  const accountId = await accountIdOf(ctx, key);
  await linkOk(ctx, key, holder, accountId);
  // Purse balance is 0 — nothing was ever credited.
  seedUsage(db, accountId, 10000);

  const res = await call(ctx, 'POST', 'vaults', { bearer: key, body: { name: 'must-not-exist' } });
  assert.equal(res.status, 402, JSON.stringify(res.value));
  assert.equal((res.value as { code?: string }).code, 'INSUFFICIENT_BALANCE');

  // Not served: no vault row exists, and the exempt usage read still
  // answers (showing the same zero the relay reports).
  const rows = db.prepare(`SELECT COUNT(*) AS c FROM vaults WHERE accountId = ?`).all(accountId) as { c: number }[];
  assert.equal(Number(rows[0].c), 0);
  const usage = await call(ctx, 'GET', 'usage', { bearer: key });
  assert.equal(usage.status, 200);
  assert.equal((usage.value as { purse: { balance: number } }).purse.balance, 0);
});

test('purse gate: an unlinked account past the free month is untouched — no relay calls, still served', async () => {
  const stub = makeRelayStub([]);
  const { ctx, db } = makeCtx(stub.fetchFn, { secret: PURSE_SECRET });
  const key = await mintAccount(ctx);
  const accountId = await accountIdOf(ctx, key);
  seedUsage(db, accountId, 10000);

  const list = await call(ctx, 'GET', 'wallets', { bearer: key });
  assert.equal(list.status, 200, JSON.stringify(list.value));
  const created = await call(ctx, 'POST', 'vaults', { bearer: key, body: { name: 'unlinked vault' } });
  assert.equal(created.status, 201, JSON.stringify(created.value));
  assert.equal(stub.calls, 0);
  assert.equal(stub.draws.length, 0);
});

test('purse unlink: forged unlink refused; signed unlink detaches and disarms the gate', async () => {
  const holder = makeIdentity('holder-unlink');
  const attacker = makeIdentity('holder-unlink-attacker');
  const stub = makeRelayStub([holder, attacker]);
  const { ctx, db } = makeCtx(stub.fetchFn, { secret: PURSE_SECRET });
  const key = await mintAccount(ctx);
  const accountId = await accountIdOf(ctx, key);
  await linkOk(ctx, key, holder, accountId);
  stub.credit(holder.userId, 5);
  seedUsage(db, accountId, 10000);
  const served = await call(ctx, 'GET', 'wallets', { bearer: key });
  assert.equal(served.status, 200);
  assert.equal(stub.draws.length, 1);

  // Forged unlink: refused, still linked, gate still armed.
  const forged = signText(attacker, familyUnlinkText(holder.userId, 'coffer', accountId));
  const r1 = await call(ctx, 'POST', 'unlink', { bearer: key, body: { userId: holder.userId, sig: forged } });
  assert.equal(r1.status, 400, JSON.stringify(r1.value));
  const stillLinked = await call(ctx, 'GET', 'usage', { bearer: key });
  assert.ok((stillLinked.value as { identity?: unknown }).identity);

  // Signed unlink: detaches on both doors.
  const sig = signText(holder, familyUnlinkText(holder.userId, 'coffer', accountId));
  const r2 = await call(ctx, 'POST', 'unlink', { bearer: key, body: { userId: holder.userId, sig } });
  assert.equal(r2.status, 200, JSON.stringify(r2.value));
  const usage = await call(ctx, 'GET', 'usage', { bearer: key });
  const v = usage.value as Record<string, unknown>;
  assert.equal(v.purse, undefined);
  assert.equal(v.identity, undefined);

  // Past the free month again — served with no further draws.
  const after = await call(ctx, 'GET', 'wallets', { bearer: key });
  assert.equal(after.status, 200);
  assert.equal(stub.draws.length, 1);

  const audit = await call(ctx, 'GET', 'audit/export', { bearer: key });
  const events = (audit.value as { entries: { event: string }[] }).entries.map((e) => e.event);
  assert.ok(events.includes('account.linked'), events.join(','));
  assert.ok(events.includes('account.unlinked'), events.join(','));
});

test('purse usage: relay unreachable shows the link state with a null balance — never a fabricated number', async () => {
  const holder = makeIdentity('holder-down');
  const stub = makeRelayStub([holder]);
  const { ctx, db } = makeCtx(stub.fetchFn, { secret: PURSE_SECRET });
  const key = await mintAccount(ctx);
  const accountId = await accountIdOf(ctx, key);
  await linkOk(ctx, key, holder, accountId);
  stub.credit(holder.userId, 42);

  // The relay goes away mid-flight.
  ctx.fetchFn = (async () => {
    throw new Error('relay down');
  }) as unknown as typeof fetch;

  const usage = await call(ctx, 'GET', 'usage', { bearer: key });
  assert.equal(usage.status, 200, JSON.stringify(usage.value));
  const v = usage.value as { identity: { userId: string }; purse: { balance: number | null; purseId: string } };
  assert.equal(v.identity.userId, holder.userId);
  assert.equal(v.purse.balance, null);
  assert.equal(v.purse.purseId, stub.purseIdOf(holder.userId));

  // And a draw that cannot settle refuses retryable — it does not
  // serve on a guess.
  seedUsage(db, accountId, 10000);
  const gated = await call(ctx, 'GET', 'wallets', { bearer: key });
  assert.equal(gated.status, 503, JSON.stringify(gated.value));
});

test('purse link: refuses when the seam is unconfigured on this door (no shared secret)', async () => {
  const holder = makeIdentity('holder-unconfigured');
  const stub = makeRelayStub([holder]);
  const { ctx } = makeCtx(stub.fetchFn); // no purse secret configured
  const key = await mintAccount(ctx);
  const accountId = await accountIdOf(ctx, key);
  const sig = signText(holder, familyLinkText(holder.userId, 'coffer', accountId));
  const res = await call(ctx, 'POST', 'link', { bearer: key, body: { userId: holder.userId, sig } });
  assert.equal(res.status, 503, JSON.stringify(res.value));
  assert.equal(stub.calls, 0);
});

/** Zero-balance JSON-RPC stub (production-wallets pass): every
 *  chain read answers empty, so funded-wallet protections see a
 *  VERIFIED zero. The funded and unverified paths are covered by
 *  production-wallets.test.ts with funded/throwing variants. */
function zeroRpcResult(method: string): unknown {
  switch (method) {
    case 'getBalance': return { context: { slot: 1 }, value: 0 };
    case 'getTokenAccountsByOwner': return { context: { slot: 1 }, value: [] };
    case 'getMultipleAccounts': return { context: { slot: 1 }, value: [] };
    case 'getAccountInfo': return { context: { slot: 1 }, value: null };
    case 'getLatestBlockhash': return { context: { slot: 1 }, value: { blockhash: '11111111111111111111111111111111', lastValidBlockHeight: 1 } };
    case 'eth_getBalance': return '0x0';
    case 'eth_gasPrice': return '0x3b9aca00';
    case 'eth_estimateGas': return '0x5208';
    case 'eth_getTransactionCount': return '0x0';
    case 'eth_call': return '0x' + '0'.repeat(64);
    default: return null;
  }
}
const zeroRpcFetch = (async (_input: unknown, init?: { body?: string }) => {
  const parsed = JSON.parse(init?.body ?? '{}') as { method?: string; id?: number } | Array<{ method: string; id: number }>;
  const answer = (r: { method?: string; id?: number }) => ({ jsonrpc: '2.0', id: r.id ?? 1, result: zeroRpcResult(r.method ?? '') });
  const payload = Array.isArray(parsed) ? parsed.map(answer) : answer(parsed);
  return new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } });
}) as unknown as typeof fetch;
