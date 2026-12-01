/**
 * The store: every read and write of persisted state goes through `store`,
 * the backend of store/pg/backend.ts over DATABASE_URL (config/env.ts):
 * Postgres, or PGlite in dev and the suites.
 *
 * Nothing deletes an organisation, account, invoice or ledger row. Feature
 * gating is a read-time filter, which holds only while no such delete path
 * exists. Don't add one. The one delete is a user's GDPR erasure
 * (store.deleteUser), which keeps every bookkeeping row.
 *
 * The row shapes are in ./store/types.ts, re-exported here.
 */
import { mkdirSync } from "node:fs";
import type { StoreBackend } from "./store/backend.js";
import { createPgStore } from "./store/pg/backend.js";
import { assertSchemaCurrent, migrate } from "./store/pg/migrate.js";
import { API_QUERY_TIMEOUT_MS, openPool, pgliteDatabase, pgPoolConfig, type Database } from "./store/pg/sql.js";
import { DATA_DIR, DATABASE_CA, DATABASE_IS_PGLITE, DATABASE_URL, IS_REAL_MONEY_CHAIN } from "./config/env.js";

export * from "./store/types.js";
export type { Db } from "./store/collections.js";

export { REVIEW_EVIDENCE_MAX, REVIEW_NOTE_MAX, REVIEW_NOTE_MIN } from "./store/rules.js";

/**
 * PGlite at `pglite:memory` or `pglite:<dir>` (config/env.ts), opened and
 * migrated on first use: a local database is its own deploy. Loaded only
 * here, so production never imports PGlite (a devDependency).
 * shortcut: one process per PGlite directory and no start lock, so a second
 * process on the same directory is not refused; fine for dev and tests.
 */
function openPglite(url: string): Database {
  const where = url.slice("pglite:".length);
  unrefPgliteTimers();
  const ready = import("@electric-sql/pglite").then(async ({ PGlite }) => {
    if (where !== "memory") mkdirSync(where, { recursive: true, mode: 0o700 });
    const d = pgliteDatabase((await PGlite.create(where === "memory" ? undefined : where)) as never);
    await migrate(d);
    return d;
  });
  return {
    query: async (text, params) => (await ready).query(text, params),
    exec: async (text) => (await ready).exec(text),
    tx: async (fn) => (await ready).tx(fn),
    close: async () => {
      // PGlite's close sets process.exitCode to 0: a failure recorded before it would exit 0.
      const code = process.exitCode;
      await (await ready).close();
      process.exitCode = code;
    },
  };
}

/**
 * PGlite's Postgres re-arms its own timeouts through `setTimeout`
 * (`__setitimer_js`), so a process that has finished never goes idle and
 * exits. Those timers do not hold the process open; every other timer does.
 */
function unrefPgliteTimers() {
  const plain = globalThis.setTimeout;
  const wrapped = (fn: (...a: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    const t = plain(fn, ms, ...args);
    if (new Error().stack?.includes("__setitimer_js")) t.unref();
    return t;
  };
  // Keeps util.promisify's custom form.
  Object.defineProperties(wrapped, Object.getOwnPropertyDescriptors(plain));
  globalThis.setTimeout = wrapped as typeof setTimeout;
}

const database: Database = DATABASE_IS_PGLITE
  ? openPglite(DATABASE_URL)
  : openPool(DATABASE_URL, { ca: DATABASE_CA, realMoney: IS_REAL_MONEY_CHAIN, queryTimeoutMs: API_QUERY_TIMEOUT_MS });

/** The store (store/backend.ts): every method async, one transaction per write. */
export const store: StoreBackend = createPgStore(database);

/**
 * Open the store before anything reads it: refuse a schema other than the
 * migration files make (store/pg/migrate.ts). The API never migrates
 * Postgres; PGlite migrates itself on open.
 */
export async function initStore(): Promise<void> {
  // The data dir holds operators/enrolment.ts's token file.
  mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
  await assertSchemaCurrent(database);
}

/** The settings of the start lock's own connection (store/pg/start-lock.ts),
 *  or undefined on PGlite, which runs in one process. */
export function startLockConfig() {
  return DATABASE_IS_PGLITE ? undefined : pgPoolConfig(DATABASE_URL, { ca: DATABASE_CA, realMoney: IS_REAL_MONEY_CHAIN });
}
