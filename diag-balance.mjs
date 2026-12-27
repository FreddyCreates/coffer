// Diagnostic: mint -> create operational wallet -> GET balance, with
// timing. Never prints any key material. Scratch tooling for the
// step-10 balance failure (kept in the records home because /tmp does
// not survive host restarts).
import { readFileSync } from 'node:fs';

const BASE = process.env.BASE ?? 'https://coffer.pocketnova.app';
const operator = readFileSync(process.env.HOME + '/.pocketnova-wallets/operator.key', 'utf8').trim();

async function call(method, path, { bearer, body } = {}) {
  const t0 = Date.now();
  const res = await fetch(BASE + path, {
    method,
    headers: {
      ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
      ...(body ? { 'content-type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, text, ms: Date.now() - t0 };
}

const mint = await call('POST', '/v1/keys', { bearer: operator, body: { account: 'Diag Account' } });
console.log('mint status:', mint.status, `(${mint.ms}ms)`);
const key = JSON.parse(mint.text).api_key;

const w = await call('POST', '/v1/wallets', { bearer: key, body: { type: 'operational', label: 'diag' } });
console.log('create status:', w.status, `(${w.ms}ms)`);
const wallet = JSON.parse(w.text);
console.log('wallet id:', wallet.id, 'address:', wallet.address);

const b = await call('GET', `/v1/wallets/${wallet.id}/balance`, { bearer: key });
console.log('balance status:', b.status, `(${b.ms}ms)`);
console.log('balance body:', b.text.slice(0, 900));
