// Live end-to-end proof for Coffer's five new wallet types against
// the real door (watch / hd / evm / multisig / burner). Reads the
// operator key from its 0600 home; never prints any key or secret.
// Exported secrets are verified in-process and discarded.
// Exit 0 = every leg proven; exit 2 = some legs BLOCKED by the
// upstream rationing wall (honest 503s), never counted as proven.
import { readFileSync } from 'node:fs';
import {
  addressFromSecretKey64,
  evmAddressFromPrivateKey,
  hdChildKeypair,
  hexToBytes,
  solanaKeypairFromSeed,
  squadsVaultAddress,
} from './dist-test/src/crypto.js';

const BASE = 'https://coffer.pocketnova.app';
const operator = readFileSync(process.env.HOME + '/.pocketnova-wallets/operator.key', 'utf8').trim();

let step = 0;
let blockedCount = 0;
function ok(name, cond, extra = '') {
  step++;
  if (!cond) {
    console.log(`FAIL ${step}. ${name} ${extra}`);
    process.exit(1);
  }
  console.log(`ok ${step}. ${name}${extra ? ' — ' + extra : ''}`);
}
function blocked(name, extra = '') {
  step++;
  blockedCount++;
  console.log(`BLOCKED ${step}. ${name}${extra ? ' — ' + extra : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
  let json = null;
  try { json = JSON.parse(text); } catch { /* non-JSON */ }
  return { status: res.status, json, text };
}

// 0. door + catalogue
const health = await call('GET', '/health');
ok('health answers', health.status === 200 && health.json.ok === true);
const pricing = await call('GET', '/v1/pricing');
ok('pricing: charging off, catalogue serves all eight types',
  pricing.json.pricing.liveCharging === false &&
  Array.isArray(pricing.json.wallet_types) && pricing.json.wallet_types.length === 8 &&
  pricing.json.wallet_types.filter((t) => t.secret === false).length === 2);

// 1. account
const mint = await call('POST', '/v1/keys', { bearer: operator, body: { account: 'Types Proof Account' } });
ok('operator minted an account key', mint.status === 201 && /^sk_wal_[0-9a-f]{48}$/.test(mint.json.api_key));
const key = mint.json.api_key;

// 2. watch — track the family treasury address (public, holds the
// purse float; watching moves nothing and stores no secret).
const TREASURY = 'GmSzsrJTCLtXBNMCPYUmv8EMtPzgXCyeNtmecPNy8A1s';
const watch = await call('POST', '/v1/wallets', { bearer: key, body: { type: 'watch', label: 'proof watch', address: TREASURY } });
ok('watch created against a real address', watch.status === 201 && watch.json.address === TREASURY);
ok('watch view: no secret, watch_only', watch.json.holds_secret === false && watch.json.watch_only === true);
const watchBal = await call('GET', `/v1/wallets/${watch.json.id}/balance`, { bearer: key });
if (watchBal.status === 200) ok('watch balance read live', typeof watchBal.json.lamports === 'number', `${watchBal.json.lamports} lamports, coverage ${watchBal.json.coverage.mode}`);
else if (watchBal.status === 503) blocked('watch balance read', 'upstream rationed (503) — the read path answered honestly');
else ok('watch balance read live', false, `status ${watchBal.status}`);
const watchExport = await call('POST', `/v1/wallets/${watch.json.id}/export`, { bearer: key, body: { confirm: 'EXPORT' } });
ok('watch export refused by design, code named', watchExport.status === 400 && watchExport.json.code === 'EXPORT_NOT_APPLICABLE');
const watchAudit = await call('GET', `/v1/wallets/${watch.json.id}/audit`, { bearer: key });
ok('watch observations audited', watchAudit.status === 200 && watchAudit.json.trail.some((e) => e.event === 'wallet.created'));

// 3. hd — one call makes family + child 0; seed re-derives children.
const hd = await call('POST', '/v1/wallets', { bearer: key, body: { type: 'hd', label: 'proof family child' } });
ok('hd child 0 created with its family block', hd.status === 201 && hd.json.hd && hd.json.hd.index === 0 && hd.json.hd.path === "m/44'/501'/0'");
const familyId = hd.json.hd.family_id;
const child1 = await call('POST', `/v1/hd-families/${familyId}/children`, { bearer: key, body: { label: 'proof child 1' } });
ok('hd child 1 derived at index 1', child1.status === 201 && child1.json.hd.index === 1);
const seedExport = await call('POST', `/v1/hd-families/${familyId}/export`, { bearer: key, body: { confirm: 'EXPORT' } });
ok('hd seed export answers in slip10 form', seedExport.status === 200 && seedExport.json.secret_key && seedExport.json.secret_key.format === 'slip10-seed' && /^[0-9a-f]{64}$/.test(seedExport.json.secret_key.seed_hex));
const seedBytes = hexToBytes(seedExport.json.secret_key.seed_hex);
ok('exported seed re-derives BOTH children exactly',
  hdChildKeypair(seedBytes, 0).address === hd.json.address &&
  hdChildKeypair(seedBytes, 1).address === child1.json.address);
const childExport = await call('POST', `/v1/wallets/${hd.json.id}/export`, { bearer: key, body: { confirm: 'EXPORT' } });
ok('hd child exports its own key, deriving its own address',
  childExport.status === 200 && addressFromSecretKey64(new Uint8Array(childExport.json.secret_key.keypair_json)) === hd.json.address);

// 4. evm — sealed secp256k1, EIP-55, native balance, standard export.
const evm = await call('POST', '/v1/wallets', { bearer: key, body: { type: 'evm', label: 'proof evm' } });
ok('evm created with an EIP-55 address', evm.status === 201 && /^0x[0-9a-fA-F]{40}$/.test(evm.json.address) && evm.json.chain === 'ethereum');
const evmBal = await call('GET', `/v1/wallets/${evm.json.id}/balance`, { bearer: key });
if (evmBal.status === 200) ok('evm balance read live', evmBal.json.chain === 'ethereum' && evmBal.json.wei === '0' && evmBal.json.coverage.mode === 'native', 'fresh wallet: 0 wei, native coverage');
else if (evmBal.status === 503) blocked('evm balance read', 'ETH upstream rationed (503) — honest refusal, no number invented');
else ok('evm balance read live', false, `status ${evmBal.status}`);
const evmExport = await call('POST', `/v1/wallets/${evm.json.id}/export`, { bearer: key, body: { confirm: 'EXPORT' } });
ok('evm export is the standard private-key form',
  evmExport.status === 200 && evmExport.json.secret_key && evmExport.json.secret_key.format === 'ethereum-private-key' && /^0x[0-9a-f]{64}$/.test(evmExport.json.secret_key.private_key));
ok('evm exported key re-derives the address', evmAddressFromPrivateKey(hexToBytes(evmExport.json.secret_key.private_key.slice(2))) === evm.json.address);

// 5. multisig — a Squads record; derivation verified locally.
const owners = [11, 22, 33].map((n) => solanaKeypairFromSeed(new Uint8Array(32).fill(n)).address);
const ms = await call('POST', '/v1/wallets', { bearer: key, body: { type: 'multisig', label: 'proof board', owners, threshold: 2 } });
ok('multisig record created, labeled record-only', ms.status === 201 && ms.json.holds_secret === false && ms.json.multisig.record_only === true);
ok('multisig vault PDA matches the local Squads derivation',
  squadsVaultAddress(ms.json.address, 0) === ms.json.multisig.vault_address);
const msBal = await call('GET', `/v1/wallets/${ms.json.id}/balance`, { bearer: key });
if (msBal.status === 200) ok('multisig balance read at the PDA', typeof msBal.json.lamports === 'number', `${msBal.json.lamports} lamports`);
else if (msBal.status === 503) blocked('multisig balance read', 'upstream rationed (503)');
else ok('multisig balance read at the PDA', false, `status ${msBal.status}`);
const msExport = await call('POST', `/v1/wallets/${ms.json.id}/export`, { bearer: key, body: { confirm: 'EXPORT' } });
ok('multisig export refused by design, code named', msExport.status === 400 && msExport.json.code === 'EXPORT_NOT_APPLICABLE');

// 6. burner — TTL 60s (the minimum); the sweep must tombstone it.
const burner = await call('POST', '/v1/wallets', { bearer: key, body: { type: 'burner', label: 'proof burner', ttl_seconds: 60 } });
ok('burner created ephemeral with a sane expiry', burner.status === 201 && burner.json.ephemeral === true && burner.json.expires_at > Date.now());
const burnerExport = await call('POST', `/v1/wallets/${burner.json.id}/export`, { bearer: key, body: { confirm: 'EXPORT' } });
ok('burner exports while alive', burnerExport.status === 200 && addressFromSecretKey64(new Uint8Array(burnerExport.json.secret_key.keypair_json)) === burner.json.address);
console.log('… waiting for the burner TTL to pass (60s + sweep window)');
let expiredView = null;
for (let i = 0; i < 8 && !expiredView; i++) {
  await sleep(20000);
  const poll = await call('GET', `/v1/wallets/${burner.json.id}`, { bearer: key });
  if (poll.status === 200 && poll.json.status === 'expired') expiredView = poll.json;
}
ok('burner auto-tombstoned at expiry by the sweep', expiredView !== null, expiredView ? `status expired at poll` : 'never expired in the window');
const burnerBal = await call('GET', `/v1/wallets/${burner.json.id}/balance`, { bearer: key });
ok('expired burner balance answers 410', burnerBal.status === 410);
const burnerAudit = await call('GET', `/v1/wallets/${burner.json.id}/audit`, { bearer: key });
ok('burner trail kept, expiry chained', burnerAudit.status === 200 && burnerAudit.json.trail.some((e) => e.event === 'wallet.expired'));

// 7. cleanup — tombstone everything else created here.
for (const w of [watch.json, hd.json, child1.json, evm.json, ms.json]) {
  const del = await call('DELETE', `/v1/wallets/${w.id}`, { bearer: key, body: { confirm: 'DELETE' } });
  if (del.status !== 200) { ok(`cleanup delete ${w.id}`, false, `status ${del.status}`); }
}
const famDel = await call('DELETE', `/v1/hd-families/${familyId}`, { bearer: key, body: { confirm: 'DELETE' } });
ok('cleanup: family seed destroyed after children tombstoned', famDel.status === 200 || famDel.status === 410);
console.log(`proof-types: ${step} steps, ${blockedCount} blocked`);
process.exit(blockedCount ? 2 : 0);
