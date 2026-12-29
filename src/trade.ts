// Coffer trade — quote + build only, over keyless public upstreams.
//
// This module asks Jupiter (Solana swaps) and deBridge DLN
// (cross-chain moves and EVM same-chain swaps) for quotes and
// UNSIGNED transactions built for a wallet's address. Signing
// happens one layer up, in the handler: with {"sign":true} the
// router signs the built transaction inside Coffer under the
// wallet's policy (maybeSignBuild) — this module itself only
// quotes and builds.
//
// Upstream discipline matches the balance reads: keyless endpoints,
// bounded attempts with backoff, minimum volume, and total
// exhaustion surfaces as the honest retryable 503 — never a
// fabricated quote. No platform/affiliate fee is attached anywhere
// (the house $0-platform-fee doctrine): Jupiter is called without a
// fee account and DLN without affiliate parameters, and the quote
// responses say so.
import { base58Decode } from './crypto.js';
import { TRACKED_MINTS } from './mints.js';

export const JUPITER_API = 'https://lite-api.jup.ag/swap/v1';
export const DLN_API = 'https://dln.debridge.finance/v1.0';
export const JUPITER_PROGRAM_ID = 'JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4';
export const DLN_SOLANA_PROGRAM_ID = 'src5qyZHqTqecJV4aY6Cb6zDZLMDzrDKKezs22MPHr4';

/** Thrown when every upstream attempt is refused or times out.
 *  handler.ts maps it to the same honest 503 the RPC reads use. */
export class TradeUpstreamError extends Error {
  constructor() {
    super('trade unavailable');
  }
}

/** A refusal with a client-meaningful shape (the upstream's own
 *  error, or a trade rule like the same-chain refusal) — handler.ts
 *  answers it at its status with its code, never as a 500. */
export class TradeRefusal extends Error {
  code?: string;
  constructor(public status: number, message: string, code?: string) {
    super(message);
    this.code = code;
  }
}

type FetchFn = typeof fetch;

async function upstreamJson(
  fetchFn: FetchFn,
  url: string,
  init?: RequestInit,
): Promise<{ status: number; json: Record<string, unknown> }> {
  // Bounded attempts: the keyless upstreams ration shared egress in
  // bursts, like the RPC endpoints. 429/5xx and network throws retry
  // with backoff; a definitive answer (2xx, or a 4xx carrying the
  // provider's own error body) returns at once.
  const backoffs = [1_500, 4_000];
  for (let attempt = 0; attempt <= backoffs.length; attempt++) {
    if (attempt > 0) await new Promise((r) => setTimeout(r, backoffs[attempt - 1]));
    let res: Response;
    try {
      res = await fetchFn(url, { ...init, signal: AbortSignal.timeout(25_000) });
    } catch {
      continue;
    }
    let json: Record<string, unknown> = {};
    try {
      json = (await res.json()) as Record<string, unknown>;
    } catch {
      /* non-JSON — the status still speaks */
    }
    if (res.status === 429 || res.status >= 500) continue;
    return { status: res.status, json };
  }
  throw new TradeUpstreamError();
}

function providerError(json: Record<string, unknown>): string | null {
  const msg = json.errorMessage ?? json.error ?? json.message;
  return typeof msg === 'string' && msg ? msg : null;
}

// ---- token + chain tables ----

export interface ChainToken {
  symbol: string;
  address: string;
  decimals: number;
}

export interface BridgeChain {
  key: string;
  dlnId: number;
  name: string;
  family: 'solana' | 'evm';
  tokens: ChainToken[];
}

const ZERO_EVM = '0x0000000000000000000000000000000000000000';
const evmNative = (symbol: string): ChainToken => ({ symbol, address: ZERO_EVM, decimals: 18 });

/** The cross-border chain/token table. USDC-first by design: the
 *  console and the defaults lead with it, and every chain here lists
 *  it. Addresses are the canonical bridged/native USDC contracts —
 *  the same ones the house bridge research (BRIDGES-SPEC) probed. */
export const BRIDGE_CHAINS: BridgeChain[] = [
  {
    key: 'solana', dlnId: 7565164, name: 'Solana', family: 'solana',
    tokens: [
      { symbol: 'USDC', address: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', decimals: 6 },
      { symbol: 'USDT', address: 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB', decimals: 6 },
      { symbol: 'SOL', address: '11111111111111111111111111111111', decimals: 9 },
    ],
  },
  {
    key: 'ethereum', dlnId: 1, name: 'Ethereum', family: 'evm',
    tokens: [
      { symbol: 'USDC', address: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48', decimals: 6 },
      { symbol: 'USDT', address: '0xdAC17F958D2ee523a2206206994597C13D831ec7', decimals: 6 },
      evmNative('ETH'),
    ],
  },
  {
    key: 'base', dlnId: 8453, name: 'Base', family: 'evm',
    tokens: [
      { symbol: 'USDC', address: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', decimals: 6 },
      evmNative('ETH'),
    ],
  },
  {
    key: 'arbitrum', dlnId: 42161, name: 'Arbitrum', family: 'evm',
    tokens: [
      { symbol: 'USDC', address: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831', decimals: 6 },
      evmNative('ETH'),
    ],
  },
  {
    key: 'optimism', dlnId: 10, name: 'Optimism', family: 'evm',
    tokens: [
      { symbol: 'USDC', address: '0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85', decimals: 6 },
      evmNative('ETH'),
    ],
  },
  {
    key: 'polygon', dlnId: 137, name: 'Polygon', family: 'evm',
    tokens: [
      { symbol: 'USDC', address: '0x3c499c542cEF5E3811Ac1192ce70d8cC03d5c335', decimals: 6 },
      { symbol: 'POL', address: ZERO_EVM, decimals: 18 },
    ],
  },
  {
    key: 'bsc', dlnId: 56, name: 'BNB Chain', family: 'evm',
    tokens: [
      { symbol: 'USDC', address: '0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d', decimals: 6 },
      { symbol: 'BNB', address: ZERO_EVM, decimals: 18 },
    ],
  },
  {
    key: 'linea', dlnId: 59144, name: 'Linea', family: 'evm',
    tokens: [
      { symbol: 'USDC', address: '0x176211869cA2b568f2A7D4EE941E073a821EE1ff', decimals: 6 },
      evmNative('ETH'),
    ],
  },
  {
    key: 'avalanche', dlnId: 43114, name: 'Avalanche', family: 'evm',
    tokens: [
      { symbol: 'USDC', address: '0xB97EF9Ef8734C71904D8002F8b6Bc66Dd9c48a6E', decimals: 6 },
      { symbol: 'AVAX', address: ZERO_EVM, decimals: 18 },
    ],
  },
];

export function bridgeChain(ref: string): BridgeChain | null {
  const byKey = BRIDGE_CHAINS.find((c) => c.key === ref.toLowerCase());
  if (byKey) return byKey;
  const id = Number(ref);
  if (Number.isInteger(id)) return BRIDGE_CHAINS.find((c) => c.dlnId === id) ?? null;
  return null;
}

export function isEvmAddress(value: string): boolean {
  return /^0x[0-9a-fA-F]{40}$/.test(value);
}

export function isSolanaMint(value: string): boolean {
  try {
    return base58Decode(value).length === 32;
  } catch {
    return false;
  }
}

/** Resolve a token reference on a bridge chain: a symbol from the
 *  chain's table, or a raw address in the chain's own format. */
export function chainToken(chain: BridgeChain, ref: string): ChainToken | null {
  const bySymbol = chain.tokens.find((t) => t.symbol === ref.toUpperCase());
  if (bySymbol) return bySymbol;
  if (chain.family === 'solana') {
    if (!isSolanaMint(ref)) return null;
    const reg = TRACKED_MINTS.find((m) => m.mint === ref);
    return { symbol: reg?.symbol ?? 'UNKNOWN', address: ref, decimals: reg?.decimals ?? 0 };
  }
  if (!isEvmAddress(ref)) return null;
  return { symbol: 'UNKNOWN', address: ref, decimals: 0 };
}

/** Resolve a Solana swap token: a registry symbol or a raw mint. */
export function solanaSwapToken(ref: string): { mint: string; symbol: string; decimals: number | null } | null {
  const bySymbol = TRACKED_MINTS.find((m) => m.symbol === ref.toUpperCase());
  if (bySymbol) return { mint: bySymbol.mint, symbol: bySymbol.symbol, decimals: bySymbol.decimals };
  if (!isSolanaMint(ref)) return null;
  const reg = TRACKED_MINTS.find((m) => m.mint === ref);
  return { mint: ref, symbol: reg?.symbol ?? 'UNKNOWN', decimals: reg?.decimals ?? null };
}

export function validAmount(raw: unknown): string | null {
  if (typeof raw !== 'string' && typeof raw !== 'number') return null;
  const s = String(raw);
  if (!/^\d{1,30}$/.test(s) || /^0+$/.test(s)) return null;
  return s;
}

export function uiAmount(raw: string, decimals: number | null): number | null {
  if (decimals === null) return null;
  return Number(raw) / 10 ** decimals;
}

const SIGNING_NOTE =
  'This transaction is UNSIGNED and nothing was submitted. Sign it with your own tools \u2014 or rebuild with {sign:true} and Coffer signs it in-house under the wallet\u2019s policy (add {submit:true} to submit). Keys never leave Coffer.';

// ---- Jupiter: Solana swaps ----

interface JupiterQuote {
  inputMint: string;
  inAmount: string;
  outputMint: string;
  outAmount: string;
  otherAmountThreshold: string;
  priceImpactPct: string;
  slippageBps?: number;
  swapUsdValue?: string;
  routePlan?: Array<{ swapInfo?: { label?: string } }>;
  [key: string]: unknown;
}

async function jupiterQuote(fetchFn: FetchFn, inputMint: string, outputMint: string, amount: string, slippageBps: number): Promise<JupiterQuote> {
  const qs = new URLSearchParams({ inputMint, outputMint, amount, slippageBps: String(slippageBps) });
  const { status, json } = await upstreamJson(fetchFn, `${JUPITER_API}/quote?${qs.toString()}`);
  if (status !== 200 || typeof json.outAmount !== 'string') {
    throw new TradeRefusal(400, `jupiter refused the quote: ${providerError(json) ?? `http ${status}`}`, 'QUOTE_REFUSED');
  }
  return json as unknown as JupiterQuote;
}

function jupiterSummary(
  q: JupiterQuote,
  inTok: { symbol: string; decimals: number | null },
  outTok: { symbol: string; decimals: number | null },
  slippageBps: number,
): Record<string, unknown> {
  return {
    provider: 'jupiter',
    input: { mint: q.inputMint, symbol: inTok.symbol, amount: q.inAmount, ui_amount: uiAmount(q.inAmount, inTok.decimals) },
    output: { mint: q.outputMint, symbol: outTok.symbol, amount: q.outAmount, ui_amount: uiAmount(q.outAmount, outTok.decimals) },
    min_received: q.otherAmountThreshold,
    min_received_ui: uiAmount(q.otherAmountThreshold, outTok.decimals),
    price_impact_pct: q.priceImpactPct,
    route: (q.routePlan ?? []).map((r) => r.swapInfo?.label).filter((x): x is string => typeof x === 'string'),
    slippage_bps: slippageBps,
    swap_usd_value: q.swapUsdValue != null ? Number(q.swapUsdValue) : null,
    fees: {
      platform_fee: '0',
      note: 'Coffer adds no platform fee and attaches no fee account — Jupiter routes at the quoted price. Network fees are paid by the signer at submission, or by the account\u2019s fee sponsor when sponsorship engages on the build (the answer names fee_sponsored, the fee payer, and any destination-ATA rent leg).',
    },
  };
}

export async function solanaSwapQuote(
  fetchFn: FetchFn,
  inputMint: string,
  outputMint: string,
  amount: string,
  slippageBps: number,
): Promise<Record<string, unknown>> {
  const inTok = solanaSwapToken(inputMint) ?? { symbol: 'UNKNOWN', decimals: null };
  const outTok = solanaSwapToken(outputMint) ?? { symbol: 'UNKNOWN', decimals: null };
  const q = await jupiterQuote(fetchFn, inputMint, outputMint, amount, slippageBps);
  return jupiterSummary(q, inTok, outTok, slippageBps);
}

export async function solanaSwapBuild(
  fetchFn: FetchFn,
  userPublicKey: string,
  inputMint: string,
  outputMint: string,
  amount: string,
  slippageBps: number,
): Promise<Record<string, unknown>> {
  const q = await jupiterQuote(fetchFn, inputMint, outputMint, amount, slippageBps);
  const { status, json } = await upstreamJson(fetchFn, `${JUPITER_API}/swap`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      quoteResponse: q,
      userPublicKey,
      wrapAndUnwrapSol: true,
      dynamicComputeUnitLimit: true,
    }),
  });
  if (status !== 200 || typeof json.swapTransaction !== 'string') {
    throw new TradeRefusal(400, `jupiter refused the build: ${providerError(json) ?? `http ${status}`}`, 'BUILD_REFUSED');
  }
  const inTok = solanaSwapToken(inputMint) ?? { symbol: 'UNKNOWN', decimals: null };
  const outTok = solanaSwapToken(outputMint) ?? { symbol: 'UNKNOWN', decimals: null };
  return {
    quote: jupiterSummary(q, inTok, outTok, slippageBps),
    unsigned_transaction: json.swapTransaction,
    transaction_format: 'solana base64 (versioned)',
    last_valid_block_height: typeof json.lastValidBlockHeight === 'number' ? json.lastValidBlockHeight : null,
    signing: SIGNING_NOTE,
  };
}

// ---- deBridge DLN: cross-chain moves + EVM same-chain swaps ----

interface DlnTokenAmount {
  address?: string;
  symbol?: string;
  decimals?: number;
  amount?: string;
  approximateUsdValue?: number;
  [key: string]: unknown;
}

interface DlnEstimation {
  srcChainTokenIn?: DlnTokenAmount & { approximateOperatingExpense?: string; originApproximateUsdValue?: number };
  dstChainTokenOut?: DlnTokenAmount & { recommendedAmount?: string };
  tokenIn?: DlnTokenAmount;
  tokenOut?: DlnTokenAmount & { minAmount?: string };
  costsDetails?: Array<{
    type?: string;
    chain?: string;
    tokenIn?: string;
    payload?: { feeAmount?: string; feeBps?: string; feeApproximateUsdValue?: string };
  }>;
  [key: string]: unknown;
}

function feeUsd(
  item: NonNullable<DlnEstimation['costsDetails']>[number],
  tokenByAddress: Map<string, ChainToken>,
): { amount: string | null; token: string | null; usd: number | null } {
  const payload = item.payload ?? {};
  const feeAmount = typeof payload.feeAmount === 'string' ? payload.feeAmount : null;
  const tokenAddr = typeof item.tokenIn === 'string' ? item.tokenIn : null;
  const token = tokenAddr ? tokenByAddress.get(tokenAddr.toLowerCase()) : undefined;
  if (typeof payload.feeApproximateUsdValue === 'string') {
    return { amount: feeAmount, token: token?.symbol ?? null, usd: Number(payload.feeApproximateUsdValue) };
  }
  // Stablecoin fees price 1:1 in dollars — exact, not an estimate.
  if (feeAmount && token && (token.symbol === 'USDC' || token.symbol === 'USDT')) {
    return { amount: feeAmount, token: token.symbol, usd: Number(feeAmount) / 10 ** token.decimals };
  }
  return { amount: feeAmount, token: token?.symbol ?? null, usd: null };
}

function dlnFeeSummary(
  est: DlnEstimation,
  chains: BridgeChain[],
): { fees: Record<string, unknown>[]; total_fees_usd: number | null; fees_complete: boolean } {
  const tokenByAddress = new Map<string, ChainToken>();
  for (const c of chains) for (const t of c.tokens) tokenByAddress.set(t.address.toLowerCase(), t);
  const fees: Record<string, unknown>[] = [];
  let total = 0;
  let complete = true;
  for (const item of est.costsDetails ?? []) {
    const f = feeUsd(item, tokenByAddress);
    if (f.usd === null) complete = false;
    else total += f.usd;
    fees.push({ kind: item.type ?? 'fee', amount: f.amount, token: f.token, usd: f.usd });
  }
  return { fees, total_fees_usd: complete ? total : null, fees_complete: complete };
}

function dlnOrderSummary(
  body: Record<string, unknown>,
  srcChain: BridgeChain,
  dstChain: BridgeChain,
): Record<string, unknown> {
  const est = (body.estimation ?? body) as DlnEstimation;
  const srcIn = est.srcChainTokenIn ?? {};
  const dstOut = est.dstChainTokenOut ?? {};
  const { fees, total_fees_usd, fees_complete } = dlnFeeSummary(est, [srcChain, dstChain]);
  const order = (body.order ?? {}) as { approximateFulfillmentDelay?: number };
  return {
    provider: 'debridge-dln',
    source: {
      chain: srcChain.key, chain_id: srcChain.dlnId, name: srcChain.name,
      token: srcIn.address ?? null, symbol: srcIn.symbol ?? null,
      amount_in: srcIn.amount ?? null,
      amount_in_ui: srcIn.amount && srcIn.decimals != null ? uiAmount(srcIn.amount, srcIn.decimals) : null,
      amount_in_usd: srcIn.approximateUsdValue ?? null,
      operating_expense_prepended: typeof srcIn.approximateOperatingExpense === 'string' ? srcIn.approximateOperatingExpense : null,
    },
    destination: {
      chain: dstChain.key, chain_id: dstChain.dlnId, name: dstChain.name,
      token: dstOut.address ?? null, symbol: dstOut.symbol ?? null,
      amount_out: dstOut.amount ?? null,
      amount_out_ui: dstOut.amount && dstOut.decimals != null ? uiAmount(dstOut.amount, dstOut.decimals) : null,
      amount_out_usd: dstOut.approximateUsdValue ?? null,
    },
    fees,
    total_fees_usd,
    fees_complete,
    fix_fee: typeof body.fixFee === 'string' ? body.fixFee : null,
    estimated_time_seconds: typeof order.approximateFulfillmentDelay === 'number' ? order.approximateFulfillmentDelay : null,
    platform_fee: '0 — Coffer attaches no affiliate fee to DLN orders; the fees above are deBridge\u2019s own, itemized by its quote.',
  };
}

export async function dlnBridgeQuote(
  fetchFn: FetchFn,
  srcChain: BridgeChain,
  srcToken: ChainToken,
  amount: string,
  dstChain: BridgeChain,
  dstToken: ChainToken,
): Promise<Record<string, unknown>> {
  const qs = new URLSearchParams({
    srcChainId: String(srcChain.dlnId),
    srcChainTokenIn: srcToken.address,
    srcChainTokenInAmount: amount,
    dstChainId: String(dstChain.dlnId),
    dstChainTokenOut: dstToken.address,
    dstChainTokenOutAmount: 'auto',
    prependOperatingExpenses: 'true',
  });
  const { status, json } = await upstreamJson(fetchFn, `${DLN_API}/dln/order/quote?${qs.toString()}`);
  if (status !== 200 || !json.estimation) {
    throw new TradeRefusal(400, `debridge refused the quote: ${providerError(json) ?? `http ${status}`}`, 'QUOTE_REFUSED');
  }
  return dlnOrderSummary(json, srcChain, dstChain);
}

export async function dlnBridgeBuild(
  fetchFn: FetchFn,
  srcChain: BridgeChain,
  srcToken: ChainToken,
  amount: string,
  authorityAddress: string,
  dstChain: BridgeChain,
  dstToken: ChainToken,
  dstRecipient: string,
): Promise<Record<string, unknown>> {
  const qs = new URLSearchParams({
    srcChainId: String(srcChain.dlnId),
    srcChainTokenIn: srcToken.address,
    srcChainTokenInAmount: amount,
    srcChainOrderAuthorityAddress: authorityAddress,
    senderAddress: authorityAddress,
    dstChainId: String(dstChain.dlnId),
    dstChainTokenOut: dstToken.address,
    dstChainTokenOutAmount: 'auto',
    dstChainTokenOutRecipient: dstRecipient,
    dstChainOrderAuthorityAddress: dstRecipient,
    prependOperatingExpenses: 'true',
  });
  const { status, json } = await upstreamJson(fetchFn, `${DLN_API}/dln/order/create-tx?${qs.toString()}`);
  if (status !== 200 || !json.tx || typeof json.orderId !== 'string') {
    throw new TradeRefusal(400, `debridge refused the build: ${providerError(json) ?? `http ${status}`}`, 'BUILD_REFUSED');
  }
  const tx = json.tx as { data?: string; to?: string; value?: string };
  const summary = dlnOrderSummary(json, srcChain, dstChain);
  if (srcChain.family === 'solana') {
    // DLN returns the Solana transaction hex-encoded; Coffer speaks
    // base64 for Solana builds, the same as the Jupiter door.
    const hex = String(tx.data ?? '').replace(/^0x/, '');
    if (!/^[0-9a-fA-F]+$/.test(hex) || hex.length % 2 !== 0) {
      throw new TradeRefusal(502, 'debridge returned a malformed transaction', 'BUILD_REFUSED');
    }
    const bytes = new Uint8Array(hex.length / 2);
    for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    let bin = '';
    for (const b of bytes) bin += String.fromCharCode(b);
    return {
      quote: summary,
      order_id: json.orderId,
      unsigned_transaction: btoa(bin),
      transaction_format: 'solana base64 (versioned)',
      signing: SIGNING_NOTE + ' Signing and submitting this transaction is what creates the DLN order — the order id above is the order this transaction will create.',
    };
  }
  // An ERC-20 input spends through the router, so the owner owes a
  // separate owner-signed approval first — the same statement the
  // EVM swap build makes. A native input (the zero address) spends
  // no allowance and the note does not claim one.
  const allowance = srcToken.address.toLowerCase() !== ZERO_EVM
    ? ' If the input is an ERC-20, the owner must first approve the router (the transaction\u2019s `to`) to spend it — a separate owner-signed approval transaction.'
    : '';
  return {
    quote: summary,
    order_id: json.orderId,
    unsigned_transaction: { to: tx.to ?? null, data: tx.data ?? null, value: tx.value ?? '0' },
    transaction_format: 'evm transaction object (to / data / value)',
    signing: SIGNING_NOTE + ' Signing and submitting this transaction is what creates the DLN order — the order id above is the order this transaction will create.' + allowance,
  };
}

// ---- deBridge DLN same-chain: EVM swaps (the `evm` wallet type) ----

function dlnChainSwapSummary(body: Record<string, unknown>, chain: BridgeChain): Record<string, unknown> {
  const est = (body.estimation ?? body) as DlnEstimation;
  const tin = est.tokenIn ?? {};
  const tout = est.tokenOut ?? {};
  const { fees, total_fees_usd, fees_complete } = dlnFeeSummary(est, [chain]);
  return {
    provider: 'debridge-dln',
    chain: chain.key, chain_id: chain.dlnId, name: chain.name,
    input: { token: tin.address ?? null, symbol: tin.symbol ?? null, amount: tin.amount ?? null, amount_usd: tin.approximateUsdValue ?? null },
    output: { token: tout.address ?? null, symbol: tout.symbol ?? null, amount: tout.amount ?? null, amount_usd: tout.approximateUsdValue ?? null },
    min_received: tout.minAmount ?? null,
    fees,
    total_fees_usd,
    fees_complete,
    platform_fee: '0 — Coffer attaches no affiliate fee; the fees above are deBridge\u2019s own.',
  };
}

export async function evmSwapQuote(
  fetchFn: FetchFn,
  chain: BridgeChain,
  tokenIn: ChainToken,
  amount: string,
  tokenOut: ChainToken,
): Promise<Record<string, unknown>> {
  const qs = new URLSearchParams({
    chainId: String(chain.dlnId),
    tokenIn: tokenIn.address,
    tokenInAmount: amount,
    tokenOut: tokenOut.address,
  });
  const { status, json } = await upstreamJson(fetchFn, `${DLN_API}/chain/estimation?${qs.toString()}`);
  if (status !== 200 || !((json.estimation ?? json) as DlnEstimation).tokenOut) {
    throw new TradeRefusal(400, `debridge refused the quote: ${providerError(json) ?? `http ${status}`}`, 'QUOTE_REFUSED');
  }
  return dlnChainSwapSummary(json, chain);
}

export async function evmSwapBuild(
  fetchFn: FetchFn,
  chain: BridgeChain,
  tokenIn: ChainToken,
  amount: string,
  tokenOut: ChainToken,
  senderAddress: string,
): Promise<Record<string, unknown>> {
  const qs = new URLSearchParams({
    chainId: String(chain.dlnId),
    tokenIn: tokenIn.address,
    tokenInAmount: amount,
    tokenOut: tokenOut.address,
    senderAddress,
    tokenOutRecipient: senderAddress,
    slippage: 'auto',
  });
  const { status, json } = await upstreamJson(fetchFn, `${DLN_API}/chain/transaction?${qs.toString()}`);
  const tx = json.tx as { to?: string; data?: string; value?: string } | undefined;
  if (status !== 200 || !tx || typeof tx.data !== 'string') {
    throw new TradeRefusal(400, `debridge refused the build: ${providerError(json) ?? `http ${status}`}`, 'BUILD_REFUSED');
  }
  return {
    quote: dlnChainSwapSummary(json, chain),
    unsigned_transaction: { to: tx.to ?? null, data: tx.data, value: tx.value ?? '0' },
    transaction_format: 'evm transaction object (to / data / value)',
    signing: SIGNING_NOTE + ' If the input is an ERC-20, the owner must first approve the router (the transaction\u2019s `to`) to spend it — a separate owner-signed approval transaction.',
  };
}

// ---- deBridge DLN order status ----

const DLN_STATUS_WORDS: Record<string, { state: string; plain: string }> = {
  OrderCreated: { state: 'created', plain: 'The order is created on the source chain and is waiting for a solver to fill it.' },
  Created: { state: 'created', plain: 'The order is created on the source chain and is waiting for a solver to fill it.' },
  Sent: { state: 'sent', plain: 'The order transaction is confirmed on the source chain; the solver fill is in progress.' },
  Fulfilled: { state: 'fulfilled', plain: 'Filled — the solver delivered the funds on the destination chain.' },
  PartiallyFulfilled: { state: 'partially-fulfilled', plain: 'Partially filled — part of the order has been delivered on the destination chain.' },
  ClaimedUnlock: { state: 'claimed', plain: 'The solver\u2019s locked funds were claimed back on the source chain — the order completed its full cycle.' },
  OrderCancelled: { state: 'cancelled', plain: 'The order was cancelled by its authority; the input returns to the authority (deBridge refunds the protocol and flat fees on cancel).' },
  Cancelled: { state: 'cancelled', plain: 'The order was cancelled by its authority; the input returns to the authority (deBridge refunds the protocol and flat fees on cancel).' },
  Refunded: { state: 'refunded', plain: 'The order was refunded to the order authority.' },
};

export async function dlnOrderStatus(fetchFn: FetchFn, orderId: string): Promise<Record<string, unknown>> {
  if (!/^0x[0-9a-fA-F]{64}$/.test(orderId)) {
    throw new TradeRefusal(400, 'order id must be a 0x-prefixed 32-byte hash', 'BAD_ORDER_ID');
  }
  const { status, json } = await upstreamJson(fetchFn, `${DLN_API}/dln/order/${orderId}/status`);
  if (status === 400 && json.errorId === 'UNKNOWN_ORDER') {
    return {
      order_id: orderId,
      provider: 'debridge-dln',
      state: 'unknown',
      provider_status: 'UNKNOWN_ORDER',
      plain: 'No order with this id exists on deBridge yet. An order built here appears only after the wallet owner signs and submits the built transaction — until then there is nothing on the bridge to track.',
    };
  }
  if (status !== 200 || typeof json.status !== 'string') {
    throw new TradeRefusal(400, `debridge refused the status read: ${providerError(json) ?? `http ${status}`}`, 'STATUS_REFUSED');
  }
  const raw = json.status;
  const words = DLN_STATUS_WORDS[raw] ?? { state: 'unknown', plain: `deBridge reports this order as "${raw}".` };
  return {
    order_id: orderId,
    provider: 'debridge-dln',
    state: words.state,
    provider_status: raw,
    plain: words.plain,
  };
}
