/**
 * Run the one-off Monerium minimisation (minimise-monerium.ts) on the store
 * the deployment uses, with its environment (DATABASE_URL, TRANSF_DATA_DIR):
 *
 *   npm run monerium:minimise
 *
 * Prints counts only, never a row. Take a backup first (the host's dump):
 * what it removes is not kept anywhere.
 */
import { initStore, store } from "../store.js";
import { minimiseStoredMonerium } from "./minimise-monerium.js";
import { describeCause } from "../http/log-cause.js";

try {
  await initStore();
  const { checked, changed } = await minimiseStoredMonerium(store);
  console.log(`monerium:minimise: ${checked} rows with a Monerium connection, ${changed} rewritten`);
  process.exit(0);
} catch (err) {
  console.error(`monerium:minimise failed: ${describeCause(err)}`);
  process.exit(1);
}
