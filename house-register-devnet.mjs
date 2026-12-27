// Register the house's eight DEVNET system wallets into Coffer as
// watch wallets under the house account, now that Coffer carries a
// network dimension (2026-11-19 production pass). Idempotent: a
// wallet is skipped when an active watch with the same address AND
// network 'devnet' already exists — EgNsqNF58… legitimately exists
// on both networks (its mainnet watch predates the network field),
// so the dedupe key is address + network, never the address alone.
// The house key is read from its 0600 home and never printed.
import { readFileSync } from 'node:fs';

const BASE = 'https://coffer.pocketnova.app';
const house = JSON.parse(readFileSync(process.env.HOME + '/.pocketnova-wallets/house-account.json', 'utf8'));
const KEY = house.api_key ?? house.key ?? house.apiKey;
if (!KEY) { console.error('house-account.json carries no api key field'); process.exit(1); }

const WALLETS = [
  ['4ttB9VBAfvMsKuyXiPwuzpcXyQ2xtUGoEPqWYz7Ta2NA', 'minutely', 'Minutely · Order book deploy payer (devnet)'],
  ['EaZPMYVrhdSyCUA1zYCU8ZATuEDrq2kWTm5HrLUFnggQ', 'minutely', 'Minutely · Deploy funding-attempt wallet (devnet)'],
  ['3rXxtV7kkT7ZVkawFapBSz1PQwTN6MnDwKAHSTtW3M3T', 'sendapay', 'Sendapay · Fixture 3 payer — settles fixture checkouts/requests (devnet)'],
  ['3AVaBEf1tywcHMQveLF3bqkBguX8NjVqXtYiW7UrLBjE', 'sendapay', 'Sendapay · Fixture 3 company wallet (devnet)'],
  ['EgNsqNF58VFtc6LCbnWGGx7cgbjU7MvFrxckRvGL8JhK', 'sendapay', 'Sendapay · Fresh fixture company wallet — admin walk (devnet)'],
  ['BU3U64LvMVm1PAyF7SZn92rr78GwHvoycPZnDgXwgByz', 'own-proving', 'Own-Proving · Seal address (devnet)'],
  ['FNrbYHPxUEJz7ftrLMkMhC66g1KoudFsXPMTp6fMaY5q', 'own-proving', 'Own-Proving · Minutely address (devnet)'],
  ['5tUHAcnyxxuFKC26MQG8kKFKZfRrftYr9i95kbHFMxiF', 'vaultnet', 'VaultNet · devnet address (Own-Proving lane)'],
];

async function api(method, path, body) {
  const res = await fetch(BASE + path, {
    method,
    headers: { authorization: 'Bearer ' + KEY, 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(180_000),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* keep null */ }
  return { status: res.status, json };
}

const list = await api('GET', '/v1/wallets?limit=100&offset=0');
if (list.status !== 200) { console.error('wallet list failed', list.status, JSON.stringify(list.json)); process.exit(1); }
const existing = new Map();
for (const w of list.json.wallets) {
  if (w.status === 'active') existing.set(w.address + '|' + (w.network ?? 'mainnet-beta'), w);
}
console.log(`house account ${house.account_id ?? ''} — ${list.json.total} wallets before`);

let created = 0, skipped = 0, failed = 0;
const ids = {};
for (const [address, service, label] of WALLETS) {
  const prior = existing.get(address + '|devnet');
  if (prior) { console.log(`SKIP  ${address} devnet already registered as ${prior.id}`); ids[address] = prior.id; skipped++; continue; }
  const r = await api('POST', '/v1/wallets', { type: 'watch', address, network: 'devnet', service, label });
  if (r.status === 201) {
    console.log(`OK    ${r.json.id}  ${address}  service=${r.json.service} network=${r.json.network}`);
    ids[address] = r.json.id; created++;
  } else {
    console.log(`FAIL  ${address} -> ${r.status} ${JSON.stringify(r.json)}`); failed++;
  }
}
console.log(`created ${created}, skipped ${skipped}, failed ${failed}`);

const services = await api('GET', '/v1/services');
console.log('GET /v1/services ->', services.status, JSON.stringify(services.json));

// The proof read: the Minutely deploy payer holds 6 devnet SOL
// (verified 2026-11-19 18:53 CST via Explorer + Solscan). Coffer's
// own devnet read should agree — or answer its honest 503.
const payerId = ids['4ttB9VBAfvMsKuyXiPwuzpcXyQ2xtUGoEPqWYz7Ta2NA'];
if (payerId) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    const bal = await api('GET', `/v1/wallets/${payerId}/balance`);
    console.log(`balance 4ttB… (attempt ${attempt}) ->`, bal.status, JSON.stringify(bal.json));
    if (bal.status === 200) break;
    await new Promise((r) => setTimeout(r, 20_000));
  }
}
process.exit(failed ? 1 : 0);
