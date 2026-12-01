/**
 * Every row the store holds, as one string: what the suites search for a
 * plaintext secret that must never be stored. Read through `store.list`, so
 * it is what the database holds, on PGlite and on Postgres alike.
 */
import { store } from "../services/api/src/store.js";
import { TABLE } from "../services/api/src/store/pg/backend.js";

export async function storedText(): Promise<string> {
  const names = [...Object.keys(TABLE), "outbox", "moneriumIssueOrders"] as (keyof typeof TABLE)[];
  return JSON.stringify(Object.fromEntries(await Promise.all(names.map(async (n) => [n, await store.list(n)]))));
}
