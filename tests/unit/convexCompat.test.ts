// @vitest-environment node
import { ConvexError } from "convex/values";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { queryWithOlderShape } from "@/lib/server/portfolio/convexCompat";

const older = vi.fn(async () => "older rows");

beforeEach(() => {
  older.mockClear();
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

it("uses the newer call when the deployed function accepts it", async () => {
  expect(await queryWithOlderShape(async () => "newer rows", older)).toBe("newer rows");
  expect(older).not.toHaveBeenCalled();
});

it.each([
  ["a development deployment", "ArgumentValidationError: Object contains extra field `limit` that is not in the validator."],
  ["a production deployment", "[Request ID: 0123456789abcdef] Server Error"],
])("falls back to the older call when %s rejects the newer one", async (_label, message) => {
  const newer = vi.fn(async () => Promise.reject(new Error(message)));
  expect(await queryWithOlderShape(newer, older)).toBe("older rows");
  expect(newer).toHaveBeenCalledTimes(1);
  expect(older).toHaveBeenCalledTimes(1);
});

it("does not retry an application error", async () => {
  const failure = new ConvexError("not allowed");
  await expect(queryWithOlderShape(async () => Promise.reject(failure), older)).rejects.toBe(failure);
  expect(older).not.toHaveBeenCalled();
});

it("reports the older call's failure when both fail", async () => {
  const failure = new Error("fetch failed");
  await expect(
    queryWithOlderShape(
      async () => Promise.reject(new Error("fetch failed")),
      async () => Promise.reject(failure)
    )
  ).rejects.toBe(failure);
});
