// house-register — Coffer house-account audit + registration lane
// (2026-11-19, architect's wallet-dashboard order).
//
// Mints (or reuses) the house account under the operator key, lists
// its wallets as the API reports them, and registers the house's
// mainnet system wallet (Sendapay Fixture 2 company wallet) as a
// watch wallet. Keys are read from / written to 0600 files under
// ~/.pocketnova-wallets/ in-process — never printed.
import fs from 'node:fs';

const BASE = 'https://coffer.pocketnova.app';
const operator = fs.readFileSync(process.env.HOME + '/.pocketnova-wallets/operator.key', 'utf8').trim();

async function call(method, path, bearer, body) {
  const res = await fetch(BASE + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(bearer ? { Authorization: 'Bearer ' + bearer } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  let j = null; try { j = await res.json(); } catch { /* non-JSON */ }
  return { status: res.status, j };
}

const out = {};
out.health = await call('GET', '/health', null);
const ov = await call('GET', '/v1/admin/overview', operator);
out.overview = { status: ov.status, accounts: ov.j?.accounts, wallets: ov.j?.wallets, vaults: ov.j?.vaults };

const KEYFILE = process.env.HOME + '/.pocketnova-wallets/house-account.json';
let house;
if (fs.existsSync(KEYFILE)) {
  house = JSON.parse(fs.readFileSync(KEYFILE, 'utf8'));
  out.houseAccount = { reused: true, account_id: house.account_id };
} else {
  const mint = await call('POST', '/v1/keys', operator, { account: 'House — ItsNotAI agent systems' });
  if (mint.status !== 200 && mint.status !== 201 || !mint.j?.api_key) {
    console.log(JSON.stringify({ mintFailed: { status: mint.status, body: mint.j } }, null, 2));
    process.exit(1);
  }
  house = { account_id: mint.j.account_id, api_key: mint.j.api_key, name: 'House — ItsNotAI agent systems' };
  fs.writeFileSync(KEYFILE, JSON.stringify(house, null, 2), { mode: 0o600 });
  out.houseAccount = { reused: false, account_id: house.account_id };
}
const hk = house.api_key;
const listOf = (j) => j?.items || j?.wallets || [];

const before = await call('GET', '/v1/wallets?limit=100', hk);
out.walletsBefore = {
  status: before.status, total: before.j?.total,
  items: listOf(before.j).map((w) => ({ id: w.id, type: w.type, address: w.address, label: w.label })),
};

const FX2 = 'EgNsqNF58VFtc6LCbnWGGx7cgbjU7MvFrxckRvGL8JhK';
if (!listOf(before.j).some((w) => w.address === FX2)) {
  const label = 'Sendapay · Fixture 2 company wallet — beta receiving wallet (mainnet)';
  out.labelChars = label.length;
  const reg = await call('POST', '/v1/wallets', hk, { type: 'watch', address: FX2, label });
  out.registered = {
    status: reg.status,
    wallet: reg.j && { id: reg.j.id, type: reg.j.type, address: reg.j.address, network: reg.j.network, watch_only: reg.j.watch_only, label: reg.j.label },
  };
} else {
  out.registered = { alreadyPresent: true };
}

const after = await call('GET', '/v1/wallets?limit=100', hk);
const list = listOf(after.j);
out.walletsAfter = {
  status: after.status, total: after.j?.total,
  items: list.map((w) => ({ id: w.id, type: w.type, address: w.address, label: w.label, network: w.network, status: w.status })),
};

const fx2w = list.find((w) => w.address === FX2);
if (fx2w) {
  for (let i = 1; i <= 2; i++) {
    const bal = await call('GET', '/v1/wallets/' + fx2w.id + '/balance', hk);
    out['balanceAttempt' + i] = { status: bal.status, body: bal.j };
    if (bal.status === 200) break;
    if (i < 2) await new Promise((r) => setTimeout(r, 20000));
  }
  const audit = await call('GET', '/v1/wallets/' + fx2w.id + '/audit', hk);
  out.auditTrail = { status: audit.status, events: (audit.j?.entries || []).map((e) => e.event) };
}

const app = await fetch(BASE + '/app');
out.appDoor = { status: app.status, bytes: (await app.text()).length };
console.log(JSON.stringify(out, null, 2));
