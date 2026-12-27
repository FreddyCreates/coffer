// Spin a one-shot burner (burner-v2): born with a required clock
// and a required return address, it makes exactly ONE judged
// transfer out — then sweeps its remainder home and its secret
// is destroyed in the same act. The key can never be exported:
// a copied key is a reusable key, so the key never leaves.
//
//   COFFER_KEY=sk_wal_… npx tsx examples/spin-a-burner.ts
import { CofferClient } from '../src/index.js';

const coffer = new CofferClient(process.env.COFFER_KEY);
const HOME = process.env.RETURN_ADDRESS!; // where the remainder goes
const DEST = process.env.DEST_ADDRESS!;   // the one payment's target

const burner = await coffer.createBurnerV2({
  ttlSeconds: 600,               // required — the clock is constitutive
  returnAddress: HOME,           // required — the remainder's named home
  network: 'devnet',
  policy: { spend_cap_raw: '100000000' }, // the one shot is capped at 0.1 SOL
  purpose: 'One-shot payment burner',
});
console.log('burner:', burner.id, burner.address);

// Fund burner.address, then take the one shot:
const spent = await coffer.burnerV2Spend(burner.id, { to: DEST, amount: '5000000' });
console.log('spend + burn:', spent);

// The wallet is gone: secret destroyed, tombstone on the record,
// burner_v2.burned on the audit trail. Anything sent to the
// burned address afterwards is unrecoverable — that is what
// one-shot means.
