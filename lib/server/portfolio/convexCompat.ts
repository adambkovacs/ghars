import { ConvexError } from "convex/values";

/**
 * Runs a query with its newer, narrower arguments, and falls back to the older call shape.
 *
 * Convex functions deploy separately from the web app, and a function rejects an argument it does
 * not declare. A production deployment reports that only as a generic "Server Error", so the
 * rejection cannot be told apart by its wording. Any failure except an application error is
 * therefore retried once with `older`, the call every deployed version accepts, and the caller
 * narrows that result itself: slower, same rows. Use it for read-only queries only.
 */
export async function queryWithOlderShape<T>(newer: () => Promise<T>, older: () => Promise<T>): Promise<T> {
  try {
    return await newer();
  } catch (error) {
    if (error instanceof ConvexError) {
      throw error;
    }
    console.warn("Convex query failed with its newer arguments; retrying the older call.", error);
    return await older();
  }
}
