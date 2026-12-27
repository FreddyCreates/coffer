/**
 * Coffer logistics flows (2026-11-26, the architect's order).
 *
 * A flow is the working logistics of one job a business actually
 * runs — paying a supplier, running payroll, taking a payment,
 * closing the month — written as an ordered, named sequence of
 * steps. Every step is drawn ONLY from doors that exist in this
 * Worker (wallets, records vaults, trade quotes/builds, the agent
 * task inbox, the audit export) plus two step kinds the engine
 * itself keeps: payment requests and settlement intents, the
 * merchant records a run creates and the counterparty answers.
 * Payment and settlement steps are intent-level: they create the
 * record and the obligation; money moves only when the owner
 * signs and pays through their own wallet. liveCharging is false;
 * step prices are the locked card tiers and a run's total is
 * their sum — priced, metered, never charged in v1.
 *
 * Actors are named per flow: who initiates, who approves, who
 * receives, who can see the records. Approval steps pause the run
 * until a person in the named role approves through the approve
 * door. Receipt steps file the run's receipt bundle into the
 * business's Vault (the owner's holder identity, linked to the
 * account or named at run start) as a sealed section; the run
 * pauses until the filing's reference is posted back.
 *
 * This module is data + validation only. The engine lives in
 * handler.ts; the public manifest is flowsManifest() below,
 * served at /.well-known/coffer-flows.json.
 */

export type FlowOp =
  | 'wallet.create'
  | 'wallet.balance'
  | 'vault.create'
  | 'vault.item.put'
  | 'trade.quote'
  | 'trade.build'
  | 'payment.request'
  | 'settlement.intent'
  | 'approval'
  | 'agent.task'
  | 'vaultnet.receipt.file'
  | 'records.export';

export type FlowExecutor = 'coffer' | 'approval' | 'vault';

export interface FlowStepDef {
  key: string;
  title: string;
  op: FlowOp;
  /** Role key from the flow's actors list. */
  actor: string;
  /** Locked card tier for this op, USDC. */
  priceUsd: number;
  /** What the step's receipt proves. */
  produces: string;
  executor: FlowExecutor;
  /** Run-params array this step repeats over (one receipt per entry). */
  repeat?: string;
  /** Default call params; run params merge over these. */
  params?: Record<string, unknown>;
  /** For agent.task steps: the instruction template. */
  instruction?: string;
}

export interface FlowActorDef {
  role: string;
  who: string;
  does: string;
}

export interface FlowDef {
  id: string;
  segment: string;
  name: string;
  summary: string;
  cadence: 'per-order' | 'one-off' | 'weekly' | 'monthly';
  actors: FlowActorDef[];
  steps: FlowStepDef[];
}

export interface SegmentDef {
  id: string;
  name: string;
  who: string;
  needs: string;
}

export const SEGMENTS: SegmentDef[] = [
  {
    id: 'importers-exporters-wholesalers',
    name: 'Importers, exporters and wholesalers',
    who: 'The owner or finance lead who pays overseas suppliers on terms.',
    needs: 'Supplier payments on every order, a monthly supplier run, money in from buyers, and books that reconcile — without FX cost and settlement delay eating the margin on each order.',
  },
  {
    id: 'agencies-distributed-teams',
    name: 'Agencies and firms with distributed teams',
    who: 'The owner or operations lead who pays contractors and teams in other countries every month.',
    needs: 'A contractor roster that stays current, a monthly pay run that takes minutes, one-off payments between runs, and a record of every payment a contractor can check.',
  },
  {
    id: 'online-sellers',
    name: 'Online sellers with international customers',
    who: 'The founder or owner who receives and pays across borders.',
    needs: 'Taking payment from customers anywhere, a weekly payout that converts at a quoted rate instead of a surprise one, refunds that stay tied to the sale, and records for the books.',
  },
  {
    id: 'operations-leaders',
    name: 'Operations leaders at mid-size companies',
    who: 'The VP Operations who owns the workflow this replaces or speeds up.',
    needs: 'A vendor payment run with real approvals, reimbursements that do not stall, and an audit pack that finance and auditors can verify without asking anyone to rebuild it.',
  },
  {
    id: 'founders-growing-startups',
    name: 'Founders at growing startups',
    who: 'The founder or CEO buying a team\u2019s output without the headcount.',
    needs: 'Paying the team every month, paying for work and services as they come up, and a records pack that is always ready for investors and the accountant.',
  },
  {
    id: 'agencies-smb-clients',
    name: 'Agencies serving SMB clients',
    who: 'The agency owner who resells or deploys tools across a whole client book.',
    needs: 'Standing up every client the same way, running the whole book monthly from one place, and passing client money through without mixing it with the agency\u2019s own.',
  },
];

const OWNER = { role: 'owner', who: 'The business owner', does: 'Approves payments, owns the wallets and the records, signs anything that moves money.' };
const FINANCE = { role: 'finance', who: 'Finance lead', does: 'Prepares runs, checks amounts against orders and invoices, approves inside the limit the owner sets.' };
const OPS = { role: 'ops', who: 'Operations lead', does: 'Starts runs, keeps rosters and vendor lists current, chases anything a run flags.' };
const AGENT = { role: 'agent', who: 'The in-Coffer agent', does: 'Does the plain-language work inside the account — preparing packs and checks — under the account\u2019s own rules; it never signs and never moves money.' };

export const FLOWS: FlowDef[] = [
  // ---- Segment 1: importers, exporters and wholesalers ----
  {
    id: 'pay-overseas-supplier',
    segment: 'importers-exporters-wholesalers',
    name: 'Pay an overseas supplier',
    summary: 'One order, paid properly: the rate is quoted before anyone commits, a person approves the payment, the supplier gets a payment request they can answer from their own wallet, and the whole order lands in the records with a receipt the books can use.',
    cadence: 'per-order',
    actors: [
      FINANCE,
      OWNER,
      { role: 'supplier', who: 'The overseas supplier', does: 'Receives the payment request and the settlement; sees the request and its status, never the business\u2019s other records.' },
    ],
    steps: [
      { key: 'wallet', title: 'Open the payments wallet', op: 'wallet.create', actor: 'finance', priceUsd: 0.5, produces: 'A wallet for this business\u2019s supplier payments, with its address.', executor: 'coffer', params: { type: 'operational', label: 'Supplier payments' } },
      { key: 'records', title: 'Open the order records vault', op: 'vault.create', actor: 'finance', priceUsd: 0.1, produces: 'An encrypted records vault for this order\u2019s paperwork.', executor: 'coffer', params: { label: 'Supplier order records' } },
      { key: 'rate', title: 'Quote the exchange rate', op: 'trade.quote', actor: 'finance', priceUsd: 0.05, produces: 'A firm quote: the amount out, every fee in dollars, before anyone commits.', executor: 'coffer', params: { token_in: 'SOL', token_out: 'USDC', amount: '10000000' } },
      { key: 'approve', title: 'Approve the payment', op: 'approval', actor: 'owner', priceUsd: 0, produces: 'A named approval: who approved this payment, for how much, and when.', executor: 'approval' },
      { key: 'request', title: 'Send the supplier a payment request', op: 'payment.request', actor: 'finance', priceUsd: 0.05, produces: 'A payment request the supplier can answer from their own wallet, tied to this order.', executor: 'coffer' },
      { key: 'settle', title: 'Record the settlement', op: 'settlement.intent', actor: 'finance', priceUsd: 0.05, produces: 'The settlement record for this order: amount, supplier, and the request it answers. Money moves when the owner signs and pays; the record is the receipt either way.', executor: 'coffer' },
      { key: 'file', title: 'File the receipt in the Vault', op: 'vaultnet.receipt.file', actor: 'finance', priceUsd: 0.1, produces: 'The run\u2019s receipt bundle, sealed in the business\u2019s Vault under its holder identity.', executor: 'vault' },
      { key: 'export', title: 'Export the records for the books', op: 'records.export', actor: 'finance', priceUsd: 1.0, produces: 'The tamper-evident records export for this account — every step above, hash-chained.', executor: 'coffer' },
    ],
  },
  {
    id: 'monthly-supplier-run',
    segment: 'importers-exporters-wholesalers',
    name: 'Monthly supplier run',
    summary: 'Every supplier on the list, paid in one run: balances checked first, one request per supplier, one approval for the whole run, one settlement record per supplier, and one export at the end.',
    cadence: 'monthly',
    actors: [FINANCE, OWNER, { role: 'supplier', who: 'Each supplier on the run', does: 'Receives their own request and settlement record; no supplier sees another\u2019s.' }],
    steps: [
      { key: 'balance', title: 'Check the payments balance', op: 'wallet.balance', actor: 'finance', priceUsd: 0.05, produces: 'The payments wallet balance, read before the run commits to anything.', executor: 'coffer' },
      { key: 'requests', title: 'Send each supplier a payment request', op: 'payment.request', actor: 'finance', priceUsd: 0.05, produces: 'One payment request per supplier on the run.', executor: 'coffer', repeat: 'payees' },
      { key: 'approve', title: 'Approve the run', op: 'approval', actor: 'owner', priceUsd: 0, produces: 'One named approval covering the whole run and its total.', executor: 'approval' },
      { key: 'settle', title: 'Record each settlement', op: 'settlement.intent', actor: 'finance', priceUsd: 0.05, produces: 'One settlement record per supplier, each tied to its request.', executor: 'coffer', repeat: 'payees' },
      { key: 'file', title: 'File the receipts in the Vault', op: 'vaultnet.receipt.file', actor: 'finance', priceUsd: 0.1, produces: 'The run\u2019s full receipt bundle, sealed in the business\u2019s Vault.', executor: 'vault' },
      { key: 'export', title: 'Export the records for the books', op: 'records.export', actor: 'finance', priceUsd: 1.0, produces: 'The hash-chained records export covering the whole run.', executor: 'coffer' },
    ],
  },
  {
    id: 'receive-export-payment',
    segment: 'importers-exporters-wholesalers',
    name: 'Get paid by an overseas buyer',
    summary: 'The other direction: send the buyer a request they can pay from their own wallet, record the settlement when it lands, check the balance, and file the receipt — so money in is documented as well as money out.',
    cadence: 'per-order',
    actors: [FINANCE, { role: 'buyer', who: 'The overseas buyer', does: 'Receives the request and pays it from their own wallet; sees the request and its status only.' }],
    steps: [
      { key: 'request', title: 'Send the buyer a payment request', op: 'payment.request', actor: 'finance', priceUsd: 0.05, produces: 'A payment request for this shipment, payable from the buyer\u2019s own wallet.', executor: 'coffer' },
      { key: 'settle', title: 'Record the incoming settlement', op: 'settlement.intent', actor: 'finance', priceUsd: 0.05, produces: 'The settlement record for the buyer\u2019s payment, tied to the request.', executor: 'coffer', params: { direction: 'inbound' } },
      { key: 'balance', title: 'Check the balance', op: 'wallet.balance', actor: 'finance', priceUsd: 0.05, produces: 'The receiving wallet\u2019s balance after the settlement record.', executor: 'coffer' },
      { key: 'file', title: 'File the receipt in the Vault', op: 'vaultnet.receipt.file', actor: 'finance', priceUsd: 0.1, produces: 'The receipt bundle for this payment, sealed in the business\u2019s Vault.', executor: 'vault' },
      { key: 'export', title: 'Export the records for the books', op: 'records.export', actor: 'finance', priceUsd: 1.0, produces: 'The hash-chained records export covering this payment.', executor: 'coffer' },
    ],
  },
  {
    id: 'freight-and-duty-payment',
    segment: 'importers-exporters-wholesalers',
    name: 'Pay freight or duty',
    summary: 'The one-off that cannot wait for the monthly run: a forwarder, carrier, or customs bill, approved and paid with the same records discipline as a supplier order.',
    cadence: 'one-off',
    actors: [OPS, OWNER, { role: 'payee', who: 'The forwarder, carrier, or broker', does: 'Receives the request and the settlement record for their bill.' }],
    steps: [
      { key: 'balance', title: 'Check the payments balance', op: 'wallet.balance', actor: 'ops', priceUsd: 0.05, produces: 'The payments wallet balance before committing.', executor: 'coffer' },
      { key: 'approve', title: 'Approve the payment', op: 'approval', actor: 'owner', priceUsd: 0, produces: 'A named approval for this bill and its amount.', executor: 'approval' },
      { key: 'request', title: 'Send the payment request', op: 'payment.request', actor: 'ops', priceUsd: 0.05, produces: 'A payment request tied to the freight or duty bill.', executor: 'coffer' },
      { key: 'settle', title: 'Record the settlement', op: 'settlement.intent', actor: 'ops', priceUsd: 0.05, produces: 'The settlement record for the bill.', executor: 'coffer' },
      { key: 'file', title: 'File the receipt in the Vault', op: 'vaultnet.receipt.file', actor: 'ops', priceUsd: 0.1, produces: 'The receipt bundle, sealed in the business\u2019s Vault.', executor: 'vault' },
    ],
  },

  // ---- Segment 2: agencies and firms with distributed teams ----
  {
    id: 'monthly-contractor-payroll',
    segment: 'agencies-distributed-teams',
    name: 'Monthly contractor payroll',
    summary: 'The whole team, paid in one run: the roster lives in an encrypted records vault, the run checks the balance, one approval covers the total, every contractor gets their own settlement record and a receipt they can check, and the export closes the month.',
    cadence: 'monthly',
    actors: [
      OPS,
      OWNER,
      { role: 'contractor', who: 'Each contractor on the roster', does: 'Receives their own settlement record and receipt; sees their own pay history, never anyone else\u2019s.' },
    ],
    steps: [
      { key: 'records', title: 'Open the payroll records vault', op: 'vault.create', actor: 'ops', priceUsd: 0.1, produces: 'An encrypted records vault for this payroll.', executor: 'coffer', params: { label: 'Contractor payroll records' } },
      { key: 'roster', title: 'File the contractor roster', op: 'vault.item.put', actor: 'ops', priceUsd: 0.1, produces: 'The roster this run pays: names, amounts, and wallets, sealed in the records vault.', executor: 'coffer', params: { item: 'roster' } },
      { key: 'balance', title: 'Check the payroll balance', op: 'wallet.balance', actor: 'ops', priceUsd: 0.05, produces: 'The payroll wallet balance before the run commits.', executor: 'coffer' },
      { key: 'approve', title: 'Approve the payroll run', op: 'approval', actor: 'owner', priceUsd: 0, produces: 'One named approval covering the run and its total.', executor: 'approval' },
      { key: 'settle', title: 'Record each contractor\u2019s pay', op: 'settlement.intent', actor: 'ops', priceUsd: 0.05, produces: 'One settlement record per contractor, at the roster amount.', executor: 'coffer', repeat: 'payees' },
      { key: 'file', title: 'File the receipts in the Vault', op: 'vaultnet.receipt.file', actor: 'ops', priceUsd: 0.1, produces: 'The payroll receipt bundle, sealed in the business\u2019s Vault.', executor: 'vault' },
      { key: 'export', title: 'Export the payroll records', op: 'records.export', actor: 'ops', priceUsd: 1.0, produces: 'The hash-chained export: every payment in the run, ready for the accountant.', executor: 'coffer' },
    ],
  },
  {
    id: 'pay-one-contractor',
    segment: 'agencies-distributed-teams',
    name: 'Pay one contractor',
    summary: 'Between payroll runs: a milestone, a bonus, a first payment. Approved, requested, recorded — the same discipline as the monthly run, for one person.',
    cadence: 'one-off',
    actors: [OPS, OWNER, { role: 'contractor', who: 'The contractor', does: 'Receives the request and their settlement record.' }],
    steps: [
      { key: 'balance', title: 'Check the payroll balance', op: 'wallet.balance', actor: 'ops', priceUsd: 0.05, produces: 'The payroll wallet balance before committing.', executor: 'coffer' },
      { key: 'approve', title: 'Approve the payment', op: 'approval', actor: 'owner', priceUsd: 0, produces: 'A named approval for this payment.', executor: 'approval' },
      { key: 'request', title: 'Send the payment request', op: 'payment.request', actor: 'ops', priceUsd: 0.05, produces: 'A payment request the contractor can answer from their own wallet.', executor: 'coffer' },
      { key: 'settle', title: 'Record the settlement', op: 'settlement.intent', actor: 'ops', priceUsd: 0.05, produces: 'The settlement record for this payment.', executor: 'coffer' },
      { key: 'file', title: 'File the receipt in the Vault', op: 'vaultnet.receipt.file', actor: 'ops', priceUsd: 0.1, produces: 'The receipt, sealed in the business\u2019s Vault.', executor: 'vault' },
    ],
  },
  {
    id: 'contractor-onboarding',
    segment: 'agencies-distributed-teams',
    name: 'Bring a contractor on',
    summary: 'Set a new contractor up once, properly: their own wallet on the account, their contract filed in the records vault, and their payment records shared into the Vault so every future payment has somewhere to land.',
    cadence: 'one-off',
    actors: [OPS, { role: 'contractor', who: 'The new contractor', does: 'Gets their wallet address and their contract record; future payments reference both.' }],
    steps: [
      { key: 'wallet', title: 'Create the contractor\u2019s wallet', op: 'wallet.create', actor: 'ops', priceUsd: 0.5, produces: 'A wallet bound to this contractor, stamped with their identity.', executor: 'coffer', params: { type: 'agent', label: 'Contractor wallet' } },
      { key: 'records', title: 'Open their records vault', op: 'vault.create', actor: 'ops', priceUsd: 0.1, produces: 'An encrypted records vault for this contractor\u2019s paperwork.', executor: 'coffer', params: { label: 'Contractor records' } },
      { key: 'contract', title: 'File the contract', op: 'vault.item.put', actor: 'ops', priceUsd: 0.1, produces: 'The contract terms, sealed in the records vault.', executor: 'coffer', params: { item: 'contract' } },
      { key: 'file', title: 'File the onboarding receipt in the Vault', op: 'vaultnet.receipt.file', actor: 'ops', priceUsd: 0.1, produces: 'The onboarding receipt bundle, sealed in the business\u2019s Vault.', executor: 'vault' },
    ],
  },

  // ---- Segment 3: online sellers with international customers ----
  {
    id: 'receive-international-sale',
    segment: 'online-sellers',
    name: 'Get paid for an international sale',
    summary: 'Send the customer a request they can pay from their own wallet, wherever they are. The settlement is recorded against the order, the balance is checked, and the receipt is filed — no conversion surprise, because the amount is the amount on the request.',
    cadence: 'per-order',
    actors: [OWNER, { role: 'customer', who: 'The customer, in any country', does: 'Receives the request and pays from their own wallet; sees the request and its status only.' }],
    steps: [
      { key: 'request', title: 'Send the customer a payment request', op: 'payment.request', actor: 'owner', priceUsd: 0.05, produces: 'A payment request for this order, payable from the customer\u2019s own wallet.', executor: 'coffer' },
      { key: 'settle', title: 'Record the incoming settlement', op: 'settlement.intent', actor: 'owner', priceUsd: 0.05, produces: 'The settlement record for the sale, tied to the request and the order.', executor: 'coffer', params: { direction: 'inbound' } },
      { key: 'balance', title: 'Check the balance', op: 'wallet.balance', actor: 'owner', priceUsd: 0.05, produces: 'The shop wallet\u2019s balance after the sale.', executor: 'coffer' },
      { key: 'file', title: 'File the receipt in the Vault', op: 'vaultnet.receipt.file', actor: 'owner', priceUsd: 0.1, produces: 'The sale\u2019s receipt bundle, sealed in the Vault.', executor: 'vault' },
    ],
  },
  {
    id: 'weekly-payout-run',
    segment: 'online-sellers',
    name: 'Weekly payout run',
    summary: 'Once a week, turn sales into money in the bank account\u2019s wallet: check the balance, quote the conversion before committing, approve it, build the conversion for the owner\u2019s own signature, record the payout, and file everything.',
    cadence: 'weekly',
    actors: [OWNER],
    steps: [
      { key: 'balance', title: 'Check the shop balance', op: 'wallet.balance', actor: 'owner', priceUsd: 0.05, produces: 'The shop wallet balance at the start of the run.', executor: 'coffer' },
      { key: 'rate', title: 'Quote the conversion', op: 'trade.quote', actor: 'owner', priceUsd: 0.05, produces: 'A firm quote for the conversion: amount out and every fee in dollars.', executor: 'coffer', params: { token_in: 'SOL', token_out: 'USDC', amount: '10000000' } },
      { key: 'approve', title: 'Approve the payout', op: 'approval', actor: 'owner', priceUsd: 0, produces: 'A named approval for this payout and its quoted rate.', executor: 'approval' },
      { key: 'build', title: 'Build the conversion for your signature', op: 'trade.build', actor: 'owner', priceUsd: 0.25, produces: 'The unsigned conversion transaction, built for the shop wallet — the owner signs it with their own tools; nothing is signed here.', executor: 'coffer', params: { token_in: 'SOL', token_out: 'USDC', amount: '10000000' } },
      { key: 'settle', title: 'Record the payout', op: 'settlement.intent', actor: 'owner', priceUsd: 0.05, produces: 'The payout record for this week\u2019s run.', executor: 'coffer' },
      { key: 'file', title: 'File the receipts in the Vault', op: 'vaultnet.receipt.file', actor: 'owner', priceUsd: 0.1, produces: 'The payout receipt bundle, sealed in the Vault.', executor: 'vault' },
      { key: 'export', title: 'Export the week\u2019s records', op: 'records.export', actor: 'owner', priceUsd: 1.0, produces: 'The hash-chained export covering the week\u2019s sales and this payout.', executor: 'coffer' },
    ],
  },
  {
    id: 'refund-a-customer',
    segment: 'online-sellers',
    name: 'Refund a customer',
    summary: 'A refund that stays tied to the sale it reverses: approved first, recorded against the original request, and filed — so the books show the sale and the refund as one story.',
    cadence: 'one-off',
    actors: [OWNER, { role: 'customer', who: 'The customer being refunded', does: 'Receives the refund\u2019s settlement record, tied to their original payment.' }],
    steps: [
      { key: 'balance', title: 'Check the shop balance', op: 'wallet.balance', actor: 'owner', priceUsd: 0.05, produces: 'The shop wallet balance before the refund.', executor: 'coffer' },
      { key: 'approve', title: 'Approve the refund', op: 'approval', actor: 'owner', priceUsd: 0, produces: 'A named approval for this refund.', executor: 'approval' },
      { key: 'settle', title: 'Record the refund', op: 'settlement.intent', actor: 'owner', priceUsd: 0.05, produces: 'The refund record, tied to the original sale\u2019s request.', executor: 'coffer', params: { direction: 'refund' } },
      { key: 'file', title: 'File the receipt in the Vault', op: 'vaultnet.receipt.file', actor: 'owner', priceUsd: 0.1, produces: 'The refund receipt, sealed in the Vault next to the sale\u2019s.', executor: 'vault' },
    ],
  },

  // ---- Segment 4: operations leaders at mid-size companies ----
  {
    id: 'vendor-payment-run',
    segment: 'operations-leaders',
    name: 'Vendor payment run',
    summary: 'The accounts-payable run, with approvals that mean something: the approved vendor list is filed first, finance approves the whole run, every vendor gets a request and a settlement record, and the export is the audit trail.',
    cadence: 'monthly',
    actors: [
      OPS,
      FINANCE,
      { role: 'vendor', who: 'Each vendor on the approved list', does: 'Receives their own request and settlement record; no vendor sees another\u2019s terms.' },
    ],
    steps: [
      { key: 'records', title: 'Open the run\u2019s records vault', op: 'vault.create', actor: 'ops', priceUsd: 0.1, produces: 'An encrypted records vault for this payment run.', executor: 'coffer', params: { label: 'Vendor run records' } },
      { key: 'vendors', title: 'File the approved vendor list', op: 'vault.item.put', actor: 'ops', priceUsd: 0.1, produces: 'The approved vendors and amounts for this run, sealed in the records vault.', executor: 'coffer', params: { item: 'approved-vendors' } },
      { key: 'balance', title: 'Check the payments balance', op: 'wallet.balance', actor: 'finance', priceUsd: 0.05, produces: 'The payments wallet balance before the run commits.', executor: 'coffer' },
      { key: 'approve', title: 'Approve the run', op: 'approval', actor: 'finance', priceUsd: 0, produces: 'A named finance approval covering the run and its total.', executor: 'approval' },
      { key: 'requests', title: 'Send each vendor a payment request', op: 'payment.request', actor: 'finance', priceUsd: 0.05, produces: 'One payment request per vendor.', executor: 'coffer', repeat: 'payees' },
      { key: 'settle', title: 'Record each settlement', op: 'settlement.intent', actor: 'finance', priceUsd: 0.05, produces: 'One settlement record per vendor, tied to its request.', executor: 'coffer', repeat: 'payees' },
      { key: 'file', title: 'File the receipts in the Vault', op: 'vaultnet.receipt.file', actor: 'finance', priceUsd: 0.1, produces: 'The run\u2019s receipt bundle, sealed in the company\u2019s Vault.', executor: 'vault' },
      { key: 'export', title: 'Export the audit trail', op: 'records.export', actor: 'finance', priceUsd: 1.0, produces: 'The hash-chained export: the run, the approval, and every payment — the audit pack for this cycle.', executor: 'coffer' },
    ],
  },
  {
    id: 'team-reimbursement-run',
    segment: 'operations-leaders',
    name: 'Team reimbursement run',
    summary: 'Claims in, money out, nobody chasing receipts: the claims are filed, ops approves the batch, every employee gets their own settlement record, and the run files itself.',
    cadence: 'monthly',
    actors: [OPS, { role: 'employee', who: 'Each employee with a claim', does: 'Receives their own settlement record for their claim.' }],
    steps: [
      { key: 'records', title: 'Open the claims records vault', op: 'vault.create', actor: 'ops', priceUsd: 0.1, produces: 'An encrypted records vault for this claims cycle.', executor: 'coffer', params: { label: 'Reimbursement claims' } },
      { key: 'claims', title: 'File the claims', op: 'vault.item.put', actor: 'ops', priceUsd: 0.1, produces: 'The claims being reimbursed, sealed in the records vault.', executor: 'coffer', params: { item: 'claims' } },
      { key: 'approve', title: 'Approve the batch', op: 'approval', actor: 'ops', priceUsd: 0, produces: 'A named approval covering the batch and its total.', executor: 'approval' },
      { key: 'settle', title: 'Record each reimbursement', op: 'settlement.intent', actor: 'ops', priceUsd: 0.05, produces: 'One settlement record per employee.', executor: 'coffer', repeat: 'payees' },
      { key: 'file', title: 'File the receipts in the Vault', op: 'vaultnet.receipt.file', actor: 'ops', priceUsd: 0.1, produces: 'The run\u2019s receipt bundle, sealed in the company\u2019s Vault.', executor: 'vault' },
    ],
  },
  {
    id: 'audit-pack',
    segment: 'operations-leaders',
    name: 'Build the audit pack',
    summary: 'The pack finance and auditors actually want, assembled by the agent inside the account: the period\u2019s records gathered, filed in the Vault, and exported as one hash-chained bundle anyone can verify offline.',
    cadence: 'monthly',
    actors: [FINANCE, AGENT],
    steps: [
      { key: 'prepare', title: 'Have the agent prepare the pack', op: 'agent.task', actor: 'agent', priceUsd: 0.25, produces: 'A task in the account\u2019s agent inbox, with its full work trail when it completes.', executor: 'coffer', instruction: 'Prepare the audit pack for this period: list the account\u2019s wallets and balances and the period\u2019s usage, and summarize what the export must cover.' },
      { key: 'file', title: 'File the pack receipt in the Vault', op: 'vaultnet.receipt.file', actor: 'finance', priceUsd: 0.1, produces: 'The pack\u2019s receipt, sealed in the company\u2019s Vault.', executor: 'vault' },
      { key: 'export', title: 'Export the audit pack', op: 'records.export', actor: 'finance', priceUsd: 1.0, produces: 'The hash-chained records export — the pack itself, verifiable offline.', executor: 'coffer' },
    ],
  },

  // ---- Segment 5: founders at growing startups ----
  {
    id: 'founder-payroll',
    segment: 'founders-growing-startups',
    name: 'Pay the team',
    summary: 'Payroll without a payroll department: check the balance, approve the total yourself, every team member gets their own settlement record, and the export is ready for the accountant before you close the tab.',
    cadence: 'monthly',
    actors: [OWNER, { role: 'member', who: 'Each team member', does: 'Receives their own settlement record for their pay.' }],
    steps: [
      { key: 'balance', title: 'Check the operating balance', op: 'wallet.balance', actor: 'owner', priceUsd: 0.05, produces: 'The operating wallet balance before payroll commits.', executor: 'coffer' },
      { key: 'approve', title: 'Approve payroll', op: 'approval', actor: 'owner', priceUsd: 0, produces: 'Your named approval covering the run and its total.', executor: 'approval' },
      { key: 'settle', title: 'Record each team member\u2019s pay', op: 'settlement.intent', actor: 'owner', priceUsd: 0.05, produces: 'One settlement record per team member.', executor: 'coffer', repeat: 'payees' },
      { key: 'file', title: 'File the receipts in the Vault', op: 'vaultnet.receipt.file', actor: 'owner', priceUsd: 0.1, produces: 'The payroll receipt bundle, sealed in the Vault.', executor: 'vault' },
      { key: 'export', title: 'Export the payroll records', op: 'records.export', actor: 'owner', priceUsd: 1.0, produces: 'The hash-chained export for the accountant.', executor: 'coffer' },
    ],
  },
  {
    id: 'pay-for-work',
    segment: 'founders-growing-startups',
    name: 'Pay for work or a service',
    summary: 'Work comes up; pay for it like a company twice your size: the agent can be set to prepare it, you approve it, the provider gets a request and a settlement record, and the receipt files itself.',
    cadence: 'one-off',
    actors: [OWNER, AGENT, { role: 'provider', who: 'The freelancer or service provider', does: 'Receives the request and their settlement record.' }],
    steps: [
      { key: 'prepare', title: 'Have the agent prepare the payment', op: 'agent.task', actor: 'agent', priceUsd: 0.25, produces: 'A task in the agent inbox with its work trail — the payment prepared inside your account, nothing signed, nothing sent.', executor: 'coffer', instruction: 'Prepare this payment: confirm the operating wallet and its balance, and summarize the payment for approval.' },
      { key: 'approve', title: 'Approve the payment', op: 'approval', actor: 'owner', priceUsd: 0, produces: 'Your named approval for this payment.', executor: 'approval' },
      { key: 'request', title: 'Send the provider a payment request', op: 'payment.request', actor: 'owner', priceUsd: 0.05, produces: 'A payment request the provider can answer from their own wallet.', executor: 'coffer' },
      { key: 'settle', title: 'Record the settlement', op: 'settlement.intent', actor: 'owner', priceUsd: 0.05, produces: 'The settlement record for the work.', executor: 'coffer' },
      { key: 'file', title: 'File the receipt in the Vault', op: 'vaultnet.receipt.file', actor: 'owner', priceUsd: 0.1, produces: 'The receipt, sealed in the Vault.', executor: 'vault' },
    ],
  },
  {
    id: 'investor-records-pack',
    segment: 'founders-growing-startups',
    name: 'Investor-ready records pack',
    summary: 'The pack a founder is always asked for at the worst moment, kept ready instead: the agent compiles the period, the receipts file into the Vault, and the export is one verifiable bundle — money in, money out, nothing reconstructed from memory.',
    cadence: 'monthly',
    actors: [OWNER, AGENT],
    steps: [
      { key: 'prepare', title: 'Have the agent compile the period', op: 'agent.task', actor: 'agent', priceUsd: 0.25, produces: 'A task in the agent inbox with its work trail: the period\u2019s wallets, balances, and usage summarized.', executor: 'coffer', instruction: 'Compile this period\u2019s records pack: list the account\u2019s wallets and balances and the period\u2019s usage, and summarize the money in and out.' },
      { key: 'file', title: 'File the pack receipt in the Vault', op: 'vaultnet.receipt.file', actor: 'owner', priceUsd: 0.1, produces: 'The pack\u2019s receipt, sealed in the Vault.', executor: 'vault' },
      { key: 'export', title: 'Export the records pack', op: 'records.export', actor: 'owner', priceUsd: 1.0, produces: 'The hash-chained export — the pack itself, verifiable offline.', executor: 'coffer' },
    ],
  },

  // ---- Segment 6: agencies serving SMB clients ----
  {
    id: 'client-book-setup',
    segment: 'agencies-smb-clients',
    name: 'Stand up the client book',
    summary: 'Every client set up the same way, in one run: a wallet and a records vault per client, stamped with the client\u2019s name, so client money and client records never mix — with each other or with the agency\u2019s.',
    cadence: 'one-off',
    actors: [OWNER, { role: 'client', who: 'Each client in the book', does: 'Gets their own wallet and records vault, named for them; their records are theirs.' }],
    steps: [
      { key: 'wallets', title: 'Create each client\u2019s wallet', op: 'wallet.create', actor: 'owner', priceUsd: 0.5, produces: 'One wallet per client, stamped with the client\u2019s service name.', executor: 'coffer', repeat: 'clients', params: { type: 'operational' } },
      { key: 'vaults', title: 'Create each client\u2019s records vault', op: 'vault.create', actor: 'owner', priceUsd: 0.1, produces: 'One encrypted records vault per client.', executor: 'coffer', repeat: 'clients' },
      { key: 'file', title: 'File the setup receipt in the Vault', op: 'vaultnet.receipt.file', actor: 'owner', priceUsd: 0.1, produces: 'The setup receipt bundle, sealed in the agency\u2019s Vault.', executor: 'vault' },
      { key: 'export', title: 'Export the setup records', op: 'records.export', actor: 'owner', priceUsd: 1.0, produces: 'The hash-chained export of the whole setup run.', executor: 'coffer' },
    ],
  },
  {
    id: 'monthly-client-run',
    segment: 'agencies-smb-clients',
    name: 'Monthly client run',
    summary: 'The whole book, run monthly from one place: the agent does each client\u2019s recurring work inside the account, you approve the book total once, every client gets their settlement record, and the export separates every client\u2019s money from every other\u2019s.',
    cadence: 'monthly',
    actors: [OWNER, AGENT, { role: 'client', who: 'Each client in the book', does: 'Receives their own settlement record; their records stay separate from the rest of the book.' }],
    steps: [
      { key: 'work', title: 'Have the agent run each client\u2019s work', op: 'agent.task', actor: 'agent', priceUsd: 0.25, produces: 'One task per client in the agent inbox, each with its own work trail.', executor: 'coffer', repeat: 'clients', instruction: 'Run this client\u2019s monthly work inside the account: confirm their wallet and balance and summarize the month for approval.' },
      { key: 'approve', title: 'Approve the book run', op: 'approval', actor: 'owner', priceUsd: 0, produces: 'One named approval covering the whole book and its total.', executor: 'approval' },
      { key: 'settle', title: 'Record each client\u2019s settlement', op: 'settlement.intent', actor: 'owner', priceUsd: 0.05, produces: 'One settlement record per client.', executor: 'coffer', repeat: 'clients' },
      { key: 'file', title: 'File the receipts in the Vault', op: 'vaultnet.receipt.file', actor: 'owner', priceUsd: 0.1, produces: 'The run\u2019s receipt bundle, sealed in the agency\u2019s Vault.', executor: 'vault' },
      { key: 'export', title: 'Export the book\u2019s records', op: 'records.export', actor: 'owner', priceUsd: 1.0, produces: 'The hash-chained export for the whole book, per client.', executor: 'coffer' },
    ],
  },
  {
    id: 'client-payout-passthrough',
    segment: 'agencies-smb-clients',
    name: 'Client money pass-through',
    summary: 'A client\u2019s customer pays; the money is the client\u2019s, never the agency\u2019s: the request names the client, the settlement lands against the client\u2019s wallet, and both sides get a record that keeps the pass-through clean.',
    cadence: 'per-order',
    actors: [OWNER, { role: 'client', who: 'The client whose customer is paying', does: 'Sees the request and the settlement against their own wallet.' }, { role: 'customer', who: 'The client\u2019s customer', does: 'Receives the request and pays from their own wallet.' }],
    steps: [
      { key: 'request', title: 'Send the customer a payment request in the client\u2019s name', op: 'payment.request', actor: 'owner', priceUsd: 0.05, produces: 'A payment request naming the client as the payee.', executor: 'coffer' },
      { key: 'settle', title: 'Record the settlement to the client\u2019s wallet', op: 'settlement.intent', actor: 'owner', priceUsd: 0.05, produces: 'The settlement record against the client\u2019s wallet — pass-through, not agency revenue.', executor: 'coffer', params: { direction: 'inbound' } },
      { key: 'balance', title: 'Check the client wallet balance', op: 'wallet.balance', actor: 'owner', priceUsd: 0.05, produces: 'The client wallet\u2019s balance after the settlement record.', executor: 'coffer' },
      { key: 'file', title: 'File the receipt in the Vault', op: 'vaultnet.receipt.file', actor: 'owner', priceUsd: 0.1, produces: 'The pass-through receipt, sealed in the Vault.', executor: 'vault' },
    ],
  },
];

export const FLOW_BY_ID: Map<string, FlowDef> = new Map(FLOWS.map((f) => [f.id, f]));

/** The locked card tiers a step price may take. Anything else in a
 *  flow definition is a defect — the battery pins this. */
export const FLOW_PRICE_TIERS: readonly number[] = [0, 0.05, 0.1, 0.25, 0.5, 1.0];

/** Total price of one run of a flow whose repeat steps each expand
 *  to `repeatCounts[stepKey]` instances (default 1). */
export function flowTotalUsd(flow: FlowDef, repeatCounts: Record<string, number> = {}): number {
  let total = 0;
  for (const s of flow.steps) {
    const n = s.repeat ? Math.max(0, Math.floor(repeatCounts[s.key] ?? 1)) : 1;
    total += s.priceUsd * n;
  }
  return Math.round(total * 100) / 100;
}

/** The public manifest: every segment, every flow, every step with
 *  its price — the document an agent reads to pick a flow and run
 *  it. Customer language only; the run doors are named exactly. */
export function flowsManifest(): Record<string, unknown> {
  return {
    catalog: 'coffer-flows',
    version: 1,
    updated: '2026-11-26',
    note: 'Logistics flows for the businesses Coffer serves. An agent reads this manifest, picks a flow, and runs it with the account key: POST /v1/flows/:id/runs starts a run; approval steps pause until a person in the named role approves (POST /v1/flows/runs/:id/approve); receipt steps pause until the sealed Vault filing reference is posted (POST /v1/flows/runs/:id/steps/:key/complete). Every step produces a receipt on the run; payment and settlement steps are intent-level records — money moves only when the owner signs and pays from their own wallet. Prices are the locked card tiers; a run total is the sum of its step prices. liveCharging is false: priced and metered, never charged in v1.',
    live_charging: false,
    currency: 'USDC',
    run_doors: {
      list_flows: 'GET /v1/flows',
      start_run: 'POST /v1/flows/:id/runs {actors?, params?}',
      read_run: 'GET /v1/flows/runs/:id',
      approve: 'POST /v1/flows/runs/:id/approve {step, role, name?}',
      complete_step: 'POST /v1/flows/runs/:id/steps/:key/complete {ref, by?}',
      records: 'GET /v1/flows/records/:id — a payment request or settlement record, readable on its own',
      plans: 'POST /v1/flows/:id/plans {cadence?, actors?, params?} — a standing run for a recurring flow; POST /v1/flows/plans/:id/runs starts the period\u2019s run. Plans record the standing instruction; each period\u2019s run is started by the owner or their agent — automatic firing is not switched on.',
    },
    segments: SEGMENTS.map((s) => ({
      ...s,
      flows: FLOWS.filter((f) => f.segment === s.id).map((f) => ({
        id: f.id,
        name: f.name,
        summary: f.summary,
        cadence: f.cadence,
        actors: f.actors,
        steps: f.steps.map((st) => ({
          key: st.key, title: st.title, op: st.op, actor: st.actor,
          price_usd: st.priceUsd, produces: st.produces, executor: st.executor,
          ...(st.repeat ? { repeat: st.repeat } : {}),
        })),
        total_usd_single: flowTotalUsd(f),
      })),
    })),
  };
}
