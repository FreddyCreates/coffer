# CHECKPOINT — Coffer fee sponsorship (2026-12-06)

Order (architect, ShopStream chat, 2026-12-06 10:28 CST): "Build fee
sponsorship into Coffer first" — his tap on the decision widget,
followed by his ruling: he sent $1 USDC to Coffer test wallet
`wal_b5793b9abba6d61d45` (`DSZGnBFf6mEeLpzBH6x96A5SRrHFddmzQRbeS4oq1yy7`,
mainnet) and the send-back was impossible because the wallet holds
0 SOL and Coffer had no sponsored fee-payer path. The error class —
money received but invisible, un-notified, and unmovable — must
NEVER happen when users use Coffer. This lane is the structural fix
for the unmovable leg. (Visibility = Agent Mirror, landed 4762b09;
notification = the deposit-notifications lane.)

Worktree: `~/workspace/coffer-fee-sponsor`, branch `fee-sponsorship`
off `ship-coffer` tip `2b2b9a4`. The main tree was left untouched
(the deposit-notifications lane is editing it in place).

## 1. Diagnosis — where the fee payer is chosen today (file/line evidence)

- `src/crypto.ts` `serializeLegacyTx(feePayer, blockhash, ixs)` —
  the fee payer is a build-time choice, always the sender:
  `buildSolanaNativeTransferTx` and `buildSolanaTokenTransferTx`
  both passed `from` as the payer (and the token builder also made
  `from` the destination-ATA create payer, i.e. the rent payer).
- `src/handler.ts` `transferWalletRoute` (Solana paths): fee =
  `SOLANA_BASE_FEE_LAMPORTS` (5,000) + `ATA_RENT_LAMPORTS`
  (2,039,280) only when the destination ATA does not exist. No
  balance check, no alternate payer — a 0-SOL wallet's signed build
  is rejected by the network for insufficient funds for fee.
- Signing: `maybeSignBuild` judges the sender's own policy
  (`judgeWalletPolicy` — per-signature cap in the asset's raw
  units), unseals the sender's secret, and signs with
  `signSolanaTransaction`, which fills exactly the signer's own
  slot and preserves the others — so a second (sponsor) signature
  composes without new crypto.
- Grep of the full handler/trade/crypto source before this lane:
  no fee-payer substitution, no sponsor, no gasless mode.
  `submitSignedTransaction` sends the signed tx as-is.

## 2. Design — what was built

**Sponsor wallet.** A new production role type, `fee-sponsor`
(registered in `WALLET_TYPE_INFO`, member of `PRODUCTION_TYPES`):
a Solana keypair sealed with the same AES-256-GCM per-account
envelope as every other Coffer wallet (`createOneWallet`'s existing
production branch — no new key handling). Born with a policy like
every production type, PLUS sponsor caps in its meta:
`fee_sponsor { per_tx_cap_lamports, daily_cap_lamports }`.
Defaults when a create names none: **per-transaction 10,000,000
lamports (0.01 SOL)** — the largest single sponsored fee today is
2,044,280 (base fee + ATA rent), ~4.9× headroom — and **per UTC
day 100,000,000 lamports (0.1 SOL)**. Zero caps are refused at
parse time (a sponsor that can never pay is a misconfiguration).
The day's spend is DERIVED from the `fee.sponsored` audit events
(`sponsorDailySpentLamports`), never a mutable counter.

**Provisioning door** (account-self style, beside recovery-wallet):
- `POST /v1/account/fee-sponsor` — live secret keys only
  (`FEE_SPONSOR_FORBIDDEN` otherwise). Idempotent: an existing
  sponsor on the network is returned (200, `already_provisioned`),
  never duplicated. Creation runs through `parseWalletSpec` +
  `enforceLongTermBirthGate` + `createOneWallet`, so the
  long-term birth gate applies exactly as for every production
  wallet: on a real-money network the sponsor is born covered
  (account recovery bound, create-time `recovery_wallet`, or the
  audited `acknowledge_unprotected: true`) or not born at all
  (409 `BACKUP_REQUIRED`). Backup state at birth for the test
  provisioning in the battery: `account_recovery` when bound in
  the same call; otherwise the wallet view carries the standard
  `BACKUP_WARNING` until covered.
- `GET /v1/account/fee-sponsor` — the state read: `provisioned`
  (wallet id, address, caps) or `not_provisioned`, named plainly.
- `GET /v1/account` self view gains `fee_sponsors` (every sponsor
  on the account, with caps) + a `fee_sponsor` explainer line.

**Transfer integration** (`transferWalletRoute`, Solana native +
SPL; EVM untouched — fee-payer sponsorship is a Solana shape).
`evaluateFeeSponsorship` runs in quote and build:
- Sender SOL balance read through the same RPC layer as every
  other transfer read. Unreadable balance = unknown = behave
  exactly as before this module existed (never sponsor, never
  break the transfer).
- No sponsorship when the wallet covers principal + fee itself,
  when the sender is watch/multisig/nested (external signers pay
  their own fees by design), or when the sender IS the sponsor.
- Sponsorship engages only when ALL hold: balance covers the
  principal but not principal + fee; a sponsor exists on the
  sender's network; the transfer passes the sender's OWN policy
  (existence + per-sign cap, evaluated non-throwingly — the
  throwing judge still runs at sign time in `maybeSignBuild`);
  fee ≤ per-tx cap; day's sponsored total + fee ≤ daily cap;
  sponsor balance ≥ fee.
- When engaged, the builders take `feePayer = sponsor`
  (`buildSolanaNativeTransferTx` / `buildSolanaTokenTransferTx`
  gained an optional `feePayer` — absent, output is byte-identical
  to the historical single-signer build; the ATA-create payer is
  the sponsor too, so the sponsored fee covers base + rent
  exactly as quoted).
- Quote and build responses carry honest fields:
  `fee_sponsored` (bool), `fee_payer` (the address that pays —
  sponsor or the wallet itself), `fee_lamports`, and when
  sponsored a `fee_sponsor { wallet_id, address, note }` block.
  When a shortfall exists but sponsorship cannot engage, a
  `fee_sponsorship_gap { state, note }` names the exact gap:
  `no_sponsor` · `policy` · `over_cap` · `sponsor_underfunded` ·
  `sponsor_balance_unknown` · `insufficient_balance` (principal
  shortfall — sponsorship covers fees, never the amount).

**Co-signing** (`maybeSignBuild`, Solana branch): after the
sender's policy judge passes and the sender signs its own slot
exactly as today, the sponsor's secret is unsealed in Coffer and
signs slot 0. `value.signature` becomes the sponsor's signature
(the fee payer's slot IS the transaction signature);
`value.wallet_signature` keeps the sender's. Non-sponsored paths
are byte-identical to before.

**Audit** (hash-chained, on the SENDER wallet's trail, where the
transfer's own events live):
- `fee.sponsored` { sponsor_id, lamports, signature, submitted } —
  chained after signing (and after submission when `submit:true`,
  carrying the submitted signature). Signature is the transaction
  signature when submitted; otherwise the sponsor's slot-0
  signature, which is the transaction signature by construction.
- `fee.sponsor_refused` { rule: per_tx_cap | daily_cap |
  sponsor_underfunded, lamports, sponsor_id, cap/balance detail } —
  chained on BUILD calls only (a quote never writes the chain).
- `fee.sponsor_provisioned` { sponsor_id, network, caps } at the
  provisioning door, beside the standard `wallet.created`.

## 3. Tests

New suite `test/fee-sponsorship.test.ts` — **10 tests, 10 pass,
0 fail** (solo run, stub RPC in the codebase's own style):
(a) 0-SOL wallet holding USDC builds + signs + submits with the
sponsor as fee payer — 2 signature slots, slot 0 = sponsor, slot 1
= wallet, both signatures verify against their own keys;
(b) missing destination ATA — fee 2,044,280 sponsored, sponsor
funds the create; (c) policy-failing transfer gets NO sponsorship
(quote names the `policy` gap; signed build still 403
WALLET_POLICY_CAP; no fee.sponsored ever chained);
(d) per-tx cap refusal — named `over_cap` on quote (no chain
write), `fee.sponsor_refused { rule: per_tx_cap }` chained on
build; (e) daily cap derived from the chain — first sponsorship
of the day lands, second refuses `daily_cap`; (f) underfunded
sponsor refuses by name, chained; (g) no sponsor configured —
`no_sponsor` gap named, single-signer behavior byte-for-byte the
old shape, GET door reads `not_provisioned`; (h) a wallet that
can pay its own fee is never sponsored and shows no gap;
(i) native SOL — balance covering the amount but not amount+fee
is sponsored; (j) provisioning — birth gate refuses unprotected
(409 BACKUP_REQUIRED), create-time recovery binding lands
(`account_recovery`), provisioning is idempotent, default caps
ride the wallet record.

Full battery (`npm test`, all suites): **still running at commit
time** under the build-lock (lane `coffer-fee-sponsor-full`, held
since 16:48:36Z, heartbeat live) — its result lands separately;
this checkpoint claims only the fee-sponsorship suite's 10/10
and the clean `tsc --noEmit` typecheck. Any regression it
surfaces gets a fix-forward commit on this branch.

## 4. Files

- Created: **2** — `test/fee-sponsorship.test.ts`,
  `CHECKPOINT-fee-sponsorship.md` (this file).
- Modified: **2** — `src/handler.ts` (type registration,
  production-type membership, spec/meta plumbing, sponsorship
  evaluator + response fields, transfer-route wiring, co-sign in
  maybeSignBuild, provisioning door, account self view),
  `src/crypto.ts` (optional `feePayer` on both Solana builders).
- Deleted: **0**.

## 5. Owed steps — named plainly, NOT done here

1. **Sponsor provisioning + float funding — HOUSE work, part of
   the ship (architect's correction, 2026-12-06 11:49 CST: "I
   already did as much funding as a user should do — the dollar,
   that's it.").** The sponsor's SOL float is Coffer's own
   operating cost (~5,000 lamports per sponsored send, plus ATA
   rent when a build creates the destination account) — it is
   NEVER a step for him, and the send-back does not wait on him
   sending anything else. Ship sequence, house side, once the
   deploy lands and the doors answer: provision the sponsor on
   the house account (POST /v1/account/fee-sponsor), then check
   the house account's own wallets for a mainnet SOL source and
   fund the sponsor from house resources. If no house wallet
   holds mainnet SOL at that point, that is a HOUSE-side blocker
   to be named here — never a request back to him. No funds
   moved in this build lane; the $1 test wallet's send-back runs
   as soon as the deployed sponsor is provisioned and floated by
   the house.
2. **Deploy via the egress queue — NOT live.** This branch is
   built and pushed to the forge only. Production Coffer still
   runs the pre-sponsorship build; the deploy rides the egress
   queue like every other Coffer ship, and nothing in this
   checkpoint claims otherwise.
3. Full-battery result (see §3) — in flight at commit time.
