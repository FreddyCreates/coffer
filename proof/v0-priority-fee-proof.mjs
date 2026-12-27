// v0 + priority-fee LIVE PROOF (2026-12-24, legacy-audit item 2):
// the real handler from dist-test, the real global fetch, a real
// devnet wallet funded from the house devnet fee-payer keypair,
// and two legs read back from the chain itself:
//   A. network-priced (priority_fee: true) — devnet is normally
//      uncongested, so the honest expected answer is price 0 /
//      included:false; the leg passes on a coherent fee block
//      either way (a nonzero read must carry matching math).
//   B. caller-priced congestion shape — priority_fee_micro_
//      lamports 200,000 (0.2 lamports/CU): the quote must name
//      200 lamports (1,000 CU native limit), the signed+submitted
//      build must land, and getTransaction must read back a v0
//      transaction whose ComputeBudget SetComputeUnitPrice data
//      is exactly 200,000 and whose meta.fee is exactly 5,200
//      (5,000 base + 200 priority) — the fee the quote named.
// Run after `npm test` has compiled dist-test:
//   source ~/workspace/reach/.egress-proxy.env
//   NODE_USE_ENV_PROXY=1 NO_PROXY=127.0.0.1,localhost \
//     node proof/v0-priority-fee-proof.mjs
// Prints a JSON summary; exit 0 only when every leg passes.
import { DatabaseSync } from 'node:sqlite';
import { rmSync, readFileSync } from 'node:fs';
import { handleApi, initSchema, resetRpcPool, clearBalanceCache } from '../dist-test/src/handler.js';
import {
  buildSolanaNativeTransferTx,
  signSolanaTransaction,
  parseSolanaTransaction,
  solanaMessageInstructions,
  base58Encode,
  base58Decode,
} from '../dist-test/src/crypto.js';

const OPERATOR = 'proof-operator-token';
const DEVNET_RPC = 'https://api.devnet.solana.com';
const FUNDER_KEYPAIR = `${process.env.HOME}/workspace/coffer-test-token/keys/fee-payer.json`;
const FUNDER = '6QX4bVAoZmhNnusKocCtbTudHBeCuy5bsb9byrxsAz4B';
const CALLER_PRICE = 200_000; // microLamports per CU
const EXPECTED_PRIORITY_LAMPORTS = 200; // ceil(1,000 CU × 200,000 / 1e6)
const EXPECTED_META_FEE = 5_200; // 5,000 base + 200 priority
const summary = { legs: {}, ok: false };
const note = (leg, value) => { summary.legs[leg] = value; console.log(`[proof] ${leg}:`, typeof value === 'string' ? value : JSON.stringify(value)); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

resetRpcPool(); clearBalanceCache();
const dbPath = `/tmp/v0-proof-${Date.now()}.db`;
rmSync(dbPath, { force: true });
const db = new DatabaseSync(dbPath);
const sql = {
  exec: (query, ...params) => {
    const stmt = db.prepare(query);
    const isRead = /^\s*(SELECT|WITH|PRAGMA)/i.test(query);
    const rows = isRead || /\bRETURNING\b/i.test(query) ? stmt.all(...params) : (stmt.run(...params), []);
    return { toArray: () => rows };
  },
};
initSchema(sql);
const ctx = { sql, masterSecret: 'proof-master-secret', operatorKey: OPERATOR, fetchFn: fetch, dekCache: new Map(), purseSecret: '', relayUrl: '' };

async function call(method, path, { body = null, bearer = OPERATOR } = {}) {
  return handleApi(ctx, {
    method, segments: path.split('/').filter(Boolean), body, bearer,
    ip: '127.0.0.1', query: {}, idempotencyKey: null,
  });
}
async function rpc(method, params) {
  const r = await fetch(DEVNET_RPC, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const j = await r.json();
  if (j.error) throw new Error(`${method}: ${JSON.stringify(j.error)}`);
  return j.result;
}
async function confirm(sig, label) {
  for (let i = 0; i < 30; i++) {
    const st = await rpc('getSignatureStatuses', [[sig]]);
    const s = st?.value?.[0];
    if (s && (s.confirmationStatus === 'confirmed' || s.confirmationStatus === 'finalized')) {
      if (s.err) throw new Error(`${label} landed with an error: ${JSON.stringify(s.err)}`);
      return true;
    }
    await sleep(3000);
  }
  throw new Error(`${label} did not confirm in 90s`);
}

try {
  // 1. Account + devnet wallet through the real doors.
  const keys = await call('POST', 'keys', { body: { account: 'V0 Proof' } });
  if (keys.status !== 201) throw new Error(`keys: ${keys.status} ${JSON.stringify(keys.value)}`);
  const accountKey = keys.value.api_key;
  const w = await call('POST', 'wallets', {
    bearer: accountKey,
    body: { type: 'trading', network: 'devnet', acknowledge_unprotected: true, policy: { spend_cap_raw: '25000000' } },
  });
  if (w.status !== 201) throw new Error(`wallet: ${w.status} ${JSON.stringify(w.value)}`);
  const wallet = w.value;
  note('wallet', { id: wallet.id, address: wallet.address, network: 'devnet' });

  // 2. Fund the wallet 0.05 devnet SOL from the house fee payer —
  // a plain legacy build (explicit version pin), signed locally,
  // submitted direct.
  const bh = await rpc('getLatestBlockhash', []);
  const funderSecret = new Uint8Array(JSON.parse(readFileSync(FUNDER_KEYPAIR, 'utf8')));
  const fundTx = buildSolanaNativeTransferTx({
    from: FUNDER, to: wallet.address, lamports: 50_000_000n,
    blockhash: bh.value.blockhash, version: 'legacy',
  });
  const fundSigned = signSolanaTransaction(funderSecret, fundTx);
  const fundSig = await rpc('sendTransaction', [fundSigned.signedTransaction, { encoding: 'base64' }]);
  await confirm(fundSig, 'funding transfer');
  const bal = await rpc('getBalance', [wallet.address]);
  note('funded', { signature: fundSig, lamports: bal.value });

  // 3. Leg A — the network-priced quote.
  const quoteA = await call('POST', `wallets/${wallet.id}/transfer/quote`, {
    bearer: accountKey, body: { to: FUNDER, amount: '1000000', priority_fee: true },
  });
  if (quoteA.status !== 200) throw new Error(`quote A: ${quoteA.status} ${JSON.stringify(quoteA.value)}`);
  const pfA = quoteA.value.fee.priority_fee;
  if (!pfA || pfA.source !== 'network') throw new Error(`quote A fee block incoherent: ${JSON.stringify(quoteA.value.fee)}`);
  if (pfA.included) {
    const expect = Math.ceil((pfA.compute_unit_limit * pfA.micro_lamports_per_cu) / 1_000_000);
    if (pfA.lamports !== expect || quoteA.value.fee.lamports !== 5000 + expect) {
      throw new Error(`quote A math mismatch: ${JSON.stringify(pfA)}`);
    }
  } else if (pfA.lamports !== 0 || quoteA.value.fee.lamports !== 5000) {
    throw new Error(`quote A zero-price shape wrong: ${JSON.stringify(pfA)}`);
  }
  note('legA_network_priced', { micro_lamports_per_cu: pfA.micro_lamports_per_cu, lamports: pfA.lamports, included: pfA.included, samples: pfA.samples ?? null });

  // 4. Leg B — the caller-priced congestion shape, end to end.
  const quoteB = await call('POST', `wallets/${wallet.id}/transfer/quote`, {
    bearer: accountKey, body: { to: FUNDER, amount: '1000000', priority_fee_micro_lamports: String(CALLER_PRICE) },
  });
  if (quoteB.status !== 200) throw new Error(`quote B: ${quoteB.status} ${JSON.stringify(quoteB.value)}`);
  const pfB = quoteB.value.fee.priority_fee;
  if (!pfB || pfB.lamports !== EXPECTED_PRIORITY_LAMPORTS || pfB.micro_lamports_per_cu !== CALLER_PRICE
    || quoteB.value.fee.lamports !== EXPECTED_META_FEE || quoteB.value.transaction_version !== 'v0') {
    throw new Error(`quote B does not name the expected fee: ${JSON.stringify(quoteB.value.fee)}`);
  }
  note('legB_quote', { priority_lamports: pfB.lamports, total_fee_lamports: quoteB.value.fee.lamports, transaction_version: quoteB.value.transaction_version });

  const buildB = await call('POST', `wallets/${wallet.id}/transfer/build`, {
    bearer: accountKey,
    body: { to: FUNDER, amount: '1000000', priority_fee_micro_lamports: String(CALLER_PRICE), sign: true, submit: true },
  });
  if (buildB.status !== 200) throw new Error(`build B: ${buildB.status} ${JSON.stringify(buildB.value)}`);
  const sig = buildB.value.submission?.signature ?? buildB.value.signature;
  if (!sig) throw new Error(`build B carried no signature: ${JSON.stringify(buildB.value)}`);
  const builtParts = parseSolanaTransaction(buildB.value.signed_transaction);
  if (builtParts.version !== 0) throw new Error('the submitted build is not v0');
  note('legB_submitted', { signature: sig, version: 0 });

  // 5. Read the landed transaction back from the chain.
  await confirm(sig, 'priority-fee transfer');
  let landed = null;
  for (let i = 0; i < 20 && !landed; i++) {
    landed = await rpc('getTransaction', [sig, { encoding: 'json', maxSupportedTransactionVersion: 0 }]);
    if (!landed) await sleep(3000);
  }
  if (!landed) throw new Error('getTransaction never returned the landed transfer');
  if (landed.transaction.message.version !== 0 && landed.version !== 0) {
    // json encoding puts the version on the transaction object in
    // some API versions and on the message in others — check both.
    if (landed.version !== 0) throw new Error(`landed version is not 0: ${JSON.stringify({ version: landed.version, messageVersion: landed.transaction.message.version })}`);
  }
  const ixs = landed.transaction.message.instructions;
  const CB = 'ComputeBudget111111111111111111111111111111';
  // json encoding returns the compiled message: an instruction
  // names its program by index into message.accountKeys.
  const programOf = (ix) => (typeof ix.programIdIndex === 'number'
    ? landed.transaction.message.accountKeys[ix.programIdIndex]
    : ix.programId ?? ix.program);
  const priceIx = ixs.find((ix) => programOf(ix) === CB && ix.data);
  if (!priceIx) throw new Error(`no ComputeBudget instruction on the landed transaction: ${JSON.stringify(ixs.map(programOf))}`);
  // json encoding carries instruction data base58-encoded.
  const datas = ixs
    .filter((ix) => programOf(ix) === CB)
    .map((ix) => Buffer.from(base58Decode(ix.data)));
  const limitData = datas.find((d) => d[0] === 2);
  const priceData = datas.find((d) => d[0] === 3);
  if (!limitData || limitData.readUInt32LE(1) !== 1000) throw new Error(`SetComputeUnitLimit wrong: ${limitData?.toString('hex')}`);
  if (!priceData || priceData.readBigUInt64LE(1) !== BigInt(CALLER_PRICE)) {
    throw new Error(`SetComputeUnitPrice wrong: ${priceData?.toString('hex')}`);
  }
  if (landed.meta.err) throw new Error(`landed with error: ${JSON.stringify(landed.meta.err)}`);
  if (landed.meta.fee !== EXPECTED_META_FEE) {
    throw new Error(`meta.fee ${landed.meta.fee} != the quoted ${EXPECTED_META_FEE}`);
  }
  note('legB_readback', {
    signature: sig,
    version: 0,
    compute_unit_limit: 1000,
    compute_unit_price_micro_lamports: CALLER_PRICE,
    meta_fee_lamports: landed.meta.fee,
    quoted_priority_lamports: pfB.lamports,
    slot: landed.slot,
  });

  // 6. The unsigned build itself parses as v0 with the pair first
  // (the exact bytes a caller signing outside Coffer would get).
  const unsigned = await call('POST', `wallets/${wallet.id}/transfer/build`, {
    bearer: accountKey, body: { to: FUNDER, amount: '1000000', priority_fee_micro_lamports: String(CALLER_PRICE) },
  });
  if (unsigned.status !== 200) throw new Error(`unsigned build: ${unsigned.status}`);
  const uParts = parseSolanaTransaction(unsigned.value.unsigned_transaction);
  const uIxs = solanaMessageInstructions(uParts);
  const firstProgram = base58Encode(uParts.accountKeys[uIxs[0].programIdIndex]);
  if (uParts.version !== 0 || firstProgram !== 'ComputeBudget111111111111111111111111111111') {
    throw new Error('the unsigned build is not a v0 build headed by the ComputeBudget pair');
  }
  note('unsigned_build', { version: 0, first_program: firstProgram, instructions: uIxs.length });

  summary.ok = true;
} catch (e) {
  summary.error = String(e?.message ?? e);
  console.error('[proof] FAILED:', summary.error);
} finally {
  console.log(JSON.stringify(summary, null, 2));
  process.exit(summary.ok ? 0 : 1);
}
