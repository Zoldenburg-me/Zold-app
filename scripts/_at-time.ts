/**
 * Run `fn` with the clock set back to `iso`: a store write inside it stamps
 * `updatedAt` (and any other "now") at that time. For arranging a row that
 * went stale, which no store method writes. Only `new Date()` and
 * `Date.now()` move; keep `fn` to the store calls that need the old time.
 */
export async function atTime<T>(iso: string, fn: () => Promise<T>): Promise<T> {
  const Real = Date;
  const offset = Real.now() - Real.parse(iso);
  class Past extends Real {
    constructor(...args: unknown[]) {
      if (args.length) super(...(args as [string]));
      else super(Real.now() - offset);
    }
    static now() {
      return Real.now() - offset;
    }
  }
  globalThis.Date = Past as DateConstructor;
  try {
    return await fn();
  } finally {
    globalThis.Date = Real;
  }
}
