// A treasury: a production wallet born with a spend policy and
// born covered (a recovery path is bound at birth — no wallet is
// born naked). The house operations treasuries (agent services,
// fee accounts, ferry operations) are this exact type on the
// house account; your own treasury is the same door.
//
//   COFFER_KEY=sk_wal_… npx tsx examples/treasury-ops.ts
import { CofferClient } from '../src/index.js';

const coffer = new CofferClient(process.env.COFFER_KEY);

const treasury = await coffer.createTreasury({
  network: 'devnet',
  label: 'Agent Services Treasury',
  purpose: 'Holds agent-service float; spends under cap',
  policy: { spend_cap_raw: '500000000', require_approval: true },
});
console.log('treasury:', treasury.id, treasury.address);
console.log('ready to receive:', treasury.ready_to_receive);

// Balances answer from Coffer's maintained chain state — the
// answer carries its sync age and coverage, never a guess.
const balance = await coffer.balance(treasury.id);
console.log('kept-state balance:', balance);
