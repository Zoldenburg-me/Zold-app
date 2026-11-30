/**
 * Report stored credentials by encryption version and key, and move them to
 * the active v2 key.
 *
 *   npm run reencrypt              # dry run: report only, writes nothing
 *   npm run reencrypt -- --apply   # re-encrypt every v1 row and every row under an old key
 *
 * Covers the sites in services/api/src/stored-secrets.ts. Every value is
 * opened under its own row binding, whatever its key, so a value copied from
 * another row or tampered with is reported; any such row makes the run exit
 * non-zero. With --apply, each value not under the first key of
 * DATA_ENCRYPTION_KEYS is sealed under it and opened again to check; the rows
 * that passed are written in one transaction. A row that does not open is left
 * as it was; one that fails to re-encrypt stops the job, and the rows before it
 * are written and counted ("moved 2 of 7").
 *
 * Both modes open the store at DATABASE_URL and refuse a database whose
 * schema is not the one the migration files make. Only --apply writes, once,
 * at the end, in one transaction: inside it every moved row is read again, and
 * if any stored value differs from what the job read, the job writes nothing.
 *
 * Stop the API first. A write from the API between that re-read and the
 * commit is not seen (the re-read takes no row lock).
 *
 * If the transaction fails, it is rolled back: no row of the batch is written.
 *
 * Prints counts, row ids and key ids only, never a value or a key. A key may
 * leave DATA_ENCRYPTION_KEYS once the report says no row uses it.
 */
import { fieldKeyId } from "../services/api/src/crypto-at-rest.js";
import { dataKeyring } from "../services/api/src/config/data-keys.js";
import { STORED_SECRETS } from "../services/api/src/stored-secrets.js";
import { initStore, store } from "../services/api/src/store.js";

const apply = process.argv.includes("--apply");

async function main(): Promise<number> {
  // Unset, the store would open a fresh empty PGlite and report every key unused.
  if (!process.env.DATABASE_URL) {
    console.error("set DATABASE_URL to the store to check: without it this would read a new, empty database");
    return 1;
  }
  const keyring = dataKeyring();
  if (apply && !keyring) {
    console.error("--apply needs DATA_ENCRYPTION_KEYS: there is no key to move rows to");
    return 1;
  }
  await initStore();
  console.log(`${apply ? "Applying" : "Dry run"}: the store at DATABASE_URL${keyring ? `, active key ${keyring.activeId}` : ", no DATA_ENCRYPTION_KEYS"}`);

  const ringIds = keyring ? [...keyring.roots.keys()] : [];
  const used = new Map<string, number>();
  const moves: { entry: (typeof STORED_SECRETS)[number]; rowId: string; stored: string; plaintext: string }[] = [];
  const failures: string[] = [];

  for (const entry of STORED_SECRETS) {
    const { site } = entry;
    const counts = new Map<string, number>([["v1", 0], ...ringIds.map((id) => [id, 0] as [string, number])]);
    for (const { rowId, stored } of await entry.rows()) {
      let keyId: string;
      try { keyId = fieldKeyId(stored); } catch { failures.push(`${site.table}.${site.field} ${rowId}: not ciphertext`); continue; }
      counts.set(keyId, (counts.get(keyId) ?? 0) + 1);
      used.set(keyId, (used.get(keyId) ?? 0) + 1);
      let plaintext: string;
      try {
        plaintext = site.open(rowId, stored);
      } catch (err) {
        failures.push(`${site.table}.${site.field} ${rowId}: does not decrypt (${(err as Error).message})`);
        continue;
      }
      if (keyring && keyId !== keyring.activeId) moves.push({ entry, rowId, stored, plaintext });
    }
    const keyCols = [...counts.keys()].filter((k) => k !== "v1").sort();
    console.log(`  ${site.table}.${site.field}  ${["v1", ...keyCols].map((k) => `${k}=${counts.get(k)}`).join("  ")}`);
  }

  console.log(`${moves.length} to move${keyring ? ` to ${keyring.activeId}` : ""}`);
  for (const id of ringIds.filter((id) => id !== keyring!.activeId)) {
    const n = used.get(id) ?? 0;
    console.log(n ? `  ${id}: ${n} row(s) still use it` : `  ${id}: no row uses it; it can be removed from DATA_ENCRYPTION_KEYS`);
  }

  const v1Rows = used.get("v1") ?? 0;
  console.log(v1Rows
    ? `  v1: ${v1Rows} row(s) still need MONERIUM_TOKEN_ENCRYPTION_KEY to read`
    : "  v1: no v1 row in these sites; while the v1 secret stays set, a v1 value copied into a row still opens there");

  if (apply && moves.length) {
    // Seal and read back every row first; a row that fails stops here, and
    // those before it go.
    const sealed: { entry: (typeof moves)[number]["entry"]; rowId: string; stored: string }[] = [];
    let stopped = "";
    for (const { entry, rowId, plaintext } of moves) {
      try {
        const stored = entry.site.seal(rowId, plaintext);
        if (entry.site.open(rowId, stored) !== plaintext) throw new Error("re-encrypted value does not read back");
        sealed.push({ entry, rowId, stored });
      } catch (err) {
        stopped = `${entry.site.table}.${entry.site.field} ${rowId}: ${(err as Error).message}`;
        break;
      }
    }
    if (sealed.length) {
      try {
        await store.tx(async () => {
          const now = new Map<(typeof moves)[number]["entry"], Map<string, string>>();
          for (const { entry } of moves) {
            if (!now.has(entry)) now.set(entry, new Map((await entry.rows()).map((r) => [r.rowId, r.stored])));
          }
          if (moves.some(({ entry, rowId, stored }) => now.get(entry)!.get(rowId) !== stored)) throw new StoreChanged();
          for (const { entry, rowId, stored } of sealed) await entry.write(rowId, stored);
        });
      } catch (err) {
        if (!(err instanceof StoreChanged)) throw err;
        console.error("the store changed while the job ran (is the API running?): nothing written");
        return 1;
      }
    }
    if (stopped) {
      console.error(`moved ${sealed.length} of ${moves.length} row(s), then stopped: ${stopped}`);
      return 1;
    }
    console.log(`moved ${sealed.length} row(s)`);
  }

  for (const f of failures) console.error(`  FAILED ${f}`);
  return failures.length ? 1 : 0;
}

class StoreChanged extends Error {}

const code = await main();
await store.close();
// After close: PGlite's close sets process.exitCode to 0.
process.exitCode = code;
