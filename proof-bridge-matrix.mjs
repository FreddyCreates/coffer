// Live proof for the Coffer bridge-matrix completion (2026-11-15):
// the legs the TRADE pass did not prove live — EVM-source bridges.
// EVM -> Solana and EVM -> EVM (Ethereum -> Base) quote + build via
// deBridge DLN, decode-checked as data (EVM call object, order id,
// the ERC-20 allowance step stated for token inputs and NOT claimed
// for a native input), the unsubmitted order reading honestly
// 'unknown', and the builds on the wallet's audit trail. NOTHING is
// signed or submitted; no funds move. Throwaway account only; the
// operator key comes from its 0600 home and is never printed.
import { readFileSync } from 'node:fs';

const BASE = 'https://coffer.pocketnova.app';
const operator = readFileSync(process.env.HOME + '/.pocketnova-wallets/operator.key', 'utf8').trim();
let step = 0, blocked = 0, fails = 0;
const ok = (name, cond, extra = '') => {
  step++;
  if (cond) console.log(`ok ${step} - ${name}${extra ? ' :: ' + extra : ''}`);
  else { fails++; console.log(`FAIL ${step} - ${name}${extra ? ' :: ' + extra : ''}`); process.exitCode = 1; }
};
const blockedStep = (name, why) => { step++; blocked++; console.log(`BLOCKED ${step} - ${name} :: ${why}`); };

async function call(method, path, { bearer, body } = {}) {
  const res = await fetch(BASE + path, {
    method,
    headers: { ...(bearer ? { authorization: `Bearer ${bearer}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  let json = null;
  try { json = await res.json(); } catch { /* non-JSON */ }
  return { status: res.status, json };
}

const isEvmTx = (tx) => !!tx && typeof tx === 'object'
  && /^0x[0-9a-fA-F]{40}$/.test(tx.to || '')
  && /^0x[0-9a-fA-F]{8,}$/.test(tx.data || '');

// --- account + wallets ----------------------------------------------
const mint = await call('POST', '/v1/keys', { bearer: operator, body: { account: 'Bridge Matrix Proof Account' } });
ok('operator minted a throwaway account', mint.status === 201 && typeof mint.json.api_key === 'string');
const key = mint.json.api_key;
const acct = mint.json.account_id;

const evm = await call('POST', '/v1/wallets', { bearer: key, body: { type: 'evm', label: 'bridge matrix proof evm' } });
ok('evm wallet created', evm.status === 201 && /^0x[0-9a-fA-F]{40}$/.test(evm.json.address));
const evmId = evm.json.id;

const sol = await call('POST', '/v1/wallets', { bearer: key, body: { type: 'operational', label: 'bridge matrix proof solana' } });
ok('solana wallet created (the EVM->Solana recipient)', sol.status === 201 && typeof sol.json.address === 'string');
const solId = sol.json.id, solAddr = sol.json.address;

const EVM_DST = '0x742d35Cc6634C0532925a3b844Bc454e4438f44e';

// --- EVM -> Solana bridge quote + build -------------------------------
const q1 = await call('POST', `/v1/wallets/${evmId}/bridge/quote`, { bearer: key, body: { token_in: 'USDC', amount: '100000000', dst_chain: 'solana' } });
if (q1.status === 503) blockedStep('evm->solana bridge quote', 'upstream rationed (503) — honest refusal, nothing fabricated');
else {
  ok('evm->solana bridge quote', q1.status === 200 && q1.json.provider === 'debridge-dln'
    && q1.json.source?.chain === 'ethereum' && q1.json.destination?.chain === 'solana'
    && BigInt(q1.json.destination.amount_out) > 0n,
    `100 USDC on Ethereum -> ${q1.json.destination?.amount_out_ui} USDC on Solana`);
  ok('evm->solana quote prints fees in dollars + ETA + zero platform fee',
    Array.isArray(q1.json.fees) && q1.json.fees.length >= 1
    && (!q1.json.fees_complete || typeof q1.json.total_fees_usd === 'number')
    && typeof q1.json.estimated_time_seconds === 'number' && /^0/.test(q1.json.platform_fee || ''),
    `total $${q1.json.total_fees_usd}, eta ${q1.json.estimated_time_seconds}s`);
  const b1 = await call('POST', `/v1/wallets/${evmId}/bridge/build`, { bearer: key, body: { token_in: 'USDC', amount: '100000000', dst_chain: 'solana', dst_address: solAddr } });
  if (b1.status === 503) blockedStep('evm->solana bridge build', 'upstream rationed (503)');
  else {
    ok('evm->solana bridge build answers with an order id', b1.status === 200 && /^0x[0-9a-f]{64}$/.test(b1.json.order_id || ''), b1.json.order_id);
    ok('evm->solana build is an unsigned EVM call object (router + calldata, never submitted)',
      isEvmTx(b1.json.unsigned_transaction) && /evm/.test(b1.json.transaction_format || ''), b1.json.unsigned_transaction?.to);
    ok('evm->solana build states the signing boundary + the ERC-20 allowance step',
      /UNSIGNED/.test(b1.json.signing || '') && /never signs/.test(b1.json.signing || '') && /approve the router/.test(b1.json.signing || ''));
    const st = await call('GET', `/v1/bridge/${b1.json.order_id}/status`, { bearer: key });
    ok('unsubmitted evm->solana order reads honestly unknown', st.status === 200 && st.json.state === 'unknown', st.json.state);
  }
}

// --- EVM -> EVM bridge quote + build (Ethereum -> Base, USDC) ---------
const q2 = await call('POST', `/v1/wallets/${evmId}/bridge/quote`, { bearer: key, body: { token_in: 'USDC', amount: '100000000', dst_chain: 'base' } });
if (q2.status === 503) blockedStep('evm->evm bridge quote', 'upstream rationed (503)');
else {
  ok('evm->evm bridge quote', q2.status === 200 && q2.json.source?.chain === 'ethereum' && q2.json.destination?.chain === 'base'
    && BigInt(q2.json.destination.amount_out) > 0n,
    `100 USDC on Ethereum -> ${q2.json.destination?.amount_out_ui} USDC on Base`);
  const b2 = await call('POST', `/v1/wallets/${evmId}/bridge/build`, { bearer: key, body: { token_in: 'USDC', amount: '100000000', dst_chain: 'base', dst_address: EVM_DST } });
  if (b2.status === 503) blockedStep('evm->evm bridge build', 'upstream rationed (503)');
  else {
    ok('evm->evm bridge build answers with an order id + EVM call object', b2.status === 200 && /^0x[0-9a-f]{64}$/.test(b2.json.order_id || '') && isEvmTx(b2.json.unsigned_transaction), b2.json.order_id);
    ok('evm->evm build states the allowance step for the ERC-20 input', /approve the router/.test(b2.json.signing || ''));
  }
}

// --- EVM -> EVM with a NATIVE input: no allowance may be claimed ------
const b3 = await call('POST', `/v1/wallets/${evmId}/bridge/build`, { bearer: key, body: { token_in: 'ETH', amount: '50000000000000000', dst_chain: 'base', dst_address: EVM_DST } });
if (b3.status === 503) blockedStep('evm->evm native bridge build', 'upstream rationed (503)');
else {
  ok('evm->evm native (ETH) bridge build answers', b3.status === 200 && isEvmTx(b3.json.unsigned_transaction), b3.json.order_id);
  ok('native input: the signing note claims NO approval step', b3.status === 200 && !/approve the router/.test(b3.json.signing || '') && /UNSIGNED/.test(b3.json.signing || ''));
}

// --- audit: the bridge builds are on the evm wallet's trail -----------
const audit = await call('GET', `/v1/wallets/${evmId}/audit`, { bearer: key });
const builds = (audit.json.trail || []).filter((e) => e.event === 'wallet.bridge_built');
ok('audit trail records the evm bridge builds', builds.length >= 2, `${builds.length} wallet.bridge_built`);

// --- opportunistic probe: is the keyless Solana RPC wall lifting? ----
// One balance read on the throwaway Solana wallet. A 200 says the
// Worker's RPC reads are being served again (the v2 proof's blocked
// legs may be runnable); a 503 says the wall stands and 38/40 stays.
const bal = await call('GET', `/v1/wallets/${solId}/balance`, { bearer: key });
console.log(`note - solana balance read on the proof wallet answered HTTP ${bal.status} (200 = RPC wall lifting, 503 = wall stands)`);

console.log(`\nBRIDGE MATRIX PROOF: ${step - blocked - fails}/${step} proven${blocked ? `, ${blocked} BLOCKED (upstream rationing)` : ''}${fails ? `, ${fails} FAILED` : ''} — account ${acct}`);
if (blocked) process.exitCode = 2;
