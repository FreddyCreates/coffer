// Provision a fee sponsor — the wallet that pays the network fee
// when one of your wallets passes its own policy but cannot cover
// the fee. One sponsor per network; provisioning is idempotent.
//
//   COFFER_KEY=sk_wal_… npx tsx examples/provision-a-sponsor.ts
import { CofferClient } from '../src/index.js';

const coffer = new CofferClient(process.env.COFFER_KEY);

// Read the state first: Coffer claims no sponsorship where none
// is provisioned.
const before = await coffer.feeSponsor('devnet');
console.log('before:', before.state);

// Provision with explicit caps (lamports): at most 0.01 SOL of
// fees per transaction, 0.1 SOL per day. Omit the caps for the
// house defaults.
const sponsor = await coffer.provisionFeeSponsor({
  network: 'devnet',
  perTxCapLamports: '10000000',
  dailyCapLamports: '100000000',
  purpose: 'Agent services fee sponsor (devnet)',
});
console.log('sponsor wallet:', sponsor.id, sponsor.address);
console.log('state:', sponsor.fee_sponsor_state);

// Fund sponsor.address with SOL like any wallet — sponsorship
// engages automatically on the transfer door from then on, and
// every sponsorship and refusal lands on the audit trail
// (fee.sponsored / fee.sponsor_refused).
const after = await coffer.feeSponsor('devnet');
console.log('after:', after.state, after.fee_sponsor);
