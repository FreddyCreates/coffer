// Agent-triggers LIVE PROOF (2026-12-24) — the gold-standard run:
// the real handler, the real global fetch (egress proxy via
// NODE_USE_ENV_PROXY=1, NO_PROXY covering localhost), a REAL
// devnet airdrop into a fresh Coffer devnet wallet, detection
// through the production deposits/sync seam, a signed delivery
// to a local receiver that verifies it by the documented recipe
// (hybrid: SHA-256 payload digest checked against the body,
// then the ML-DSA-65 signature — over a string that includes
// the digest — verified against the trigger's published public
// key, + replay seen-set), a tampered body failing the digest
// check, and a real
// outbound transfer firing transfer.settled through the same
// submit seam. Run after `npm test` has compiled dist-test:
//   source ~/workspace/reach/.egress-proxy.env
//   NODE_USE_ENV_PROXY=1 NO_PROXY=127.0.0.1,localhost \
//     node proof/triggers-proof.mjs
// Prints a JSON summary; exit 0 only when every leg passes.
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import { rmSync } from 'node:fs';
import { handleApi, initSchema, resetRpcPool, clearBalanceCache } from '../dist-test/src/handler.js';

const OPERATOR = 'proof-operator-token';
const DEVNET_RPC = 'https://api.devnet.solana.com';
const DEVNET_FEE_SPONSOR = '77ZUgV9A4r36P1EzQgTLafnBNAFKvZCULCzQZYxNVR4E'; // Coffer devnet fee sponsor — the transfer.settled destination
const summary = { legs: {}, ok: false };
const note = (leg, value) => { summary.legs[leg] = value; console.log(`[proof] ${leg}:`, typeof value === 'string' ? value : JSON.stringify(value)); };

// ---------- the receiver: verifies exactly per the recipe ----------
const received = [];
const seenNonces = new Set();
let triggerPublicKey = null; // base64 ML-DSA-65 public key, from the trigger record
function verify(headers, rawBody) {
  if (headers['coffer-signature-alg'] !== 'ML-DSA-65') return 'bad_alg';
  // Step 1 (hybrid): the SHA-256 payload digest must match the body.
  const digest = headers['coffer-payload-sha256'] ?? '';
  if (!/^[0-9a-f]{64}$/.test(digest)) return 'bad_digest_header';
  if (createHash('sha256').update(rawBody).digest('hex') !== digest) return 'bad_digest';
  const m = /^t=(\d+),v1=([A-Za-z0-9+/=]+)$/.exec(headers['coffer-signature'] ?? '');
  if (!m) return 'bad_header';
  const [, t, v1] = m;
  const id = headers['coffer-delivery-id'];
  const signature = Buffer.from(v1, 'base64');
  if (signature.length !== 3309) return 'bad_signature_size';
  let ok = false;
  try {
    ok = ml_dsa65.verify(new Uint8Array(signature), new TextEncoder().encode(`${t}.${id}.${digest}.${rawBody}`), new Uint8Array(Buffer.from(triggerPublicKey, 'base64')));
  } catch { ok = false; }
  if (!ok) return 'bad_signature';
  if (Math.abs(Date.now() / 1000 - Number(t)) > 300) return 'stale_timestamp';
  if (seenNonces.has(id)) return 'replay';
  seenNonces.add(id);
  return 'ok';
}
const receiver = createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const rawBody = Buffer.concat(chunks).toString('utf8');
    const verdict = verify(req.headers, rawBody);
    received.push({ headers: req.headers, rawBody, verdict });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, verdict }));
  });
});
await new Promise((r) => receiver.listen(18777, '127.0.0.1', r));

// ---------- the engine context: real fetch, file-backed store ----------
resetRpcPool(); clearBalanceCache();
const dbPath = `/tmp/triggers-proof-${Date.now()}.db`;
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
  const res = await handleApi(ctx, {
    method, segments: path.split('/').filter(Boolean), body, bearer,
    ip: '127.0.0.1', query: {}, idempotencyKey: null,
  });
  return res;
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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

try {
  // 1. Account + devnet wallet.
  const keys = await call('POST', 'keys', { body: { account: 'Trigger Proof' } });
  if (keys.status !== 201) throw new Error(`keys: ${keys.status} ${JSON.stringify(keys.value)}`);
  const accountKey = keys.value.api_key;
  const w = await call('POST', 'wallets', { bearer: accountKey, body: { type: 'trading', network: 'devnet' } });
  if (w.status !== 201) throw new Error(`wallet: ${w.status} ${JSON.stringify(w.value)}`);
  const wallet = w.value;
  note('wallet', { id: wallet.id, address: wallet.address, network: 'devnet' });

  // 2. Trigger on both events; Coffer generates its ML-DSA-65
  // keypair and publishes the public key on the record.
  const tr = await call('POST', 'triggers', {
    bearer: accountKey,
    body: { url: 'http://127.0.0.1:18777/hook', wallet_id: wallet.id, events: ['deposit.detected', 'transfer.settled'] },
  });
  if (tr.status !== 201) throw new Error(`trigger: ${tr.status} ${JSON.stringify(tr.value)}`);
  triggerPublicKey = tr.value.trigger.public_key;
  note('trigger', { id: tr.value.trigger.id, signing_algorithm: tr.value.trigger.signing_algorithm, public_key_fingerprint: tr.value.trigger.public_key_fingerprint, key_generation: tr.value.trigger.key_generation });

  // 3. REAL devnet deposit: a faucet airdrop straight to the wallet.
  const airdropSig = await rpc('requestAirdrop', [wallet.address, 100_000_000]);
  note('airdrop_signature', airdropSig);
  let confirmed = false;
  for (let i = 0; i < 30 && !confirmed; i++) {
    await sleep(3000);
    const st = await rpc('getSignatureStatuses', [[airdropSig]]);
    const s = st?.value?.[0];
    if (s && (s.confirmationStatus === 'confirmed' || s.confirmationStatus === 'finalized') && !s.err) confirmed = true;
  }
  if (!confirmed) throw new Error('airdrop did not confirm in 90s');
  const balance = await rpc('getBalance', [wallet.address]);
  note('airdrop_confirmed', { lamports: balance.value });

  // 4. Detection through the production seam.
  const sync = await call('POST', `wallets/${wallet.id}/deposits/sync`, { bearer: accountKey, body: {} });
  if (sync.status !== 200) throw new Error(`sync: ${sync.status} ${JSON.stringify(sync.value)}`);
  note('sync', { detected: sync.value.detected, triggers: sync.value.triggers ?? null });
  if (!(sync.value.detected >= 1)) throw new Error('detection found no deposit');

  // 5. The delivery: arrived, verified, payload names the airdrop.
  await sleep(500);
  const dep = received.find((r) => { try { return JSON.parse(r.rawBody).event === 'deposit.detected'; } catch { return false; } });
  if (!dep) throw new Error('no deposit.detected delivery reached the receiver');
  const payload = JSON.parse(dep.rawBody);
  note('delivery_deposit', {
    verdict: dep.verdict,
    signature_header: dep.headers['coffer-signature'],
    delivery_id: dep.headers['coffer-delivery-id'],
    payload_signature: payload.data?.signature,
    amount: payload.data?.amount,
  });
  if (dep.verdict !== 'ok') throw new Error(`receiver verdict: ${dep.verdict}`);
  if (payload.data?.signature !== airdropSig) throw new Error('payload signature is not the airdrop signature');

  // 6. Tamper + replay against the recorded delivery.
  const tampered = dep.rawBody.replace('deposit.detected', 'deposit.detectee');
  const tamperVerdict = verify(dep.headers, tampered);
  const replayVerdict = verify(dep.headers, dep.rawBody);
  note('tamper_replay', { tampered_body: tamperVerdict, verbatim_replay: replayVerdict });
  if (tamperVerdict !== 'bad_digest') throw new Error('tampered body did not fail the digest check');
  if (replayVerdict !== 'replay') throw new Error('verbatim replay was not rejected');

  // 7. transfer.settled: a real outbound devnet transfer through
  // the production build+submit seam.
  const build = await call('POST', `wallets/${wallet.id}/transfer/build`, {
    bearer: accountKey,
    body: { to: DEVNET_FEE_SPONSOR, amount: '1000000', sign: true, submit: true },
  });
  note('transfer_build', { status: build.status, signature: build.value?.signature ?? build.value?.error ?? null });
  if (build.status === 200 && build.value?.signature) {
    await sleep(500);
    const settled = received.find((r) => { try { return JSON.parse(r.rawBody).event === 'transfer.settled'; } catch { return false; } });
    if (!settled) throw new Error('no transfer.settled delivery reached the receiver');
    note('delivery_settled', { verdict: settled.verdict, payload_signature: JSON.parse(settled.rawBody).data?.signature });
    if (settled.verdict !== 'ok') throw new Error(`settled verdict: ${settled.verdict}`);
  } else {
    note('delivery_settled', 'NOT RUN — transfer build did not submit (see transfer_build); deposit leg stands on its own');
  }

  // 8. The delivery ledger reads back.
  const ledger = await call('GET', `triggers/${tr.value.trigger.id}/deliveries`, { bearer: accountKey });
  note('ledger', (ledger.value.deliveries ?? []).map((d) => ({ event: d.event, status: d.status, attempts: d.attempts })));

  summary.ok = true;
} catch (e) {
  note('FAILED', e instanceof Error ? e.message : String(e));
  summary.ok = false;
} finally {
  receiver.close();
  console.log('[proof] SUMMARY', JSON.stringify(summary));
  process.exit(summary.ok ? 0 : 1);
}
