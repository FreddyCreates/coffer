// Live end-to-end proof for Coffer against the real door.
// Reads the operator key from its 0600 home; never prints any key or
// secret. The exported wallet key is verified in-process and discarded —
// it is never written to disk or log.
import { readFileSync } from 'node:fs';
import { addressFromSecretKey64, sha256hex } from './dist-test/src/crypto.js';

const BASE = 'https://coffer.pocketnova.app';
const operator = readFileSync(process.env.HOME + '/.pocketnova-wallets/operator.key', 'utf8').trim();

let step = 0;
let blockedCount = 0;
const seen = [];
function ok(name, cond, extra = '') {
  step++;
  if (!cond) {
    console.log(`FAIL ${step}. ${name} ${extra}`);
    process.exit(1);
  }
  console.log(`ok ${step}. ${name}${extra ? ' — ' + extra : ''}`);
}
// A step whose only obstacle is the upstream RPC rationing window is
// recorded BLOCKED, not failed, and the proof continues — one
// environmental wall must not mask the evidence for every other
// capability. The run exits 2 while anything is blocked, so a blocked
// run is never mistaken for a complete one.
function blocked(name, extra = '') {
  step++;
  blockedCount++;
  console.log(`BLOCKED ${step}. ${name}${extra ? ' — ' + extra : ''}`);
}

async function call(method, path, { bearer, body } = {}) {
  const res = await fetch(BASE + path, {
    method,
    headers: {
      ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
      ...(body ? { 'content-type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  seen.push(text);
  let json = null;
  try { json = JSON.parse(text); } catch { /* landing etc. */ }
  return { status: res.status, json, text, headers: res.headers };
}

// 1. public surfaces
const health = await call('GET', '/health');
ok('health answers', health.status === 200 && health.json.ok === true);
const pricing = await call('GET', '/v1/pricing');
ok('pricing is the house default, charging off',
  pricing.json.pricing.usdcPer1000Requests === 0.25 &&
  pricing.json.pricing.freeRequestsPerMonth === 1000 &&
  pricing.json.pricing.liveCharging === false);

// 2. admission: no key, no service; operator-only minting
const anon = await call('GET', '/v1/wallets');
ok('anonymous read refused', anon.status === 401);
const badMint = await call('POST', '/v1/keys', { bearer: 'sk_wal_wrong', body: { account: 'Nope' } });
ok('non-operator mint refused', badMint.status === 401);

const mint = await call('POST', '/v1/keys', { bearer: operator, body: { account: 'Proof Account' } });
ok('operator minted an account key', mint.status === 201 && /^sk_wal_[0-9a-f]{48}$/.test(mint.json.api_key));
const key = mint.json.api_key;
const accountId = mint.json.account_id;

// 3. one wallet of each type
const wallets = {};
for (const type of ['operational', 'token', 'agent']) {
  const body = { type, label: `proof ${type}` };
  if (type === 'agent') body.agent_identity = 'proof-agent-1';
  const r = await call('POST', '/v1/wallets', { bearer: key, body });
  ok(`created ${type} wallet`, r.status === 201 && typeof r.json.address === 'string' && r.json.address.length >= 32, r.json.address);
  wallets[type] = r.json;
}
const list = await call('GET', '/v1/wallets', { bearer: key });
ok('list returns exactly the three wallets', list.json.wallets.length === 3);

// 4. live balances: zero is the true answer.
// The balance read depends on keyless public Solana RPC, which rations
// the shared Cloudflare egress IPs in bursts (the API answers a
// retryable 503 while rationed — see STATUS.md). The proof waits out
// those windows: up to 6 tries, 20s apart, logging each refusal. The
// assertion itself is unchanged and runs against the first successful
// LIVE read — a window is never asserted away.
async function balanceWithPatience(type) {
  for (let tryN = 1; tryN <= 6; tryN++) {
    const b = await call('GET', `/v1/wallets/${wallets[type].id}/balance`, { bearer: key });
    if (b.status === 200) return b;
    console.log(`# note: ${type} balance try ${tryN} answered ${b.status} (upstream rationing window); waiting 20s`);
    await new Promise((r) => setTimeout(r, 20_000));
  }
  return call('GET', `/v1/wallets/${wallets[type].id}/balance`, { bearer: key });
}
const balanceBlocked = {};
for (const type of ['operational', 'token']) {
  const b = await balanceWithPatience(type);
  if (b.status === 503) {
    balanceBlocked[type] = true;
    blocked(`${type} balance read live from mainnet`, 'upstream rationing window outlasted the patience budget — the API answered a retryable 503, never a fabricated number');
  } else {
    ok(`${type} balance read live from mainnet`, b.status === 200 && b.json.lamports === 0 && Array.isArray(b.json.tokens) && b.json.tokens.length === 0,
      `coverage=${b.json.coverage?.mode ?? 'none'} (Worker-egress measurement)`);
  }
}

// 5. vault: seal, list, read back; strangers refused
const v = await call('POST', '/v1/vaults', { bearer: key, body: { name: 'proof vault' } });
ok('vault created', v.status === 201);
const vaultId = v.json.id;
const SENTINEL = 'live-proof-sentinel-9c41';
const put = await call('PUT', `/v1/vaults/${vaultId}/items/api-key`, { bearer: key, body: { value: SENTINEL } });
ok('vault item sealed (value not echoed)', put.status === 200 && !put.text.includes(SENTINEL));
const names = await call('GET', `/v1/vaults/${vaultId}/items`, { bearer: key });
ok('item listing shows names only', names.json.items.length === 1 && !names.text.includes(SENTINEL));
const got = await call('GET', `/v1/vaults/${vaultId}/items/api-key`, { bearer: key });
ok('owner reads the value back', got.json.value === SENTINEL);

const mint2 = await call('POST', '/v1/keys', { bearer: operator, body: { account: 'Stranger Account' } });
const strangerKey = mint2.json.api_key;
const crossVault = await call('GET', `/v1/vaults/${vaultId}/items/api-key`, { bearer: strangerKey });
ok('another account cannot see the vault (404, no hint)', crossVault.status === 404);
const crossWallet = await call('GET', `/v1/wallets/${wallets.operational.id}`, { bearer: strangerKey });
ok('another account cannot see the wallet (404)', crossWallet.status === 404);

// 6. export: confirm-gated, owner-only, key derives the address
const noConfirm = await call('POST', `/v1/wallets/${wallets.operational.id}/export`, { bearer: key, body: {} });
ok('export without confirm refused', noConfirm.status === 400);
const crossExport = await call('POST', `/v1/wallets/${wallets.operational.id}/export`, { bearer: strangerKey, body: { confirm: 'EXPORT' } });
ok('export by another account refused (404)', crossExport.status === 404);
const exp = await call('POST', `/v1/wallets/${wallets.operational.id}/export`, { bearer: key, body: { confirm: 'EXPORT' } });
ok('export returns standard key forms, no-store',
  exp.status === 200 && exp.headers.get('cache-control') === 'no-store' &&
  exp.json.secret_key.keypair_json.length === 64);
const derived = addressFromSecretKey64(new Uint8Array(exp.json.secret_key.keypair_json));
ok('exported key derives the wallet address (verified, then discarded)', derived === wallets.operational.address);
// The exported secret is deliberately NOT retained: drop the only reference.
// (It exists in `seen` no longer — remove the export response from the scan set.)
seen.splice(seen.indexOf(exp.text), 1);

// 7. audit trail: hash chain recomputes
const audit = await call('GET', `/v1/wallets/${wallets.operational.id}/audit`, { bearer: key });
const events = audit.json.trail.map((t) => t.event);
const expectedEvents = balanceBlocked.operational
  ? ['wallet.created', 'wallet.exported'] // a rationed read writes no balance_read entry
  : ['wallet.created', 'wallet.balance_read', 'wallet.exported'];
ok('audit trail records the wallet life', JSON.stringify(events) === JSON.stringify(expectedEvents), events.join(','));
let chainOk = true;
for (const e of audit.json.trail) {
  const recomputed = sha256hex(`${e.prev_hash}|${e.ts}|${accountId}|${wallets.operational.id}|${e.event}|${JSON.stringify(e.detail)}`);
  if (recomputed !== e.hash) chainOk = false;
}
ok('audit hashes recompute (chain unbroken)', chainOk);

// 8. usage reports the meter
const usage = await call('GET', '/v1/usage', { bearer: key });
ok('usage counted the session', usage.json.requests >= 10, `${usage.json.requests} requests in ${usage.json.period}`);

// 9. v2: batch creation + list filters
const batch = await call('POST', '/v1/wallets/batch', {
  bearer: key,
  body: { items: [{ type: 'operational', label: 'proof batch one' }, { type: 'token', label: 'proof batch two' }] },
});
ok('batch created both wallets', batch.status === 201 && batch.json.created === 2);
const tokenOnly = await call('GET', '/v1/wallets?type=token', { bearer: key });
ok('type filter returns only token wallets',
  tokenOnly.json.total >= 2 && tokenOnly.json.wallets.every((w) => w.type === 'token'), `total=${tokenOnly.json.total}`);
const labelHits = await call('GET', '/v1/wallets?label=proof batch', { bearer: key });
ok('label filter finds the batch', labelHits.json.total === 2);

// 10. v2: operator aggregate (console room numbers)
const overview = await call('GET', '/v1/admin/overview', { bearer: operator });
ok('admin overview answers for the operator',
  overview.status === 200 && overview.json.accounts >= 2 && overview.json.wallets.active >= 5,
  `accounts=${overview.json.accounts} wallets=${overview.json.wallets.active} vaults=${overview.json.vaults.active}`);
const overviewAsAccount = await call('GET', '/v1/admin/overview', { bearer: key });
ok('admin overview refuses account keys', overviewAsAccount.status === 401);

// 11. v2: audit export downloads and recomputes
const expDl = await call('GET', `/v1/wallets/${wallets.operational.id}/audit/export`, { bearer: key });
ok('wallet audit export is a download',
  expDl.status === 200 && (expDl.headers.get('content-disposition') ?? '').includes('attachment') &&
  expDl.json.kind === 'coffer-audit-export');
let expOk = expDl.json.entries.length >= 2;
for (const e of expDl.json.entries) {
  const recomputed = sha256hex(`${e.prev_hash}|${e.ts}|${e.account_id}|${e.wallet_id ?? ''}|${e.event}|${JSON.stringify(e.detail)}`);
  if (recomputed !== e.hash) expOk = false;
}
ok('exported entries recompute offline', expOk, `${expDl.json.entries.length} entries`);
const acctDl = await call('GET', '/v1/audit/export', { bearer: key });
ok('account audit export covers account events',
  acctDl.status === 200 && acctDl.json.entries.some((e) => e.event === 'account.created'));

// 12. v2: delete flows — wallet tombstone + vault destruction
const doomed = await call('POST', '/v1/wallets', { bearer: key, body: { type: 'operational', label: 'proof doomed' } });
const doomedId = doomed.json.id;
const delNoConfirm = await call('DELETE', `/v1/wallets/${doomedId}`, { bearer: key, body: {} });
ok('wallet delete without confirm refused (export-first)', delNoConfirm.status === 400);
const delWallet = await call('DELETE', `/v1/wallets/${doomedId}`, { bearer: key, body: { confirm: 'DELETE' } });
ok('wallet delete with confirm tombstones it', delWallet.status === 200 && delWallet.json.deleted === true);
const tomb = await call('GET', `/v1/wallets/${doomedId}`, { bearer: key });
ok('tombstone reads back as deleted', tomb.json.status === 'deleted');
const expDeleted = await call('POST', `/v1/wallets/${doomedId}/export`, { bearer: key, body: { confirm: 'EXPORT' } });
ok('export of a deleted wallet is gone (410)', expDeleted.status === 410);
const doomedAudit = await call('GET', `/v1/wallets/${doomedId}/audit`, { bearer: key });
ok('deleted wallet keeps its audit trail', doomedAudit.json.trail.some((t) => t.event === 'wallet.deleted'));

const v2 = await call('POST', '/v1/vaults', { bearer: key, body: { name: 'proof doomed vault' } });
const v2Id = v2.json.id;
await call('PUT', `/v1/vaults/${v2Id}/items/a`, { bearer: key, body: { value: 'x' } });
await call('PUT', `/v1/vaults/${v2Id}/items/b`, { bearer: key, body: { value: 'y' } });
const delVault = await call('DELETE', `/v1/vaults/${v2Id}`, { bearer: key, body: { confirm: 'DELETE' } });
ok('vault delete destroys its items', delVault.status === 200 && delVault.json.items_destroyed === 2);
const itemsGone = await call('GET', `/v1/vaults/${v2Id}/items`, { bearer: key });
ok('deleted vault items are gone (410)', itemsGone.status === 410);

// 13. no secret material in ANY other response seen during the proof
const everything = seen.join('\n');
ok('no secret_key / packet material in any non-export response',
  !everything.includes('secret_key') && !everything.includes('secretPacket') && !everything.includes('"ct"'));

if (blockedCount > 0) {
  console.log(`\nPROOF INCOMPLETE: ${step - blockedCount}/${step} steps passed, ${blockedCount} BLOCKED by upstream RPC rationing against ${BASE} — re-run in a quiet window`);
  process.exit(2);
}
console.log(`\nPROOF COMPLETE: ${step}/${step} steps passed against ${BASE}`);
