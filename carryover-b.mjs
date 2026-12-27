// Carry-over step B: read the state created at the old door back from
// the NEW door (coffer.pocketnova.app). Same account key, same wallet —
// proof the rename moved the door, not the data. Deletes .carryover.json.
import { readFileSync, unlinkSync } from 'node:fs';

const NEW = 'https://coffer.pocketnova.app';
const savedPath = new URL('./.carryover.json', import.meta.url);
const saved = JSON.parse(readFileSync(savedPath, 'utf8'));

const res = await fetch(`${NEW}/v1/wallets/${saved.wallet_id}`, {
  headers: { authorization: `Bearer ${saved.api_key}` },
});
const json = JSON.parse(await res.text());
unlinkSync(savedPath);
if (res.status !== 200 || json.address !== saved.address) {
  console.log(`CARRYOVER FAIL: status ${res.status}, body ${JSON.stringify(json).slice(0, 200)}`);
  process.exit(1);
}
console.log(`CARRYOVER OK: wallet ${json.id} (${json.address}) created under the old door reads back at coffer.pocketnova.app`);
