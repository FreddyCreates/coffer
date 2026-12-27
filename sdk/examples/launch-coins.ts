// Launch coins — three flavors, one engine. Every launch is
// policy-judged, approval-gated, read back and verified on
// chain before it counts as live, and registered at verified
// birth (born watched; Senda-native through the sendaCoin
// record). Coffer charges nothing on these doors while
// liveCharging is false — the cost is the chain cost only.
//
//   COFFER_KEY=sk_wal_… ISSUER=<wallet_id> RESERVE=<wallet_id> \
//     npx tsx examples/launch-coins.ts
import { CofferClient } from '../src/index.js';

const coffer = new CofferClient(process.env.COFFER_KEY);
const ISSUER = process.env.ISSUER!;   // a funded Coffer Solana wallet
const RESERVE = process.env.RESERVE!; // a Coffer wallet holding the reserve

// 1) EASY — one call: name, ticker, description (image
//    optional). The engine defaults the rest: Token-2022,
//    1,000,000,000 supply / 6 decimals, mint authority revoked
//    in the creation transaction, backing stated none.
const easy = await coffer.launchEasy({
  walletId: ISSUER,
  name: 'Harbor Points',
  symbol: 'HPTS',
  description: 'The harbor loyalty point, as a coin.',
});
console.log('easy launch:', easy);

// 2) BACKED — a coin issued against a real reserve. The
//    reserve wallet below holds SOL; supply 25 whole tokens
//    at 6 decimals is 25,000,000 raw units, judged against
//    the reserve's ACTUAL lamport balance at birth — an
//    over-reserve launch refuses by name before anything
//    signs. The proof door reads the reserve and the supply
//    side by side, publicly; holders exit through redeem.
const backed = await coffer.launchBacked({
  walletId: ISSUER,
  name: 'Harbor Reserve Coin',
  symbol: 'HBRC',
  description: 'One coin, one raw unit of SOL reserve behind it.',
  supply: '25',
  decimals: 6,
  reserveAsset: 'SOL',
  reserveWalletId: RESERVE,
}) as { launch: { launch_id: string; mint: string } };
console.log('backed launch:', backed.launch);

const proof = await coffer.launchProof(backed.launch.mint);
console.log('reserve proof:', proof);

// 3) REDEEM — burn 5 whole coins (5,000,000 raw) from the
//    supply wallet; the reserve releases pro-rata:
//    reserve held × 5,000,000 / 25,000,000, read fresh at
//    the act, paid to the holder's address by default.
const redeemed = await coffer.launchRedeem(backed.launch.launch_id, { amountRaw: '5000000' });
console.log('redeemed:', redeemed);

// 4) SENDA-NATIVE — the record Senda's surfaces read for
//    either coin: identity, supply, flavor, backing, price
//    state (a recorded pool, or unpriced — stated).
const senda = await coffer.sendaCoin(backed.launch.mint);
console.log('senda record:', senda);
