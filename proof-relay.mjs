// proof-relay — Lane A step (iii): Coffer house-wallet balance reads
// through the chain-relay, compared against independent raw RPC reads
// (devnet + mainnet public endpoints, from this host) and against the
// Sendapay admin app's Wallets window (which reads Coffer itself).
// The house key is read in-process from its 0600 home, never printed.
import { readFileSync } from 'node:fs';
const COFFER = 'https://coffer.pocketnova.app';
const ADMIN = 'https://sendapay-admin.pocketnova.app';
const house = JSON.parse(readFileSync(process.env.HOME + '/.pocketnova-wallets/house-account.json', 'utf8'));
const KEY = house.api_key || house.key || house.apiKey;
const ACCOUNT = house.account_id || house.accountId || 'acc_4ab771b0d49a708019';
if (!KEY) { console.error('house-account.json carries no api key field'); process.exit(1); }
console.log('house account:', ACCOUNT);
let fails = 0;
const row = (n, ok, d) => { console.log(ok ? 'PASS' : 'FAIL', n, '—', d); if (!ok) fails++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function rawBal(address, network) {
  const url = network === 'devnet' ? 'https://api.devnet.solana.com' : 'https://api.mainnet-beta.solana.com';
  for (let i = 0; i < 5; i++) {
    try {
      const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getBalance', params: [address, { commitment: 'confirmed' }] }) });
      if (res.status === 429 || res.status === 503) { await sleep(2500 * (i + 1)); continue; }
      const j = await res.json();
      if (j.error) throw new Error(j.error.message);
      return j.result?.value ?? 0;
    } catch (e) { if (i === 4) throw e; await sleep(2500 * (i + 1)); }
  }
}

const walletsRes = await fetch(COFFER + '/v1/wallets?limit=100', { headers: { Authorization: 'Bearer ' + KEY } });
const walletsBody = await walletsRes.json().catch(() => null);
console.log('wallet list HTTP:', walletsRes.status);
const wallets = walletsBody?.wallets || walletsBody?.result?.wallets || walletsBody?.items || [];
console.log('house wallets:', wallets.length);
row('house wallet list answers', walletsRes.status === 200 && wallets.length > 0, wallets.length + ' wallets');

let checked = 0, liveOk = 0;
for (const w of wallets) {
  const addr = w.address || w.pubkey;
  const net = w.network === 'devnet' ? 'devnet' : 'mainnet-beta';
  if (!addr || w.type === 'evm') continue;
  const balRes = await fetch(COFFER + '/v1/wallets/' + w.id + '/balance', { headers: { Authorization: 'Bearer ' + KEY } });
  const bal = await balRes.json().catch(() => null);
  if (balRes.status !== 200) {
    row('balance ' + (w.label || w.id), false, 'HTTP ' + balRes.status + ' ' + JSON.stringify(bal).slice(0, 120));
    continue;
  }
  const raw = await rawBal(addr, net);
  const liveLamp = bal.lamports ?? bal.balance?.lamports;
  const agree = Number(liveLamp) === raw;
  checked++;
  if (agree) liveOk++;
  row('balance ' + (w.label || w.id) + ' [' + net + ']', agree,
    'coffer lamports ' + liveLamp + ' raw ' + raw + ' coverage ' + JSON.stringify(bal.coverage ?? bal.balance?.coverage ?? null));
}
row('all house balance reads live + agree with raw', checked > 0 && liveOk === checked, liveOk + '/' + checked);

// Admin agreement: the Wallets window renders Coffer's numbers
// server-side behind the operator door. Compare its counts.
const opToken = readFileSync(process.env.HOME + '/workspace/sendapay-admin-app/app/.operator-token', 'utf8').trim();
const login = await fetch(ADMIN + '/login/operator', {
  method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams({ token: opToken }), redirect: 'manual',
});
const setc = typeof login.headers.getSetCookie === 'function' ? login.headers.getSetCookie().join(';') : (login.headers.get('set-cookie') || '');
const m = setc.match(/asid=([^;]+)/);
if (m) {
  const page = await fetch(ADMIN + '/wallets', { headers: { Cookie: 'asid=' + m[1] } });
  const text = (await page.text()).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
  console.log('admin /wallets HTTP:', page.status);
  const hasHouse = text.includes(ACCOUNT) || wallets.some((w) => text.includes(w.address || ''));
  row('admin Wallets window shows the house account/wallets', hasHouse, hasHouse ? 'found' : 'not found in page text');
  const unavail = (text.match(/Balance unavailable/g) || []).length;
  console.log('admin page "Balance unavailable" cells:', unavail);
  row('admin Wallets window has live balances (no unavailable cells for house wallets)', unavail === 0, unavail + ' unavailable cells');
} else {
  row('admin operator login', false, 'no session cookie (HTTP ' + login.status + ')');
}
console.log(fails ? `COFFER PROOF: ${fails} FAILURES` : 'COFFER PROOF: ALL PASS');
process.exitCode = fails ? 1 : 0;
