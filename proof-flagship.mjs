// Flagship flow proof (2026-11-19): a FRESH third-party account —
// not the house operator, not the house account — uses Coffer the
// way the architect described: create wallets (agent + token), they
// start EMPTY, the service attachment reads back both ways, a real
// trade quote + unsigned build run against the agent wallet, and
// the owner export hands the agent its key, proven by signing and
// verifying a message locally. The operator key is used ONLY for
// the registrar step (minting the fresh account's key — the one
// operator power Coffer has) and is never printed; the exported
// secret is verified in memory and never printed or stored.
//
// The one leg this script cannot do is the funding transfer: no
// house wallet holds mainnet SOL Coffer can sign from (Coffer never
// signs, by design), so the fund-from-Phantom step is the owner's,
// exactly as the architect's story has it. The funded-balance read
// is proven separately by the devnet registration (4ttB…, 6 SOL).
import { readFileSync } from 'node:fs';
import { createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';

const BASE = 'https://coffer.pocketnova.app';
const OPERATOR = readFileSync(process.env.HOME + '/.pocketnova-wallets/operator.key', 'utf8').trim();

const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function b58encode(bytes) {
  let zeros = 0; while (zeros < bytes.length && bytes[zeros] === 0) zeros++;
  const digits = [0];
  for (let i = zeros; i < bytes.length; i++) {
    let carry = bytes[i];
    for (let j = 0; j < digits.length; j++) { carry += digits[j] << 8; digits[j] = carry % 58; carry = (carry / 58) | 0; }
    while (carry > 0) { digits.push(carry % 58); carry = (carry / 58) | 0; }
  }
  let out = '1'.repeat(zeros);
  for (let i = digits.length - 1; i >= 0; i--) out += B58[digits[i]];
  return out;
}

async function api(key, method, path, body, extraHeaders = {}) {
  const res = await fetch(BASE + path, {
    method,
    headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json', ...extraHeaders },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(180_000),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* keep null */ }
  return { status: res.status, json, headers: res.headers };
}

const step = (name, ok, detail) => console.log(`${ok ? 'PASS' : 'FAIL'}  ${name} — ${detail}`);

// 1. Registrar step: mint the fresh third-party account.
const mint = await api(OPERATOR, 'POST', '/v1/keys', { account: 'Forge Services Proof — third-party agent' });
if (mint.status !== 201) { console.error('mint failed', mint.status, JSON.stringify(mint.json)); process.exit(1); }
const KEY = mint.json.api_key;
const ACCOUNT_ID = mint.json.account_id;
console.log(`fresh account ${ACCOUNT_ID} (key shown once by the API, held only in this process)`);

// 2. The agent creates its wallets: an agent wallet (identity =
//    service attachment) and a token wallet attached to a service.
const agent = await api(KEY, 'POST', '/v1/wallets', { type: 'agent', agent_identity: 'forge-proof-agent', label: 'Flagship proof — agent wallet' });
step('create agent wallet', agent.status === 201, `${agent.json?.id} ${agent.json?.address} service=${agent.json?.service} network=${agent.json?.network}`);
const token = await api(KEY, 'POST', '/v1/wallets', { type: 'token', service: 'forge-proof', label: 'Flagship proof — token wallet' }, { 'idempotency-key': 'flagship-token-1' });
step('create token wallet (idempotency key sent)', token.status === 201, `${token.json?.id} ${token.json?.address} service=${token.json?.service}`);
const tokenReplay = await api(KEY, 'POST', '/v1/wallets', { type: 'token', service: 'forge-proof', label: 'Flagship proof — token wallet' }, { 'idempotency-key': 'flagship-token-1' });
step('idempotent replay returns the same wallet', tokenReplay.status === 201 && tokenReplay.json?.id === token.json?.id, `replay id ${tokenReplay.json?.id}`);

// 3. Both wallets start EMPTY.
for (const [name, w] of [['agent', agent.json], ['token', token.json]]) {
  let bal = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    bal = await api(KEY, 'GET', `/v1/wallets/${w.id}/balance`);
    if (bal.status === 200) break;
    await new Promise((r) => setTimeout(r, 15_000));
  }
  step(`${name} wallet starts empty`, bal.status === 200 && bal.json.lamports === 0,
    bal.status === 200 ? `lamports=${bal.json.lamports} network=${bal.json.network}` : `read answered ${bal.status} (${bal.json?.error}) — the honest rationed-upstream state, retried 3x`);
}

// 4. The attachment reads back both ways.
const services = await api(KEY, 'GET', '/v1/services');
const names = (services.json?.services ?? []).map((s) => `${s.service}:${s.wallets}`);
step('GET /v1/services groups both attachments', services.status === 200 && names.includes('forge-proof-agent:1') && names.includes('forge-proof:1'), names.join(' '));
const drill = await api(KEY, 'GET', '/v1/services/forge-proof/wallets');
step('GET /v1/services/forge-proof/wallets', drill.status === 200 && drill.json.total === 1 && drill.json.wallets[0].id === token.json.id, `total=${drill.json?.total}`);

// 5. The agent uses its wallet: a real Jupiter quote + unsigned build.
const quoteBody = { token_in: 'SOL', token_out: 'USDC', amount: '10000000' };
const quote = await api(KEY, 'POST', `/v1/wallets/${agent.json.id}/swap/quote`, quoteBody);
step('swap quote (0.01 SOL -> USDC)', quote.status === 200, quote.status === 200 ? `out=${quote.json.out_amount} USDC raw, impact=${quote.json.price_impact_pct}` : `${quote.status} ${JSON.stringify(quote.json)}`);
const build = await api(KEY, 'POST', `/v1/wallets/${agent.json.id}/swap/build`, quoteBody);
step('swap build (unsigned)', build.status === 200, build.status === 200 ? `unsigned tx ${build.json.transaction?.length ?? 0} chars, signer=${build.json.signer ?? build.json.address ?? 'wallet'}` : `${build.status} ${JSON.stringify(build.json)}`);

// 6. Owner export: the agent takes its key and proves control by
//    signing + verifying a message locally.
const exp = await api(KEY, 'POST', `/v1/wallets/${agent.json.id}/export`, { confirm: 'EXPORT' });
let signOk = false, addrOk = false;
if (exp.status === 200) {
  const kp = exp.json.secret_key.keypair_json;
  const seed = Buffer.from(kp.slice(0, 32));
  const pub = Buffer.from(kp.slice(32, 64));
  addrOk = b58encode(pub) === agent.json.address;
  const pkcs8 = Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]);
  const spki = Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), pub]);
  const msg = Buffer.from('coffer flagship proof — the agent holds its key');
  const sig = sign(null, msg, createPrivateKey({ key: pkcs8, format: 'der', type: 'pkcs8' }));
  signOk = verify(null, msg, createPublicKey({ key: spki, format: 'der', type: 'spki' }), sig);
}
step('owner export -> key controls the address', exp.status === 200 && addrOk, `export ${exp.status}, exported key's pubkey derives the wallet address: ${addrOk}`);
step('agent signs + verifies locally with the exported key', signOk, 'Ed25519 sign/verify over a proof message, in this process only');

console.log(`\naccount ${ACCOUNT_ID}\nagent wallet ${agent.json?.address}\ntoken wallet ${token.json?.address}`);
