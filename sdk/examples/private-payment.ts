// A money burner: one private payment, one life. Born armed with
// exactly one destination; every generic spend door refuses
// while it is armed, and fire() is the only exit. Paying a
// `private` wallet is the private payment: at fire time Coffer
// pays a fresh one-time deposit address for it — the chain shows
// an unlinked address, and the recipient's ledger credits under
// the detection discipline in the same act.
//
//   COFFER_KEY=sk_wal_… npx tsx examples/private-payment.ts
import { CofferClient } from '../src/index.js';

const coffer = new CofferClient(process.env.COFFER_KEY);
const HOME = process.env.RETURN_ADDRESS!;

const recipient = await coffer.createPrivateWallet({ purpose: 'Payment recipient' });

const burner = await coffer.createMoneyBurner({
  payToWalletId: recipient.id,     // the one destination: a private wallet
  // asset absent = SOL; amountRaw absent = the whole kept balance
  remainder: 'return',             // what is left comes home…
  returnAddress: HOME,             // …to this address
  network: 'devnet',
  purpose: 'One private payment',
});
console.log('armed:', burner.id, burner.address);

// Fund burner.address, then fire the one payment:
const fired = await coffer.fireMoneyBurner(burner.id);
console.log('fired + burned:', fired);

// money_burner.fired and money_burner.burned are on the audit
// trail with both signatures. A second fire refuses
// MONEY_BURNER_FIRED — the payment is never re-fired.
