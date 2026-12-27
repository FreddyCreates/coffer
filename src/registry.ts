// THE REGISTRY OF RECORD — Coffer's type catalogue (2026-12-24,
// the architect's structuring direction).
//
// Every wallet/vault type that can be created inside Coffer lives
// in TYPE_REGISTRY below — the ONE canonical list. Nothing
// creatable exists only on a page or only in a doc: a type joins
// this registry in the same change that makes it creatable, or
// the battery goes red (test/registry.test.ts pins every surface
// against this list: the creation gate, the pricing door, the
// discovery document, the network catalogue, the MCP create
// tool's prose, the docs, and llms.txt).
//
// Surfaces DERIVE from here, never re-declare: handler.ts builds
// its creation gate (WALLET_TYPES), the pricing door's
// wallet_types, the discovery document's wallet_types, and the
// network catalogue's per-network lists from this array. The
// console reads the pricing door live. The kit and the SDK carry
// no list of their own — they create through the same door.
//
// Breadth lives in the service layer: the whole registry is
// offered as services (API, MCP, kit, SDK, the pricing/discovery
// doors, the agent-services catalog), each type discoverable,
// priced under the one locked pricing, and provisionable through
// the doors. The landing page stays curated: it features the
// `featured` subset in editorial form — the flag on each record
// below is the curation of record — and never pours this
// catalogue onto the page.

export interface WalletTypeRecord {
  type: string;
  chain: string;
  /** Coffer seals key material for this type; watch/multisig and
   *  the other record/ledger types hold none. */
  secret: boolean;
  /** The networks the type can be created on. Empty for the two
   *  network-agnostic types: nested (multi — its children carry
   *  the networks) and paper (no chain at all). */
  networks: readonly string[];
  /** Landing curation: the type is featured on the landing
   *  page's curated wall (editorial form). Every type except
   *  operational is featured today; the full catalogue as such
   *  lives in the service layer, not on the landing page. */
  featured: boolean;
  summary: string;
}

/** The exact privacy statement of the envelope machine, shipped
 *  verbatim in the envelope type summary, the docs, and llms.txt —
 *  one text, every surface, so the claim can never drift between
 *  them. It states what is hidden, from whom, and what is NOT
 *  hidden; anything stronger would be a claim the construction
 *  does not make. */
export const ENVELOPE_PRIVACY_STATEMENT = 'An envelope\u2019s contents \u2014 documents, the note, and the value amount \u2014 are encrypted to the recipient wallet\u2019s key and are hidden from chain observers (a ledger-carried envelope never touches the chain at all) and from every Coffer read door: envelope views show that an envelope moved, its parties, its state and its timing \u2014 never what was inside. What is NOT hidden: the envelope\u2019s existence, its sender and recipient wallets, and its timing are visible to the two accounts involved; Coffer-the-operator holds the sealed payload and the ledger (the custody the holder chose \u2014 the same posture as the private ledger); and value that enters or leaves the private ledger at its funding/cash-out edges touches the chain in the open, like any wallet funding. Only the named recipient wallet\u2019s key opens an envelope \u2014 a wrong key fails the open, chained.';

/** Every wallet type the API can create, with the custody truth the
 *  docs and console state per type. `secret` = Coffer seals key
 *  material for this type; watch and multisig never hold any. */
export const TYPE_REGISTRY: readonly WalletTypeRecord[] = [
  { type: 'operational', chain: 'solana', secret: true, networks: ['mainnet-beta', 'devnet'], featured: false, summary: 'General-purpose Solana wallet. Key sealed in the house envelope; exportable by the owner.' },
  { type: 'token', chain: 'solana', secret: true, networks: ['mainnet-beta', 'devnet'], featured: true, summary: 'Solana wallet for token operations. Key sealed; exportable by the owner.' },
  { type: 'agent', chain: 'solana', secret: true, networks: ['mainnet-beta', 'devnet'], featured: true, summary: 'Solana wallet bound to an agent identity. Key sealed; exportable by the owner.' },
  { type: 'trading', chain: 'solana', secret: true, networks: ['mainnet-beta', 'devnet'], featured: true, summary: 'PRODUCTION role wallet for trading. A Solana keypair born with a spend policy: Coffer signs for it only under that policy (cap, approvals), every sign and refusal audit-chained. Key sealed; exportable by the owner.' },
  { type: 'transfer', chain: 'solana', secret: true, networks: ['mainnet-beta', 'devnet'], featured: true, summary: 'PRODUCTION role wallet for transfers and money movement. A Solana keypair born with a spend policy: Coffer signs for it only under that policy (cap, approvals), every sign and refusal audit-chained. Key sealed; exportable by the owner.' },
  { type: 'treasury', chain: 'solana', secret: true, networks: ['mainnet-beta', 'devnet'], featured: true, summary: 'PRODUCTION role wallet for treasury holdings and disbursement. A Solana keypair born with a spend policy: Coffer signs for it only under that policy (cap, approvals), every sign and refusal audit-chained. Key sealed; exportable by the owner.' },
  { type: 'bank', chain: 'solana', secret: true, networks: ['mainnet-beta', 'devnet'], featured: true, summary: 'PRODUCTION role wallet for bank operating funds. A Solana keypair born with a spend policy: Coffer signs for it only under that policy (cap, approvals), every sign and refusal audit-chained. Key sealed; exportable by the owner.' },
  { type: 'neobank', chain: 'solana', secret: true, networks: ['mainnet-beta', 'devnet'], featured: true, summary: 'PRODUCTION role wallet for neobank operating funds. A Solana keypair born with a spend policy: Coffer signs for it only under that policy (cap, approvals), every sign and refusal audit-chained. Key sealed; exportable by the owner.' },
  { type: 'fee-sponsor', chain: 'solana', secret: true, networks: ['mainnet-beta', 'devnet'], featured: true, summary: 'PRODUCTION role wallet: the account\u2019s fee sponsor. A Solana keypair born with a spend policy AND sponsor caps (per-transaction + daily lamport caps in its record). When another wallet on the same account cannot cover a transfer\u2019s network fee and the transfer passes that wallet\u2019s own policy, Coffer builds the transfer with the sponsor as fee payer and co-signs the sponsor\u2019s slot inside Coffer \u2014 the sender signs its own slot exactly as usual. Every sponsorship and refusal is audit-chained (fee.sponsored / fee.sponsor_refused). The sponsor pays from its own SOL balance: fund its address like any wallet; while it is underfunded or over cap, sponsorship refuses by name. Provision via POST /v1/account/fee-sponsor. Key sealed; exportable by the owner.' },
  { type: 'escrow', chain: 'solana', secret: true, networks: ['mainnet-beta', 'devnet'], featured: true, summary: 'ESCROW wallet: conditional custody — ONE type, TWO term shapes, and the body names which at birth (merge union, 2026-12-22). DEAL terms (beneficiary + refund_to + deadline, the OpenClawCash shape): the terms ride the record as meta.escrow_deal and Coffer\u2019s judge enforces them at the generic doors — before the deadline Coffer signs payouts ONLY to the beneficiary (the release); at or after it ONLY to refund_to (the refund); any other destination refuses by name (ESCROW_DESTINATION) and chains; swap and bridge builds are refused (an escrow pays out, it does not trade). CUSTODY terms (depositor + beneficiary parties + asset + amount, optional expiry, the utility-expansion shape): the terms ride the record as meta.escrow, never editable, and funds can LEAVE through exactly two doors — POST /v1/wallets/:id/escrow/release pays the terms amount of the terms asset to the beneficiary, POST /v1/wallets/:id/escrow/refund returns the whole kept-state balance of the asset to the depositor — both through the Coffer Pay engine as witnessed payment records chained escrow.released / escrow.refunded; every generic spend door refuses a custody escrow by name (ESCROW_CONDITIONAL_CUSTODY) — there is no third exit; funded state derives from kept chain state, and a funded escrow past expiry is auto-refunded by the standing sweep. Both shapes are born with a spend policy like a production wallet. Key sealed; a custody escrow\u2019s export is refused while open (the key IS the lock) and opens once settled; a deal escrow\u2019s key is exportable by the owner.' },
  { type: 'watch', chain: 'solana', secret: false, networks: ['mainnet-beta', 'devnet', 'ethereum-mainnet', 'robinhood-chain'], featured: true, summary: 'Watch-only: any Solana address — or an EVM address on ethereum-mainnet / robinhood-chain — tracked and balance-read. Coffer stores no secret; export is refused by design.' },
  { type: 'hd', chain: 'solana', secret: true, networks: ['mainnet-beta', 'devnet'], featured: true, summary: 'HD family child (SLIP-0010 ed25519, m/44\'/501\'/<index>\'). One sealed seed per family derives every child; seed and child keys are exportable by the owner under separate confirms.' },
  { type: 'evm', chain: 'ethereum', secret: true, networks: ['ethereum-mainnet', 'robinhood-chain'], featured: true, summary: 'EVM wallet (secp256k1, EIP-55 address) on ethereum-mainnet or robinhood-chain (pass network at create; default ethereum-mainnet). Key sealed; exportable by the owner. Balance reads report native ETH plus any ERC-20 contracts named in the read.' },
  { type: 'multisig', chain: 'solana', secret: false, networks: ['mainnet-beta', 'devnet'], featured: true, summary: 'A Squads v4 multisig RECORD: owners + threshold, address derived from a recorded create key. Coffer records and tracks it; creating the on-chain account is a client-signed step this API does not perform. No secret exists; export is refused by design.' },
  { type: 'burner', chain: 'solana', secret: true, networks: ['mainnet-beta', 'devnet'], featured: true, summary: 'Ephemeral Solana wallet with a TTL. At expiry the sealed secret is destroyed and the wallet tombstones; the audit trail is kept.' },
  { type: 'nested', chain: 'multi', secret: false, networks: [], featured: true, summary: 'Nested wallet (the "Russian doll"): a wallet that links other wallets inside it — any type, any chain (Solana + EVM incl. robinhood-chain); children may themselves be nested (depth cap 5). It holds no key and no funds of its own: balances roll up from its children, its policy (allowed_types, spend_cap_raw, max_depth) judges build requests from descendants, and descendants\u2019 activity derives into its audit history. Nesting is linkage + policy + rollup, never custody — children keep their own keys and owner-signed exports.' },
  { type: 'deep', chain: 'solana', secret: true, networks: ['mainnet-beta', 'devnet'], featured: true, summary: 'DEEP wallet: split-key custody + an on-chain post-quantum identity, for production holdings. The seed is Shamir-split 2-of-3 in the birth call frame — share A sealed in the wallet record, share B sealed in a separate custody store under its own key, share C sealed under the owner\u2019s own passphrase and held by the owner — so the complete key exists in no single place, and signing reconstructs it in memory only, verified against the recorded address before any signature. Born with a spend policy like the production types. At birth it also derives an ML-DSA-65 (FIPS 204) identity from the seed and commits the hash of that public key to the chain in a memo anchor any third party can verify, and derives the SIMD-0759 ML-DSA-44 typed-signer identity (Solana\u2019s native post-quantum scheme) from the same seed. Its vault variant holds lamports in a Winternitz one-time-signature vault (solana-winternitz 0.4 target-sum scheme — NOT the checksumless 0.1 scheme, which must not be used): funds move only on a hash-based signature, each spend consuming the one-time key. Key sealed in shares; the whole key is exportable by the owner through the confirm-gated export door (a reconstruction, audit-chained).' },
  { type: 'private', chain: 'solana', secret: false, networks: ['mainnet-beta', 'devnet'], featured: true, summary: 'PRIVATE wallet: no onchain address, no onchain balance — it cannot be found on an explorer. The position is a Coffer ledger balance (SOL + any SPL token), backed 1:1 by funds resting on one-time deposit addresses whose keys Coffer holds sealed. Fund it through POST /v1/wallets/:id/deposit-address (a fresh address per deposit, used once, never published as the wallet\u2019s address); arrivals credit the ledger under the same detection discipline as every wallet, and the owner\u2019s balance, history and notifications read normally through Coffer\u2019s doors. Born with a spend policy and born covered like a production wallet: on a real-money network it requires the account\u2019s recovery path, because the position is recoverable exactly when the account is. It holds no key of its own — export is refused; recovery is the account\u2019s bound recovery wallet.' },
  { type: 'smart', chain: 'ethereum', secret: false, networks: ['ethereum-mainnet', 'robinhood-chain'], featured: true, summary: 'SMART ACCOUNT record (ERC-4337 / EIP-7702): a smart contract account on an EVM network — the account is a contract, controlled by an owner signer, executed through user operations. Coffer records and tracks it exactly as it records a Squads multisig: owner signer, factory and standard are on the record, the address is the account\u2019s own, and balances read live through the EVM read path. Coffer holds NO key for the account and signs nothing for it: deploying the account and submitting user operations are client/bundler steps this API does not perform, and export is refused by design. The owner signer may itself be a Coffer evm wallet — it signs through its own doors, as an owner, never through this record.' },
  { type: 'session', chain: 'multi', secret: true, networks: ['mainnet-beta', 'devnet', 'ethereum-mainnet', 'robinhood-chain'], featured: true, summary: 'SESSION wallet: a delegated signer key, scoped at birth — the session-key form (Alchemy session keys, Crossmint scoped signers, Openfort EIP-7715 grants). A keypair (Solana, or EVM when network names an EVM network) bound to a parent wallet on the same account (delegated_by), born with a MANDATORY spend cap (policy.spend_cap_raw is required — a session without a cap is refused) and a MANDATORY expiry (ttl_seconds, 60s to 30 days): at expiry every Coffer signature refuses by name (SESSION_EXPIRED). Unlike a burner, the key is NOT destroyed at expiry — the delegation record stays auditable and the owner may still export the key. Deleting the wallet tombstones it and destroys the secret: that is the revocation. Key sealed; exportable by the owner.' },
  { type: 'receive', chain: 'solana', secret: true, networks: ['mainnet-beta', 'devnet'], featured: true, summary: 'RECEIVE wallet: a one-time / rotating receive address bound to a parent wallet on the same account (parent_wallet_id) — the merchant\u2019s fresh address per receipt, per counterparty, or rotating per receipt, so receipts never pile up at one publicly watched address. A real Solana keypair, key sealed in the house envelope like every wallet key, born under the creation proof with its verified deposit addresses derived and recorded like every wallet\u2019s, and covered by the account\u2019s recovery binding. Arrivals are detected under the same discipline as every wallet and credited to the PARENT in the same pass: the deposit chains on the parent (via_receive_address), resolves the parent\u2019s expected deposits, and notifies once, as the parent\u2019s. Funds leave ONLY to the parent — the judge refuses every other destination by name (RECEIVE_PARENT_ONLY, chained): the sweep home (POST /v1/wallets/:parentId/receive-addresses/:rid/sweep, or auto_sweep at birth) moves the whole kept balance to the parent through the ordinary judged transfer path under the wallet\u2019s policy (born as the parent\u2019s policy snapshot unless the birth names its own). Swap/bridge builds and Coffer Pay refuse the type; export refuses always (RECEIVE_NO_EXPORT — a copied key is a reusable key, and the sweep home is always open, so the refusal strands nothing); message signing stays open. Born unprimed, like HD children: the first receipt carries it over the rent line. PRIVACY, stated exactly: a fresh address has never received before, so a payment to it cannot be linked onchain to the parent or to the merchant\u2019s other receipts — the pile never forms in public. The limits ride with it: an address the merchant reuses re-links by the merchant\u2019s own choice (the guarantee is per-address freshness); the sweep home is an ordinary visible transfer to the parent; and this is unlinkability for outside observers, never concealment from Coffer-the-operator or the audit chain — the binding, every detection and every sweep are on the account\u2019s own audit trail, judged by the same policy judge as the parent\u2019s own funds.' },
  { type: 'bitcoin', chain: 'bitcoin', secret: true, networks: ['bitcoin-mainnet', 'bitcoin-testnet'], featured: true, summary: 'BITCOIN wallet: a secp256k1 keypair on bitcoin-mainnet or bitcoin-testnet. The address is native SegWit P2WPKH (bech32), derived in-house; the legacy P2PKH form of the same key rides the record. Balances read from keyless public esplora APIs. Coffer signs Bitcoin messages (the classic signed-message format — proof of ownership) under the wallet\u2019s policy, and the key exports as WIF through the export door. What is NOT built, stated plainly: UTXO spend construction and signing — this engine has no UTXO backend, so transfer builds and transaction signing refuse by name; the owner spends from the exported WIF in standard Bitcoin tools. Key sealed; exportable by the owner.' },
  { type: 'inheritance', chain: 'solana', secret: true, networks: ['mainnet-beta', 'devnet'], featured: true, summary: 'INHERITANCE wallet (the dead-man vault): a Solana keypair born with the succession terms on its record — a beneficiary (a Solana address) and an inactivity window (inactivity_seconds, 1 hour to 1 year). The owner uses it exactly like a production wallet (born with a spend policy; Coffer signs under it). Liveness is DERIVED from the audit chain — the wallet\u2019s own owner-action events (signs, payments, transfers, policy sets, an explicit check-in at POST /v1/wallets/:id/inheritance/checkin) — never a mutable counter. When the silence reaches the window, the release door (POST /v1/wallets/:id/inheritance/release) opens: it pays the wallet\u2019s whole kept-state balance of the ONE named asset (terms asset, default native SOL) to the beneficiary through the ordinary judged transfer path, chains inheritance.released with the witnessed receipt, and the wallet never signs again (INHERITANCE_RELEASED). Before the window it refuses by name (INHERITANCE_NOT_DUE, naming the due instant). There is NO timer release: claiming is an act through the door, never an automatic sweep. Terms are editable while armed (PATCH /v1/wallets/:id/inheritance). Key sealed; exportable by the owner while armed.' },
  { type: 'paper', chain: 'paper', secret: false, networks: [], featured: true, summary: 'PAPER wallet: a simulated-funds ledger wallet for training, evaluation, benchmarking and rehearsal — the finance-training world\u2019s wallet (the Paper Arena shape). NO real money, NO chain, NO key: the address is the paper:<id> marker, the position is a Coffer ledger of SIMULATED balances (labeled simulated on every answer), kept in its own table so a simulated row can never be summed with a backed one. Fund it only through the faucet door (POST /v1/wallets/:id/paper/fund — capped per call and per asset lifetime, chained paper.funded); move value only to another paper wallet on the same account (POST /v1/wallets/:id/paper/transfer — judged by this wallet\u2019s spend policy like a real spend, chained paper.sent / paper.received). Born with a spend policy so agent training runs under the same judge as production. Every real door refuses it by name (PAPER_SIMULATED): no transfer builds, no trades, no Coffer Pay, no deposit addresses — a paper wallet can never touch a real rail, and no real wallet can pay into it.' },
  { type: 'burner-v2', chain: 'solana', secret: true, networks: ['mainnet-beta', 'devnet'], featured: true, summary: 'BURNER V2 — one-shot by construction (the strict sibling of burner; v1 keeps its funded-hold semantics untouched). A Solana keypair born with a REQUIRED ttl_seconds (the clock is constitutive — there is no default) and a REQUIRED return_address (the remainder\u2019s named home — the thing v1 lacks, which is why funded v1 burners park in expiry_held), and born with a spend policy. The ONLY value exit is POST /v1/wallets/:id/spend {to, amount, token?}: one judged transfer. On a submitted spend the wallet BURNS in the same act: the remainder (kept-state SOL above the 5,000-lamport fee reserve, and every token balance) is swept to return_address through the judged path, the secret is DESTROYED, and burner_v2.burned is chained with the signatures. At expiry the standing sweep runs the same sweep-and-destroy (reason: expired) — funded no longer means parked, because the return address was named at birth. If the remainder cannot be proven or swept in the act, the key is NOT destroyed on a guess: the wallet stands burn_pending and the sweep retries — a key is destroyed only over a proven-empty wallet (the v1 rule v2 keeps). Every other spend door refuses by name (BURNER_V2_ONE_SHOT); export refuses always (BURNER_V2_NO_EXPORT — a copied key is a reusable key, so the key never leaves; that refusal IS the one-shot guarantee); policy.require_approval is refused at birth (the burn is a one-act construction). Message signing stays open until the burn. After the burn no key exists anywhere that can move funds from the address: anything sent to a burned v2 address is unrecoverable — that is what one-shot means.' },
  { type: 'money-burner', chain: 'solana', secret: true, networks: ['mainnet-beta', 'devnet'], featured: true, summary: 'MONEY BURNER — one private payment, one life. A Solana production wallet (born with a spend policy and the birth gate) whose whole existence is a single payment fixed at birth: exactly one destination — pay_to (a Solana address) XOR pay_to_wallet_id (a private wallet on the same account: at fire time Coffer issues a fresh one-time deposit address for it and pays THAT, so the chain shows a payment to an unlinked one-time address and the recipient\u2019s ledger credits under the detection discipline in the same act) — one asset (default SOL), an optional amount_raw (absent = the whole kept balance of the asset at fire time, SOL net of the 5,000-lamport fee reserve), and a remainder disposition: return (to a named return_address) or destroy (SOL only — the remainder goes to the Solana incinerator address, a real witnessed onchain destruction; a token remainder must name return). ttl_seconds is optional; when set, return_address is required and expiry always returns, never destroys on a timer. While armed, EVERY generic spend door refuses by name (MONEY_BURNER_ARMED), export refuses always (MONEY_BURNER_NO_EXPORT), and message signing refuses — an armed payment wallet has no other life. The only exit is POST /v1/wallets/:id/fire: kept state unread refuses 503 (MONEY_BURNER_STATE_UNREAD — the amount is never guessed), underfunded refuses 409 naming the numbers, and only a SUBMITTED signature counts as fired. Then the burn: remainder swept per terms, secret destroyed, tombstone, money_burner.fired + money_burner.burned chained with both signatures and the disposition. A burn that cannot complete in the act goes burn_pending and the standing sweep finishes it — the payment is never re-fired (fired_at is stamped before the burn attempt; a second fire refuses MONEY_BURNER_FIRED). One payment, one life, nothing reusable left behind.' },
  { type: 'envelope', chain: 'solana', secret: false, networks: ['mainnet-beta', 'devnet'], featured: true, summary: 'ENVELOPE vault — the private-transfer machine: a no-secret vault wallet (address marker envelope:<id>, born with a spend policy) whose doors seal, carry and open encrypted envelopes addressed to a recipient wallet. This is how private value moves: private \u2192 envelope \u2192 private, under the source wallet\u2019s own policy judge. An envelope carries documents (up to 8, 64KB each) AND value (a private-ledger amount) in ONE sealed payload, encrypted to the recipient wallet\u2019s envelope keypair \u2014 a hybrid keypair (ML-KEM-768 + X25519, HKDF-SHA-512 combiner, AES-256-GCM seal) KDF-derived from the recipient wallet\u2019s own key material, so only that wallet\u2019s key opens it; any other wallet\u2019s keys fail the open cryptographically, and the failure is chained. Doors: POST /v1/wallets/:id/envelopes {to_wallet_id, docs?, note?, value?} seals (the value leg debits the source private wallet\u2019s ledger, judged by its policy, into a holding no read door serves); GET /v1/wallets/:id/envelopes[/:eid] reads the record (an envelope moved, its parties, its state, its timing \u2014 never what was inside); POST \u2026/:eid/open (recipient wallet in the path \u2014 the only door that decrypts; the decrypted value must match the holding exactly or nothing credits and the envelope stays sealed, ENVELOPE_PAYLOAD_MISMATCH); POST \u2026/:eid/refuse (recipient) and POST \u2026/:eid/recall (sender) return the holding to the source ledger. Recipients are named by wallet id and may live on another account; keyless records (watch, multisig, smart, nested, paper) refuse at seal (ENVELOPE_RECIPIENT_KEYLESS) \u2014 no derivable key exists, and a \u201csealed to a record\u201d envelope would be labeled privacy, not cryptography. PRIVACY, stated exactly: ' + ENVELOPE_PRIVACY_STATEMENT },
] as const;

export const WALLET_TYPE_INFO = TYPE_REGISTRY;

export function registryTypes(): string[] {
  return TYPE_REGISTRY.map((t) => t.type);
}

export function typesForNetwork(network: string): string[] {
  return TYPE_REGISTRY.filter((t) => t.networks.includes(network)).map((t) => t.type);
}

export function featuredTypes(): string[] {
  return TYPE_REGISTRY.filter((t) => t.featured).map((t) => t.type);
}

/** One surface's view of the catalogue: the set of type ids it
 *  carries, and whether it must carry EXACTLY the registry
 *  (exact) or at least the registry (a prose surface). */
export interface RegistrySurface {
  name: string;
  present: ReadonlySet<string>;
  exact?: boolean;
}

/** The completeness check the battery pins: given the registry
 *  and the surfaces' views, return every gap as a sentence. An
 *  empty result means the registry is complete on every surface.
 *  A type that becomes creatable without joining the registry —
 *  or a surface that drops a registered type — is reported here
 *  by name. */
export function registryCompleteness(
  registry: readonly WalletTypeRecord[],
  surfaces: readonly RegistrySurface[],
): string[] {
  const problems: string[] = [];
  const wanted = new Set(registry.map((t) => t.type));
  for (const s of surfaces) {
    for (const t of wanted) {
      if (!s.present.has(t)) problems.push(`${s.name}: registry type "${t}" is missing`);
    }
    if (s.exact) {
      for (const t of s.present) {
        if (!wanted.has(t)) problems.push(`${s.name}: names "${t}", which is not in the registry`);
      }
    }
  }
  return problems;
}

/** THE LAUNCH TYPE REGISTRY (token-launch pass, 2026-12-24) —
 *  the launch flavors as enumerable types of record, in the
 *  same shape and spirit as TYPE_REGISTRY above: every
 *  launch type creatable through the launch service is named
 *  HERE, once, and the service layer derives from this list —
 *  the discovery launch block carries it as its `types`, the
 *  pricing door carries it as `launch_types`. The architect's
 *  registry ruling (2026-12-24): the full registry is the type
 *  catalogue; a creatable type lives in the registry in the
 *  same change that makes it creatable, and breadth lives in
 *  the service layer (catalog, API, MCP, SDK, prices,
 *  discovery) — the curated landing page deliberately does
 *  NOT carry the launch types. The registry-of-record lane's
 *  completeness pin enumerates this list beside
 *  WALLET_TYPE_INFO: a flavor the engine can stamp
 *  (launchFlavorOf) that is missing here is a registry gap,
 *  and a flavor named here the engine cannot stamp is a lie.
 *  The three flavors are depths of ONE engine (POST
 *  /v1/launch) — the registry names them as the types they
 *  are to a launcher choosing among them. */
export const LAUNCH_TYPES = [
  {
    flavor: 'backed',
    name: 'Backed coin',
    creatable_via: 'POST /v1/launch with backing {kind:"reserve", reserve_asset, reserve_wallet_id}',
    summary: 'A coin issued against a reserve held in a named Coffer wallet (SOL or a tracked asset; USDC first). The supply is judged against what the reserve wallet ACTUALLY holds at birth and at every top-up — over-reserve refuses by name before anything signs. The reserve is public proof: GET /v1/token/:mint/proof reads the reserve balance and the total supply side by side from fresh chain reads. Holders exit through POST /v1/launch/:id/redeem — burn the coin, receive the reserve pro-rata through the judged path.',
    backing: 'reserve — held in a Coffer wallet, watched, supply-capped by the held balance',
    doors: { rest: 'POST /v1/launch · POST /v1/launch/:id/redeem · GET /v1/token/:mint/proof · POST /v1/launch/:id/pool-create · POST /v1/launch/:id/trade', mcp: 'coffer_launch_execute, coffer_launch_redeem, coffer_launch_proof, coffer_launch_pool_create, coffer_launch_trade', kit: 'launch(), launchRedeem(), launchProof(), launchPoolCreate(), launchTrade()', sdk: 'launchBacked(), launchRedeem(), launchProof(), launchPoolCreate(), launchTrade()' },
  },
  {
    flavor: 'easy',
    name: 'Easy coin',
    creatable_via: 'POST /v1/launch {mode:"easy", wallet_id, name, symbol, description, image?}',
    summary: 'The one-call depth — ShopStream Round 337\u2019s pump rail pattern integrated: name, ticker, description, optional image, and the engine defaults the rest (Token-2022, 1,000,000,000 supply / 6 decimals, mint authority revoked in the creation transaction, backing stated none, the identity package completed by the flow, the on-mint URI the service\u2019s own metadata door). Policy-judged, approval-gated, read back and verified, registered at birth — the same engine at its shallowest depth. Tradable from birth: a Raydium CPMM pool through the pool-create door, and trades through the trade door. The flavor also carries the venue the pattern came from: venue:"pump" launches through pump.fun’s create_v2, born on the bonding curve (mainnet only; refused on devnet by name). No dev buy on either path — a creation-block buy is the launcher trading with themselves.',
    backing: 'none — stated explicitly on the record',
    doors: { rest: 'POST /v1/launch (mode:"easy") · POST /v1/launch (venue:"pump") · POST /v1/launch/:id/pool-create · POST /v1/launch/:id/trade', mcp: 'coffer_launch_easy, coffer_launch_pool_create, coffer_launch_trade', kit: 'launchEasy(), launchPoolCreate(), launchTrade()', sdk: 'launchEasy(), launchPoolCreate(), launchTrade()' },
  },
  {
    flavor: 'standard',
    name: 'Standard launch',
    creatable_via: 'POST /v1/launch (the full body)',
    summary: 'The full depth of the same door: tokenize-anything subjects (software / agent / service / rwa / asset), the judged extension set (on-mint metadata, transfer fee, mint close authority, non-transferable, and CONFIDENTIAL TRANSFER with terms — the ConfidentialTransferMint extension: amounts and confidential balances encrypted on chain, the public leg fully watched, the house AUDITOR ElGamal key REQUIRED at the door and derived from a named house signer wallet whose custody is the key\u2019s custody; the easy and backed flavors refuse CT by name, as does a fee\u2019d CT launch), the three authority modes (revoke / retain / multisig), declared-claim backing (revenue_claim / service_claim / asset_itself) or stated none, and mode:"simple" — the conversational interview over the same body. Every launch of every flavor is Senda-native at verified birth: the record Senda\u2019s surfaces read is GET /v1/senda/coins/:mint (MCP coffer_senda_coins; kit sendaCoins()/sendaCoin(); SDK sendaCoins()/sendaCoin()).',
    backing: 'declared — a named claim, or stated none; never implied',
    doors: { rest: 'POST /v1/launch · POST /v1/launch/:id/mint · POST /v1/launch/:id/auditor-rotate · POST /v1/launch/:id/updates · POST /v1/launch/:id/pool · POST /v1/launch/:id/pool-create · POST /v1/launch/:id/trade · GET /v1/senda/coins[/:mint]', mcp: 'coffer_launch_quote, coffer_launch_execute, coffer_list_launches, coffer_launch_mint, coffer_launch_auditor_rotate, coffer_senda_coins, coffer_launch_pool_create, coffer_launch_trade', kit: 'launch(), launchQuote(), listLaunches(), getLaunch(), launchMint(), launchAuditorRotate(), sendaCoins(), sendaCoin(), launchPoolCreate(), launchTrade()', sdk: 'launchQuote(), launch(), listLaunches(), getLaunch(), launchMint(), launchAuditorRotate(), sendaCoins(), sendaCoin(), launchPoolCreate(), launchTrade()' },
  },
] as const;

export function launchFlavors(): string[] {
  return LAUNCH_TYPES.map((t) => t.flavor);
}
