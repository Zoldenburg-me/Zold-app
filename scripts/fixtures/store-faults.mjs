/**
 * Faults for an operator job run as a child against a throwaway store, loaded
 * with `node --import`. ZOLD_STORE_FAULT names one; the store is the child's
 * DATABASE_URL. Test-only: nothing in services/ or the job imports this.
 *
 *   mutate-before-write   another writer commits a change to shopifyConnections
 *                         conn-2 between the job's read and its transaction
 *   kill-before-commit    the process dies inside the job's transaction, after
 *                         its writes and before its commit
 *   seal-fails-at:N       the Nth encryption throws (a row that does not re-encrypt)
 *
 * The store faults wrap the job's own `store.tx` (the same module instance),
 * installed at the job's first decrypt: by then the job has imported the store.
 */
import crypto from "node:crypto";
import { syncBuiltinESMExports } from "node:module";

const fault = process.env.ZOLD_STORE_FAULT ?? "";
const orig = { createCipheriv: crypto.createCipheriv, createDecipheriv: crypto.createDecipheriv };

let installed = false;
function wrapStoreTx() {
  installed = true;
  import(new URL("../../services/api/src/store.js", import.meta.url).href).then(({ store }) => {
    const tx = store.tx;
    store.tx = async (fn) => {
      store.tx = tx;
      if (fault === "mutate-before-write") {
        await store.updateShopifyConnection("conn-2", { accessTokenEnc: "changed-by-another-writer" });
        return tx.call(store, fn);
      }
      return tx.call(store, async (t) => {
        await fn(t);
        process.kill(process.pid, "SIGKILL");
      });
    };
  });
}
crypto.createDecipheriv = function (...args) {
  if (!installed && (fault === "mutate-before-write" || fault === "kill-before-commit")) wrapStoreTx();
  return orig.createDecipheriv.apply(crypto, args);
};
const sealAt = /^seal-fails-at:(\d+)$/.exec(fault);
let seals = 0;
crypto.createCipheriv = function (...args) {
  if (sealAt && ++seals === Number(sealAt[1])) throw new Error("injected: this row did not re-encrypt");
  return orig.createCipheriv.apply(crypto, args);
};
syncBuiltinESMExports();
