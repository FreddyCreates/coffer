// Coffer's machine-readable API documents (Monday-demo pass,
// 2026-12-19) — the demo note's missing-doors item: production
// carried NO /.well-known/mcp.json and NO /openapi.json, so an
// agent arriving cold had llms.txt and the discovery document but
// no schema to bind against.
//
// Both documents are GENERATED, never hand-written:
// - the OpenAPI document below is rendered from REST_ROUTES, a
//   table transcribed from the dispatch code in handler.ts
//   (handleApi / handleAccountRoute / the sub-routers). A battery
//   test pins the table against the handler source — every static
//   path segment must appear as a literal in the dispatch — so the
//   table cannot silently drift from the engine.
// - the MCP server card (/.well-known/mcp.json) is generated in
//   handler.ts from the MCP_TOOLS table itself (mcpServerCard),
//   the same table tools/list serves; the battery pins its tool
//   count against a live tools/list call.
//
// Honesty rules, same as the rest of the discovery surface: a
// route is listed only if the dispatch serves it; auth is named
// per route (public / account key / operator key); the error
// schema states the model the engine now guarantees — every error
// body carries error + code + hint.

export interface RestRoute {
  method: 'get' | 'post' | 'patch' | 'put' | 'delete';
  /** OpenAPI path template, e.g. /v1/wallets/{wallet_id}/balance. */
  path: string;
  summary: string;
  auth: 'public' | 'account' | 'operator';
  tags: string[];
}

const A = 'account' as const;
const P = 'public' as const;
const O = 'operator' as const;

/** The REST surface, transcribed from the dispatch. Kept in the
 *  order an integrator meets it: discovery, account, wallets,
 *  payments, then the platform families. */
export const REST_ROUTES: RestRoute[] = [
  // — Discovery & documents —
  { method: 'get', path: '/health', summary: 'Liveness + build identity.', auth: P, tags: ['discovery'] },
  { method: 'get', path: '/.well-known/coffer.json', summary: 'The discovery document: doors, wallet types, pricing, guarantees.', auth: P, tags: ['discovery'] },
  { method: 'get', path: '/.well-known/coffer-flows.json', summary: 'The flow catalog: multi-step money flows an agent can run.', auth: P, tags: ['discovery'] },
  { method: 'get', path: '/.well-known/mcp.json', summary: 'The MCP server card, generated from the live tool table.', auth: P, tags: ['discovery'] },
  { method: 'get', path: '/openapi.json', summary: 'This document.', auth: P, tags: ['discovery'] },
  { method: 'get', path: '/.well-known/search', summary: 'The search descriptor: Coffer\'s real search surfaces, named.', auth: P, tags: ['discovery'] },
  { method: 'get', path: '/agent.json', summary: 'The agent card slice of the discovery document.', auth: P, tags: ['discovery'] },
  { method: 'get', path: '/.well-known/agent-services.json', summary: 'The public service-agent catalog.', auth: P, tags: ['discovery'] },
  { method: 'get', path: '/v1/pricing', summary: 'The pricing document: the free tier and the per-request price after it.', auth: P, tags: ['discovery'] },

  // — Account —
  { method: 'post', path: '/v1/signup', summary: 'Self-serve an account; the response carries the one-time master key and the return path.', auth: P, tags: ['account'] },
  { method: 'post', path: '/v1/account/recover/challenge', summary: 'Begin recovery-key account recovery: names the bound recovery wallet.', auth: P, tags: ['account'] },
  { method: 'post', path: '/v1/account/recover', summary: 'Complete recovery with a signature from the bound recovery wallet; mints a fresh master key.', auth: P, tags: ['account'] },
  { method: 'get', path: '/v1/account', summary: 'The account record.', auth: A, tags: ['account'] },
  { method: 'get', path: '/v1/account/overview', summary: 'Account overview: wallets, counts, standing.', auth: A, tags: ['account'] },
  { method: 'get', path: '/v1/account/export', summary: 'Whole-account export.', auth: A, tags: ['account'] },
  { method: 'get', path: '/v1/account/recovery-wallet', summary: 'The bound recovery wallet — every account always has one (owner-bound or the engine default).', auth: A, tags: ['account'] },
  { method: 'post', path: '/v1/account/recovery-wallet', summary: 'Bind (or rebind) the account recovery wallet; unbinding an owner wallet rebinds the engine default in the same act.', auth: A, tags: ['account'] },
  { method: 'post', path: '/v1/account/recovery-wallet/export', summary: 'Export the engine-generated recovery key. Master key + {"confirm":"EXPORT"}; audited.', auth: A, tags: ['account'] },
  { method: 'post', path: '/v1/account/rotate-key', summary: 'Rotate the account key; the old key dies in the same act.', auth: A, tags: ['account'] },
  { method: 'get', path: '/v1/account/fee-sponsor', summary: 'The fee sponsor\'s provisioning state — not_provisioned until the house provisions it.', auth: A, tags: ['account'] },
  { method: 'post', path: '/v1/account/fee-sponsor', summary: 'Provision the account fee-sponsor wallet.', auth: A, tags: ['account'] },
  { method: 'get', path: '/v1/account/notifications', summary: 'The owner notification feed: deposits, payment outcomes, exactly-once.', auth: A, tags: ['account'] },
  { method: 'post', path: '/v1/account/notifications', summary: 'Set the account webhook / notification preferences.', auth: A, tags: ['account'] },
  { method: 'post', path: '/v1/account/verification-audit', summary: 'Re-run the wallet verification audit across the account.', auth: A, tags: ['account'] },
  { method: 'get', path: '/v1/account/envelope', summary: 'The account envelope (custody crypto) state.', auth: A, tags: ['account'] },
  { method: 'post', path: '/v1/account/envelope/migrate', summary: 'Migrate the account envelope to the current format.', auth: A, tags: ['account'] },
  { method: 'get', path: '/v1/usage', summary: 'Request usage against the free tier and the meter.', auth: A, tags: ['account'] },

  // — Wallets —
  { method: 'get', path: '/v1/wallets', summary: 'List the account\'s wallets (?q= searches labels and addresses).', auth: A, tags: ['wallets'] },
  { method: 'post', path: '/v1/wallets', summary: 'Create a wallet of any served type; production types are born with a spend policy, every wallet with a recovery path bound and a creation proof.', auth: A, tags: ['wallets'] },
  { method: 'post', path: '/v1/wallets/batch', summary: 'Create a batch of wallets in one call.', auth: A, tags: ['wallets'] },
  { method: 'get', path: '/v1/wallets/{wallet_id}', summary: 'One wallet: identity, policy, verification, deposit addresses on its own network.', auth: A, tags: ['wallets'] },
  { method: 'patch', path: '/v1/wallets/{wallet_id}', summary: 'Rename / relabel a wallet.', auth: A, tags: ['wallets'] },
  { method: 'delete', path: '/v1/wallets/{wallet_id}', summary: 'Delete a wallet. {"confirm":"DELETE"}; the secret is destroyed, a tombstone row stays.', auth: A, tags: ['wallets'] },
  { method: 'patch', path: '/v1/wallets/{wallet_id}/policy', summary: 'Set the wallet spend policy (caps, approval thresholds).', auth: A, tags: ['wallets'] },
  { method: 'get', path: '/v1/wallets/{wallet_id}/balance', summary: 'Balance from Coffer\'s kept state (SOL + SPL), freshness on its face; ?refresh=1 forces a live sync and still answers kept state, labeled, when the rotation is down.', auth: A, tags: ['wallets'] },
  { method: 'get', path: '/v1/wallets/{wallet_id}/state', summary: 'The maintained chain-state record: balances, coverage, classification, sync age.', auth: A, tags: ['wallets'] },
  { method: 'post', path: '/v1/wallets/{wallet_id}/export', summary: 'Export the wallet secret. {"confirm":"EXPORT"}; scoped, rate-limited, audited.', auth: A, tags: ['wallets'] },
  { method: 'post', path: '/v1/wallets/{wallet_id}/sign-message', summary: 'Sign a message under the wallet policy.', auth: A, tags: ['signing'] },
  { method: 'post', path: '/v1/wallets/{wallet_id}/sign-transaction', summary: 'Sign a transaction; the policy judges the FULL outflow set (native + every token leg).', auth: A, tags: ['signing'] },
  { method: 'post', path: '/v1/wallets/{wallet_id}/submit', summary: 'Submit a signed transaction.', auth: A, tags: ['signing'] },
  { method: 'post', path: '/v1/wallets/{wallet_id}/deposit-address', summary: 'Issue a one-time deposit address (private wallets: the funding door).', auth: A, tags: ['wallets'] },
  { method: 'post', path: '/v1/wallets/{wallet_id}/receive-addresses', summary: 'Mint a fresh receive address bound to this wallet (receive-side privacy: born under the creation proof, deposits credit the parent, funds leave only to the parent).', auth: A, tags: ['wallets'] },
  { method: 'get', path: '/v1/wallets/{wallet_id}/receive-addresses', summary: 'The wallet\u2019s receive addresses (newest first) with received counts and the resting rollup.', auth: A, tags: ['wallets'] },
  { method: 'post', path: '/v1/wallets/{wallet_id}/receive-addresses/current', summary: 'The rotation door: the newest open never-received address, or a fresh mint when none stands unused.', auth: A, tags: ['wallets'] },
  { method: 'post', path: '/v1/wallets/{wallet_id}/receive-addresses/{receive_wallet_id}/retire', summary: 'Retire a receive address (stops hand-out; still watched, still credits, still sweepable).', auth: A, tags: ['wallets'] },
  { method: 'post', path: '/v1/wallets/{wallet_id}/receive-addresses/{receive_wallet_id}/sweep', summary: 'Sweep a receive address\u2019s whole kept balance home to the parent through the judged transfer path.', auth: A, tags: ['wallets'] },
  { method: 'get', path: '/v1/wallets/{wallet_id}/deposit-link', summary: 'A Solana Pay deposit link / QR payload for the wallet.', auth: A, tags: ['wallets'] },
  { method: 'get', path: '/v1/wallets/{wallet_id}/deposits', summary: 'The wallet\'s deposit records.', auth: A, tags: ['wallets'] },
  { method: 'post', path: '/v1/wallets/{wallet_id}/deposits/sync', summary: 'Run deposit detection for the wallet now.', auth: A, tags: ['wallets'] },
  { method: 'get', path: '/v1/wallets/{wallet_id}/expected-deposits', summary: 'Announced (expected) deposits and their resolution state.', auth: A, tags: ['wallets'] },
  { method: 'post', path: '/v1/wallets/{wallet_id}/expected-deposits', summary: 'Announce an incoming deposit so its arrival is witnessed and resolved by name.', auth: A, tags: ['wallets'] },
  { method: 'post', path: '/v1/wallets/{wallet_id}/verify', summary: 'Re-run the creation-proof verification for the wallet.', auth: A, tags: ['wallets'] },
  { method: 'post', path: '/v1/wallets/{wallet_id}/anchor/submit', summary: 'Deep wallets: submit the on-chain PQ identity anchor (the wallet signs its own commitment memo).', auth: A, tags: ['deep'] },
  { method: 'post', path: '/v1/wallets/{wallet_id}/anchor/verify', summary: 'Deep wallets: verify the anchor by memo read-back + commitment recompute + the Solscan second witness.', auth: A, tags: ['deep'] },
  { method: 'post', path: '/v1/wallets/{wallet_id}/deep/present-share', summary: 'Deep wallets: present the owner share for verification (verified, never stored).', auth: A, tags: ['deep'] },
  { method: 'post', path: '/v1/wallets/{wallet_id}/deep/heal', summary: 'Deep wallets: rotate the whole share split; the old owner packet dies.', auth: A, tags: ['deep'] },
  { method: 'post', path: '/v1/wallets/{wallet_id}/vault/open', summary: 'Deep wallets: open a Winternitz one-time-signature vault (refuses DEEP_VAULT_NOT_DEPLOYED until the program is deployed + configured).', auth: A, tags: ['deep'] },
  { method: 'post', path: '/v1/wallets/{wallet_id}/vault/spend', summary: 'Deep wallets: spend from the Winternitz vault under its one-intent rule.', auth: A, tags: ['deep'] },
  { method: 'post', path: '/v1/wallets/{wallet_id}/vault/close', summary: 'Deep wallets: close the Winternitz vault.', auth: A, tags: ['deep'] },
  { method: 'post', path: '/v1/wallets/{wallet_id}/fund-convert', summary: 'Convert funds into the wallet (swap-in under policy).', auth: A, tags: ['wallets'] },
  { method: 'post', path: '/v1/wallets/{wallet_id}/bridge-in', summary: 'Bridge funds into the wallet via the Sendapay engine (silent backend).', auth: A, tags: ['wallets'] },
  { method: 'get', path: '/v1/wallets/{wallet_id}/onramp-link', summary: 'The wallet\'s on-ramp link state (the fiat door answers configured:false until a provider is provisioned).', auth: A, tags: ['wallets'] },
  { method: 'get', path: '/v1/wallets/{wallet_id}/audit', summary: 'The wallet\'s hash-chained audit trail (paged).', auth: A, tags: ['audit'] },
  { method: 'get', path: '/v1/wallets/{wallet_id}/audit/export', summary: 'Export the wallet audit trail.', auth: A, tags: ['audit'] },
  { method: 'get', path: '/v1/wallets/{wallet_id}/children', summary: 'Nested wallets: the children tree.', auth: A, tags: ['wallets'] },
  { method: 'post', path: '/v1/wallets/{wallet_id}/children', summary: 'Nested wallets: link a child wallet.', auth: A, tags: ['wallets'] },
  { method: 'delete', path: '/v1/wallets/{wallet_id}/children/{child_id}', summary: 'Nested wallets: unlink a child.', auth: A, tags: ['wallets'] },
  { method: 'post', path: '/v1/wallets/{wallet_id}/spend', summary: 'Burner-v2: the ONE judged transfer this wallet ever makes — the remainder sweeps to the birth-named return address and the secret is destroyed in the same act.', auth: A, tags: ['wallets'] },
  { method: 'post', path: '/v1/wallets/{wallet_id}/fire', summary: 'Money-burner: execute the one birth-named payment from proven kept state, then burn the wallet — remainder returned or destroyed per its birth terms.', auth: A, tags: ['wallets'] },
  { method: 'post', path: '/v1/wallets/{wallet_id}/envelopes', summary: 'Envelope vault: seal documents + an optional note + an optional private value leg into an envelope encrypted to the recipient wallet\u2019s key.', auth: A, tags: ['envelopes'] },
  { method: 'get', path: '/v1/wallets/{wallet_id}/envelopes', summary: 'Envelopes sent through this vault and addressed to this wallet — the record shows an envelope moved, never what was inside.', auth: A, tags: ['envelopes'] },
  { method: 'get', path: '/v1/wallets/{wallet_id}/envelopes/{envelope_id}', summary: 'One envelope record (parties, state, timing — never contents).', auth: A, tags: ['envelopes'] },
  { method: 'post', path: '/v1/wallets/{wallet_id}/envelopes/{envelope_id}/open', summary: 'Open an envelope — the recipient wallet in the path; the only door that decrypts. A value leg credits the recipient\u2019s private ledger only on an exact holdings match.', auth: A, tags: ['envelopes'] },
  { method: 'post', path: '/v1/wallets/{wallet_id}/envelopes/{envelope_id}/refuse', summary: 'Refuse an envelope (recipient): it closes unopened and its value holding returns to the source ledger.', auth: A, tags: ['envelopes'] },
  { method: 'post', path: '/v1/wallets/{wallet_id}/envelopes/{envelope_id}/recall', summary: 'Recall an unopened envelope (sender, via the vault): its value holding returns to the source ledger.', auth: A, tags: ['envelopes'] },
  { method: 'post', path: '/v1/wallets/{wallet_id}/transfer/quote', summary: 'Quote a transfer: amounts, fees, sponsorship evaluation — nothing moves. Solana: transaction_version names the build format ("v0" default, "legacy" the fallback); priority_fee: true (network-priced) or priority_fee_micro_lamports (caller-priced) adds a ComputeBudget priority fee the fee block names in full.', auth: A, tags: ['transfers'] },
  { method: 'post', path: '/v1/wallets/{wallet_id}/transfer/build', summary: 'Build an unsigned transfer under policy (Solana: a v0 transaction by default, legacy on request; a requested priority fee rides as a ComputeBudget limit+price pair); the response carries the fee block and any sponsor co-signature. Chain reads run the bounded rotation; an exhausted rotation answers a structured 503 with read_attempts.', auth: A, tags: ['transfers'] },
  { method: 'post', path: '/v1/wallets/{wallet_id}/swap/quote', summary: 'Quote a swap (Jupiter; venues settle on mainnet — devnet wallets refuse 409 by name).', auth: A, tags: ['trading'] },
  { method: 'post', path: '/v1/wallets/{wallet_id}/swap/build', summary: 'Build a swap under policy.', auth: A, tags: ['trading'] },
  { method: 'post', path: '/v1/wallets/{wallet_id}/bridge/quote', summary: 'Quote a cross-chain bridge (deBridge DLN).', auth: A, tags: ['trading'] },
  { method: 'post', path: '/v1/wallets/{wallet_id}/bridge/build', summary: 'Build a bridge order under policy.', auth: A, tags: ['trading'] },
  { method: 'get', path: '/v1/bridge/{order_id}/status', summary: 'A bridge order\'s status.', auth: A, tags: ['trading'] },
  { method: 'get', path: '/v1/reads/wallet', summary: 'Read a wallet by address from Coffer\'s kept state.', auth: A, tags: ['wallets'] },

  // — Pay —
  { method: 'post', path: '/v1/pay', summary: 'Make a payment: intent → plan → policy → execution → witnessed receipt. Quote mode ({"quote":true}) returns the plan and records nothing.', auth: A, tags: ['pay'] },
  { method: 'get', path: '/v1/payments', summary: 'Payment records (filters: wallet_id, status, mandate_id).', auth: A, tags: ['pay'] },
  { method: 'get', path: '/v1/payments/{payment_id}', summary: 'One payment record with its plan-vs-actual receipt.', auth: A, tags: ['pay'] },
  { method: 'get', path: '/v1/pay-mandates', summary: 'The account\'s standing payment mandates.', auth: A, tags: ['pay'] },
  { method: 'post', path: '/v1/pay-mandates', summary: 'Create a mandate: destination pattern, assets, per-payment + daily caps, expiry.', auth: A, tags: ['pay'] },
  { method: 'delete', path: '/v1/pay-mandates/{mandate_id}', summary: 'Revoke a mandate, effective immediately.', auth: A, tags: ['pay'] },

  // — Launch —
  { method: 'post', path: '/v1/launch', summary: 'Launch a token: Token-2022 mint created + supplied in one transaction by an issuer wallet, policy-judged on the full lamport cost, read back and verified before it counts as live, registered in the tracked mints at verified birth. mode:"quote" returns the judged plan with the itemized cost and records nothing.', auth: A, tags: ['launch'] },
  { method: 'get', path: '/v1/launch', summary: 'The account\u2019s launches (filters: wallet_id, mint, status).', auth: A, tags: ['launch'] },
  { method: 'get', path: '/v1/launch/{launch_id}', summary: 'One launch: terms, authority configuration, extension set, reserve binding, status, witnessed receipt, discoverability block. ?verify=1 re-runs the read-back on an unverified launch.', auth: A, tags: ['launch'] },
  { method: 'post', path: '/v1/launch/{launch_id}/mint', summary: 'Top up a retained-authority launch: policy-judged, reserve-capped when backed, read back before the record\u2019s supply moves. A revoked-authority launch refuses by name.', auth: A, tags: ['launch'] },
  { method: 'post', path: '/v1/launch/{launch_id}/redeem', summary: 'Redeem a backed coin: burn amount_raw from a holder wallet and release the reserve pro-rata (reserve held \u00d7 burned / supply, both read fresh at the act) from the reserve wallet to the redeemer \u2014 judged on both wallets\u2019 policies, approval gates filing before anything signs, the burn read back before the release moves. A launch that is not reserve-backed refuses by name.', auth: A, tags: ['launch'] },
  { method: 'post', path: '/v1/launch/{launch_id}/updates', summary: 'Post a project update on the launch record — it rides the record, the public token page, and the registry entry, permanently, in order.', auth: A, tags: ['launch'] },
  { method: 'post', path: '/v1/launch/{launch_id}/record', summary: 'Repair the launch record\u2019s public identity fields (description, image, whitepaper) — for a launch recorded without them; the metadata document, the token page, and the Senda record serve the repaired fields. whitepaper is an https URL, or null to clear it. Chain facts are never editable.', auth: A, tags: ['launch'] },
  { method: 'post', path: '/v1/launch/{launch_id}/distribution', summary: 'Set or replace the launch\u2019s declared distribution: {buckets: [{name|label, wallet_id, share_pct?}]} — the bucket table the supply was distributed under (the caller\u2019s own wallets; stated shares in (0, 100], summing to at most 100; an empty list clears). The token page, the registry, and the Senda seam read each bucket\u2019s LIVE kept-state balance of the mint at view time.', auth: A, tags: ['launch'] },
  { method: 'post', path: '/v1/launch/{launch_id}/transfers', summary: 'Append settled transfers to the launch\u2019s volume ledger ([{network, kind, amount_raw, signature, at, from_label?, to_label?}]): the series the token page charts as settled volume. One row per (launch, signature) — duplicates are counted no-ops.', auth: A, tags: ['launch'] },
  { method: 'get', path: '/v1/launch/{launch_id}/transfers', summary: 'The launch\u2019s settled-transfer ledger + volume totals (total, count, per-network split).', auth: A, tags: ['launch'] },
  { method: 'get', path: '/v1/search', summary: 'PUBLIC: launch search — ?q= matches live launches by name, symbol, or mint and returns each coin\u2019s page + doors + settled volume. Also served at GET /.well-known/search?q=.', auth: 'public', tags: ['launch'] },
  { method: 'post', path: '/v1/launch/{launch_id}/pool', summary: 'Record the launch\u2019s liquidity pool (venue + pool address) once the pool account reads back on the launch\u2019s network — the trade path the token page, the registry, and the universe carry.', auth: A, tags: ['launch'] },
  { method: 'post', path: '/v1/launch/{launch_id}/pool-create', summary: 'CREATE the launch\u2019s Raydium CPMM pool with a Coffer wallet\u2019s funds: token_amount_raw of the coin + quote_amount_raw of SOL (wrapped in-transaction) or USDC are the opening price; the venue\u2019s create-pool fee is read from its amm config on chain, the full lamport exposure is policy-judged (approval kind launch-pool-create), and the pool records only when both vaults read back holding the initial deposits. Orca / Meteora refuse by name until their adapters land behind this door.', auth: A, tags: ['launch'] },
  { method: 'post', path: '/v1/launch/{launch_id}/trade', summary: 'Trade through the launch\u2019s Coffer-created CPMM pool from a Coffer wallet: side buy/sell, amount_in_raw, min_out_raw floor (default 99% of the constant-product quote on fresh vault reads), policy-judged (kind launch-trade), received balance read back. The house fee — 0.10% of the received asset to the network\u2019s house fee account — rides the trade transaction; the house account is exempt under HOUSE_ACCOUNT_FEE_EXEMPTION, chained with the waived amount shown.', auth: A, tags: ['launch'] },
  { method: 'get', path: '/v1/launch/registry', summary: 'PUBLIC: every live launch by mint — the registry seam the house universe and other surfaces consume. Only verified launches appear.', auth: 'public', tags: ['launch'] },
  { method: 'get', path: '/v1/token/{mint}', summary: 'PUBLIC: the token page (HTML) — the launch\u2019s permanent public record: identity, what it wraps, its backing, its pool, its project updates.', auth: 'public', tags: ['launch'] },
  { method: 'get', path: '/v1/token/{mint}/metadata.json', summary: 'PUBLIC: the token\u2019s metadata document (name, symbol, description, image, the launch structure) — the on-mint URI\u2019s target when the service writes it.', auth: 'public', tags: ['launch'] },
  { method: 'get', path: '/v1/token/{mint}/image.svg', summary: 'PUBLIC: the token\u2019s image door \u2014 the service-generated mark (the initials on its own color, derived from the mint) for a launch whose launcher supplied no image; a 302 redirect to the supplied image URL on the record for a launch whose launcher supplied one.', auth: 'public', tags: ['launch'] },
  { method: 'get', path: '/v1/token/{mint}/proof', summary: 'PUBLIC: a backed coin\u2019s reserve proof — the reserve wallet\u2019s balance and the coin\u2019s total supply read side by side from fresh chain reads, with the coverage named (fully_backed / under_backed / unread). Non-reserve launches answer with their stated backing and a null proof.', auth: 'public', tags: ['launch'] },
  { method: 'get', path: '/v1/senda/coins', summary: 'PUBLIC: every live launch in the Senda-native record (schema coffer-senda-coin/1) — identity, supply, flavor, backing, price state, the declared distribution with kept-state balances, and the settled-volume series from Coffer\'s own records. Only verified launches appear.', auth: 'public', tags: ['launch'] },
  { method: 'get', path: '/v1/senda/coins/{mint}', summary: 'PUBLIC: one coin\u2019s Senda-native record — what Senda\u2019s surfaces read to show it, send it, and price it.', auth: 'public', tags: ['launch'] },

  // — Signing approvals —
  { method: 'get', path: '/v1/sign-requests', summary: 'The approval queue: sign requests filed by policy.', auth: A, tags: ['signing'] },
  { method: 'post', path: '/v1/sign-requests/{request_id}/approve', summary: 'Approve a filed sign request (master key); the held build is signed in the same act.', auth: A, tags: ['signing'] },
  { method: 'post', path: '/v1/sign-requests/{request_id}/refuse', summary: 'Refuse a filed sign request (master key).', auth: A, tags: ['signing'] },

  // — Vaults & HD families —
  { method: 'get', path: '/v1/vaults', summary: 'List secret vaults (?q= searches names).', auth: A, tags: ['vaults'] },
  { method: 'post', path: '/v1/vaults', summary: 'Create a secret vault (envelope-sealed items).', auth: A, tags: ['vaults'] },
  { method: 'get', path: '/v1/vaults/{vault_id}', summary: 'One vault.', auth: A, tags: ['vaults'] },
  { method: 'patch', path: '/v1/vaults/{vault_id}', summary: 'Rename a vault.', auth: A, tags: ['vaults'] },
  { method: 'delete', path: '/v1/vaults/{vault_id}', summary: 'Delete a vault. {"confirm":"DELETE"}.', auth: A, tags: ['vaults'] },
  { method: 'get', path: '/v1/vaults/{vault_id}/items', summary: 'List a vault\'s item names (values stay sealed).', auth: A, tags: ['vaults'] },
  { method: 'get', path: '/v1/vaults/{vault_id}/items/{name}', summary: 'Read one vault item (unsealed for the owner key).', auth: A, tags: ['vaults'] },
  { method: 'put', path: '/v1/vaults/{vault_id}/items/{name}', summary: 'Write one vault item.', auth: A, tags: ['vaults'] },
  { method: 'delete', path: '/v1/vaults/{vault_id}/items/{name}', summary: 'Delete one vault item.', auth: A, tags: ['vaults'] },
  { method: 'get', path: '/v1/vaults/{vault_id}/audit', summary: 'A vault\'s audit trail.', auth: A, tags: ['audit'] },
  { method: 'post', path: '/v1/hd-families', summary: 'Create an HD wallet family.', auth: A, tags: ['wallets'] },
  { method: 'get', path: '/v1/hd-families', summary: 'List HD families.', auth: A, tags: ['wallets'] },
  { method: 'get', path: '/v1/hd-families/{family_id}', summary: 'One HD family.', auth: A, tags: ['wallets'] },
  { method: 'patch', path: '/v1/hd-families/{family_id}', summary: 'Rename an HD family.', auth: A, tags: ['wallets'] },
  { method: 'post', path: '/v1/hd-families/{family_id}/children', summary: 'Derive a child wallet from the family.', auth: A, tags: ['wallets'] },
  { method: 'get', path: '/v1/hd-families/{family_id}/audit', summary: 'An HD family\'s audit trail.', auth: A, tags: ['audit'] },

  // — Audit & services —
  { method: 'get', path: '/v1/audit/verify', summary: 'Verify the account audit chain end to end (hash chain + the ML-DSA-65 signed checkpoints).', auth: A, tags: ['audit'] },
  { method: 'get', path: '/v1/audit/export', summary: 'Export the account audit trail.', auth: A, tags: ['audit'] },
  { method: 'get', path: '/v1/services', summary: 'Services this account\'s wallets are attached to.', auth: A, tags: ['services'] },
  { method: 'get', path: '/v1/services/{service}/wallets', summary: 'Wallets attached to one service.', auth: A, tags: ['services'] },

  // — Keys platform —
  { method: 'get', path: '/v1/keys/doors', summary: 'The key-platform doors and their rules.', auth: A, tags: ['keys'] },
  { method: 'post', path: '/v1/keys/requests', summary: 'File a key request.', auth: A, tags: ['keys'] },
  { method: 'post', path: '/v1/keys/register', summary: 'Register a key record.', auth: A, tags: ['keys'] },
  { method: 'get', path: '/v1/keys/records', summary: 'Key records.', auth: A, tags: ['keys'] },
  { method: 'get', path: '/v1/keys/records/{record_id}', summary: 'One key record.', auth: A, tags: ['keys'] },
  { method: 'post', path: '/v1/keys/records/{record_id}/deliver', summary: 'Deliver a key record.', auth: A, tags: ['keys'] },
  { method: 'post', path: '/v1/keys/records/{record_id}/mint', summary: 'Mint from a key record.', auth: A, tags: ['keys'] },
  { method: 'post', path: '/v1/keys/records/{record_id}/rotate', summary: 'Rotate a key record.', auth: A, tags: ['keys'] },
  { method: 'post', path: '/v1/keys/records/{record_id}/revoke', summary: 'Revoke a key record.', auth: A, tags: ['keys'] },
  { method: 'post', path: '/v1/keys/records/{record_id}/compromised', summary: 'Mark a key record compromised.', auth: A, tags: ['keys'] },
  { method: 'post', path: '/v1/keys/records/{record_id}/confirm-revoked', summary: 'Confirm a key record\'s revocation landed.', auth: A, tags: ['keys'] },

  // — Models, flows, agent tasks, link —
  { method: 'get', path: '/v1/models', summary: 'The model gateway catalog.', auth: A, tags: ['models'] },
  { method: 'post', path: '/v1/models/chat/completions', summary: 'Chat completions through the gateway (BYOK; metered by the account key).', auth: A, tags: ['models'] },
  { method: 'get', path: '/v1/flows', summary: 'The account\'s flow definitions.', auth: A, tags: ['flows'] },
  { method: 'get', path: '/v1/flows/{flow_id}', summary: 'One flow definition.', auth: A, tags: ['flows'] },
  { method: 'post', path: '/v1/flows/{flow_id}/runs', summary: 'Start a flow run.', auth: A, tags: ['flows'] },
  { method: 'post', path: '/v1/agent/tasks', summary: 'File an agent task for the platform agent.', auth: A, tags: ['agent'] },
  { method: 'get', path: '/v1/agent/tasks', summary: 'Agent tasks — with an account key: the account\'s own tasks; with the operator key: the platform view.', auth: A, tags: ['agent'] },
  { method: 'post', path: '/v1/link', summary: 'Link an external wallet identity to the account.', auth: A, tags: ['account'] },
  { method: 'post', path: '/v1/unlink', summary: 'Unlink an external wallet identity.', auth: A, tags: ['account'] },

  // — MCP —
  { method: 'post', path: '/v1/mcp', summary: 'The MCP door (JSON-RPC 2.0): initialize, ping, tools/list, tools/call. The tool table is the one /.well-known/mcp.json publishes.', auth: A, tags: ['mcp'] },

  // — Sandbox platform —
  { method: 'get', path: '/v1/sandbox/services', summary: 'Sandbox-platform service templates.', auth: A, tags: ['sandbox'] },
  { method: 'get', path: '/v1/sandbox/sandboxes', summary: 'The account\'s sandboxes (?q= searches).', auth: A, tags: ['sandbox'] },
  { method: 'post', path: '/v1/sandbox/sandboxes', summary: 'Create a sandbox.', auth: A, tags: ['sandbox'] },
  { method: 'get', path: '/v1/sandbox/sandboxes/{sandbox_id}', summary: 'One sandbox.', auth: A, tags: ['sandbox'] },
  { method: 'patch', path: '/v1/sandbox/sandboxes/{sandbox_id}', summary: 'Update a sandbox.', auth: A, tags: ['sandbox'] },
  { method: 'delete', path: '/v1/sandbox/sandboxes/{sandbox_id}', summary: 'Delete a sandbox.', auth: A, tags: ['sandbox'] },
  { method: 'post', path: '/v1/sandbox/sandboxes/{sandbox_id}/instances', summary: 'Instantiate a service into the sandbox.', auth: A, tags: ['sandbox'] },
  { method: 'post', path: '/v1/sandbox/sandboxes/{sandbox_id}/instances/{instance_id}/battery', summary: 'Run an instance battery.', auth: A, tags: ['sandbox'] },
  { method: 'post', path: '/v1/sandbox/sandboxes/{sandbox_id}/instances/{instance_id}/promote', summary: 'Promote an instance.', auth: A, tags: ['sandbox'] },
  { method: 'get', path: '/v1/api-keys', summary: 'API keys on the account.', auth: A, tags: ['keys'] },
  { method: 'post', path: '/v1/api-keys', summary: 'Mint an API key.', auth: A, tags: ['keys'] },
  { method: 'delete', path: '/v1/api-keys/{key_id}', summary: 'Revoke an API key.', auth: A, tags: ['keys'] },

  // — Compute & BVM —
  { method: 'get', path: '/v1/compute/catalog', summary: 'The compute catalog.', auth: A, tags: ['compute'] },
  { method: 'get', path: '/v1/compute/instances', summary: 'Compute instances.', auth: A, tags: ['compute'] },
  { method: 'post', path: '/v1/compute/instances', summary: 'Create a compute instance.', auth: A, tags: ['compute'] },
  { method: 'get', path: '/v1/compute/instances/{instance_id}', summary: 'One compute instance.', auth: A, tags: ['compute'] },
  { method: 'patch', path: '/v1/compute/instances/{instance_id}', summary: 'Update a compute instance.', auth: A, tags: ['compute'] },
  { method: 'delete', path: '/v1/compute/instances/{instance_id}', summary: 'Delete a compute instance.', auth: A, tags: ['compute'] },
  { method: 'post', path: '/v1/compute/instances/{instance_id}/run', summary: 'Run on a compute instance.', auth: A, tags: ['compute'] },
  { method: 'get', path: '/v1/compute/instances/{instance_id}/chain', summary: 'A compute instance\'s hash chain.', auth: A, tags: ['compute'] },
  { method: 'post', path: '/v1/compute/instances/{instance_id}/start', summary: 'Start a compute instance.', auth: A, tags: ['compute'] },
  { method: 'post', path: '/v1/compute/instances/{instance_id}/stop', summary: 'Stop a compute instance.', auth: A, tags: ['compute'] },
  { method: 'post', path: '/v1/compute/instances/{instance_id}/restart', summary: 'Restart a compute instance.', auth: A, tags: ['compute'] },
  { method: 'get', path: '/v1/compute/instances/{instance_id}/state', summary: 'A compute instance\'s state.', auth: A, tags: ['compute'] },
  { method: 'get', path: '/v1/compute/instances/{instance_id}/logs', summary: 'A compute instance\'s logs.', auth: A, tags: ['compute'] },
  { method: 'post', path: '/v1/compute/instances/{instance_id}/schedule', summary: 'Schedule a compute instance.', auth: A, tags: ['compute'] },
  { method: 'delete', path: '/v1/compute/instances/{instance_id}/schedule', summary: 'Clear a compute instance\'s schedule.', auth: A, tags: ['compute'] },
  { method: 'get', path: '/v1/keeper/status', summary: 'The keeper\'s status.', auth: A, tags: ['compute'] },
  { method: 'get', path: '/v1/keeper/episodes', summary: 'Keeper episodes.', auth: A, tags: ['compute'] },
  { method: 'post', path: '/v1/keeper/check', summary: 'Run a keeper check now.', auth: A, tags: ['compute'] },
  { method: 'get', path: '/v1/bvm/catalog', summary: 'The BVM catalog.', auth: A, tags: ['bvm'] },
  { method: 'get', path: '/v1/bvm/machines', summary: 'BVM machines.', auth: A, tags: ['bvm'] },
  { method: 'post', path: '/v1/bvm/machines', summary: 'Create a BVM machine.', auth: A, tags: ['bvm'] },
  { method: 'get', path: '/v1/bvm/machines/{machine_id}', summary: 'One BVM machine.', auth: A, tags: ['bvm'] },
  { method: 'delete', path: '/v1/bvm/machines/{machine_id}', summary: 'Delete a BVM machine.', auth: A, tags: ['bvm'] },
  { method: 'post', path: '/v1/bvm/machines/{machine_id}/run', summary: 'Run a BVM machine.', auth: A, tags: ['bvm'] },
  { method: 'post', path: '/v1/bvm/machines/{machine_id}/verify-run', summary: 'Verify a BVM run.', auth: A, tags: ['bvm'] },
  { method: 'get', path: '/v1/bvm/machines/{machine_id}/chain', summary: 'A BVM machine\'s hash chain.', auth: A, tags: ['bvm'] },

  // — Cards (rendered PNG identity cards) —
  { method: 'get', path: '/v1/cards/account.png', summary: 'The account card (PNG).', auth: A, tags: ['cards'] },
  { method: 'get', path: '/v1/cards/usage.png', summary: 'The usage card (PNG).', auth: A, tags: ['cards'] },
  { method: 'get', path: '/v1/cards/wallet/{wallet_id}.png', summary: 'A wallet card (PNG).', auth: A, tags: ['cards'] },
  { method: 'get', path: '/v1/cards/family/{family_id}.png', summary: 'An HD family card (PNG).', auth: A, tags: ['cards'] },

  // — Operator —
  { method: 'post', path: '/v1/keys', summary: 'Operator: mint an account directly.', auth: O, tags: ['operator'] },
  { method: 'get', path: '/v1/admin/overview', summary: 'Operator: platform overview.', auth: O, tags: ['operator'] },
  { method: 'get', path: '/v1/admin/house-wallets', summary: 'Operator: the house registry — every house wallet with kept-state balance, policy, recovery, verification, last deposit, totals, fee-sponsor states, deposits feed.', auth: O, tags: ['operator'] },
  { method: 'post', path: '/v1/admin/house', summary: 'Operator: mark or unmark a house account.', auth: O, tags: ['operator'] },
  { method: 'get', path: '/v1/admin/services', summary: 'Operator: services.', auth: O, tags: ['operator'] },
  { method: 'get', path: '/v1/admin/services/{service}/wallets', summary: 'Operator: a service\'s wallets.', auth: O, tags: ['operator'] },
  { method: 'get', path: '/v1/admin/keys-policy', summary: 'Operator: the key policy.', auth: O, tags: ['operator'] },
  { method: 'post', path: '/v1/admin/keys-policy', summary: 'Operator: set the key policy.', auth: O, tags: ['operator'] },
  { method: 'post', path: '/v1/admin/keys-approvals', summary: 'Operator: decide key approvals.', auth: O, tags: ['operator'] },
  { method: 'get', path: '/v1/admin/keys-records', summary: 'Operator: key records.', auth: O, tags: ['operator'] },
  { method: 'post', path: '/v1/admin/keys-records/{record_id}/revoke', summary: 'Operator: revoke a key record.', auth: O, tags: ['operator'] },
  { method: 'get', path: '/v1/agent/platform-tasks', summary: 'Operator: the platform task queue.', auth: O, tags: ['operator'] },
  { method: 'get', path: '/v1/agent/platform-tasks/{task_id}', summary: 'Operator: one platform task.', auth: O, tags: ['operator'] },
  { method: 'post', path: '/v1/agent/platform-tasks/claim', summary: 'Operator: claim a queued platform task.', auth: O, tags: ['operator'] },
  { method: 'post', path: '/v1/agent/platform-tasks/{task_id}/execute', summary: 'Operator: execute a claimed platform task.', auth: O, tags: ['operator'] },
  { method: 'post', path: '/v1/agent/claim', summary: 'Platform agent (agent service key): claim the oldest queued task; the claim token is returned once.', auth: O, tags: ['operator'] },
  { method: 'post', path: '/v1/agent/execute', summary: 'Platform agent (agent service key): execute one op of a claimed task.', auth: O, tags: ['operator'] },
];

/** Render the OpenAPI 3.1 document from REST_ROUTES. */
export function openApiDocument(): Record<string, unknown> {
  const paths: Record<string, Record<string, unknown>> = {};
  for (const r of REST_ROUTES) {
    const params = [...r.path.matchAll(/\{([a-z_]+)\}/g)].map((m) => ({
      name: m[1], in: 'path', required: true, schema: { type: 'string' },
    }));
    const op: Record<string, unknown> = {
      summary: r.summary,
      tags: r.tags,
      responses: {
        '200': { description: 'OK — the door\'s JSON body (PNG doors answer image/png).' },
        default: { description: 'Error — always {error, code, hint}; 503s add retryable + read_attempts when chain reads were attempted.', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
      },
    };
    if (params.length) op.parameters = params;
    if (r.auth === 'public') op.security = [];
    else if (r.auth === 'operator') op.security = [{ operatorKey: [] }];
    else op.security = [{ bearerAuth: [] }];
    (paths[r.path] ??= {})[r.method] = op;
  }
  return {
    openapi: '3.1.0',
    info: {
      title: 'Coffer — wallets, vaults & agent payments',
      version: '1.0.0',
      description: 'Pay anything in the world. Coffer holds wallets, signs under policy, and MAKES payments for agents. Generated from the route table the dispatch serves (src/openapi.ts) — the battery pins the table against the handler source, so this document cannot drift from the engine. Every error body carries {error, code, hint}; a 503 from an exhausted chain-read rotation adds retryable:true and read_attempts.',
    },
    servers: [{ url: 'https://coffer.pocketnova.app' }],
    paths,
    components: {
      securitySchemes: {
        bearerAuth: { type: 'http', scheme: 'bearer', description: 'The account key from POST /v1/signup (shown once), sent as Authorization: Bearer <key>. Scopes ride the key: read / trade / sign / master.' },
        operatorKey: { type: 'http', scheme: 'bearer', description: 'The house operator key. Operator doors only.' },
      },
      schemas: {
        Error: {
          type: 'object',
          required: ['error', 'code', 'hint'],
          properties: {
            error: { type: 'string', description: 'What happened, in one line.' },
            code: { type: 'string', description: 'The stable machine code for the refusal class (e.g. UPSTREAM_UNAVAILABLE, BAD_TOKEN, SIGNING_NO_POLICY).' },
            hint: { type: 'string', description: 'What to do instead — the door or field that fixes it.' },
            retryable: { type: 'boolean', description: 'On 503s: the failure is upstream exhaustion, safe to retry after a pause.' },
            read_attempts: { type: 'array', description: 'On chain-read 503s: the per-attempt record (endpoint host, method, outcome) of the rotation that was tried.', items: { type: 'object' } },
          },
        },
      },
    },
  };
}

/** The /.well-known/search descriptor (Monday-demo pass): the
 *  note reported this door timing out empty — in the tree it did
 *  not exist at all (the entry answered its JSON 404). The door
 *  now answers immediately with what is TRUE: Coffer has no
 *  global search index; search lives on the list doors, each
 *  scoped to the caller's own account. The descriptor names those
 *  doors and their query parameters — a real map, not a promise
 *  of an index that does not exist. */
export function searchDescriptor(): Record<string, unknown> {
  return {
    service: 'coffer',
    search: {
      model: 'per-door, account-scoped for account records — Coffer keeps no global index of accounts and no cross-account search exists; each list door below searches the CALLER\'S OWN records under their key. ONE public exception: launches are public records, so the launch search (first surface below) is keyless — anyone can find a coin launched here by name, symbol, or mint.',
      surfaces: [
        { door: 'GET /.well-known/search', query: '?q=', searches: 'PUBLIC launches — name, symbol, or mint (case-insensitive); returns each live launch\u2019s token page, metadata document, Senda record, and settled volume. The same search answers at GET /v1/search?q=. Without ?q= this document is the descriptor itself.' },
        { door: 'GET /v1/wallets', query: '?q=', searches: 'the caller\'s wallets — label and address substring' },
        { door: 'GET /v1/vaults', query: '?q=', searches: 'the caller\'s vault names' },
        { door: 'GET /v1/sandbox/sandboxes', query: '?q=', searches: 'the caller\'s sandboxes' },
        { door: 'GET /v1/payments', query: '?wallet_id=&status=&mandate_id=', searches: 'the caller\'s payment records by filter (no free-text index)' },
        { door: 'GET /v1/wallets/{wallet_id}/deposits', query: '(paged list)', searches: 'one wallet\'s deposit records' },
        { door: 'GET /.well-known/agent-services.json', query: '(static catalog)', searches: 'the public service-agent catalog — the one public, unauthenticated listing' },
      ],
      documents: {
        openapi: 'https://coffer.pocketnova.app/openapi.json',
        mcp_json: 'https://coffer.pocketnova.app/.well-known/mcp.json',
        discovery: 'https://coffer.pocketnova.app/.well-known/coffer.json',
      },
    },
  };
}
