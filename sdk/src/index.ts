// @coffer/sdk — Coffer for agents.
//
// A zero-dependency TypeScript client for the Coffer wallets &
// vaults API (https://coffer.pocketnova.app). It wraps the REST
// doors — the same doors the MCP server mirrors tool-for-tool —
// with the private-transfer program as first-class methods:
//
//   const { api_key } = await CofferClient.signup('My Agent');
//   const coffer = new CofferClient(api_key);
//   const sponsor = await coffer.provisionFeeSponsor({ network: 'devnet' });
//   const burner  = await coffer.createBurnerV2({ ttlSeconds: 600, returnAddress: sponsor.address! });
//   const spent   = await coffer.burnerV2Spend(burner.id, { to: DEST, amount: '5000' });
//
// Coffer signs inside Coffer, under each wallet's policy — keys
// never leave Coffer. Pricing: 10,000 requests/month free, then
// $0.25 per 1,000 (metered; liveCharging is false today).
// Docs: https://coffer.pocketnova.app/docs · Index: /llms.txt

/** A Coffer API error: the server's message, its stable code, and
 *  the guided hint (every refusal names the problem and the next
 *  action). */
export class CofferError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly hint?: string;
  readonly body: unknown;
  constructor(status: number, body: { error?: string; code?: string; hint?: string } & Record<string, unknown>) {
    super(body?.error || `Coffer request failed (${status})`);
    this.name = 'CofferError';
    this.status = status;
    this.code = body?.code;
    this.hint = body?.hint;
    this.body = body;
  }
}

export type SolanaNetwork = 'mainnet-beta' | 'devnet';
export type AnyNetwork = SolanaNetwork | 'ethereum-mainnet' | 'robinhood-chain' | string;

/** A wallet's spend policy — the judge every signature answers to. */
export interface WalletPolicy {
  /** Per-build cap in the build's raw input units (lamports for SOL). */
  spend_cap_raw?: string;
  /** Builds park as pending sign requests for owner approval. */
  require_approval?: boolean;
  /** Freeze the wallet until this unix-seconds instant. */
  locked_until?: number;
  [key: string]: unknown;
}

export interface WalletView {
  id: string;
  type: string;
  network: string;
  address: string | null;
  label?: string | null;
  purpose?: string | null;
  state?: string;
  ready_to_receive?: boolean;
  /** The public envelope key halves (envelope-capable wallets). */
  envelope_key?: { ml_kem_768_public: string; x25519_public: string } | null;
  [key: string]: unknown;
}

export interface FeeSponsorState {
  account_id: string;
  network: string;
  state: 'provisioned' | 'not_provisioned';
  fee_sponsor: {
    wallet_id: string;
    address: string;
    per_tx_cap_lamports: string;
    daily_cap_lamports: string;
  } | null;
  note: string;
}

export interface CreateWalletSpec {
  type: string;
  label?: string;
  purpose?: string;
  network?: string;
  address?: string;
  policy?: WalletPolicy;
  target_asset?: string;
  /** Type 'receive' only: the wallet this address receives for
   *  (a wallet id on the same account, same network). */
  parent_wallet_id?: string;
  /** Type 'receive' only: who the address was handed to — the
   *  merchant's own book. */
  counterparty?: string;
  /** Type 'receive' only: sweep every detected deposit home in
   *  the same pass. */
  auto_sweep?: boolean;
  [key: string]: unknown;
}

export interface BurnerV2Spec {
  /** REQUIRED — the one-shot clock, in seconds (60 .. 30 days). */
  ttlSeconds: number;
  /** REQUIRED — where the remainder goes when the wallet burns. */
  returnAddress: string;
  network?: SolanaNetwork;
  label?: string;
  purpose?: string;
  policy?: WalletPolicy;
}

export interface MoneyBurnerSpec {
  /** The one destination (a Solana address)… */
  payTo?: string;
  /** …or a `private` wallet on the same account (the private
   *  payment: at fire time Coffer pays a fresh one-time deposit
   *  address for it). Exactly one of payTo / payToWalletId. */
  payToWalletId?: string;
  /** Mint; absent = SOL. */
  asset?: string;
  /** Raw units; absent = the whole kept balance at fire time. */
  amountRaw?: string;
  /** 'return' (default) sends the remainder to returnAddress;
   *  'destroy' burns a SOL remainder to the incinerator
   *  (SOL-only — a token remainder must return). */
  remainder?: 'return' | 'destroy';
  /** Required when remainder is 'return', and whenever
   *  ttlSeconds is set (an expiry sweep always returns). */
  returnAddress?: string;
  ttlSeconds?: number;
  network?: SolanaNetwork;
  label?: string;
  purpose?: string;
  policy?: WalletPolicy;
}

export interface EnvelopeDoc {
  name: string;
  mime?: string;
  /** Base64 content (≤ 64KB per doc, ≤ 8 docs). */
  data_base64: string;
}

export interface EnvelopeValue {
  /** A `private` wallet on the sealer's account — the source the
   *  value leg debits under that wallet's own policy. */
  from_wallet_id: string;
  /** Mint; absent = SOL. */
  asset?: string;
  amount_raw: string;
}

export interface SealEnvelopeSpec {
  /** The recipient wallet id — an unguessable id is the address.
   *  Must be a key-holding type (private, envelope, or a keypair
   *  wallet); keyless records refuse ENVELOPE_RECIPIENT_KEYLESS. */
  to_wallet_id: string;
  docs?: EnvelopeDoc[];
  note?: string;
  value?: EnvelopeValue;
}

export interface EnvelopeView {
  id: string;
  from_wallet_id: string;
  to_wallet_id: string;
  direction?: 'sent' | 'received';
  state: string;
  created_at?: number;
  opened_at?: number | null;
  [key: string]: unknown;
}

/** What an open returns: the envelope record plus the decrypted
 *  contents — the only response in Coffer that ever carries
 *  contents. `contents.value.credited` says the value leg landed
 *  on the recipient's private ledger in the same act. */
export interface OpenedEnvelope {
  envelope: EnvelopeView;
  contents: {
    docs: EnvelopeDoc[];
    note?: string;
    value: { asset?: string; amount_raw: string; credited: boolean } | null;
  };
}

export interface Pricing {
  freeRequestsPerMonth: number;
  pricePerThousandAfter: number;
  liveCharging: boolean;
  [key: string]: unknown;
}

export interface SignupResult {
  account_id: string;
  'api_key': string;
  pricing: Pricing;
  [key: string]: unknown;
}

interface FetchInitLike {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
}

type FetchLike = (
  input: string,
  init?: FetchInitLike,
) => Promise<{ status: number; text(): Promise<string> }>;

export class CofferClient {
  readonly baseUrl: string;
  #apiKey: string | null;
  #fetch: FetchLike;

  constructor(apiKey?: string | null, opts: { baseUrl?: string; fetchFn?: typeof fetch } = {}) {
    this.#apiKey = apiKey ?? null;
    this.baseUrl = (opts.baseUrl ?? 'https://coffer.pocketnova.app').replace(/\/$/, '');
    this.#fetch = (opts.fetchFn ?? fetch) as unknown as FetchLike;
  }

  /** Public self-serve signup: one call mints an account + key.
   *  No operator, no human in the loop. */
  static async signup(name: string, opts: { baseUrl?: string; fetchFn?: typeof fetch; recoveryAddress?: string } = {}): Promise<SignupResult> {
    const c = new CofferClient(null, opts);
    return c.#req<SignupResult>('POST', '/v1/signup', {
      name,
      ...(opts.recoveryAddress ? { recovery_address: opts.recoveryAddress } : {}),
    });
  }

  async #req<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await this.#fetch(`${this.baseUrl}${path}`, {
      method,
      headers: {
        'content-type': 'application/json',
        ...(this.#apiKey ? { authorization: `Bearer ${this.#apiKey}` } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    let parsed: Record<string, unknown> = {};
    try { parsed = JSON.parse(text) as Record<string, unknown>; } catch { /* non-JSON door */ }
    if (res.status < 200 || res.status >= 300) {
      throw new CofferError(res.status, parsed as { error?: string; code?: string; hint?: string } & Record<string, unknown>);
    }
    return parsed as T;
  }

  // ---- Discovery & pricing -------------------------------------

  /** Live pricing + the wallet-type catalogue + networks. No key
   *  needed — this is the cold agent's first read. */
  pricing(): Promise<{ pricing: Pricing; wallet_types: unknown; networks_catalog: unknown }> {
    return this.#req('GET', '/v1/pricing');
  }

  /** This month's request count against the free tier. */
  usage(): Promise<Record<string, unknown>> {
    return this.#req('GET', '/v1/usage');
  }

  // ---- Wallets (the generic doors) ------------------------------

  createWallet(spec: CreateWalletSpec): Promise<WalletView> {
    return this.#req('POST', '/v1/wallets', spec);
  }

  getWallet(id: string): Promise<WalletView> {
    return this.#req('GET', `/v1/wallets/${id}`);
  }

  listWallets(query: Record<string, string | number | undefined> = {}): Promise<{ wallets: WalletView[]; total?: number }> {
    const qs = new URLSearchParams(
      Object.entries(query).filter(([, v]) => v !== undefined).map(([k, v]) => [k, String(v)]),
    ).toString();
    return this.#req('GET', `/v1/wallets${qs ? `?${qs}` : ''}`);
  }

  /** Balances from Coffer's maintained chain state (kept state):
   *  the answer carries its sync age and coverage. */
  balance(id: string, opts: { refresh?: boolean } = {}): Promise<Record<string, unknown>> {
    return this.#req('GET', `/v1/wallets/${id}/balance${opts.refresh ? '?refresh=1' : ''}`);
  }

  /** The pre-flight operating-minimums panel: the minimum this
   *  wallet needs to actually operate on its chain, computed by
   *  the house math engine (Python, math.medinatechlabs.net)
   *  from live chain reads — rent, token-account rent, per-tx
   *  fee, sponsor coverage, and the shortfall when below. The
   *  same panel rides the createWallet response as
   *  operating_minimums. */
  walletMinimums(id: string): Promise<Record<string, unknown>> {
    return this.#req('GET', `/v1/wallets/${id}/minimums`);
  }

  // ---- Receive addresses (receive-side privacy) -----------------
  // A receive address is a full Coffer wallet (type 'receive')
  // bound to a parent wallet: born under the creation proof, watched by deposit
  // detection, key sealed like every wallet key. Hand one out per
  // receipt or per counterparty — an address that has never
  // received before, so receipts never pile onto one public
  // address. Deposits landing on it credit the PARENT (chained on
  // both, notified once as the parent's); its funds can leave
  // ONLY to the parent — sweep home, then spend from the parent.
  // The guarantee is per-address freshness: reuse links, by the
  // merchant's choice, and the record says so.

  /** Mint a fresh receive address under a parent wallet. */
  mintReceiveAddress(parentId: string, spec: { label?: string; counterparty?: string; policy?: string; auto_sweep?: boolean } = {}): Promise<WalletView> {
    return this.#req('POST', `/v1/wallets/${parentId}/receive-addresses`, spec);
  }

  /** The parent's receive addresses, newest first, with received
   *  counts and the resting rollup. */
  listReceiveAddresses(parentId: string): Promise<Record<string, unknown>> {
    return this.#req('GET', `/v1/wallets/${parentId}/receive-addresses`);
  }

  /** The rotation door: the newest open never-received address,
   *  or a fresh mint (minted: true) when none stands unused. */
  currentReceiveAddress(parentId: string, spec: { label?: string; counterparty?: string; auto_sweep?: boolean } = {}): Promise<Record<string, unknown>> {
    return this.#req('POST', `/v1/wallets/${parentId}/receive-addresses/current`, spec);
  }

  /** Retire an address: stops hand-out; still watched, still
   *  credits, still sweepable — retiring never strands money. */
  retireReceiveAddress(parentId: string, receiveId: string): Promise<Record<string, unknown>> {
    return this.#req('POST', `/v1/wallets/${parentId}/receive-addresses/${receiveId}/retire`, {});
  }

  /** Sweep an address's whole kept balance home to the parent
   *  through the judged transfer path. */
  sweepReceiveAddress(parentId: string, receiveId: string): Promise<Record<string, unknown>> {
    return this.#req('POST', `/v1/wallets/${parentId}/receive-addresses/${receiveId}/sweep`, {});
  }

  // ---- Fee sponsors ---------------------------------------------
  // The sponsor pays the network fee when one of the account's
  // wallets passes its own policy but cannot cover the fee. One
  // sponsor per network; provisioning is idempotent. The
  // production sponsors this class operates are live house
  // wallets (mainnet + devnet) — these are the same doors that
  // provisioned them.

  /** Read the sponsor state on a network. state is
   *  'not_provisioned' until provisionFeeSponsor runs — Coffer
   *  claims no sponsorship where none is provisioned. */
  feeSponsor(network?: SolanaNetwork): Promise<FeeSponsorState> {
    return this.#req('GET', `/v1/account/fee-sponsor${network ? `?network=${encodeURIComponent(network)}` : ''}`);
  }

  /** Provision the account's fee sponsor on a network. Caps are
   *  lamport decimal strings; omit for the house defaults. Needs
   *  a live secret or master key. Fund the returned address like
   *  any wallet — the sponsor pays from its own SOL balance. */
  provisionFeeSponsor(opts: {
    network?: SolanaNetwork;
    perTxCapLamports?: string;
    dailyCapLamports?: string;
    label?: string;
    purpose?: string;
  } = {}): Promise<WalletView & { fee_sponsor_state: string }> {
    return this.#req('POST', '/v1/account/fee-sponsor', {
      ...(opts.network ? { network: opts.network } : {}),
      ...(opts.perTxCapLamports ? { per_tx_cap_lamports: opts.perTxCapLamports } : {}),
      ...(opts.dailyCapLamports ? { daily_cap_lamports: opts.dailyCapLamports } : {}),
      ...(opts.label ? { label: opts.label } : {}),
      ...(opts.purpose ? { purpose: opts.purpose } : {}),
    });
  }

  // ---- Treasuries ------------------------------------------------
  // A treasury is a production wallet: born with a spend policy,
  // born covered (recovery bound at birth), kept-state reads.
  // The house operations treasuries (agent services, fee
  // accounts, ferry operations) are this exact type on the house
  // account — an agent's own treasury is the same door.

  createTreasury(opts: {
    network?: SolanaNetwork;
    label?: string;
    purpose?: string;
    policy?: WalletPolicy;
    targetAsset?: string;
  } = {}): Promise<WalletView> {
    return this.createWallet({
      type: 'treasury',
      ...(opts.network ? { network: opts.network } : {}),
      ...(opts.label ? { label: opts.label } : {}),
      ...(opts.purpose ? { purpose: opts.purpose } : {}),
      ...(opts.policy ? { policy: opts.policy } : {}),
      ...(opts.targetAsset ? { target_asset: opts.targetAsset } : {}),
    });
  }

  // ---- Burner v2 — one-shot by construction ----------------------
  // ttl_seconds and return_address are REQUIRED at birth: the
  // clock is constitutive and the remainder always has a named
  // home. The only value exit is burnerV2Spend; on a submitted
  // spend the wallet sweeps its remainder home and its secret is
  // destroyed in the same act. Export always refuses — a copied
  // key is a reusable key, so the key never leaves; that refusal
  // IS the one-shot guarantee.

  createBurnerV2(spec: BurnerV2Spec): Promise<WalletView> {
    return this.createWallet({
      type: 'burner-v2',
      ttl_seconds: spec.ttlSeconds,
      return_address: spec.returnAddress,
      ...(spec.network ? { network: spec.network } : {}),
      ...(spec.label ? { label: spec.label } : {}),
      ...(spec.purpose ? { purpose: spec.purpose } : {}),
      ...(spec.policy ? { policy: spec.policy } : {}),
    });
  }

  /** The one shot: one judged transfer out, then the burn —
   *  remainder swept to the birth-named return address, secret
   *  destroyed, burner_v2.burned chained. */
  burnerV2Spend(id: string, body: { to: string; amount: string; token?: string }): Promise<Record<string, unknown>> {
    return this.#req('POST', `/v1/wallets/${id}/spend`, body);
  }

  // ---- Money burner — one private payment, one life --------------
  // Born armed with exactly one payment in it. Every generic
  // spend door refuses while it is armed; fire() is the only
  // exit. payToWalletId pays a `private` wallet: at fire time
  // Coffer pays a fresh one-time deposit address for it, so the
  // chain shows an unlinked address and the recipient's ledger
  // credits under the detection discipline in the same act.

  createMoneyBurner(spec: MoneyBurnerSpec): Promise<WalletView> {
    return this.createWallet({
      type: 'money-burner',
      ...(spec.payTo ? { pay_to: spec.payTo } : {}),
      ...(spec.payToWalletId ? { pay_to_wallet_id: spec.payToWalletId } : {}),
      ...(spec.asset ? { asset: spec.asset } : {}),
      ...(spec.amountRaw ? { amount_raw: spec.amountRaw } : {}),
      ...(spec.remainder ? { remainder: spec.remainder } : {}),
      ...(spec.returnAddress ? { return_address: spec.returnAddress } : {}),
      ...(spec.ttlSeconds !== undefined ? { ttl_seconds: spec.ttlSeconds } : {}),
      ...(spec.network ? { network: spec.network } : {}),
      ...(spec.label ? { label: spec.label } : {}),
      ...(spec.purpose ? { purpose: spec.purpose } : {}),
      ...(spec.policy ? { policy: spec.policy } : {}),
    });
  }

  /** Fire the one payment, then burn: remainder per the birth
   *  terms, secret destroyed, money_burner.fired + .burned
   *  chained with both signatures. A second fire refuses
   *  MONEY_BURNER_FIRED — the payment is never re-fired. */
  fireMoneyBurner(id: string): Promise<Record<string, unknown>> {
    return this.#req('POST', `/v1/wallets/${id}/fire`, {});
  }

  // ---- The envelope vault — private transfers --------------------
  // An envelope carries docs, a note, and value, sealed to the
  // recipient wallet's key (ML-KEM-768 + X25519, combined through
  // the envelope/2 HKDF-SHA-512 combiner, AES-256-GCM). Only the
  // named recipient wallet's key opens it — a wrong key fails the
  // open, chained. The value leg moves private → private under
  // the SOURCE wallet's own policy judge: private → envelope →
  // private is how private value moves.

  /** Create an envelope vault (a no-secret wallet that seals,
   *  carries, and opens envelopes; born with a spend policy). */
  createEnvelopeVault(opts: {
    network?: SolanaNetwork;
    label?: string;
    purpose?: string;
    policy?: WalletPolicy;
  } = {}): Promise<WalletView> {
    return this.createWallet({
      type: 'envelope',
      ...(opts.network ? { network: opts.network } : {}),
      ...(opts.label ? { label: opts.label } : {}),
      ...(opts.purpose ? { purpose: opts.purpose } : {}),
      ...(opts.policy ? { policy: opts.policy } : {}),
    });
  }

  /** Create a `private` wallet — the address-less ledger wallet
   *  an envelope's value leg pays into and out of. */
  createPrivateWallet(opts: {
    network?: SolanaNetwork;
    label?: string;
    purpose?: string;
    policy?: WalletPolicy;
    targetAsset?: string;
  } = {}): Promise<WalletView> {
    return this.createWallet({
      type: 'private',
      ...(opts.network ? { network: opts.network } : {}),
      ...(opts.label ? { label: opts.label } : {}),
      ...(opts.purpose ? { purpose: opts.purpose } : {}),
      ...(opts.policy ? { policy: opts.policy } : {}),
      ...(opts.targetAsset ? { target_asset: opts.targetAsset } : {}),
    });
  }

  /** Seal an envelope from a vault wallet. The value leg, when
   *  present, is judged by the SOURCE private wallet's policy at
   *  seal and debits its ledger into the envelope's holdings;
   *  the recipient's ledger credits at open, after the decrypted
   *  value is verified against the holdings exactly. */
  sealEnvelope(vaultId: string, spec: SealEnvelopeSpec): Promise<{ envelope: EnvelopeView }> {
    return this.#req('POST', `/v1/wallets/${vaultId}/envelopes`, spec);
  }

  /** Sent + received envelopes for a wallet — parties, state,
   *  timing. Contents are never listed: an envelope moved, never
   *  what was inside. */
  listEnvelopes(walletId: string): Promise<{ envelopes: EnvelopeView[] }> {
    return this.#req('GET', `/v1/wallets/${walletId}/envelopes`);
  }

  getEnvelope(walletId: string, envelopeId: string): Promise<{ envelope: EnvelopeView }> {
    return this.#req('GET', `/v1/wallets/${walletId}/envelopes/${envelopeId}`);
  }

  /** Open an envelope — the recipient wallet in the path is the
   *  only door that decrypts. Returns the payload; a value leg
   *  credits the recipient's private ledger in the same act. */
  openEnvelope(recipientWalletId: string, envelopeId: string): Promise<OpenedEnvelope> {
    return this.#req('POST', `/v1/wallets/${recipientWalletId}/envelopes/${envelopeId}/open`, {});
  }

  /** Refuse an envelope (recipient): the value leg returns to
   *  the source ledger. */
  refuseEnvelope(recipientWalletId: string, envelopeId: string): Promise<{ envelope: EnvelopeView; value_returned?: unknown }> {
    return this.#req('POST', `/v1/wallets/${recipientWalletId}/envelopes/${envelopeId}/refuse`, {});
  }

  /** Recall an envelope (sender, via the vault that sealed it):
   *  the value leg returns to the source ledger. */
  recallEnvelope(vaultId: string, envelopeId: string): Promise<{ envelope: EnvelopeView; value_returned?: unknown }> {
    return this.#req('POST', `/v1/wallets/${vaultId}/envelopes/${envelopeId}/recall`, {});
  }

  // ---- Coffer Pay -------------------------------------------------

  /** Pay anything: intent → plan → policy → execution → witnessed
   *  receipt. mode 'quote' returns the plan and records nothing. */
  pay(body: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.#req('POST', '/v1/pay', body);
  }

  // ---- Token launches (three flavors, one engine) -----------------
  //
  // Every launch runs the same pipeline — terms → reserve judge
  // → policy judge → approval gate → build → sign → submit →
  // read-back verification → registration — and is Senda-native
  // at verified birth (sendaCoin reads the record Senda's
  // surfaces consume).

  /** The judged plan for a launch body, executing nothing. */
  launchQuote(body: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.#req('POST', '/v1/launch', { ...body, mode: 'quote' });
  }

  /** The full launch door: any flavor the body names (reserve
   *  backing → a backed coin; the full extension/authority set
   *  → the standard depth). */
  launch(body: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.#req('POST', '/v1/launch', body);
  }

  /** EASY flavor: one call — name, ticker, description,
   *  optional image. The engine defaults the rest: Token-2022,
   *  1,000,000,000 supply / 6 decimals, mint authority revoked
   *  in the creation transaction, backing stated none, the
   *  identity package completed by the flow. */
  launchEasy(opts: {
    walletId: string; name: string; symbol: string; description: string; image?: string;
  }): Promise<Record<string, unknown>> {
    return this.#req('POST', '/v1/launch', {
      mode: 'easy',
      wallet_id: opts.walletId,
      name: opts.name,
      symbol: opts.symbol,
      description: opts.description,
      ...(opts.image ? { image: opts.image } : {}),
    });
  }

  /** BACKED flavor: a coin issued against a reserve held in a
   *  named Coffer wallet. The supply is judged against what
   *  the reserve wallet ACTUALLY holds at birth (and at every
   *  top-up) — supply_raw (whole supply × 10^decimals) may not
   *  exceed the reserve's raw balance of reserveAsset ('SOL'
   *  or a tracked symbol; USDC is the rails' asset). */
  launchBacked(opts: {
    walletId: string; name: string; symbol: string; description: string;
    supply: string; decimals?: number; image?: string;
    encapsulates?: Record<string, unknown>;
    reserveAsset: string; reserveWalletId: string;
    mintAuthority?: 'revoke' | 'retain' | 'multisig';
  }): Promise<Record<string, unknown>> {
    return this.#req('POST', '/v1/launch', {
      wallet_id: opts.walletId,
      name: opts.name,
      symbol: opts.symbol,
      description: opts.description,
      supply: opts.supply,
      ...(opts.decimals !== undefined ? { decimals: opts.decimals } : {}),
      ...(opts.image ? { image: opts.image } : {}),
      encapsulates: opts.encapsulates ?? { kind: 'asset', name: opts.name },
      ...(opts.mintAuthority ? { mint_authority: opts.mintAuthority } : {}),
      backing: { kind: 'reserve', reserve_asset: opts.reserveAsset, reserve_wallet_id: opts.reserveWalletId },
    });
  }

  listLaunches(query: Record<string, string | number | undefined> = {}): Promise<Record<string, unknown>> {
    const qs = new URLSearchParams(
      Object.entries(query).filter(([, v]) => v !== undefined).map(([k, v]) => [k, String(v)]),
    ).toString();
    return this.#req('GET', `/v1/launch${qs ? `?${qs}` : ''}`);
  }

  getLaunch(id: string, verify = false): Promise<Record<string, unknown>> {
    return this.#req('GET', `/v1/launch/${id}${verify ? '?verify=1' : ''}`);
  }

  /** Top up a retained-authority launch (raw amount). */
  launchMint(id: string, body: { amount_raw: string; to_wallet_id?: string }): Promise<Record<string, unknown>> {
    return this.#req('POST', `/v1/launch/${id}/mint`, body);
  }

  /** Rotate a confidential launch's auditor ElGamal key: the
   *  mint's CT authority signs the program's UpdateMint with
   *  the new derived pubkey (base58 of 32 raw bytes — not a
   *  Solana address); the record moves only on read-back. */
  launchAuditorRotate(id: string, body: {
    auditor_elgamal_pubkey: string; auditor_signer_wallet_id?: string;
    authority?: string; auto_approve_new_accounts?: boolean;
  }): Promise<Record<string, unknown>> {
    return this.#req('POST', `/v1/launch/${id}/auditor-rotate`, body);
  }

  /** Redeem a backed coin: burn amount_raw from a holder
   *  wallet; the reserve releases pro-rata (reserve held ×
   *  burned / supply, read fresh at the act) to the redeemer.
   *  fromWalletId defaults to the launch's supply wallet; the
   *  release lands at toAddress / toWalletId, default the
   *  holder's own address. */
  launchRedeem(id: string, opts: {
    amountRaw: string; fromWalletId?: string; toWalletId?: string; toAddress?: string;
  }): Promise<Record<string, unknown>> {
    return this.#req('POST', `/v1/launch/${id}/redeem`, {
      amount_raw: opts.amountRaw,
      ...(opts.fromWalletId ? { from_wallet_id: opts.fromWalletId } : {}),
      ...(opts.toWalletId ? { to_wallet_id: opts.toWalletId } : {}),
      ...(opts.toAddress ? { to_address: opts.toAddress } : {}),
    });
  }

  /** A backed coin's public reserve proof: the reserve
   *  wallet's balance and the coin's total supply, read side
   *  by side from fresh chain reads, coverage named. Public
   *  door — no key required by the server; the client sends
   *  its key like any read when it has one. */
  launchProof(mint: string): Promise<Record<string, unknown>> {
    return this.#req('GET', `/v1/token/${mint}/proof`);
  }

  /** ADOPT a mint created outside Coffer as a live launch
   *  record: every chain fact is read back from the mint
   *  itself (supply, decimals, authorities, the on-mint
   *  metadata when the mint carries it); the caller supplies
   *  only the Coffer home wallet and — for a metadata-less
   *  mint — a declared name/symbol. After adoption the public
   *  doors (token page, metadata document, proof, Senda coin
   *  records) serve the mint. */
  adoptLaunch(spec: {
    mint: string; wallet_id: string; network?: string; name?: string; symbol?: string;
    description?: string; image?: string; uri?: string; subject?: Record<string, unknown>;
  }): Promise<Record<string, unknown>> {
    return this.#req('POST', '/v1/launch/adopt', spec);
  }

  /** Repair the launch record's public identity fields
   *  (description, image) — for a launch recorded without
   *  them. Chain facts are never editable. */
  updateLaunchRecord(id: string, fields: { description?: string; image?: string }): Promise<Record<string, unknown>> {
    return this.#req('POST', `/v1/launch/${id}/record`, fields);
  }

  /** Record the launch's DISTRIBUTION buckets
   *  (discoverability, 2026-12-24): the named allocations the
   *  supply was split into. The public token page and the
   *  registry read each bucket's live kept-state balance of
   *  the mint at view time. */
  setLaunchDistribution(id: string, buckets: Array<{ label: string; wallet_id: string; share_pct?: number }>): Promise<Record<string, unknown>> {
    return this.#req('POST', `/v1/launch/${id}/distribution`, { buckets });
  }

  /** Append settled transfers to the launch's volume ledger
   *  — the series the token page charts. One row per chain
   *  signature; duplicates are ignored by construction. */
  recordLaunchTransfers(id: string, transfers: Array<Record<string, unknown>>): Promise<Record<string, unknown>> {
    return this.#req('POST', `/v1/launch/${id}/transfers`, { transfers });
  }

  /** The launch's settled-transfer ledger + volume totals. */
  launchTransfers(id: string): Promise<Record<string, unknown>> {
    return this.#req('GET', `/v1/launch/${id}/transfers`);
  }

  /** Create the launch's Raydium CPMM pool with a Coffer
   *  wallet's funds: the two amounts ARE the opening price;
   *  the venue's create-pool fee is read from its config on
   *  chain; the pool records only when both vaults read back
   *  holding the deposits. Tradable from birth. */
  launchPoolCreate(id: string, opts: {
    tokenAmountRaw: string; quoteAmountRaw: string;
    quoteAsset?: 'SOL' | 'USDC'; walletId?: string; venue?: string; ammConfig?: string;
  }): Promise<Record<string, unknown>> {
    return this.#req('POST', `/v1/launch/${id}/pool-create`, {
      token_amount_raw: opts.tokenAmountRaw,
      quote_amount_raw: opts.quoteAmountRaw,
      ...(opts.quoteAsset ? { quote_asset: opts.quoteAsset } : {}),
      ...(opts.walletId ? { wallet_id: opts.walletId } : {}),
      ...(opts.venue ? { venue: opts.venue } : {}),
      ...(opts.ammConfig ? { amm_config: opts.ammConfig } : {}),
    });
  }

  /** Trade through the launch's Coffer-created pool. The
   *  house fee (0.10% of the received asset) rides the trade;
   *  the house account is exempt under
   *  HOUSE_ACCOUNT_FEE_EXEMPTION, chained with the waived
   *  amount shown. */
  launchTrade(id: string, opts: {
    side: 'buy' | 'sell'; amountInRaw: string; minOutRaw?: string; walletId?: string;
  }): Promise<Record<string, unknown>> {
    return this.#req('POST', `/v1/launch/${id}/trade`, {
      side: opts.side,
      amount_in_raw: opts.amountInRaw,
      ...(opts.minOutRaw ? { min_out_raw: opts.minOutRaw } : {}),
      ...(opts.walletId ? { wallet_id: opts.walletId } : {}),
    });
  }

  /** Set or replace a launch's declared distribution — the
   *  bucket table its supply was distributed under
   *  ([{name, share_pct, wallet_id}]; every bucket wallet
   *  must be the caller's own Coffer wallet; shares
   *  sum to at most 100; an empty array clears it). The
   *  Senda seam serves the declaration with each bucket's
   *  kept-state balance of the mint. The same declaration
   *  can ride the launch / adopt body at birth. */
  launchDistribution(id: string, buckets: Array<{ name: string; sharePct: number; walletId: string }>): Promise<Record<string, unknown>> {
    return this.#req('POST', `/v1/launch/${id}/distribution`, {
      buckets: buckets.map((b) => ({ name: b.name, share_pct: b.sharePct, wallet_id: b.walletId })),
    });
  }

  /** The Senda-native records: every live launch in the
   *  record Senda's surfaces read (identity, supply, flavor,
   *  backing, price state). Public doors. */
  sendaCoins(): Promise<Record<string, unknown>> {
    return this.#req('GET', '/v1/senda/coins');
  }

  sendaCoin(mint: string): Promise<Record<string, unknown>> {
    return this.#req('GET', `/v1/senda/coins/${mint}`);
  }
}

export default CofferClient;
