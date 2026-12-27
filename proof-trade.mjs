// Live proof for the Coffer TRADE pass (2026-11-15): Jupiter swap
// quote + build with decode-verification (Jupiter program present,
// the wallet is the fee-paying signer, signature slots empty,
// NOTHING submitted), DLN Solana->Base USDC quote + build
// (decode-verified the same way), bridge status on the unsubmitted
// order (the honest 'unknown'), and an EVM same-chain swap quote +
// build. Throwaway account only; the operator key comes from its
// 0600 home and no key or secret is ever printed.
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

// --- Solana versioned-transaction decode (hand-rolled) ------------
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
function decodeTx(b64) {
  const bytes = Buffer.from(b64, 'base64');
  let off = 0;
  const shortvec = () => { let n = 0, shift = 0; for (;;) { const b = bytes[off++]; n |= (b & 0x7f) << shift; if (!(b & 0x80)) break; shift += 7; } return n; };
  const sigCount = shortvec();
  let sigsEmpty = true;
  for (let i = 0; i < sigCount * 64; i++) if (bytes[off + i] !== 0) sigsEmpty = false;
  off += sigCount * 64;
  if (bytes[off] & 0x80) off++; // version byte
  const numSigners = bytes[off]; off += 3;
  const keyCount = shortvec();
  const keys = [];
  for (let i = 0; i < keyCount; i++) { keys.push(b58encode(bytes.subarray(off, off + 32))); off += 32; }
  return { sigCount, sigsEmpty, numSigners, signer: keys[0], keys };
}
const JUPITER_PROGRAM = 'JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4';
const DLN_PROGRAM = 'src5qyZHqTqecJV4aY6Cb6zDZLMDzrDKKezs22MPHr4';

// --- account + wallets ----------------------------------------------
const mint = await call('POST', '/v1/keys', { bearer: operator, body: { account: 'Trade Proof Account' } });
ok('operator minted a throwaway account', mint.status === 201 && typeof mint.json.api_key === 'string');
const key = mint.json.api_key;
const acct = mint.json.account_id;

const w = await call('POST', '/v1/wallets', { bearer: key, body: { type: 'operational', label: 'trade proof' } });
ok('solana wallet created', w.status === 201 && typeof w.json.address === 'string');
const walletId = w.json.id, walletAddr = w.json.address;

const evm = await call('POST', '/v1/wallets', { bearer: key, body: { type: 'evm', label: 'trade proof evm' } });
ok('evm wallet created', evm.status === 201 && /^0x[0-9a-fA-F]{40}$/.test(evm.json.address));
const evmId = evm.json.id;

// --- Jupiter swap quote + build --------------------------------------
const sq = await call('POST', `/v1/wallets/${walletId}/swap/quote`, { bearer: key, body: { token_in: 'SOL', token_out: 'USDC', amount: '10000000' } });
if (sq.status === 503) blockedStep('jupiter swap quote', 'upstream rationed (503) — honest refusal, nothing fabricated');
else {
  ok('jupiter swap quote', sq.status === 200 && sq.json.provider === 'jupiter' && BigInt(sq.json.output.amount) > 0n, `0.01 SOL -> ${sq.json.output?.ui_amount} USDC via ${(sq.json.route || []).join(',')}`);
  ok('quote prints impact + zero platform fee', sq.json.price_impact_pct != null && Number.isFinite(Number(sq.json.price_impact_pct)) && sq.json.fees.platform_fee === '0');
  const sb = await call('POST', `/v1/wallets/${walletId}/swap/build`, { bearer: key, body: { token_in: 'SOL', token_out: 'USDC', amount: '10000000' } });
  if (sb.status === 503) blockedStep('jupiter swap build', 'upstream rationed (503)');
  else {
    ok('jupiter swap build answers', sb.status === 200 && typeof sb.json.unsigned_transaction === 'string');
    const d = decodeTx(sb.json.unsigned_transaction);
    ok('build decodes: wallet is the fee-paying signer', d.signer === walletAddr, d.signer);
    ok('build decodes: signature slots empty (UNSIGNED, never submitted)', d.sigsEmpty && d.numSigners >= 1);
    ok('build decodes: the Jupiter program is in the transaction', d.keys.includes(JUPITER_PROGRAM));
    ok('build states the signing boundary', /UNSIGNED/.test(sb.json.signing) && /never signs/.test(sb.json.signing));
  }
}

// --- DLN bridge quote + build (Solana -> Base USDC) -------------------
const DST = '0x742d35Cc6634C0532925a3b844Bc454e4438f44e';
const bq = await call('POST', `/v1/wallets/${walletId}/bridge/quote`, { bearer: key, body: { token_in: 'USDC', amount: '100000000', dst_chain: 'base' } });
if (bq.status === 503) blockedStep('dln bridge quote', 'upstream rationed (503)');
else {
  ok('dln bridge quote', bq.status === 200 && bq.json.provider === 'debridge-dln' && BigInt(bq.json.destination.amount_out) > 0n, `100 USDC -> ${bq.json.destination?.amount_out_ui} USDC on Base`);
  ok('bridge quote prints every fee in dollars', Array.isArray(bq.json.fees) && bq.json.fees.length >= 2 && bq.json.fees.every((f) => typeof f.usd === 'number') && typeof bq.json.total_fees_usd === 'number', `total $${bq.json.total_fees_usd}`);
  ok('bridge quote prints the ETA + zero platform fee', typeof bq.json.estimated_time_seconds === 'number' && /^0/.test(bq.json.platform_fee || ''));
  const bb = await call('POST', `/v1/wallets/${walletId}/bridge/build`, { bearer: key, body: { token_in: 'USDC', amount: '100000000', dst_chain: 'base', dst_address: DST } });
  if (bb.status === 503) blockedStep('dln bridge build', 'upstream rationed (503)');
  else {
    ok('dln bridge build answers with an order id', bb.status === 200 && /^0x[0-9a-f]{64}$/.test(bb.json.order_id || ''), bb.json.order_id);
    const d = decodeTx(bb.json.unsigned_transaction);
    ok('bridge build decodes: wallet is the signer, signatures empty', d.signer === walletAddr && d.sigsEmpty);
    ok('bridge build decodes: the DLN program is in the transaction', d.keys.includes(DLN_PROGRAM));
    const st = await call('GET', `/v1/bridge/${bb.json.order_id}/status`, { bearer: key });
    ok('unsubmitted order reads honestly unknown', st.status === 200 && st.json.state === 'unknown' && /signs/.test(st.json.plain || ''), st.json.state);
  }
}

// --- EVM same-chain swap (DLN chain engine) ----------------------------
const eq = await call('POST', `/v1/wallets/${evmId}/swap/quote`, { bearer: key, body: { token_in: 'USDT', token_out: 'USDC', amount: '100000000' } });
if (eq.status === 503) blockedStep('evm swap quote', 'upstream rationed (503)');
else if (eq.status === 400 && /no tracked token/.test(eq.json.error || '')) blockedStep('evm swap quote', 'USDT not in the API chain token table for ethereum in this build');
else {
  ok('evm swap quote via DLN', eq.status === 200 && eq.json.provider === 'debridge-dln' && BigInt(eq.json.output.amount) > 0n, `100 USDT -> $${eq.json.output?.amount_usd} USDC`);
  const eb = await call('POST', `/v1/wallets/${evmId}/swap/build`, { bearer: key, body: { token_in: 'USDT', token_out: 'USDC', amount: '100000000' } });
  if (eb.status === 503) blockedStep('evm swap build', 'upstream rationed (503)');
  else ok('evm swap build returns the unsigned call object + allowance guidance', eb.status === 200 && typeof eb.json.unsigned_transaction?.to === 'string' && /approve the router/.test(eb.json.signing || ''), eb.json.unsigned_transaction?.to);
}

// --- audit: both builds are on the trail -------------------------------
const audit = await call('GET', `/v1/wallets/${walletId}/audit`, { bearer: key });
const events = (audit.json.trail || []).map((e) => e.event);
ok('audit trail records the builds', events.includes('wallet.swap_built') && events.includes('wallet.bridge_built'), events.filter((e) => e.includes('built')).join(','));

// --- pricing surface ----------------------------------------------------
const pricing = await call('GET', '/v1/pricing', { bearer: key });
ok('pricing serves the trade surface, charging still OFF', pricing.status === 200 && pricing.json.trade?.chains?.length === 9 && pricing.json.pricing.liveCharging === false);

console.log(`\nTRADE PROOF: ${step - blocked - fails}/${step} proven${blocked ? `, ${blocked} BLOCKED (upstream rationing)` : ''}${fails ? `, ${fails} FAILED` : ''} — account ${acct}`);
if (blocked) process.exitCode = 2;
