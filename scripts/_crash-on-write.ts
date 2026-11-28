/**
 * Make the named store writes fail the way a lost database write does. Each
 * call runs in a transaction; `crash` sees the row as that write left it, and
 * on true the transaction rolls back and the process exits 1, as one that
 * died after its partner or chain call would. The restart then sees only what
 * committed. `after` sees the row of each write that committed.
 */
import type { StoreBackend, StoreMethods } from "../services/api/src/store/backend.js";

export function crashOnWrite<R>(
  store: StoreBackend,
  methods: readonly (keyof StoreMethods)[],
  read: (t: StoreMethods) => Promise<R | undefined>,
  crash: (row: R) => boolean,
  after?: (row: R) => void,
): void {
  const refused = new Error("the database refused the write");
  const s = store as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
  for (const m of methods) {
    s[m] = async (...args) => {
      let row: R | undefined;
      try {
        const out = await store.tx(async (t) => {
          const o = await (t as unknown as typeof s)[m](...args);
          row = await read(t);
          if (row !== undefined && crash(row)) throw refused;
          return o;
        });
        if (row !== undefined) after?.(row);
        return out;
      } catch (e) {
        if (e !== refused) throw e;
        console.error(`FATAL store write failed (EIO): ${m} rolled back`);
        process.exit(1);
      }
    };
  }
}
