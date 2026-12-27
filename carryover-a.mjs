// Carry-over step A: create state at the OLD door (wallets.pocketnova.app)
// before the domain move, so step B can prove the same Worker/DO state
// answers at the new door. Writes the proof account key + wallet id to
// .carryover.json (0600, deleted by step B). Never prints the key.
import { readFileSync, writeFileSync } from 'node:fs';

const OLD = 'https://wallets.pocketnova.app';
const operator = readFileSync(process.env.HOME + '/.pocketnova-wallets/operator.key', 'utf8').trim();

async function call(base, method, path, { bearer, body } = {}) {
  const res = await fetch(base + path, {
    method,
    headers: {
      ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
      ...(body ? { 'content-type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, json: JSON.parse(await res.text()) };
}

const mint = await call(OLD, 'POST', '/v1/keys', { bearer: operator, body: { account: 'Carryover Proof' } });
if (mint.status !== 201) throw new Error(`mint at old door: ${mint.status}`);
const w = await call(OLD, 'POST', '/v1/wallets', {
  bearer: mint.json.api_key,
  body: { type: 'operational', label: 'carryover proof wallet' },
});
if (w.status !== 201) throw new Error(`create at old door: ${w.status}`);
writeFileSync(
  new URL('./.carryover.json', import.meta.url),
  JSON.stringify({ api_key: mint.json.api_key, wallet_id: w.json.id, address: w.json.address }),
  { mode: 0o600 },
);
console.log(`carryover state created at old door: wallet ${w.json.id} (${w.json.address})`);
