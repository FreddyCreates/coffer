// Coffer Program Launch Engine — BPF Upgradeable Loader v3, owner policy,
// double mainnet guard, resumable chunked jobs, and launch receipts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import {
  handleApi,
  initSchema,
  type HandlerContext,
  type SqlExec,
  type ApiRequest,
} from '../src/handler.js';
import {
  KNOWN_GENESIS_HASHES,
  mainnetConfirmPhrase,
  deriveProgramDataAddress,
} from '../src/program-launch.js';
import { b64, generateSolanaKeypair, base58Encode } from '../src/crypto.js';

const MASTER = 'test-master-secret-program-launch';
const OPERATOR = 'test-operator-key-program-launch';

function makeFakeElf(size: number, machine = 247): Uint8Array {
  const buf = new Uint8Array(size);
  buf[0] = 0x7f;
  buf[1] = 0x45; // E
  buf[2] = 0x4c; // L
  buf[3] = 0x46; // F
  buf[4] = 2; // 64-bit
  buf[5] = 1; // little-endian
  new DataView(buf.buffer).setUint16(18, machine, true);
  for (let i = 64; i < size; i += 1) buf[i] = (i * 31) & 0xff;
  return buf;
}

interface MockRpcState {
  genesisByNet: Record<string, string>;
  balanceLamports: number;
  txCount: number;
  methods: string[];
  failNextSend?: boolean;
}

function makeCtx(rpcState: MockRpcState): { ctx: HandlerContext; db: DatabaseSync } {
  const db = new DatabaseSync(':memory:');
  const sql: SqlExec = {
    exec(statement: string, ...params: unknown[]) {
      const stmt = db.prepare(statement);
      const rows = stmt.all(...(params as never[])) as Record<string, unknown>[];
      return { toArray: () => rows };
    },
  };
  initSchema(sql);

  const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const isDevnet = url.includes('devnet');
    const net = isDevnet ? 'devnet' : 'mainnet-beta';
    const raw = typeof init?.body === 'string' ? JSON.parse(init.body) : {};
    const handleOne = (req: { id?: number; method: string; params?: unknown[] }) => {
      rpcState.methods.push(req.method);
      if (req.method === 'getGenesisHash') {
        return { jsonrpc: '2.0', id: req.id ?? 1, result: rpcState.genesisByNet[net] };
      }
      if (req.method === 'getMinimumBalanceForRentExemption') {
        const space = Number(req.params?.[0] ?? 0);
        return { jsonrpc: '2.0', id: req.id ?? 1, result: (space + 128) * 6960 };
      }
      if (req.method === 'getLatestBlockhash') {
        const bh = base58Encode(new Uint8Array(32).fill(7));
        return { jsonrpc: '2.0', id: req.id ?? 1, result: { context: { slot: 100 }, value: { blockhash: bh, lastValidBlockHeight: 999 } } };
      }
      if (req.method === 'getBalance') {
        return { jsonrpc: '2.0', id: req.id ?? 1, result: { context: { slot: 101 }, value: rpcState.balanceLamports } };
      }
      if (req.method === 'sendTransaction') {
        rpcState.txCount += 1;
        rpcState.balanceLamports = Math.max(0, rpcState.balanceLamports - 5000);
        const sigBytes = new Uint8Array(64).fill((rpcState.txCount % 250) + 1);
        return { jsonrpc: '2.0', id: req.id ?? 1, result: base58Encode(sigBytes) };
      }
      if (req.method === 'getSignatureStatuses') {
        return {
          jsonrpc: '2.0',
          id: req.id ?? 1,
          result: {
            context: { slot: 102 },
            value: [{ slot: 102, confirmations: 1, err: rpcState.failNextSend ? { InstructionError: [0, 'Custom'] } : null, confirmationStatus: 'confirmed' }],
          },
        };
      }
      return { jsonrpc: '2.0', id: req.id ?? 1, result: null };
    };
    const payload = Array.isArray(raw) ? raw.map(handleOne) : handleOne(raw);
    return new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;

  return {
    ctx: {
      sql,
      masterSecret: MASTER,
      operatorKey: OPERATOR,
      fetchFn: mockFetch,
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
  opts: { bearer?: string | null; body?: unknown; idempotencyKey?: string } = {},
) {
  const [pathPart, queryPart] = path.split('?');
  const segments = pathPart.split('/').filter((s) => s !== '');
  const query: Record<string, string> = {};
  if (queryPart) for (const [k, v] of new URLSearchParams(queryPart)) query[k] = v;
  const req: ApiRequest = {
    method,
    segments,
    body: opts.body ?? null,
    bearer: opts.bearer === undefined ? null : opts.bearer,
    ip: '203.0.113.55',
    query,
    idempotencyKey: opts.idempotencyKey ?? null,
  };
  return await handleApi(ctx, req);
}

async function bootstrapAccountAndWallet(ctx: HandlerContext, network: 'devnet' | 'mainnet-beta' = 'devnet', type = 'operational') {
  const su = await call(ctx, 'POST', '/signup', { body: { name: `launch-test-${network}` } });
  assert.equal(su.status, 201);
  const apiKey = (su.value as { api_key: string }).api_key;
  const w = await call(ctx, 'POST', '/wallets', {
    bearer: apiKey,
    body: { type, network, label: `deployer-${network}` },
  });
  assert.equal(w.status, 201);
  const wallet = (w.value as { wallet?: { id: string; address: string }; id?: string; address?: string });
  const id = wallet.wallet?.id ?? wallet.id!;
  const address = wallet.wallet?.address ?? wallet.address!;
  const wp = await call(ctx, 'PATCH', `/wallets/${id}/policy`, {
    bearer: apiKey,
    body: { spend_cap_raw: '20000000000' },
  });
  assert.equal(wp.status, 200);
  return { apiKey, walletId: id, address };
}

test('program-launch: estimate validates ELF, computes rent & flags large 368KB ELF as chunked', async () => {
  const rpcState: MockRpcState = {
    genesisByNet: { ...KNOWN_GENESIS_HASHES },
    balanceLamports: 10_000_000_000,
    txCount: 0,
    methods: [],
  };
  const { ctx } = makeCtx(rpcState);
  const { apiKey, walletId } = await bootstrapAccountAndWallet(ctx, 'devnet');

  // Invalid ELF rejected
  const bad = await call(ctx, 'POST', `/wallets/${walletId}/estimate`, {
    bearer: apiKey,
    body: { network: 'devnet', elfBase64: b64(new Uint8Array(100)) },
  });
  assert.equal(bad.status, 400);
  assert.equal((bad.value as { code: string }).code, 'INVALID_ELF');

  // 368,464-byte ELF (exact kiln_escrow size)
  const bigElf = makeFakeElf(368_464);
  const est = await call(ctx, 'POST', `/wallets/${walletId}/estimate`, {
    bearer: apiKey,
    body: { network: 'devnet', elfBase64: b64(bigElf), maxDataLen: 368_464 },
  });
  assert.equal(est.status, 200);
  const v = est.value as Record<string, unknown>;
  assert.equal(v.elfBytes, 368_464);
  assert.equal(v.chunkCount, 410);
  assert.equal(v.requiresChunkedJob, true);
  assert.equal(v.genesisHash, KNOWN_GENESIS_HASHES.devnet);
  assert.ok(BigInt(String(v.peakRequiredLamports)) > 0n);
});

test('program-launch: default-deny without policy, then single-shot small ELF deploy + idempotency + receipts', async () => {
  const rpcState: MockRpcState = {
    genesisByNet: { ...KNOWN_GENESIS_HASHES },
    balanceLamports: 5_000_000_000,
    txCount: 0,
    methods: [],
  };
  const { ctx } = makeCtx(rpcState);
  const { apiKey, walletId, address } = await bootstrapAccountAndWallet(ctx, 'devnet');
  const smallElf = makeFakeElf(2_000); // 3 chunks -> fits in one step

  // Refused before policy is configured
  const noPol = await call(ctx, 'POST', `/wallets/${walletId}/deploy`, {
    bearer: apiKey,
    body: { network: 'devnet', operationId: 'op-small-001', elfBase64: b64(smallElf) },
  });
  assert.equal(noPol.status, 403);
  assert.equal((noPol.value as { code: string }).code, 'PROGRAM_POLICY_REQUIRED');

  // Set devnet policy
  const setPol = await call(ctx, 'POST', `/wallets/${walletId}/deploy-policy`, {
    bearer: apiKey,
    body: {
      policyId: 'pol-devnet-1',
      allowedNetworks: ['devnet'],
      allowedActions: ['deploy', 'upgrade', 'set-authority', 'close-buffer'],
      maxSolPerOpLamports: '3000000000',
      expires: Math.floor(Date.now() / 1000) + 3600,
      allowMainnet: false,
    },
  });
  assert.equal(setPol.status, 200);

  // Deploy small ELF -> completes in 1 request (200 LaunchReceipt)
  const dep = await call(ctx, 'POST', `/wallets/${walletId}/deploy`, {
    bearer: apiKey,
    body: { network: 'devnet', operationId: 'op-small-001', elfBase64: b64(smallElf) },
  });
  assert.equal(dep.status, 200);
  const receipt = dep.value as Record<string, unknown>;
  assert.equal(receipt.schema, 'coffer.launch-receipt.v1');
  assert.equal(receipt.operationId, 'op-small-001');
  assert.equal(receipt.wallet, address);
  assert.equal(receipt.network, 'devnet');
  assert.equal(receipt.programDataAddress, deriveProgramDataAddress(String(receipt.programId)));
  assert.ok(typeof receipt.signature === 'string' && receipt.signature.length > 30);
  const txAfterFirst = rpcState.txCount;
  assert.equal(txAfterFirst, 5); // 1 create buffer + 3 writes + 1 deploy

  // Idempotent retry returns same receipt without broadcasting any tx
  const retry = await call(ctx, 'POST', `/wallets/${walletId}/deploy`, {
    bearer: apiKey,
    body: { network: 'devnet', operationId: 'op-small-001', elfBase64: b64(smallElf) },
  });
  assert.equal(retry.status, 200);
  assert.equal((retry.value as Record<string, unknown>).signature, receipt.signature);
  assert.equal(rpcState.txCount, txAfterFirst);

  // Receipt retrievable via GET
  const getRec = await call(ctx, 'GET', `/wallets/${walletId}/launch-receipts/op-small-001`, { bearer: apiKey });
  assert.equal(getRec.status, 200);
  assert.equal((getRec.value as Record<string, unknown>).programId, receipt.programId);
});

test('program-launch: large ELF resumable chunked job advances via /step and wipes secrets on completion', async () => {
  const rpcState: MockRpcState = {
    genesisByNet: { ...KNOWN_GENESIS_HASHES },
    balanceLamports: 10_000_000_000,
    txCount: 0,
    methods: [],
  };
  const { ctx, db } = makeCtx(rpcState);
  const { apiKey, walletId } = await bootstrapAccountAndWallet(ctx, 'devnet');

  await call(ctx, 'POST', `/wallets/${walletId}/deploy-policy`, {
    bearer: apiKey,
    body: {
      policyId: 'pol-chunked-1',
      allowedNetworks: ['devnet'],
      maxSolPerOpLamports: '8000000000',
      expires: Math.floor(Date.now() / 1000) + 3600,
    },
  });

  // 25,000 bytes = 28 chunks at 900B/chunk; with maxChunksPerStep=10 -> 3 steps (10, 10, 8+finalize)
  const medElf = makeFakeElf(25_000);
  const start = await call(ctx, 'POST', `/wallets/${walletId}/deploy`, {
    bearer: apiKey,
    body: { network: 'devnet', operationId: 'op-chunked-001', elfBase64: b64(medElf), maxChunksPerStep: 10 },
  });
  assert.equal(start.status, 202);
  const job1 = start.value as Record<string, unknown>;
  assert.equal(job1.status, 'in_progress');
  assert.equal(job1.writtenChunks, 10);
  assert.equal(job1.totalChunks, 28);
  const jobId = String(job1.jobId);

  // Step 2: 10 -> 20
  const step2 = await call(ctx, 'POST', `/wallets/${walletId}/launch-jobs/${jobId}/step`, {
    bearer: apiKey,
    body: { maxChunksPerStep: 10 },
  });
  assert.equal(step2.status, 202);
  assert.equal((step2.value as Record<string, unknown>).writtenChunks, 20);

  // Step 3: 20 -> 28 + DeployWithMaxDataLen -> 200 LaunchReceipt
  const step3 = await call(ctx, 'POST', `/wallets/${walletId}/launch-jobs/${jobId}/step`, {
    bearer: apiKey,
    body: { maxChunksPerStep: 10 },
  });
  assert.equal(step3.status, 200);
  const receipt = step3.value as Record<string, unknown>;
  assert.equal(receipt.operationId, 'op-chunked-001');
  assert.equal(receipt.jobId, jobId);

  // Verify sealed program secret and ELF payload were wiped from SQLite
  const row = db.prepare('SELECT status, programSecretPacket, elfBase64 FROM program_launch_jobs WHERE jobId = ?').all(jobId)[0] as Record<string, unknown>;
  assert.equal(row.status, 'completed');
  assert.equal(row.programSecretPacket, null);
  assert.equal(row.elfBase64, null);
});

test('program-launch: double mainnet guard blocks policy=false and wrong confirm phrase, allows exact match', async () => {
  const rpcState: MockRpcState = {
    genesisByNet: { ...KNOWN_GENESIS_HASHES },
    balanceLamports: 10_000_000_000,
    txCount: 0,
    methods: [],
  };
  const { ctx } = makeCtx(rpcState);
  const { apiKey, walletId, address } = await bootstrapAccountAndWallet(ctx, 'mainnet-beta');
  const elf = makeFakeElf(1_500);

  // Policy includes mainnet-beta in allowedNetworks but allowMainnet=false -> Guard 1 refuses
  await call(ctx, 'POST', `/wallets/${walletId}/deploy-policy`, {
    bearer: apiKey,
    body: {
      policyId: 'pol-main-no',
      allowedNetworks: ['mainnet-beta'],
      maxSolPerOpLamports: '5000000000',
      expires: Math.floor(Date.now() / 1000) + 3600,
      allowMainnet: false,
    },
  });
  const g1 = await call(ctx, 'POST', `/wallets/${walletId}/deploy`, {
    bearer: apiKey,
    body: { network: 'mainnet-beta', operationId: 'op-mainnet-001', elfBase64: b64(elf) },
  });
  assert.equal(g1.status, 403);
  assert.equal((g1.value as { code: string }).code, 'MAINNET_POLICY_GUARD_DENIED');

  // Enable allowMainnet=true, omit confirmMainnetDeploy -> Guard 2 refuses
  await call(ctx, 'POST', `/wallets/${walletId}/deploy-policy`, {
    bearer: apiKey,
    body: {
      policyId: 'pol-main-yes',
      allowedNetworks: ['mainnet-beta'],
      maxSolPerOpLamports: '5000000000',
      expires: Math.floor(Date.now() / 1000) + 3600,
      allowMainnet: true,
    },
  });
  const g2 = await call(ctx, 'POST', `/wallets/${walletId}/deploy`, {
    bearer: apiKey,
    body: { network: 'mainnet-beta', operationId: 'op-mainnet-001', elfBase64: b64(elf), confirmMainnetDeploy: 'WRONG' },
  });
  assert.equal(g2.status, 403);
  assert.equal((g2.value as { code: string }).code, 'MAINNET_CONFIRM_GUARD_DENIED');

  // Exact confirm phrase passes both guards
  const ok = await call(ctx, 'POST', `/wallets/${walletId}/deploy`, {
    bearer: apiKey,
    body: {
      network: 'mainnet-beta',
      operationId: 'op-mainnet-001',
      elfBase64: b64(elf),
      confirmMainnetDeploy: mainnetConfirmPhrase('op-mainnet-001', address),
    },
  });
  assert.equal(ok.status, 200);
  assert.equal((ok.value as Record<string, unknown>).network, 'mainnet-beta');
});

test('program-launch: upgrade, set-authority (immutable), close-buffer, abort, and genesis mismatch guard', async () => {
  const rpcState: MockRpcState = {
    genesisByNet: { ...KNOWN_GENESIS_HASHES },
    balanceLamports: 10_000_000_000,
    txCount: 0,
    methods: [],
  };
  const { ctx } = makeCtx(rpcState);
  const { apiKey, walletId } = await bootstrapAccountAndWallet(ctx, 'devnet');
  const prog = generateSolanaKeypair().address;
  const buf = generateSolanaKeypair().address;

  await call(ctx, 'POST', `/wallets/${walletId}/deploy-policy`, {
    bearer: apiKey,
    body: {
      policyId: 'pol-ops-1',
      allowedNetworks: ['devnet'],
      allowedActions: ['deploy', 'upgrade', 'set-authority', 'close-buffer'],
      maxSolPerOpLamports: '5000000000',
      expires: Math.floor(Date.now() / 1000) + 3600,
      programAllowlist: [prog],
    },
  });

  // Upgrade allowlisted program succeeds
  const upg = await call(ctx, 'POST', `/wallets/${walletId}/upgrade`, {
    bearer: apiKey,
    body: { network: 'devnet', operationId: 'op-upg-0001', programId: prog, elfBase64: b64(makeFakeElf(1_200)) },
  });
  assert.equal(upg.status, 200);
  assert.equal((upg.value as Record<string, unknown>).action, 'upgrade');

  // Upgrade non-allowlisted program refused
  const otherProg = generateSolanaKeypair().address;
  const denied = await call(ctx, 'POST', `/wallets/${walletId}/upgrade`, {
    bearer: apiKey,
    body: { network: 'devnet', operationId: 'op-upg-0002', programId: otherProg, elfBase64: b64(makeFakeElf(1_200)) },
  });
  assert.equal(denied.status, 403);
  assert.equal((denied.value as { code: string }).code, 'PROGRAM_POLICY_ALLOWLIST_DENIED');

  // Set authority to null (immutable)
  const auth = await call(ctx, 'POST', `/wallets/${walletId}/authority`, {
    bearer: apiKey,
    body: { network: 'devnet', operationId: 'op-auth-001', programId: prog, newAuthority: null },
  });
  assert.equal(auth.status, 200);
  assert.equal((auth.value as Record<string, unknown>).upgradeAuthority, null);

  // Close buffer
  const close = await call(ctx, 'POST', `/wallets/${walletId}/close-buffer`, {
    bearer: apiKey,
    body: { network: 'devnet', operationId: 'op-close-001', bufferAddress: buf },
  });
  assert.equal(close.status, 200);
  assert.equal((close.value as Record<string, unknown>).bufferAddress, buf);

  // Abort an in-progress chunked job
  const deferred = await call(ctx, 'POST', `/wallets/${walletId}/deploy`, {
    bearer: apiKey,
    body: { network: 'devnet', operationId: 'op-abort-001', elfBase64: b64(makeFakeElf(10_000)), chunked: true, deferFirstStep: true },
  });
  assert.equal(deferred.status, 202);
  const abortJobId = String((deferred.value as Record<string, unknown>).jobId);
  const aborted = await call(ctx, 'POST', `/wallets/${walletId}/launch-jobs/${abortJobId}/abort`, { bearer: apiKey });
  assert.equal(aborted.status, 200);
  assert.equal((aborted.value as Record<string, unknown>).status, 'aborted');

  // Genesis mismatch refuses before signing
  rpcState.genesisByNet.devnet = 'WrongGenesisHash1111111111111111111111111111';
  const badGen = await call(ctx, 'POST', `/wallets/${walletId}/estimate`, {
    bearer: apiKey,
    body: { network: 'devnet', elfBase64: b64(makeFakeElf(1_000)) },
  });
  assert.equal(badGen.status, 502);
  assert.equal((badGen.value as { code: string }).code, 'RPC_GENESIS_MISMATCH');
});

test('program-launch: insufficient SOL balance refuses with 402 before creating buffer', async () => {
  const rpcState: MockRpcState = {
    genesisByNet: { ...KNOWN_GENESIS_HASHES },
    balanceLamports: 1_000, // far below rent
    txCount: 0,
    methods: [],
  };
  const { ctx } = makeCtx(rpcState);
  const { apiKey, walletId } = await bootstrapAccountAndWallet(ctx, 'devnet');

  await call(ctx, 'POST', `/wallets/${walletId}/deploy-policy`, {
    bearer: apiKey,
    body: {
      policyId: 'pol-bal-1',
      allowedNetworks: ['devnet'],
      maxSolPerOpLamports: '5000000000',
      expires: Math.floor(Date.now() / 1000) + 3600,
    },
  });

  const res = await call(ctx, 'POST', `/wallets/${walletId}/deploy`, {
    bearer: apiKey,
    body: { network: 'devnet', operationId: 'op-lowbal-01', elfBase64: b64(makeFakeElf(2_000)) },
  });
  assert.equal(res.status, 402);
  assert.equal((res.value as { code: string }).code, 'INSUFFICIENT_LAUNCH_BALANCE');
  assert.equal(rpcState.txCount, 0);
});
