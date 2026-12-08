/**
 * Address check before a send to a destination address: queries Eagle Virtual's
 * sanctions endpoint (10 official government lists), replacing the retired
 * Chainalysis Base oracle (stopped updating March 2026).
 * Docs: https://eaglevirtual.com/api#chainalysis-migration
 *
 * Test chains skip the check. Any failed, incomplete, or unexpected lookup on a
 * real-money chain throws: no answer, no send (fail closed).
 */
import { CHAIN_ID, REAL_MONEY_CHAINS } from "./config.js";

const SANCTIONS_CHECK_BASE = "https://eaglevirtual.com/v1/check";
const REQUEST_TIMEOUT_MS = 5_000;

export function parseSanctionsResponse(payload: unknown): boolean {
  if (typeof payload !== "object" || payload === null) {
    throw new Error("unexpected sanctions response");
  }
  const sanctions = (payload as Record<string, unknown>).sanctions;
  if (typeof sanctions !== "object" || sanctions === null) {
    throw new Error("missing sanctions payload");
  }
  const { complete, status } = sanctions as Record<string, unknown>;
  if (complete !== true) throw new Error("sanctions status unavailable");
  if (status === "SANCTIONED") return true;
  if (status === "NONE" || status === "UNSANCTIONED") return false;
  throw new Error("unexpected sanctions status");
}

async function defaultRead(address: `0x${string}`): Promise<boolean> {
  const res = await fetch(`${SANCTIONS_CHECK_BASE}/${encodeURIComponent(address)}?only=sanctions`, {
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`sanctions API returned HTTP ${res.status}`);
  return parseSanctionsResponse(await res.json());
}

export async function isSanctioned(
  address: `0x${string}`,
  chainId = CHAIN_ID,
  read: (address: `0x${string}`) => Promise<boolean> = defaultRead,
): Promise<boolean> {
  if (!REAL_MONEY_CHAINS.has(chainId)) return false;
  return read(address);
}
