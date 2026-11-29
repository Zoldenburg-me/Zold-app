/**
 * Monerium mirror reconciler.
 *
 * Money lands in the user's Safe. The local store still records which Monerium
 * issue-order ids were observed, so this flags missed or fabricated receipt
 * records without comparing against a second ledger.
 *
 * This reports drift and does not repair it. Every repair is a balance change
 * (a mint or burn), so a human decides what a discrepancy means.
 *
 * Two classes of finding:
 *
 *  - UNMIRRORED  Monerium processed a deposit we never recorded. Usually a
 *                missed webhook or a poller outage.
 *  - PHANTOM     We recorded an order Monerium has no record of, e.g. from a
 *                forged webhook body trusted by an older receiver.
 *  - CONVERSION_OVERLAP  A USDC->EURe swap's Safe grew by more than the swap
 *                delivered: another transaction's EURe landed in the window.
 *                The scanner should have booked it as its own deposit.
 *  - UNREAD      A profile's orders could not be read. Its deposits are
 *                unchecked, and PHANTOM is not judged: an order Monerium
 *                holds there would read as fabricated.
 */
import { usersWithOwnCredentials } from "./adapters/monerium-connection.js";
import { moneriumSandboxEnabled } from "./config.js";
import { store } from "./store.js";
import { eur } from "./chain.js";
import { companiesWithOwnKeys, listProcessedIssueOrders } from "./adapters/monerium-sandbox.js";
import { moneyInHolder } from "./bookkeeping/money-in.js";

export type FindingKind = "UNMIRRORED" | "PHANTOM" | "CONVERSION_OVERLAP" | "UNREAD";

export interface Finding {
  kind: FindingKind;
  detail: string;
  /** EUR at stake, where the discrepancy has an amount. */
  amountEur?: number;
  orderId?: string;
  address?: string;
}

export interface ReconcileReport {
  at: string;
  checked: {
    moneriumOrders: number;
    mirroredOrders: number;
    users: number;
  };
  findings: Finding[];
  ok: boolean;
}

/** Compare Monerium's processed orders with the local mirror record. */
export async function reconcile(): Promise<ReconcileReport> {
  const findings: Finding[] = [];
  const mirrored = new Set(await store.mirroredOrderIds());

  // --- mirror seam: Monerium's deposits vs the ones we credited ------------
  let moneriumOrders: Awaited<ReturnType<typeof listProcessedIssueOrders>>["orders"] = [];
  // App credentials OR any user or company on its own keys:
  // listProcessedIssueOrders walks all three, so a deployment with only
  // API keys, a person's or a company's, is reconciled too.
  if (moneriumSandboxEnabled() || (await usersWithOwnCredentials()).length > 0 || (await companiesWithOwnKeys()).length > 0) {
    const listed = await listProcessedIssueOrders();
    moneriumOrders = listed.orders;
    for (const what of listed.unread) {
      findings.push({ kind: "UNREAD", detail: `could not read Monerium orders for ${what}; its deposits are unchecked` });
    }
    const known = new Map(moneriumOrders.map((o) => [o.id, o]));

    for (const order of moneriumOrders) {
      if (mirrored.has(order.id)) continue;
      // Deposits for addresses we don't manage aren't ours to mirror. One
      // that names more than one holder is ours and unbooked: reported.
      if ((await moneyInHolder(order.address)).kind === "none") continue;
      findings.push({
        kind: "UNMIRRORED",
        detail: `Monerium processed issue order ${order.id} for ${order.address} but the app never recorded it`,
        amountEur: Number(order.amount),
        orderId: order.id,
        address: order.address,
      });
    }

    for (const id of listed.unread.length ? [] : mirrored) {
      if (known.has(id)) continue;
      findings.push({
        kind: "PHANTOM",
        detail: `app recorded order ${id}, which Monerium has no processed issue order for — record may be fabricated`,
        orderId: id,
      });
    }
  }

  // --- conversions: balance growth no swap log accounts for ---------------
  for (const d of (await store.list("cryptoDeposits"))) {
    for (const c of [d.conversion, ...(d.partials ?? []).map((p) => p.conversion)]) {
      if (!c?.otherInflowWei) continue;
      const address = d.userId ? (await store.findUser(d.userId))?.address : d.accountId ? (await store.findAccount(d.accountId))?.address : undefined;
      findings.push({
        kind: "CONVERSION_OVERLAP",
        detail: `swap ${c.txHash} of deposit ${d.id}: the Safe grew by more than the swap delivered — check the scanner booked that EURe as its own deposit`,
        amountEur: eur.fromWei(BigInt(c.otherInflowWei)),
        ...(address ? { address } : {}),
      });
    }
  }

  return {
    at: new Date().toISOString(),
    checked: {
      moneriumOrders: moneriumOrders.length,
      mirroredOrders: mirrored.size,
      users: (await store.list("users")).length,
    },
    findings,
    ok: findings.length === 0,
  };
}

/** Human-readable report, for the CLI and the periodic log line. */
export function formatReport(r: ReconcileReport): string {
  const head =
    `reconcile ${r.at}: ${r.checked.moneriumOrders} Monerium order(s), ` +
    `${r.checked.mirroredOrders} mirrored, ${r.checked.users} user(s)`;
  if (r.ok) return `${head}\n  ledgers agree`;
  const lines = r.findings.map((f) => {
    const amt = f.amountEur !== undefined ? ` (€${f.amountEur.toFixed(2)})` : "";
    return `  [${f.kind}]${amt} ${f.detail}`;
  });
  return `${head}\n${lines.join("\n")}`;
}
