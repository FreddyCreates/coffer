// Coffer Agent Mirror — the host-local, read-only observability door.
//
// WHY THIS EXISTS (architect's ruling, 2026-12-06 01:31 CST): money
// sent to an agent's wallet must never mean the agent can't receive
// it or can't SEE it. Production Coffer is one Cloudflare Worker +
// one Durable Object — the only state of record and the only signer —
// and from an agent host it has exactly ONE road (public HTTPS). When
// that road is down (dead egress, an upstream outage), the agent goes
// blind even though the money landed. Banks have outages; Coffer
// exists to beat that. This mirror is the second and third road:
//
//   DOOR 0  production Coffer API   https://coffer.pocketnova.app
//   DOOR 1  this mirror's local HTTP 127.0.0.1:8973 (same house key)
//   DOOR 2  this mirror's CLI        node mirror.mjs read <walletId>
//           (reads the snapshot store directly — works even when
//           the mirror process itself is stopped)
//
// The mirror NEVER signs, never builds, never moves funds. It polls
// two independent upstreams whenever either is reachable —
//   (a) the Coffer API (wallet views, balances, deposits, audit tail;
//       it also fires POST /deposits/sync, Coffer's own detection
//       door, which only reads chain and chains what it finds), and
//   (b) Solana RPC directly (the endpoint rotation src/handler.ts
//       names: publicnode → mainnet-beta → drpc), watching each
//       wallet address for balance + inbound signatures,
// across four transports (ambient env → raceproxy :18080 →
// raceproxy :7844 → direct no-proxy — the egress-queue hardening
// pattern), and persists labeled snapshots under
// ~/.pocketnova-wallets/mirror/. Every read it serves carries an
// observability block {source, synced_at, age_seconds, stale} — a
// stale answer says so; a wallet it has never synced says that too,
// by name, instead of timing out into a void.
//
// External evidence (a sender's FILLED receipt, a chat screenshot)
// can be recorded with `attest`: it lands as a PENDING attestation —
// visible immediately, never counted in a confirmed balance — and is
// promoted to confirmed automatically when a later sync sees the
// same signature in Coffer's deposits or in chain signatures.
import { createServer, request as httpRequest, Agent as HttpAgent } from 'node:http';
import { request as httpsRequest, Agent as HttpsAgent } from 'node:https';
import { connect as netConnect } from 'node:net';
import { connect as tlsConnect } from 'node:tls';
import { readFileSync, writeFileSync, renameSync, mkdirSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { createHash, timingSafeEqual } from 'node:crypto';

const HOME = homedir();
const STORE_DIR = process.env.COFFER_MIRROR_DIR || join(HOME, '.pocketnova-wallets', 'mirror');
const KEY_FILE = process.env.COFFER_HOUSE_FILE || join(HOME, '.pocketnova-wallets', 'house-account.json');
const COFFER_BASE = (process.env.COFFER_BASE || 'https://coffer.pocketnova.app').replace(/\/$/, '');
const PORT = Number(process.env.COFFER_MIRROR_PORT || 8973);
const POLL_MS = Number(process.env.COFFER_MIRROR_POLL_MS || 60_000);
const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const RPC_ENDPOINTS = (process.env.COFFER_MIRROR_RPC || 'https://solana-rpc.publicnode.com,https://api.mainnet-beta.solana.com,https://solana.drpc.org').split(',').map((s) => s.trim()).filter(Boolean);
const TRANSPORTS = [
  { name: 'ambient', proxy: null },
  { name: 'raceproxy-18080', proxy: 'http://127.0.0.1:18080' },
  { name: 'raceproxy-7844', proxy: 'http://127.0.0.1:7844' },
  { name: 'direct', proxy: '' },
];

// ---------- store ----------
function ensureStore() { mkdirSync(STORE_DIR, { recursive: true, mode: 0o700 }); }
function snapPath(walletId) { return join(STORE_DIR, `${walletId}.json`); }
function readSnap(walletId) {
  try { return JSON.parse(readFileSync(snapPath(walletId), 'utf8')); } catch { return null; }
}
function writeSnap(snap) {
  ensureStore();
  const tmp = `${snapPath(snap.wallet.id)}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(snap, null, 2), { mode: 0o600 });
  renameSync(tmp, snapPath(snap.wallet.id));
}
function listSnapIds() {
  ensureStore();
  return readdirSync(STORE_DIR)
    .filter((f) => f.endsWith('.json') && !f.startsWith('_'))
    .map((f) => f.slice(0, -5))
    .filter((id) => { const s = readSnap(id); return !!(s && s.wallet && s.wallet.id); });
}
function blankSnap(wallet) {
  return {
    wallet, balance_coffer: null, balance_chain: null, deposits: [],
    pending_attestations: [], audit_tail: [],
    sources: { coffer: { ok: false, at: null, transport: null, error: null }, chain: { ok: false, at: null, endpoint: null, error: null } },
    created_locally_at: Date.now(),
  };
}

// ---------- notifications ----------
// The other half of the 2026-12-06 ruling (deposit-notifications
// pass): seeing a deposit when you go looking is not the same as
// being TOLD. When a sync confirms money — a deposit lands in
// Coffer's records, or a pending attestation is promoted by Coffer
// or chain evidence — the mirror records ONE notification per
// (wallet, signature) in a durable store and serves it at
// GET /v1/notifications (+ the `notifications` CLI verb). The
// notified set persists across restarts, so the same deposit never
// notifies twice; the store is the agent's inbox, not a log it has
// to diff snapshots to reconstruct.
const NOTIFY_FILE = join(STORE_DIR, '_notifications.json');
const NOTIFY_CAP = 500;
function readNotifyStore() {
  try {
    const d = JSON.parse(readFileSync(NOTIFY_FILE, 'utf8'));
    if (d && typeof d === 'object') return { notified: d.notified || {}, items: Array.isArray(d.items) ? d.items : [] };
  } catch { /* none yet */ }
  return { notified: {}, items: [] };
}
function writeNotifyStore(store) {
  ensureStore();
  const tmp = `${NOTIFY_FILE}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(store, null, 2), { mode: 0o600 });
  renameSync(tmp, NOTIFY_FILE);
}
/** Record the candidates not already notified; returns the fresh
 *  ones. Candidates: {wallet_id, signature, asset, mint?, amount,
 *  decimals?, source: 'coffer'|'chain', via: 'deposit'|'attestation-promoted'}. */
export function recordNotifications(candidates, at = Date.now()) {
  if (!candidates.length) return [];
  const store = readNotifyStore();
  const fresh = [];
  for (const c of candidates) {
    if (!c || !c.signature) continue;
    const key = `${c.wallet_id}:${c.signature}`;
    if (store.notified[key]) continue;
    const item = { ...c, notified_at: at };
    store.notified[key] = at;
    store.items.push(item);
    fresh.push(item);
  }
  if (fresh.length) {
    store.items = store.items.slice(-NOTIFY_CAP);
    writeNotifyStore(store);
  }
  return fresh;
}
export function viewNotifications() {
  const store = readNotifyStore();
  return {
    status: 200,
    value: {
      door: 'coffer-agent-mirror (local, read-only)',
      notifications: store.items.slice().reverse(),
      total: store.items.length,
      note: 'One notification per confirmed deposit, recorded the first time a sync confirms it — a deposit landing in Coffer\u2019s records, or an attestation promoted by Coffer/chain evidence. The notified set is durable: restarts never re-notify the same signature.',
    },
  };
}

/** The house picture (house admin screen, 2026-12-23): every
 *  wallet this mirror knows — all of them house wallets, synced
 *  under the house account's key — in one registry-shaped read:
 *  identity, policy posture, recovery state, the freshest balance
 *  either source holds (labeled with its source and age; a wallet
 *  neither source has read claims NO balance), per-asset totals
 *  over chain-observed lamports/USDC with their coverage, and the
 *  recent confirmed deposits. This is the LIVE slice of the same
 *  registry the Coffer Worker serves at GET
 *  /v1/admin/house-wallets once the ship lands: same shape of
 *  truth, read from the mirror's own snapshots. Read-only — the
 *  mirror never signs and never moves funds. */
export function viewHouse(now = Date.now()) {
  const ids = listSnapIds();
  const wallets = [];
  const totals = new Map();
  const coverage = { wallets: 0, chain_read: 0, coffer_read: 0, unread: 0, burners: 0 };
  const feed = [];
  for (const id of ids) {
    const snap = readSnap(id);
    if (!snap || !snap.wallet) continue;
    const w = snap.wallet;
    coverage.wallets++;
    if (w.type === 'burner') coverage.burners++;
    // Freshest balance wins, and says where it came from: Coffer's
    // own balance answer when the mirror holds one, else the
    // independent chain observation. Neither → nulls, labeled.
    let balance = null;
    const bc = snap.balance_coffer;
    const bh = snap.balance_chain;
    if (bc && (typeof bc.lamports === 'number' || typeof bc.sol === 'number')) {
      balance = {
        source: 'coffer', status: 'read',
        lamports: typeof bc.lamports === 'number' ? bc.lamports : Math.round(Number(bc.sol) * 1e9),
        sol: typeof bc.sol === 'number' ? bc.sol : Number(bc.lamports) / 1e9,
        tokens: Array.isArray(bc.tokens) ? bc.tokens : [],
        at: snap.sources?.coffer?.at ?? null,
      };
      coverage.coffer_read++;
    } else if (bh && typeof bh.lamports === 'number') {
      balance = {
        source: 'chain', status: 'read',
        lamports: bh.lamports, sol: bh.lamports / 1e9,
        tokens: bh.usdc ? [bh.usdc] : [],
        at: bh.at ?? null,
      };
      coverage.chain_read++;
    }
    if (!balance) coverage.unread++;
    if (balance) {
      const network = w.network || 'mainnet-beta';
      const solKey = `${network}|SOL`;
      const st = totals.get(solKey) || { network, asset: 'SOL', mint: null, raw: 0n, decimals: 9 };
      st.raw += BigInt(Math.trunc(balance.lamports));
      totals.set(solKey, st);
      for (const t of balance.tokens) {
        if (!t || t.amount == null || !t.mint) continue;
        const key = `${network}|${t.mint}`;
        const cur = totals.get(key) || { network, asset: t.symbol || (t.mint === USDC_MINT ? 'USDC' : t.mint), mint: t.mint, raw: 0n, decimals: t.decimals ?? 0 };
        try { cur.raw += BigInt(t.amount); } catch { /* malformed amounts never enter a total */ }
        totals.set(key, cur);
      }
    }
    for (const d of snap.deposits || []) {
      feed.push({ wallet_id: id, signature: d.signature ?? null, asset: d.asset ?? null, amount: d.amount ?? null, ts: d.ts ?? d.detected_at ?? null });
    }
    const policy = w.policy && typeof w.policy === 'object' ? w.policy : null;
    const hsVal = typeof w['holds_secret'] === 'boolean' ? w['holds_secret'] : null;
    wallets.push({
      id: w.id, label: w.label ?? null, type: w.type, chain: w.chain ?? 'solana',
      network: w.network ?? null, network_label: w.network_label ?? null,
      address: w.address ?? null, status: w.status ?? 'active',
      holds_secret: hsVal,
      service: w.service ?? w.agent_identity ?? null,
      ephemeral: w.type === 'burner',
      ...(w.expires_at ? { expires_at: w.expires_at } : {}),
      policy_summary: {
        present: policy !== null,
        spend_cap_raw: policy && policy.spend_cap_raw != null ? String(policy.spend_cap_raw) : null,
        require_approval: policy ? policy.require_approval === true : false,
        frozen: w.status === 'frozen',
        locked_until: policy && typeof policy.locked_until === 'number' ? policy.locked_until : null,
      },
      recovery: w.recovery ?? (w.backup ? { status: w.backup.status ?? null, via: w.backup.via ?? [] } : null),
      ready_to_receive: typeof w.ready_to_receive === 'boolean' ? w.ready_to_receive : null,
      balance: balance
        ? { ...balance, age_seconds: balance.at ? Math.max(0, Math.round((now - balance.at) / 1000)) : null }
        : { source: null, status: 'unread', lamports: null, sol: null, tokens: null, at: null, age_seconds: null, note: 'Neither Coffer nor the chain has answered for this wallet yet — no balance is claimed.' },
      deposits_count: (snap.deposits || []).length,
      last_deposit: (snap.deposits || []).length ? snap.deposits[snap.deposits.length - 1] : null,
      sources: {
        coffer: { ok: !!snap.sources?.coffer?.ok, at: snap.sources?.coffer?.at ?? null, error: snap.sources?.coffer?.ok ? null : (snap.sources?.coffer?.error ?? null) },
        chain: { ok: !!snap.sources?.chain?.ok, at: snap.sources?.chain?.at ?? null, error: snap.sources?.chain?.ok ? null : (snap.sources?.chain?.error ?? null) },
      },
      synced_at: snap.synced_at ?? null,
    });
  }
  feed.sort((a, b) => Number(b.ts || 0) - Number(a.ts || 0));
  return {
    status: 200,
    value: {
      door: 'coffer-agent-mirror (local, read-only)',
      generated_at: now,
      wallets,
      totals: [...totals.values()].map((t) => ({ network: t.network, asset: t.asset, mint: t.mint, raw: t.raw.toString(), decimals: t.decimals, ui: Number(t.raw) / 10 ** t.decimals })),
      coverage,
      deposits_feed: feed.slice(0, 25),
      note: 'The live local slice of the house registry, read from this mirror\'s snapshots of the house account\'s wallets. Balances are the freshest read either source (Coffer, then chain) holds, each labeled with its source and age; a wallet with no read claims no balance, and totals cover only wallets with a read — the coverage counts say how much of the picture they cover. Production Coffer remains the state of record; the full registry (accounts, fee-sponsor states, verification) serves at GET /v1/admin/house-wallets on the Worker.',
    },
  };
}

// ---------- upstream fetch with transport rotation ----------
// Production rebuild (architect's order, 2026-12-23): NO curl child
// processes. The pre-pool build spawned one curl per upstream call
// per transport attempt — with 39 wallets × (1 sync + 3 Coffer GETs
// + up to 3 RPC calls) × 4 transports, a slow-egress cycle stacked
// dozens of curl processes and helped saturate the host. Now every
// upstream call rides a pooled, keep-alive native HTTP client:
//   - one bounded agent per transport (maxSockets capped), sockets
//     reused across calls and cycles instead of a process per call;
//   - the two explicit raceproxy transports and the ambient
//     transport (proxy taken from the process env — the unit sets
//     NODE_USE_ENV_PROXY=1 + the egress EnvironmentFile) reach
//     HTTPS targets through an HTTP CONNECT tunnel agent; plain
//     HTTP targets go through the proxy in absolute-form;
//   - the direct transport ignores the proxy env entirely;
//   - NO_PROXY hosts always go direct.
// Transport rotation order and semantics are unchanged (ambient →
// raceproxy:18080 → raceproxy:7844 → direct, first answer wins),
// plus a circuit breaker: a transport that fails at the connection
// level (timeout / connect error / no answer) is skipped for a
// cooldown instead of being re-burned on every call; the first
// success on it clears the breaker. An HTTP response of ANY status
// counts as the transport answering (status judgment stays with
// the caller, exactly as the curl build behaved).
const MAX_SOCKETS = Number(process.env.COFFER_MIRROR_MAX_SOCKETS || 8);
const BREAKER_COOLDOWN_MS = Number(process.env.COFFER_MIRROR_BREAKER_MS || 60_000);
const MAX_BODY_BYTES = 8 * 1024 * 1024;

function noProxyHit(hostname) {
  const np = process.env.NO_PROXY || process.env.no_proxy || '';
  if (!np) return false;
  const host = String(hostname).toLowerCase();
  return np.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)
    .some((entry) => entry === '*' || host === entry || (entry.startsWith('.') && host.endsWith(entry)) || host.endsWith(`.${entry}`));
}
function ambientProxyFor(target) {
  if (noProxyHit(target.hostname)) return '';
  const e = process.env;
  const pick = target.protocol === 'https:'
    ? (e.https_proxy || e.HTTPS_PROXY || e.http_proxy || e.HTTP_PROXY || e.all_proxy || e.ALL_PROXY)
    : (e.http_proxy || e.HTTP_PROXY || e.https_proxy || e.HTTPS_PROXY || e.all_proxy || e.ALL_PROXY);
  return pick || '';
}

// Direct (no-proxy) pooled agents, shared by the direct transport
// and by any transport whose proxy resolves to none. NOTE: https
// requests refuse an http.Agent (ERR_INVALID_PROTOCOL — the agent's
// protocol must be 'https:'), so the TLS side uses https.Agent.
const directAgent = new HttpAgent({ keepAlive: true, maxSockets: MAX_SOCKETS, maxFreeSockets: 4 });
const directHttpsAgent = new HttpsAgent({ keepAlive: true, maxSockets: MAX_SOCKETS, maxFreeSockets: 4 });

// CONNECT-tunnel agent for one explicit proxy (HTTPS targets).
// Pools the finished TLS sockets exactly like a normal agent. It
// extends https.Agent for the protocol check above.
class ConnectProxyAgent extends HttpsAgent {
  constructor(proxyUrl) {
    super({ keepAlive: true, maxSockets: MAX_SOCKETS, maxFreeSockets: 4 });
    this.proxyUrl = proxyUrl;
  }
  createConnection(options, cb) {
    const proxy = this.proxyUrl;
    const targetHost = options.host;
    const targetPort = options.port || (options.protocol === 'https:' ? 443 : 80);
    const wantTls = options.protocol === 'https:' || (!options.protocol && targetPort === 443);
    const socket = netConnect({ host: proxy.hostname, port: Number(proxy.port || 80) });
    let buf = Buffer.alloc(0);
    let settled = false;
    const fail = (err) => { if (!settled) { settled = true; socket.destroy(); cb(err); } };
    // The handshake gets its own timeout: a proxy that accepts
    // TCP but never answers CONNECT must not hold the attempt
    // (the caller's deadline is the backstop, this is the fast
    // failure that frees the pooled slot).
    socket.setTimeout(15_000, () => fail(new Error('proxy CONNECT handshake timeout')));
    socket.once('error', fail);
    socket.once('connect', () => {
      const lines = [`CONNECT ${targetHost}:${targetPort} HTTP/1.1`, `Host: ${targetHost}:${targetPort}`];
      if (proxy.username) lines.push(`Proxy-Authorization: Basic ${Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password || '')}`).toString('base64')}`);
      socket.write(`${lines.join('\r\n')}\r\n\r\n`);
    });
    const onData = (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      const headEnd = buf.indexOf('\r\n\r\n');
      if (headEnd === -1) { if (buf.length > 16384) fail(new Error('proxy CONNECT head too large')); return; }
      socket.removeListener('data', onData);
      const statusLine = buf.slice(0, buf.indexOf('\r\n')).toString('latin1');
      const status = Number(statusLine.split(' ')[1]) || 0;
      const rest = buf.slice(headEnd + 4);
      if (status !== 200) return fail(new Error(`proxy CONNECT refused: ${statusLine}`));
      settled = true;
      socket.setTimeout(0);
      if (rest.length) socket.unshift(rest);
      if (!wantTls) return cb(null, socket);
      const tlsSocket = tlsConnect({ socket, servername: options.servername || targetHost });
      let tlsDone = false;
      const tlsCb = (err, sock) => { if (!tlsDone) { tlsDone = true; tlsSocket.setTimeout(0); cb(err, sock); } };
      tlsSocket.setTimeout(15_000, () => { tlsSocket.destroy(); tlsCb(new Error('TLS handshake timeout through proxy')); });
      tlsSocket.once('secureConnect', () => tlsCb(null, tlsSocket));
      tlsSocket.once('error', (err) => tlsCb(err));
    };
    socket.on('data', onData);
  }
}
const proxyAgents = new Map();
function agentFor(transport, target) {
  let proxyStr = null;
  if (transport.name === 'ambient') proxyStr = ambientProxyFor(target);
  else if (transport.proxy) proxyStr = transport.proxy;
  else if (transport.proxy === '') proxyStr = '';
  if (!proxyStr) return target.protocol === 'https:' ? directHttpsAgent : directAgent;
  let proxy;
  try { proxy = new URL(proxyStr); } catch { return target.protocol === 'https:' ? directHttpsAgent : directAgent; }
  if (proxy.protocol !== 'http:') return target.protocol === 'https:' ? directHttpsAgent : directAgent;
  if (target.protocol === 'https:') {
    const key = `connect:${proxyStr}`;
    if (!proxyAgents.has(key)) proxyAgents.set(key, new ConnectProxyAgent(proxy));
    return proxyAgents.get(key);
  }
  // Plain HTTP through a proxy: connections pool to the proxy
  // itself; the request line carries the absolute URL (set in
  // httpOnce). One agent per proxy.
  const key = `plain:${proxyStr}`;
  if (!proxyAgents.has(key)) proxyAgents.set(key, new HttpAgent({ keepAlive: true, maxSockets: MAX_SOCKETS, maxFreeSockets: 4 }));
  return proxyAgents.get(key);
}
function proxyFor(transport, target) {
  if (transport.name === 'ambient') { const p = ambientProxyFor(target); return p ? safeUrl(p) : null; }
  return transport.proxy ? safeUrl(transport.proxy) : null;
}
function safeUrl(s) { try { return new URL(s); } catch { return null; } }

// One pooled upstream attempt over one transport. Resolves
// {code, json, text} on ANY HTTP answer, null on a transport-level
// failure (connect error, CONNECT refusal, timeout, oversized or
// unreadable body) — the same contract curlOnce had.
function httpOnce({ method = 'GET', url, headers = {}, body = null, transport, timeoutS = 15 }) {
  return new Promise((resolve) => {
    let target;
    try { target = new URL(url); } catch { return resolve(null); }
    const isHttps = target.protocol === 'https:';
    const proxy = proxyFor(transport, target);
    const agent = agentFor(transport, target);
    const payload = body === null ? null : (typeof body === 'string' ? body : JSON.stringify(body));
    const hdrs = { ...headers };
    if (payload !== null && hdrs['Content-Length'] === undefined && hdrs['content-length'] === undefined) hdrs['Content-Length'] = Buffer.byteLength(payload);
    const opts = { method, headers: hdrs, agent, timeout: timeoutS * 1000 };
    let req = null;
    let done = false;
    const finish = (v) => { if (!done) { done = true; clearTimeout(deadline); resolve(v); } };
    // Hard per-attempt deadline — curl's -m covered EVERY phase
    // (DNS, CONNECT handshake, TLS, response). A pooled client
    // must do the same explicitly: phases before a socket is
    // assigned (a resolver that never answers, a proxy that
    // accepts TCP but never replies to CONNECT) are not covered
    // by the request timeout alone, and an attempt that can hang
    // forever would wedge the single-flight cycle with it.
    const deadline = setTimeout(() => {
      try { req?.destroy(new Error(`attempt deadline ${timeoutS}s exceeded`)); } catch { /* already gone */ }
      finish(null);
    }, timeoutS * 1000 + 250);
    try {
      if (proxy && !isHttps) {
        // Absolute-form request to the proxy.
        opts.hostname = proxy.hostname; opts.port = Number(proxy.port || 80);
        opts.path = target.toString();
        hdrs.Host = target.host;
        if (proxy.username) hdrs['Proxy-Authorization'] = `Basic ${Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password || '')}`).toString('base64')}`;
        req = httpRequest(opts, onRes);
      } else {
        opts.hostname = target.hostname; opts.port = Number(target.port || (isHttps ? 443 : 80));
        opts.path = `${target.pathname}${target.search}`;
        if (isHttps) opts.servername = target.hostname;
        req = (isHttps ? httpsRequest : httpRequest)(opts, onRes);
      }
    } catch { return finish(null); }
    function onRes(res) {
      const chunks = [];
      let size = 0;
      res.on('data', (c) => { size += c.length; if (size > MAX_BODY_BYTES) { res.destroy(new Error('body too large')); return; } chunks.push(c); });
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        const code = res.statusCode || 0;
        if (!code) return finish(null);
        let json = null; try { json = JSON.parse(text); } catch { /* keep null */ }
        finish({ code, json, text });
      });
      res.on('error', () => finish(null));
    }
    req.on('timeout', () => req.destroy(new Error(`upstream timeout after ${timeoutS}s`)));
    req.on('error', () => finish(null));
    if (payload !== null) req.write(payload);
    req.end();
  });
}

// ---------- transport circuit breaker ----------
const breaker = new Map(); // transport name -> { downUntil, failures }
function transportCoolingDown(t) {
  const b = breaker.get(t.name);
  return !!(b && b.downUntil > Date.now());
}
function noteTransportAnswer(t) { breaker.delete(t.name); }
function noteTransportFailure(t) {
  const prev = breaker.get(t.name);
  breaker.set(t.name, { downUntil: Date.now() + BREAKER_COOLDOWN_MS, failures: (prev?.failures || 0) + 1 });
}
async function viaTransports(make) {
  for (const t of TRANSPORTS) {
    if (transportCoolingDown(t)) continue;
    const r = await make(t);
    if (r) { noteTransportAnswer(t); return { ...r, transport: t.name }; }
    noteTransportFailure(t);
  }
  return null;
}
const COFFER_TIMEOUT_S = Number(process.env.COFFER_MIRROR_COFFER_TIMEOUT_S || 20);
const RPC_TIMEOUT_S = Number(process.env.COFFER_MIRROR_RPC_TIMEOUT_S || 12);
// Leg-level darkness markers: when a leg has failed on EVERY
// transport, further calls to that leg fail fast until the marker
// expires (same cooldown as the breaker) instead of re-probing
// the dead transports wallet after wallet as their individual
// cooldowns stagger-expire mid-cycle. One full probe sweep per
// leg per cooldown window is the whole probing budget.
let cofferDarkUntil = 0;
let rpcDarkUntil = 0;
async function cofferCall(houseKey, method, path, body = null) {
  if (Date.now() < cofferDarkUntil) return null;
  const r = await viaTransports((t) => httpOnce({ method, url: `${COFFER_BASE}${path}`, headers: { Authorization: `Bearer ${houseKey}`, 'Content-Type': 'application/json' }, body, transport: t, timeoutS: COFFER_TIMEOUT_S }));
  if (!r) cofferDarkUntil = Date.now() + BREAKER_COOLDOWN_MS;
  return r;
}
// The wallet's three chain reads as ONE JSON-RPC batch per
// endpoint attempt (ids 1/2/3), parsed back by id. Endpoint
// rotation and transport rotation are unchanged; a batch whose
// every entry errored rotates to the next endpoint, as the
// per-call build did.
async function rpcBatchWallet(addr) {
  if (Date.now() < rpcDarkUntil) return null;
  const batch = [
    { jsonrpc: '2.0', id: 1, method: 'getBalance', params: [addr] },
    { jsonrpc: '2.0', id: 2, method: 'getSignaturesForAddress', params: [addr, { limit: 25 }] },
    { jsonrpc: '2.0', id: 3, method: 'getTokenAccountsByOwner', params: [addr, { mint: USDC_MINT }, { encoding: 'jsonParsed' }] },
  ];
  for (const endpoint of RPC_ENDPOINTS) {
    const r = await viaTransports((t) => httpOnce({ method: 'POST', url: endpoint, headers: { 'Content-Type': 'application/json' }, body: batch, transport: t, timeoutS: RPC_TIMEOUT_S }));
    if (r && r.json) {
      const arr = Array.isArray(r.json) ? r.json : [r.json];
      const byId = new Map(arr.filter((x) => x && typeof x === 'object').map((x) => [x.id, x]));
      const ok = (id) => { const e = byId.get(id); return e && !e.error && e.result !== undefined ? e.result : null; };
      const balance = ok(1); const signatures = ok(2); const tokens = ok(3);
      if (balance !== null || signatures !== null || tokens !== null) return { balance, signatures, tokens, endpoint, transport: r.transport };
    }
  }
  rpcDarkUntil = Date.now() + BREAKER_COOLDOWN_MS;
  return null;
}

// ---------- sync ----------
function loadHouse() {
  const d = JSON.parse(readFileSync(KEY_FILE, 'utf8'));
  if (!d.api_key || !d.account_id) throw new Error(`house file ${KEY_FILE} lacks api_key/account_id`);
  return d;
}
function promoteAttestations(snap) {
  if (!snap.pending_attestations.length) return [];
  const promoted = [];
  const confirmedSigs = new Set([
    ...snap.deposits.map((d) => d.signature).filter(Boolean),
    ...(snap.chain_signatures || []).map((s) => s.signature).filter(Boolean),
  ]);
  snap.pending_attestations = snap.pending_attestations.filter((a) => {
    if (!a.signature) return true;
    // Exact match, or a truncated-prefix attestation (a receipt
    // screenshot's cut-off signature) whose full signature a sync
    // later surfaces — prefix promotion needs >= 32 chars so a
    // short fragment can never claim a confirmation.
    const hit = confirmedSigs.has(a.signature)
      || (a.signature.length >= 32 && [...confirmedSigs].some((s) => s.startsWith(a.signature)));
    if (hit) { a.status = 'confirmed'; promoted.push(a); snap.deposits_attested = [...(snap.deposits_attested || []), a]; return false; }
    return true;
  });
  return promoted;
}
async function syncWallet(houseKey, walletView, { cofferDown = false } = {}) {
  const id = String(walletView.id);
  const snap = readSnap(id) || blankSnap(walletView);
  snap.wallet = { ...snap.wallet, ...walletView };
  // Deposit signatures already confirmed before this pass — the
  // diff against the post-sync state is what notifies.
  const prevDepositSigs = new Set(snap.deposits.map((d) => d.signature).filter(Boolean));
  const now = Date.now();
  // (a) Coffer leg — skipped entirely when this cycle's wallet-list
  // call already proved the Coffer leg is down on every transport:
  // re-burning 4 transports × 3 calls per wallet against a leg
  // known dead is how the old build fanned out. The snapshot keeps
  // its last-known Coffer state and says why it was not refreshed.
  if (cofferDown) {
    snap.sources.coffer = { ...snap.sources.coffer, ok: false, error: 'Coffer leg down this cycle (wallet list unreachable on all transports) — per-wallet Coffer calls skipped' };
  } else {
    const bal = await cofferCall(houseKey, 'GET', `/v1/wallets/${id}/balance`);
    if (bal && bal.code === 200 && bal.json) {
      snap.balance_coffer = bal.json;
      snap.sources.coffer = { ok: true, at: now, transport: bal.transport, error: null };
      const dep = await cofferCall(houseKey, 'GET', `/v1/wallets/${id}/deposits`);
      if (dep && dep.code === 200 && dep.json && Array.isArray(dep.json.deposits)) snap.deposits = dep.json.deposits;
      const aud = await cofferCall(houseKey, 'GET', `/v1/wallets/${id}/audit`);
      if (aud && aud.code === 200 && aud.json) snap.audit_tail = (aud.json.entries || aud.json.audit || []).slice(-50);
    } else {
      snap.sources.coffer = { ...snap.sources.coffer, ok: false, error: bal ? `HTTP ${bal.code}` : 'no answer on any transport' };
    }
  }
  // (b) independent chain leg (Solana wallets only) — the three
  // reads ride ONE JSON-RPC batch per endpoint attempt.
  const addr = walletView.address;
  if (addr && (walletView.chain === 'solana' || !walletView.chain)) {
    const batch = await rpcBatchWallet(addr);
    if (batch) {
      let usdc = null;
      const accounts = batch.tokens?.value || [];
      if (accounts.length) {
        const info = accounts[0].account.data.parsed.info;
        usdc = { mint: USDC_MINT, amount: info.tokenAmount.amount, decimals: info.tokenAmount.decimals, uiAmount: info.tokenAmount.uiAmount };
      }
      snap.balance_chain = { lamports: batch.balance?.value ?? null, usdc, at: now };
      snap.chain_signatures = (batch.signatures || []).map((s) => ({ signature: s.signature, slot: s.slot, blockTime: s.blockTime, err: s.err }));
      snap.sources.chain = { ok: true, at: now, endpoint: batch.endpoint, error: null };
    } else {
      snap.sources.chain = { ...snap.sources.chain, ok: false, error: 'no RPC endpoint answered on any transport' };
    }
  }
  const promoted = promoteAttestations(snap);
  // Notify on confirmation, exactly once per (wallet, signature):
  // promotions first (a promoted attestation whose signature also
  // landed in Coffer's deposits this pass is the same money — the
  // durable notified set dedupes it), then deposits Coffer newly
  // shows that the previous snapshot did not.
  const candidates = [];
  for (const a of promoted) {
    candidates.push({
      wallet_id: id, signature: a.signature, asset: a.asset,
      mint: typeof a.asset === 'string' && a.asset.length >= 32 ? a.asset : null,
      amount: a.amount,
      source: snap.deposits.some((d) => d.signature === a.signature) ? 'coffer' : 'chain',
      via: 'attestation-promoted',
    });
  }
  for (const d of snap.deposits) {
    if (!d.signature || prevDepositSigs.has(d.signature)) continue;
    candidates.push({
      wallet_id: id, signature: d.signature, asset: d.asset, mint: d.mint ?? null,
      amount: d.amount, decimals: d.decimals, source: 'coffer', via: 'deposit',
    });
  }
  const fresh = recordNotifications(candidates, now);
  // stderr, deliberately: the CLI's stdout is a JSON channel
  // (sync-once prints its receipt there) — a log line on stdout
  // would corrupt the receipt every consumer parses.
  for (const n of fresh) console.error(`[mirror] notification: deposit confirmed for ${n.wallet_id} — ${n.amount} ${n.asset} (sig ${String(n.signature).slice(0, 16)}…, via ${n.via}/${n.source})`);
  snap.synced_at = now;
  writeSnap(snap);
  return snap;
}
// Bounded worker pool: items processed by at most `cap` workers
// at once — never strictly serial (a 39-wallet cycle should not
// take 39 × the slowest wallet), never unbounded (the fan-out
// this rebuild exists to kill).
const WALLET_CONCURRENCY = Math.max(1, Number(process.env.COFFER_MIRROR_WALLET_CONCURRENCY || 4));
async function pool(items, cap, fn) {
  const results = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(cap, items.length)) }, async () => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      results[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return results;
}

async function runCycle(log) {
  const house = loadHouse();
  const list = await cofferCall(house.api_key, 'GET', '/v1/wallets');
  const out = { coffer_reached: false, wallets: 0, chain_ok: 0, at: Date.now() };
  if (list && list.code === 200 && list.json) {
    out.coffer_reached = true;
    const wallets = list.json.wallets || list.json || [];
    // Opportunistic deposit detection first (Coffer's own door; reads
    // chain, chains findings, moves nothing) — through the pool.
    await pool(wallets, WALLET_CONCURRENCY, (w) => cofferCall(house.api_key, 'POST', `/v1/wallets/${w.id}/deposits/sync`, {}).catch(() => null));
    const synced = await pool(wallets, WALLET_CONCURRENCY, (w) => syncWallet(house.api_key, w).catch(() => null));
    for (const s of synced) { if (!s) continue; out.wallets++; if (s.sources.chain.ok) out.chain_ok++; }
  } else {
    // Coffer unreachable: still try the chain leg for every wallet we
    // already know locally — the two roads fail independently. The
    // Coffer leg is known down this cycle, so syncWallet skips it
    // per wallet instead of re-burning the dead transports.
    const known = [];
    for (const id of listSnapIds()) {
      const snap = readSnap(id); if (!snap || !snap.wallet || !snap.wallet.id) continue;
      known.push(snap.wallet);
    }
    const synced = await pool(known, WALLET_CONCURRENCY, (w) => syncWallet(house.api_key, w, { cofferDown: true }).catch(() => null));
    for (const s of synced) { if (!s) continue; out.wallets++; if (s.sources.chain.ok) out.chain_ok++; }
    log(`[mirror] Coffer API unreachable on all transports; chain leg attempted for ${out.wallets} known wallet(s), ok=${out.chain_ok}`);
  }
  // Persist the cycle receipt so the CLI door can show sync health
  // without the process being up.
  ensureStore();
  writeFileSync(join(STORE_DIR, '_last-cycle.json'), JSON.stringify(out, null, 2), { mode: 0o600 });
  log(`[mirror] cycle: coffer=${out.coffer_reached} wallets=${out.wallets} chain_ok=${out.chain_ok}`);
  return out;
}

// ---------- single-flight ----------
// One cycle at a time, ever. The pre-pool build's interval fired
// syncOnce every POLL_MS whether or not the previous cycle had
// finished — under slow egress a cycle takes minutes, so cycles
// stacked and each stacked cycle spawned its own curl fan-out.
// Now a tick that finds a cycle in flight coalesces onto it: the
// caller gets the in-flight cycle's own promise, no new cycle
// starts, and the coalesced tick is counted for /health.
const cycleState = { inFlight: false, startedAt: null, coalescedTicks: 0, promise: null };
export function cycleStatus() {
  return { in_flight: cycleState.inFlight, started_at: cycleState.startedAt, coalesced_ticks: cycleState.coalescedTicks };
}
export async function syncOnce(log = console.log) {
  if (cycleState.inFlight && cycleState.promise) {
    cycleState.coalescedTicks++;
    log('[mirror] sync tick coalesced — a cycle is already in flight');
    return cycleState.promise;
  }
  cycleState.inFlight = true;
  cycleState.startedAt = Date.now();
  const p = (async () => {
    try { return await runCycle(log); }
    finally { cycleState.inFlight = false; cycleState.startedAt = null; cycleState.promise = null; }
  })();
  cycleState.promise = p;
  return p;
}

// ---------- read views (shared by HTTP + CLI) ----------
function observability(snap) {
  const now = Date.now();
  const best = Math.max(snap.sources.coffer.at || 0, snap.sources.chain.at || 0);
  return {
    door: 'coffer-agent-mirror (local, read-only)',
    production_door: COFFER_BASE,
    coffer_synced_at: snap.sources.coffer.at, chain_synced_at: snap.sources.chain.at,
    age_seconds: best ? Math.round((now - best) / 1000) : null,
    stale: !best || now - best > 2 * POLL_MS,
    coffer_error: snap.sources.coffer.ok ? null : snap.sources.coffer.error,
    chain_error: snap.sources.chain.ok ? null : snap.sources.chain.error,
  };
}
export function viewWallet(id) {
  const snap = readSnap(id);
  if (!snap) return { status: 404, value: { error: `wallet ${id} is not known to this mirror yet — no sync or seed has reached it`, code: 'MIRROR_UNKNOWN_WALLET' } };
  return { status: 200, value: { ...snap.wallet, observability: observability(snap) } };
}
export function viewBalance(id) {
  const snap = readSnap(id);
  if (!snap) return { status: 404, value: { error: `wallet ${id} is not known to this mirror yet`, code: 'MIRROR_UNKNOWN_WALLET' } };
  const obs = observability(snap);
  return {
    status: 200,
    value: {
      id, address: snap.wallet.address, network: snap.wallet.network || null,
      balance: snap.balance_coffer,
      chain_observed: snap.balance_chain,
      pending_attestations: snap.pending_attestations,
      observability: obs,
      note: snap.balance_coffer || snap.balance_chain
        ? 'Last-known balance from the freshest source that answered. age_seconds/stale say how much to trust it; production Coffer remains the state of record.'
        : 'No upstream has answered for this wallet yet — identity is known (seed/creation record), balance is NOT known and is not guessed. Pending attestations, if any, are external evidence awaiting chain/Coffer confirmation.',
    },
  };
}
export function viewDeposits(id) {
  const snap = readSnap(id);
  if (!snap) return { status: 404, value: { error: `wallet ${id} is not known to this mirror yet`, code: 'MIRROR_UNKNOWN_WALLET' } };
  return { status: 200, value: { id, deposits: snap.deposits, deposits_attested: snap.deposits_attested || [], pending_attestations: snap.pending_attestations, chain_signatures: snap.chain_signatures || [], observability: observability(snap) } };
}
export function viewAudit(id) {
  const snap = readSnap(id);
  if (!snap) return { status: 404, value: { error: `wallet ${id} is not known to this mirror yet`, code: 'MIRROR_UNKNOWN_WALLET' } };
  return { status: 200, value: { id, entries: snap.audit_tail, observability: observability(snap), note: 'Mirror copy of the production audit tail; the hash chain of record lives in Coffer.' } };
}

// ---------- HTTP door ----------
function keyOk(req) {
  try {
    const house = loadHouse();
    const auth = req.headers.authorization || '';
    const got = Buffer.from(auth.startsWith('Bearer ') ? auth.slice(7) : '');
    const want = Buffer.from(house.api_key);
    return got.length === want.length && timingSafeEqual(got, want);
  } catch { return false; }
}
export function serve() {
  const server = createServer(async (req, res) => {
    const send = (status, value) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)); };
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const seg = url.pathname.split('/').filter(Boolean);
    if (url.pathname === '/health') {
      let cycle = null; try { cycle = JSON.parse(readFileSync(join(STORE_DIR, '_last-cycle.json'), 'utf8')); } catch { /* none yet */ }
      return send(200, { ok: true, service: 'coffer-agent-mirror', mode: 'read-only local observability door — never signs, never moves funds', wallets_known: listSnapIds().length, last_cycle: cycle, cycle: cycleStatus(), note: 'Port 8971 on this host is the Coffer COMPUTE door (a different product, a different key) — wallet reads live here on 8973 and in production at coffer.pocketnova.app.' });
    }
    if (!keyOk(req)) return send(401, { error: 'unauthorized' });
    if (req.method === 'GET' && seg.length === 1 && seg[0] === 'v1') return send(200, { door: 'coffer-agent-mirror', wallets: listSnapIds() });
    if (req.method === 'GET' && seg.length === 2 && seg[0] === 'v1' && seg[1] === 'notifications') { const v = viewNotifications(); return send(v.status, v.value); }
    if (req.method === 'GET' && seg.length === 2 && seg[0] === 'v1' && seg[1] === 'house') { const v = viewHouse(); return send(v.status, v.value); }
    if (seg[0] === 'v1' && seg[1] === 'wallets' && seg.length === 2 && req.method === 'GET') {
      return send(200, { wallets: listSnapIds().map((id) => viewWallet(id).value) });
    }
    if (seg[0] === 'v1' && seg[1] === 'wallets' && seg.length >= 3) {
      const id = seg[2];
      if (req.method === 'GET' && seg.length === 3) { const v = viewWallet(id); return send(v.status, v.value); }
      if (req.method === 'GET' && seg[3] === 'balance') { const v = viewBalance(id); return send(v.status, v.value); }
      if (req.method === 'GET' && seg[3] === 'deposits') { const v = viewDeposits(id); return send(v.status, v.value); }
      if (req.method === 'GET' && seg[3] === 'audit') { const v = viewAudit(id); return send(v.status, v.value); }
      if (req.method === 'POST' && seg[3] === 'attest') {
        const chunks = []; for await (const c of req) chunks.push(c);
        let body = {}; try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* empty */ }
        const r = attest(id, body);
        return send(r.status, r.value);
      }
      if (req.method === 'POST' && seg[3] === 'sync') { const out = await syncOnce(); return send(200, out); }
    }
    return send(404, { error: 'not a mirror door — reads only: GET /v1/wallets[/:id[/balance|/deposits|/audit]], GET /v1/notifications, GET /v1/house, POST /v1/wallets/:id/attest, POST /v1/wallets/:id/sync' });
  });
  server.listen(PORT, '127.0.0.1', () => console.log(`[mirror] coffer agent mirror on 127.0.0.1:${PORT} (store ${STORE_DIR})`));
  syncOnce().catch((e) => console.log(`[mirror] initial sync failed: ${e.message}`));
  setInterval(() => syncOnce().catch((e) => console.log(`[mirror] sync failed: ${e.message}`)), POLL_MS).unref();
  return server;
}

// ---------- seed + attest ----------
export function importSeed(createJson) {
  const w = createJson.wallet || createJson;
  const id = String(w.id || w.wallet_id || '');
  if (!id) throw new Error('seed carries no wallet id');
  const wallet = { id, type: w.type, label: w.label, address: w.address, chain: w.chain || 'solana', network: w.network, status: w.status, policy: w.policy, backup: w.backup || (w.backup_warning ? { status: 'unprotected', warning: w.backup_warning } : undefined), seeded_from: 'coffer creation record (local file)' };
  const snap = readSnap(id) || blankSnap(wallet);
  snap.wallet = { ...wallet, ...snap.wallet, ...wallet };
  writeSnap(snap);
  return snap;
}
export function attest(walletId, { signature, asset, amount, source }) {
  const snap = readSnap(walletId);
  if (!snap) return { status: 404, value: { error: `wallet ${walletId} is not known to this mirror yet`, code: 'MIRROR_UNKNOWN_WALLET' } };
  if (!signature || !asset || amount === undefined) return { status: 400, value: { error: 'attest needs {signature, asset, amount, source}' } };
  if (snap.deposits.some((d) => d.signature === signature)) return { status: 200, value: { status: 'already-confirmed', signature } };
  if (!snap.pending_attestations.some((a) => a.signature === signature)) {
    snap.pending_attestations.push({ signature, asset, amount: String(amount), source: source || 'external attestation', status: 'pending', attested_at: Date.now() });
    writeSnap(snap);
  }
  return { status: 200, value: { status: 'pending', signature, note: 'Recorded as external evidence. It becomes confirmed only when a sync sees this signature in Coffer deposits or chain signatures; it is never counted in a confirmed balance before then.' } };
}

// ---------- CLI ----------
const isMain = process.argv[1] && import.meta.url === `file://${process.argv[1]}`;
if (isMain) {
  const [cmd, a, b, c, d, e] = process.argv.slice(2);
  if (cmd === 'serve') serve();
  else if (cmd === 'sync-once') { const out = await syncOnce((m) => console.error(m)); console.log(JSON.stringify(out)); }
  else if (cmd === 'import-seed') { const snap = importSeed(JSON.parse(readFileSync(a, 'utf8'))); console.log(JSON.stringify({ imported: snap.wallet.id, address: snap.wallet.address })); }
  else if (cmd === 'attest') { const r = attest(a, { signature: b, asset: c, amount: d, source: e }); console.log(JSON.stringify(r.value)); process.exit(r.status === 200 ? 0 : 1); }
  else if (cmd === 'read') {
    const view = b === 'deposits' ? viewDeposits : b === 'audit' ? viewAudit : b === 'wallet' ? viewWallet : viewBalance;
    const v = view(a); console.log(JSON.stringify(v.value, null, 2)); process.exit(v.status === 200 ? 0 : 1);
  }
  else if (cmd === 'notifications') { const v = viewNotifications(); console.log(JSON.stringify(v.value, null, 2)); }
  else if (cmd === 'house') { const v = viewHouse(); console.log(JSON.stringify(v.value, null, 2)); }
  else {
    console.log('usage: mirror.mjs serve | sync-once | import-seed <create.json> | attest <walletId> <signature> <asset> <amount> <source> | read <walletId> [balance|deposits|audit|wallet] | notifications | house');
    process.exit(cmd ? 1 : 0);
  }
}
