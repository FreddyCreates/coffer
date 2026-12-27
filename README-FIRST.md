# Coffer — full source package, 2026-12-27

Everything below is Alfredo Medina's code. Canonical home: repo `auro/coffer`
on the KILN forge (bare store: ~/.kiln-swarm/git/auro/coffer.git) — full
history lives there. This package is a snapshot.

## Contents

- `coffer-ship-c5eb923/` — the production line, branch `ship-coffer` @ c5eb923.
  The complete Worker source: handler, wallet factory (27 types), launch
  engine, MCP server, site pages, tests, deploy scripts (deploy-curl.py is
  the working deploy path), and the built bundle in dist/.
  Includes: the signup fix (16f505a — a dead storage door now names its exact
  error instead of a bare 500) and the whitepaper write door (c5eb923).
  NOTE: c5eb923 is committed and tested (battery 582/582) but NOT yet
  deployed. Production still runs the pre-fix build — signup 500s there.
- `coffer-site-wallets-first-c3643a5/` — branch `lane/site-wallets-first`:
  the homepage/console redesign (wallets lead the page, strength copy pass,
  rebuilt footer). Pages only; dist/ omitted (identical to the ship tree's).
  Not merged, not deployed.
- `deploy-machinery/snipe-deploy.sh` — the deploy sniper: probes the live
  door and fires deploy-curl.py the instant a transport answers, then
  verifies with a real public signup. Runs under systemd
  (coffer-snipe-deploy.service) on the sandbox host.

## Not in this package

- Wallet keys and account secrets — they live in ~/.pocketnova-wallets/
  (0600) and are never packaged.
- The coin-coverage fixes: the audit is complete (coin doors are type-blind;
  14 silently-wrong cells incl. paper wallets accepted as distribution
  buckets and born-unredeemable reserves) but the fix is HELD pending the
  architect's named clearance after a security check flagged the lane's
  worktree. Fix plan is written; no code exists yet.
- The three new wallet types (stream, milestone, sweep): lane in progress,
  no commits yet.

## Deploy state (2026-12-27 12:57 CST)

Production Coffer (Cloudflare Worker `pocketnova-wallets`,
coffer.pocketnova.app) still serves the broken build: POST /v1/signup
throws (Cloudflare 1101) before any account is written. The fix build has
been ready since 2026-12-26; every deploy attempt from the sandbox host
has timed out on that host's egress. The sniper above is armed and cycling.
