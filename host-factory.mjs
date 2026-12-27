#!/usr/bin/env node
// host-factory — the Host Factory for Coffer Compute / BVM.
//
// Creates real additional HOSTS on our own tech and offloads fleet
// services onto them. A host is a Blockchain VM **service machine**
// (compute door v1.6.0, image "service") running the host-agent
// program (forge repo auro/bvm-host-agent): a standing supervised
// process that itself supervises tenant services, keeps their
// state durable, and serves its own talk door. HONEST NAMING:
// BVM service machines are trusted code under the KILN compute
// plane worker's supervision — NOT hypervisor VMs. The sandboxed
// kind of machine on this stack is the invoke class (WASM-
// isolated, network off); hosts are the standing kind.
//
// The factory composes existing machinery, builds none of it
// twice: the compute door (:8971) deploys hosts and chains their
// lifecycle per-instance; this factory adds the host-create
// operation, its own hash-chained receipt log (cross-stamping the
// door chain heads), and registration of host + tenants in the
// sovereign registry (forge auro/sovereign-runtimes, regenerated
// by tools/gen_registry.py from tools/hosts.json — never
// hand-edited). Compute carries no price; none is invented here.
//
// Usage:
//   node host-factory.mjs serve [--port 8972]      the factory door
//   node host-factory.mjs create <name> [--tenants a,b] [--profile small|standard|large]
//   node host-factory.mjs list
//   node host-factory.mjs status <name>
//   node host-factory.mjs accounting <name>
//   node host-factory.mjs talk <name> <words...>
//   node host-factory.mjs work <name> <tenant> <job-json>
//   node host-factory.mjs start|stop|restart <name>
//   node host-factory.mjs chain [--verify]
// HTTP door (same door key as the compute door):
//   GET  /health · GET /v1/hosts · POST /v1/hosts {name, tenants?, profile?}
//   GET  /v1/hosts/<id> · POST /v1/hosts/<id>/talk {say}
//   GET  /v1/hosts/<id>/accounting · POST /v1/hosts/<id>/work {tenant, job}
//   POST /v1/hosts/<id>/start|stop|restart · GET /v1/hosts/<id>/chain
//
// v2 (2026-11-30): HOST PROFILES — a create names a profile, the
// profile maps to a compute-door size (the door's MESIE virtual-
// core table), and the size + profile are passed to the host-agent
// (HOST_SIZE / HOST_PROFILE) so the host reports its own spec in
// numbers. Plus the accounting + work proxies: the factory surfaces
// the host's /proc accounting and its work door, so an agent
// dispatches real work (QA suites) to a host through the factory.
import { createServer } from 'node:http';
import { readFileSync, writeFileSync, appendFileSync, existsSync, mkdirSync } from 'node:fs';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
// Fleet home resolved explicitly: under systemd $HOME is /root or
// unset and key paths silently break (the sovereign lane's defect
// #2, hit again by this factory's first service start).
const FLEET_HOME = process.env.FLEET_HOME || (process.env.HOME && process.env.HOME !== '/root' ? process.env.HOME : '/home/hatch');
const DOOR = process.env.COFFER_COMPUTE_DOOR_URL || 'http://127.0.0.1:8971';
const DOOR_KEY = readFileSync(process.env.COFFER_COMPUTE_DOOR_KEY_FILE || join(FLEET_HOME, '.coffer-compute/door.key'), 'utf8').trim();
const HOST_REPO = 'auro/bvm-host-agent';
const HOSTS_DIR = join(HERE, 'hosts');
mkdirSync(HOSTS_DIR, { recursive: true });
const CHAIN_FILE = join(HOSTS_DIR, 'host-factory-chain.jsonl');
// The fleet's own sovereign-runtimes clone (sovrun's sync copy,
// git-clean on the forge main): the factory commits hosts.json +
// the regenerated registry here and pushes; sovrun's next sync
// fast-forwards to it. registry.json is never hand-edited.
const SOVEREIGN_CLONE = process.env.SOVEREIGN_CLONE || join(HERE, '..', 'sovereign-runtimes', 'home', 'src', 'sovereign-runtimes');
const FACTORY_VERSION = '2.0.0';

// Host profiles -> compute-door sizes (door.mjs v1.7.0 SIZES: the
// MESIE virtual-core tiers — virtual cores mapped onto this iron,
// never physical box claims). tenant_slots mirrors the agent's own
// derivation (one slot per 256 MB of the size's RAM).
const DOOR_SIZES = {
  nano: { vcores: 1, ram_mb: 512, disk_gb: 10, invoke_mb: 256, timeout_ms: 60000 },
  micro: { vcores: 1, ram_mb: 1024, disk_gb: 20, invoke_mb: 512, timeout_ms: 120000 },
  standard: { vcores: 2, ram_mb: 2048, disk_gb: 40, invoke_mb: 1024, timeout_ms: 240000 },
  large: { vcores: 4, ram_mb: 4096, disk_gb: 80, invoke_mb: 2048, timeout_ms: 300000 },
};
const PROFILES = {
  small: { size: 'micro' },
  standard: { size: 'standard' },
  large: { size: 'large' },
};
function specOf(profile) {
  const p = PROFILES[profile] || PROFILES.small;
  const s = DOOR_SIZES[p.size];
  return { profile: PROFILES[profile] ? profile : 'small', size: p.size, ...s, tenant_slots: Math.max(1, Math.floor(s.ram_mb / 256)) };
}

const sha256hex = (s) => createHash('sha256').update(s).digest('hex');

// ---- factory hash chain (house pattern: seq, prev, hash) --------
function chainRead() {
  if (!existsSync(CHAIN_FILE)) return [];
  return readFileSync(CHAIN_FILE, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
}
function chainAppend(kind, detail) {
  const chain = chainRead();
  const prev = chain.length ? chain[chain.length - 1].hash : 'GENESIS';
  const entry = { seq: chain.length + 1, at: Date.now(), kind, detail, prev };
  entry.hash = sha256hex(JSON.stringify({ seq: entry.seq, at: entry.at, kind, detail, prev }));
  appendFileSync(CHAIN_FILE, JSON.stringify(entry) + '\n');
  return entry;
}
function chainVerify() {
  const chain = chainRead();
  let prev = 'GENESIS';
  for (const e of chain) {
    if (e.prev !== prev) return { ok: false, at_seq: e.seq, why: 'prev link broken' };
    const h = sha256hex(JSON.stringify({ seq: e.seq, at: e.at, kind: e.kind, detail: e.detail, prev: e.prev }));
    if (h !== e.hash) return { ok: false, at_seq: e.seq, why: 'hash mismatch' };
    prev = e.hash;
  }
  return { ok: true, entries: chain.length, head: prev };
}

// ---- the compute door ---------------------------------------------
async function door(method, path, body) {
  const r = await fetch(`${DOOR}${path}`, {
    method,
    headers: { authorization: `Bearer ${DOOR_KEY}`, 'content-type': 'application/json' },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(240000), // deploys re-clone + restart apps; under host saturation 60s was proven too short (2026-11-29 restart leg)
  });
  const json = await r.json().catch(() => ({}));
  return { status: r.status, json };
}
const hostIdOf = (name) => `host-${name}`;
async function doorInstance(id) {
  const { status, json } = await door('GET', `/v1/instances/${id}`);
  return status === 200 ? json.instance : null;
}
async function serveCall(id, method, path, body) {
  return door(method, `/v1/instances/${id}/service/${path}`, body);
}
async function waitReady(id, timeoutMs = 180000) {
  const t0 = Date.now();
  let last = null;
  while (Date.now() - t0 < timeoutMs) {
    const { status, json } = await serveCall(id, 'GET', '');
    last = { status, json };
    if (status === 200 && json.ok) return json;
    await new Promise((r) => setTimeout(r, 3000));
  }
  throw new Error(`host ${id} not ready in ${timeoutMs}ms — last serve answer: ${JSON.stringify(last).slice(0, 200)}`);
}

// ---- sovereign registry registration ------------------------------
// The registry is GENERATED: the factory writes tools/hosts.json in
// its sovereign-runtimes clone, runs the generator, and pushes.
// registry.json is never hand-edited.
function git(args, cwd) {
  const token = readFileSync(join(FLEET_HOME, '.kiln-swarm/api.token'), 'utf8').trim();
  return execFileSync('git', ['-c', `http.extraHeader=Authorization: Bearer ${token}`, ...args], { cwd, encoding: 'utf8', timeout: 120000 });
}
function ensureClone() {
  if (!existsSync(join(SOVEREIGN_CLONE, 'tools/gen_registry.py'))) {
    mkdirSync(dirname(SOVEREIGN_CLONE), { recursive: true });
    git(['clone', 'http://127.0.0.1:18787/git/auro/sovereign-runtimes', SOVEREIGN_CLONE], process.env.HOME);
  } else {
    try { git(['pull', '--ff-only'], SOVEREIGN_CLONE); } catch { /* offline-from-forge is loud at push time */ }
  }
}
function registerInRegistry(hostRec) {
  ensureClone();
  const hostsPath = join(SOVEREIGN_CLONE, 'tools/hosts.json');
  const hosts = existsSync(hostsPath) ? JSON.parse(readFileSync(hostsPath, 'utf8')) : [];
  const i = hosts.findIndex((h) => h.name === hostRec.name);
  if (i >= 0) hosts[i] = hostRec; else hosts.push(hostRec);
  writeFileSync(hostsPath, JSON.stringify(hosts, null, 2) + '\n');
  execFileSync('python3', [join(SOVEREIGN_CLONE, 'tools/gen_registry.py'), '--out', join(SOVEREIGN_CLONE, 'registry.json')], { encoding: 'utf8', timeout: 120000 });
  git(['add', 'tools/hosts.json', 'registry.json'], SOVEREIGN_CLONE);
  const dirty = git(['status', '--porcelain'], SOVEREIGN_CLONE).trim();
  if (!dirty) return { pushed: false, note: 'registry already carried this host — nothing to commit' };
  git(['commit', '-m', `registry: host factory — ${hostRec.name} (${hostRec.machine}) + tenants ${hostRec.tenants.map((t) => t.name).join(', ')}`], SOVEREIGN_CLONE);
  git(['push', 'origin', 'main'], SOVEREIGN_CLONE);
  const head = git(['rev-parse', '--short', 'HEAD'], SOVEREIGN_CLONE).trim();
  return { pushed: true, commit: head };
}

// ---- operations -----------------------------------------------------
async function createHost(name, tenantsWanted, profileWanted) {
  if (!/^[a-z0-9][a-z0-9-]{0,30}$/.test(name)) throw new Error('host name: lowercase letters, digits, dashes (max 31)');
  const id = hostIdOf(name);
  const existing = await doorInstance(id);
  if (existing && existing.status !== 'destroyed') throw new Error(`host ${id} already exists at the door (status ${existing.status})`);
  const tenants = (tenantsWanted && tenantsWanted.length ? tenantsWanted : ['kiln-proc-watcher']);
  const spec = specOf(profileWanted || 'small');
  const { status, json } = await door('POST', '/v1/instances', {
    id, name: `BVM host ${name}`, size: spec.size, image: 'service', region: 'iron-01',
    account: 'fleet-hosts',
    service: { repo: HOST_REPO, command: 'node', args: ['host_agent.mjs'], env: { HOST_NAME: name, HOST_TENANTS: tenants.join(','), HOST_PROFILE: spec.profile, HOST_SIZE: spec.size } },
  });
  if (status !== 201) throw new Error(`door refused host create: ${status} ${JSON.stringify(json).slice(0, 300)}`);
  const doorHead = json.chain_head;
  // Chain the creation BEFORE the readiness wait: a host that
  // registers at the door exists even if its first deploy needs
  // repair (proven 2026-11-29: waitReady-first ordering lost the
  // factory receipt for a host whose repo seed was still empty).
  chainAppend('host_created', {
    host: id, name, repo: HOST_REPO, door_chain_head: doorHead,
    serve_port: json.instance?.service?.port ?? null, tenants, spec,
    note: 'receipt written at door registration; readiness + registry receipts follow as host_ready / host_registered',
  });
  const ready = await waitReady(id);
  const rec = {
    name: `bvm-host-${name}`, machine: id, host_name: name,
    repo: HOST_REPO, door_port: json.instance?.service?.port ?? null,
    tenants: tenants.map((t) => ({ name: t })),
    profile: spec.profile, size: spec.size, spec,
    created_at: new Date().toISOString(),
  };
  let registry = null;
  try { registry = registerInRegistry(rec); } catch (e) { registry = { pushed: false, error: String(e.message || e).slice(0, 240) }; }
  const entry = chainAppend('host_ready', {
    host: id, name, registry, spec,
    host_boot_count: ready.boot_count, tenants_alive: ready.tenants_alive,
  });
  return { host: id, name, door_chain_head: doorHead, factory_chain: entry, ready, registry, spec };
}
async function listHosts() {
  const chain = chainRead();
  const created = chain.filter((e) => e.kind === 'host_created').map((e) => e.detail.host);
  const out = [];
  for (const id of [...new Set(created)]) {
    const inst = await doorInstance(id);
    out.push({ host: id, status: inst?.status ?? 'unknown', service: inst?.service ?? null });
  }
  return out;
}
async function talk(name, say) {
  const id = hostIdOf(name);
  const { status, json } = await serveCall(id, 'POST', 'talk', { say });
  if (status !== 200) throw new Error(`talk failed: ${status} ${JSON.stringify(json).slice(0, 200)}`);
  chainAppend('host_talked', { host: id, heard: say.slice(0, 120), boot_count: json.boot_count });
  return json;
}
async function registerHost(name) {
  const id = hostIdOf(name);
  const inst = await doorInstance(id);
  if (!inst) throw new Error(`no host ${id} at the door`);
  const chain = chainRead();
  if (!chain.some((e) => e.kind === 'host_created' && e.detail.host === id)) {
    chainAppend('host_created', {
      host: id, name, repo: HOST_REPO, door_chain_head: null,
      serve_port: inst.service?.port ?? null, tenants: ['kiln-proc-watcher'],
      note: 'receipt recovered by the register op: the original create registered the machine at the door but its first deploy needed repair (forge seed empty at first deploy; content pushed, stop/start redeployed) — the door chain carries the full lifecycle',
    });
  }
  // v2: registration reads the host's own live tenant set + spec
  // from its door instead of assuming the v1 watcher-only manifest.
  let agent = null;
  try { agent = (await serveCall(id, 'GET', '')).json; } catch { /* fall back below */ }
  const tenantNames = agent?.tenants ? Object.keys(agent.tenants) : ['kiln-proc-watcher'];
  const rec = {
    name: `bvm-host-${name}`, machine: id, host_name: name,
    repo: HOST_REPO, door_port: inst.service?.port ?? null,
    tenants: tenantNames.map((t) => ({ name: t })),
    ...(agent?.spec ? { profile: agent.spec.profile, size: agent.spec.size, spec: agent.spec } : {}),
    created_at: new Date(inst.created_at).toISOString(),
  };
  const registry = registerInRegistry(rec);
  const entry = chainAppend('host_registered', { host: id, name, registry });
  return { host: id, registry, factory_chain: entry };
}
async function lifecycle(name, action) {
  const id = hostIdOf(name);
  const { status, json } = await door('POST', `/v1/instances/${id}/${action}`);
  if (status !== 200) throw new Error(`${action} failed: ${status} ${JSON.stringify(json).slice(0, 200)}`);
  let ready = null;
  if (action === 'start' || action === 'restart') ready = await waitReady(id);
  chainAppend(`host_${action === 'start' ? 'started' : action === 'stop' ? 'stopped' : 'restarted'}`, {
    host: id, door_chain_head: json.chain_head, ...(ready ? { host_boot_count: ready.boot_count, tenants_alive: ready.tenants_alive } : {}),
  });
  return { host: id, action, door: json.instance ?? json, ready };
}

// ---- HTTP door -------------------------------------------------------
function serve(port) {
  const server = createServer(async (req, res) => {
    const send = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
    const url = new URL(req.url, 'http://factory');
    const parts = url.pathname.split('/').filter(Boolean);
    if (req.method === 'GET' && url.pathname === '/health') {
      const d = await door('GET', '/health').catch(() => null);
      return send(200, { ok: true, service: 'coffer-compute-host-factory', version: FACTORY_VERSION, compute_door: d?.json ?? null, chain: chainVerify() });
    }
    const auth = req.headers.authorization || '';
    const given = auth.startsWith('Bearer ') ? auth.slice(7) : '';
    if (!given || given.length !== DOOR_KEY.length || !timingSafeEqual(Buffer.from(given), Buffer.from(DOOR_KEY))) return send(401, { error: 'unauthorized' });
    let body = {};
    if (req.method !== 'GET') {
      const raw = await new Promise((resolve) => { let s = ''; req.on('data', (c) => { s += c; }); req.on('end', () => resolve(s)); });
      try { body = raw ? JSON.parse(raw) : {}; } catch { return send(400, { error: 'body must be JSON' }); }
    }
    try {
      if (parts[0] === 'v1' && parts[1] === 'hosts') {
        if (req.method === 'GET' && parts.length === 2) return send(200, { hosts: await listHosts(), chain: chainVerify() });
        if (req.method === 'POST' && parts.length === 2) {
          const out = await createHost(String(body.name || ''), Array.isArray(body.tenants) ? body.tenants.map(String) : null, body.profile ? String(body.profile) : null);
          return send(201, out);
        }
        const id = parts[2];
        const name = id?.startsWith('host-') ? id.slice(5) : id;
        if (req.method === 'GET' && parts.length === 3) {
          const inst = await doorInstance(id);
          if (!inst) return send(404, { error: 'no such host at the door' });
          const { json } = await serveCall(id, 'GET', '').catch(() => ({ json: null }));
          return send(200, { host: inst, agent: json });
        }
        if (req.method === 'GET' && parts.length === 4 && parts[3] === 'chain') {
          const { status, json } = await door('GET', `/v1/instances/${id}/chain`);
          return send(status, { host: id, door_chain: json.chain ?? null, factory_chain: chainRead().filter((e) => e.detail.host === id) });
        }
        if (req.method === 'POST' && parts.length === 4 && parts[3] === 'talk') return send(200, await talk(name, String(body.say ?? '')));
        if (req.method === 'GET' && parts.length === 4 && parts[3] === 'accounting') {
          const r = await serveCall(id, 'GET', 'accounting');
          const usage = await door('GET', '/v1/usage?account=fleet-hosts').catch(() => null);
          return send(r.status, { host: id, agent: r.json, door_usage_fleet_hosts: usage?.json ?? null });
        }
        if (req.method === 'POST' && parts.length === 4 && parts[3] === 'work') {
          const r = await serveCall(id, 'POST', 'work', { tenant: body.tenant, job: body.job ?? {} });
          if (r.status === 202 && r.json?.id) chainAppend('host_work_filed', { host: id, tenant: body.tenant, work_id: r.json.id, job: body.job ?? {} });
          return send(r.status, r.json);
        }
        if (req.method === 'GET' && parts.length === 5 && parts[3] === 'work') {
          const r = await serveCall(id, 'GET', `work/${parts[4]}`);
          return send(r.status, r.json);
        }
        if (req.method === 'POST' && parts.length === 4 && ['start', 'stop', 'restart'].includes(parts[3])) return send(200, await lifecycle(name, parts[3]));
      }
      return send(404, { error: 'not found' });
    } catch (e) {
      return send(502, { error: String(e.message || e).slice(0, 300) });
    }
  });
  server.listen(port, '127.0.0.1', () => console.log(`host-factory door on :${port} (v${FACTORY_VERSION}) — creates BVM hosts via the compute door ${DOOR}`));
}

// ---- CLI --------------------------------------------------------------
const [cmd, ...rest] = process.argv.slice(2);
try {
  if (cmd === 'serve') {
    const p = rest.includes('--port') ? Number(rest[rest.indexOf('--port') + 1]) : 8972;
    serve(p);
  } else if (cmd === 'create') {
    const name = rest[0];
    const t = rest.find((a) => a.startsWith('--tenants='))?.slice(10).split(',').filter(Boolean);
    const p = rest.find((a) => a.startsWith('--profile='))?.slice(10);
    console.log(JSON.stringify(await createHost(name, t, p || null), null, 2));
  } else if (cmd === 'accounting') {
    const id = hostIdOf(rest[0]);
    const r = await serveCall(id, 'GET', 'accounting');
    const usage = await door('GET', '/v1/usage?account=fleet-hosts').catch(() => null);
    console.log(JSON.stringify({ host: id, agent: r.json, door_usage_fleet_hosts: usage?.json ?? null }, null, 2));
  } else if (cmd === 'work') {
    const [name, tenant, jobJson] = rest;
    const job = jobJson ? JSON.parse(jobJson) : {};
    const r = await serveCall(hostIdOf(name), 'POST', 'work', { tenant, job });
    if (r.status === 202 && r.json?.id) chainAppend('host_work_filed', { host: hostIdOf(name), tenant, work_id: r.json.id, job });
    console.log(JSON.stringify(r.json, null, 2));
  } else if (cmd === 'work-status') {
    const r = await serveCall(hostIdOf(rest[0]), 'GET', `work/${rest[1]}`);
    console.log(JSON.stringify(r.json, null, 2));
  } else if (cmd === 'list') {
    console.log(JSON.stringify({ hosts: await listHosts(), chain: chainVerify() }, null, 2));
  } else if (cmd === 'status') {
    const inst = await doorInstance(hostIdOf(rest[0]));
    const { json } = await serveCall(hostIdOf(rest[0]), 'GET', '').catch(() => ({ json: null }));
    console.log(JSON.stringify({ door_instance: inst, agent: json }, null, 2));
  } else if (cmd === 'register') {
    console.log(JSON.stringify(await registerHost(rest[0]), null, 2));
  } else if (cmd === 'talk') {
    console.log(JSON.stringify(await talk(rest[0], rest.slice(1).join(' ')), null, 2));
  } else if (['start', 'stop', 'restart'].includes(cmd)) {
    console.log(JSON.stringify(await lifecycle(rest[0], cmd), null, 2));
  } else if (cmd === 'chain') {
    console.log(JSON.stringify({ verify: chainVerify(), entries: chainRead() }, null, 2));
  } else {
    console.log('usage: host-factory.mjs serve|create <name> [--tenants=a,b] [--profile=small|standard|large]|list|status <name>|accounting <name>|talk <name> <words>|work <name> <tenant> <job-json>|work-status <name> <id>|start|stop|restart <name>|chain');
    process.exit(cmd ? 1 : 0);
  }
} catch (e) {
  console.error('host-factory error:', String(e.message || e));
  process.exit(1);
}
