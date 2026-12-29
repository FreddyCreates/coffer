# Coffer changelog

Coffer V1 is the current public product. This timeline records documented source milestones, not independent proof of every production route or a new deployment on each date.

[Open the V1 app](https://coffer.pocketnova.app/app) · [API documentation](https://coffer.pocketnova.app/docs) · [Discovery catalog](https://coffer.pocketnova.app/.well-known/coffer.json)

## Unreleased
### V2 — in development
The next release is focused on a more cohesive browser and mobile experience, clearer wallet and vault management, and stronger transaction review and receipt workflows. V2 is not a public production release; new routes and provider support will be listed here after verification and release.

## V1 source milestones

### 2026-12-27 — Wallet and vault estate
The public source snapshot includes 27 registered wallet types: managed wallets, keyless records, simulated ledgers, nested containment and specialized custody. Receive addresses and encrypted vaults are documented with per-type and per-network boundaries.
[Reference: Wallet registry](https://coffer.pocketnova.app/docs#wallets)

### 2026-12-24 — Private transfer and treasury
Expanded the documented private-transfer family with one-use wallets, encrypted envelopes, fee sponsorship and treasury roles. Wallets and envelopes remain subject to their documented restrictions; privacy is not guaranteed anonymity.
[Reference: Private transfers](https://coffer.pocketnova.app/docs#private-transfers)

### 2026-12-23 — Token launch service
Documented token launch construction, reserve terms and verification receipts. Supported mint and venue operations have their own policy, funding and network requirements.
[Reference: Launch service](https://coffer.pocketnova.app/docs#launch)

### 2026-12-22 — Wallet catalogue expansion
Added documented freeze controls, inheritance and paper wallet types. Paper balances are simulated and cannot move real funds.
[Reference: Catalogue expansion](https://coffer.pocketnova.app/docs#catalogue)

### 2026-12-19 — Developer & agent access
The browser console, REST API, MCP discovery, CLI and SDK provide separate ways to discover the same custody estate. Utility workflows include escrow, batching and time-locked policies.
[Reference: Agent tooling](https://coffer.pocketnova.app/docs#agent-tooling)

### 2026-12-13 — Policy-guided money movement
The documented payment flow plans a route, applies wallet policy, and records a receipt where execution is supported. Quotes do not settle funds; network or provider limitations are reported separately.
[Reference: Payments](https://coffer.pocketnova.app/docs#pay)

### 2026-11-13 — Custody foundation
Coffer began as a wallets and encrypted-vaults API. Wallet creation, secret storage and audit records became the foundation for the browser and agent-facing tools.
[Reference: Vaults](https://coffer.pocketnova.app/docs#vaults)

## Capability notes
- Registered wallet types are not a claim that all types can spend, export, or operate on every network.
- A quote or unsigned build is not a settled payment; verify provider and chain receipts for actual movement.
- The dates above describe documented implementation milestones. The public site may be updated separately.
