// Solscan — the independent witness (2026-12-09).
//
// Born of the $1 that never arrived: for three days the only
// reads in the system were Coffer's own — a deposit expectation
// sourced from a screenshot of a receipt UI, carried as pending
// because nothing Coffer did not control ever contradicted it.
// The architect's own Solscan check settled the question in one
// look. This module is that look, built in:
//
//   1. Deep links — every public wallet's record carries its
//      Solscan pages (address + token accounts), so the owner
//      goes from Coffer to the chain's public record in one tap.
//      Links need no key and no permission.
//   2. Verifiable receipts — a record that names a transaction
//      names it by its FULL signature and links the Solscan tx
//      page. A signature is base58 over 64 bytes; anything
//      shorter (the 44-char prefix a receipt UI shows) is not a
//      signature and can never be checked by anyone.
//   3. The second witness — Solscan's indexed data, read through
//      its Pro API v2, cross-checks Coffer's own RPC reads in
//      the verification audit and in deposit detection. A
//      disagreement is flagged, never silently carried on
//      Coffer's version.
//
// Credential honesty: the data API needs a Solscan API key
// (a free Level 1 key covers the core endpoints used here). The
// key rides the Worker secret COFFER_SOLSCAN_API_KEY, sourced
// from ~/.pocketnova-wallets/solscan.key at deploy time. No key
// → the witness reports 'not_configured' by name; the old
// keyless public API is gone and the website's internal API is
// not a supported route, so none is used. The v2 API documents
// no cluster parameter — it indexes mainnet — so the witness
// answers for mainnet-beta wallets only and says 'unavailable'
// for the rest rather than judging a devnet wallet against the
// mainnet index.
import { base58Decode } from './crypto.js';

export const SOLSCAN_WEB_BASE = 'https://solscan.io';
export const SOLSCAN_API_BASE = 'https://pro-api.solscan.io/v2.0';

/** The cluster query a Solscan web link carries. Mainnet is the
 *  bare domain; devnet/testnet ride ?cluster=. */
function clusterQuery(network: string): string {
  if (network === 'devnet') return '?cluster=devnet';
  if (network === 'testnet') return '?cluster=testnet';
  return '';
}

export function solscanAccountUrl(address: string, network: string): string {
  return `${SOLSCAN_WEB_BASE}/account/${address}${clusterQuery(network)}`;
}

export function solscanTxUrl(signature: string, network: string): string {
  return `${SOLSCAN_WEB_BASE}/tx/${signature}${clusterQuery(network)}`;
}

/** A FULL Solana transaction signature: base58 decoding to
 *  exactly 64 bytes. A wallet ADDRESS decodes to 32 — and the
 *  truncated prefix a receipt UI displays (44 chars) decodes to
 *  neither. This is the test the Dec 6 record would have failed:
 *  its "signature" was a prefix, and a prefix verifies nothing. */
export function isFullSignature(value: unknown): value is string {
  if (typeof value !== 'string' || value.length < 80) return false;
  try {
    return base58Decode(value).length === 64;
  } catch {
    return false;
  }
}

export type SolscanTxState = 'success' | 'failed' | 'not_found' | 'unavailable' | 'not_configured';

export interface SolscanTxWitness {
  state: SolscanTxState;
  /** The indexer's slot for the transaction, when it answered. */
  slot?: number;
  /** Why the witness could not answer, when it could not. */
  reason?: string;
}

export type SolscanAccountState = 'has_transactions' | 'no_transactions' | 'unavailable' | 'not_configured';

export interface SolscanAccountWitness {
  state: SolscanAccountState;
  /** Transactions on the indexer's first page (a lower bound). */
  transactions_seen?: number;
  reason?: string;
}

type FetchFn = typeof fetch;

async function solscanGet(
  fetchFn: FetchFn, apiKey: string, path: string,
): Promise<{ status: number; json: Record<string, unknown> | null }> {
  const res = await fetchFn(`${SOLSCAN_API_BASE}${path}`, {
    method: 'GET',
    headers: { token: apiKey, accept: 'application/json' },
    signal: AbortSignal.timeout(6_000),
  });
  let json: Record<string, unknown> | null = null;
  try {
    const parsed = await res.json() as unknown;
    if (parsed && typeof parsed === 'object') json = parsed as Record<string, unknown>;
  } catch { /* an unparseable body is an unavailable witness, below */ }
  return { status: res.status, json };
}

function witnessGate(apiKey: string, network: string): 'not_configured' | 'unavailable' | null {
  if (!apiKey) return 'not_configured';
  if (network !== 'mainnet-beta') return 'unavailable';
  return null;
}

const GATE_REASONS: Record<string, string> = {
  not_configured: 'no Solscan API key is configured on this door (COFFER_SOLSCAN_API_KEY) — the witness cannot be consulted; register a free key at solscan.io/apis and stage it as ~/.pocketnova-wallets/solscan.key',
  unavailable: 'the Solscan API indexes mainnet-beta; it documents no cluster parameter, so it cannot witness this network',
};

/** What Solscan's index says about one transaction: it landed
 *  and succeeded, it landed and failed, or it is not there.
 *  Never guesses: transport trouble and a refused key are
 *  'unavailable', a missing key is 'not_configured'. */
export async function solscanTxWitness(
  fetchFn: FetchFn, apiKey: string, signature: string, network: string,
): Promise<SolscanTxWitness> {
  const gate = witnessGate(apiKey, network);
  if (gate) return { state: gate, reason: GATE_REASONS[gate] };
  if (!isFullSignature(signature)) {
    return { state: 'unavailable', reason: 'not a full transaction signature — a truncated prefix cannot be witnessed' };
  }
  let out: { status: number; json: Record<string, unknown> | null };
  try {
    out = await solscanGet(fetchFn, apiKey, `/transaction/detail?tx=${encodeURIComponent(signature)}`);
  } catch (e) {
    return { state: 'unavailable', reason: `Solscan did not answer (${e instanceof Error ? e.name : 'fetch error'})` };
  }
  if (out.status === 404) return { state: 'not_found' };
  if (out.status !== 200 || !out.json) {
    return { state: 'unavailable', reason: `Solscan answered HTTP ${out.status}${out.status === 401 || out.status === 403 ? ' — the configured API key was refused' : ''}` };
  }
  if (out.json.success === false) return { state: 'not_found' };
  const data = (out.json.data ?? out.json) as Record<string, unknown>;
  const raw = data.status;
  const slot = typeof data.block_id === 'number' ? data.block_id : undefined;
  if (raw === 'Success' || raw === 'success' || raw === 1 || raw === '1') return { state: 'success', ...(slot !== undefined ? { slot } : {}) };
  if (raw === 'Fail' || raw === 'Failed' || raw === 'fail' || raw === 'failed' || raw === 0 || raw === '0') return { state: 'failed', ...(slot !== undefined ? { slot } : {}) };
  return { state: 'unavailable', reason: `Solscan answered with an unrecognized status (${String(raw).slice(0, 40)})` };
}

/** What Solscan's index says about one account: whether any
 *  transaction has ever touched it. The cross-check for the
 *  creation proof's chain classification — Coffer's RPC read
 *  says new_empty / has_history; the witness agrees or the
 *  wallet is flagged. */
export async function solscanAccountWitness(
  fetchFn: FetchFn, apiKey: string, address: string, network: string,
): Promise<SolscanAccountWitness> {
  const gate = witnessGate(apiKey, network);
  if (gate) return { state: gate, reason: GATE_REASONS[gate] };
  let out: { status: number; json: Record<string, unknown> | null };
  try {
    out = await solscanGet(fetchFn, apiKey, `/account/transactions?address=${encodeURIComponent(address)}&page=1&page_size=10`);
  } catch (e) {
    return { state: 'unavailable', reason: `Solscan did not answer (${e instanceof Error ? e.name : 'fetch error'})` };
  }
  if (out.status !== 200 || !out.json) {
    return { state: 'unavailable', reason: `Solscan answered HTTP ${out.status}${out.status === 401 || out.status === 403 ? ' — the configured API key was refused' : ''}` };
  }
  const data = out.json.data;
  if (!Array.isArray(data)) {
    return { state: 'unavailable', reason: 'Solscan answered without a transaction list' };
  }
  return data.length > 0
    ? { state: 'has_transactions', transactions_seen: data.length }
    : { state: 'no_transactions', transactions_seen: 0 };
}
