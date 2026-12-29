// @vitest-environment node
import { getFunctionName } from "convex/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PortfolioEvent, RepoCatalog, RepoSnapshotDaily, UserRepoState } from "@/lib/domain/types";

// Runs the real runtime and the real Convex handlers on a small in-memory table store that counts
// the documents each click reads and writes.
type Doc = Record<string, unknown> & { _id: string };
type Handler = { _handler: (ctx: unknown, args: unknown) => Promise<unknown> };

const db = vi.hoisted(() => {
  process.env.NEXT_PUBLIC_CONVEX_URL = "https://synthetic.convex.cloud";
  process.env.CONVEX_DEPLOYMENT = "synthetic";
  return { call: null as unknown as (ref: unknown, args: unknown) => Promise<unknown> };
});

vi.mock("convex/browser", () => ({
  ConvexHttpClient: class {
    query = (ref: unknown, args: unknown) => db.call(ref, args);
    mutation = (ref: unknown, args: unknown) => db.call(ref, args);
  },
}));

const getRepo = vi.hoisted(() => vi.fn());
const listStarred = vi.hoisted(() => vi.fn());
vi.mock("../../lib/adapters/github/githubApiGateway", () => ({
  GitHubApiGateway: class {
    getRepo = getRepo;
    listStarred = listStarred;
    getReadme = async () => null;
  },
}));

import * as github from "@/convex/github";
import * as portfolio from "@/convex/portfolio";
import * as reports from "@/convex/reports";
import { buildDerivedArtifacts } from "@/lib/server/portfolio/artifacts";
import { getPortfolioRuntime } from "@/lib/server/portfolio/runtime";

const USER = "u1";
const DAY = 86_400_000;
const NOW = Date.UTC(2026, 5, 15, 9);
const TODAY = Date.UTC(2026, 5, 15);
const nameOf = (index: number) => (index % 3 === 0 ? `Owner${index}/Repo${index}` : `owner${index}/repo${index}`);

let tables: Record<string, Doc[]>;
let count: { reads: number; writes: Record<string, number> };
const rows = (table: string) => (tables[table] ??= []);

function query(table: string, filters: [string, unknown, "gte"?][] = [], sortKey = "_seq", descending = false) {
  const order = (a: Doc, b: Doc) => (a[sortKey] === b[sortKey] ? 0 : a[sortKey]! < b[sortKey]! ? -1 : 1);
  const run = (limit = Infinity) => {
    const found = rows(table)
      .filter((row) => filters.every(([key, value, gte]) => (gte ? String(row[key]) >= String(value) : row[key] === value)))
      .sort((a, b) => order(a, b) * (descending ? -1 : 1))
      .slice(0, limit);
    count.reads += found.length;
    return structuredClone(found);
  };
  return {
    withIndex(index: string, build: (q: unknown) => unknown) {
      const eq: [string, unknown, "gte"?][] = [];
      const q = {
        eq: (key: string, value: unknown) => (eq.push([key, value]), q),
        gte: (key: string, value: unknown) => (eq.push([key, value, "gte"]), q),
      };
      build(q);
      return query(table, eq, index.endsWith("_capturedAt") ? "capturedAt" : index === "by_fullName" ? "fullName" : "_seq", descending);
    },
    order: (direction: string) => query(table, filters, sortKey, direction === "desc"),
    collect: async () => run(),
    take: async (limit: number) => run(limit),
    first: async () => run(1)[0] ?? null,
    unique: async () => run()[0] ?? null,
  };
}

let sequence = 0;
const wrote = (table: string) => (count.writes[table] = (count.writes[table] ?? 0) + 1);
const ctx = {
  db: {
    query: (table: string) => query(table),
    get: async (id: string) => {
      count.reads += 1;
      return structuredClone(rows(id.split(":")[0]).find((row) => row._id === id) ?? null);
    },
    insert: async (table: string, value: object) => {
      wrote(table);
      sequence += 1;
      const _id = `${table}:${sequence}`;
      rows(table).push({ ...structuredClone(value), _id, _seq: sequence });
      return _id;
    },
    patch: async (id: string, value: object) => {
      wrote(id.split(":")[0]);
      Object.assign(rows(id.split(":")[0]).find((row) => row._id === id)!, structuredClone(value));
    },
  },
};
const modules = { portfolio, reports } as unknown as Record<string, Record<string, Handler>>;
db.call = (ref, args) => {
  const [file, name] = getFunctionName(ref as Parameters<typeof getFunctionName>[0]).split(":");
  return modules[file][name]._handler(ctx, args);
};

async function seed(input: {
  stars: number; days: number; lastDay?: number; watching?: number; name?: (index: number) => string;
}) {
  tables = {};
  count = { reads: 0, writes: {} };
  const lastDay = input.lastDay ?? TODAY;
  for (let index = 0; index < input.stars; index += 1) {
    const fullName = (input.name ?? nameOf)(index);
    const [owner, name] = fullName.split("/");
    const repoId = await ctx.db.insert("repoCatalog", {
      fullName, owner, name, topics: [index % 2 ? "ai" : "cli"], primaryLanguage: "Go",
      stars: 1000 + index, forks: index, openIssues: 3, watchers: 1, archived: false,
      pushedAt: NOW - DAY, createdAt: 1, updatedAt: 1,
    });
    await ctx.db.insert("userRepoStates", {
      authUserId: USER, repoId, state: index < (input.watching ?? 0) ? "watching" : "saved",
      starredAt: NOW - 90 * DAY, lastTouchedAt: NOW - DAY, tags: [], noteCount: 0, createdAt: 1, updatedAt: 1,
    });
    for (let day = input.days - 1; day >= 0; day -= 1) {
      await ctx.db.insert("repoSnapshots", {
        repoId, capturedAt: lastDay - day * DAY, stars: 1000 + index - day * (2 + (index % 5)),
        forks: index, openIssues: 3, pushedAt: NOW - DAY, momentumScore: 0.7,
      });
    }
  }
  await ctx.db.insert("githubConnections", {
    authUserId: USER, githubUserId: USER, githubLogin: "synthetic", accessToken: "synthetic", scopes: [],
    lastSyncedAt: NOW - 3_600_000, createdAt: 1, updatedAt: 1,
  });
  count = { reads: 0, writes: {} };
}

// What the report builder gives when it is handed the full stored history.
async function reportsFromFullHistory() {
  const catalog = new Map(rows("repoCatalog").map((row) => [row._id, row]));
  const idOf = (row: Doc) => String(catalog.get(String(row.repoId))!.fullName).toLowerCase();
  const date = (value: unknown) => (value ? new Date(Number(value)) : null);
  const built = await buildDerivedArtifacts({
    userId: USER,
    githubLogin: "synthetic",
    lastSyncedAt: date(rows("githubConnections")[0].lastSyncedAt),
    repositories: rows("repoCatalog").map((row) => ({
      id: String(row.fullName).toLowerCase(), fullName: row.fullName, topics: row.topics,
      language: row.primaryLanguage, stargazerCount: row.stars, forksCount: row.forks,
      openIssuesCount: row.openIssues, pushedAt: date(row.pushedAt), archived: false, lastReleaseAt: null,
    })) as unknown as RepoCatalog[],
    states: rows("userRepoStates").map((row) => ({
      ...row, userId: USER, repoId: idOf(row), starredAt: date(row.starredAt), lastTouchedAt: date(row.lastTouchedAt),
    })) as unknown as UserRepoState[],
    notes: rows("userNotes").map((row) => ({ repoId: idOf(row) })) as never,
    events: rows("portfolioEvents").map((row) => ({
      repoId: idOf(row), type: row.type, occurredAt: date(row.createdAt),
    })) as unknown as PortfolioEvent[],
    existingSnapshots: rows("repoSnapshots").map((row) => ({
      repoId: idOf(row), snapshotDate: date(row.capturedAt), stargazersCount: row.stars, forksCount: row.forks,
    })) as unknown as RepoSnapshotDaily[],
  });
  return built.reports.map(({ period, summary, sections }) => ({ period, summary, sections }));
}
const storedReports = () =>
  rows("reportSnapshots").map(({ period, summary, sections }) => ({ period, summary, sections }));

const click = (index: number) =>
  getPortfolioRuntime().changeRepoState({ userId: USER, repoFullName: nameOf(index), nextState: "started" });
const note = (index: number) =>
  getPortfolioRuntime().addNote({ userId: USER, repoFullName: nameOf(index), content: "try this" });
const priorityCron = () =>
  (github.refreshConnectedPortfolios as unknown as Handler)._handler(
    { runQuery: db.call, runMutation: db.call },
    { mode: "priority" }
  );

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
  getRepo.mockImplementation(async (fullName: string) => ({
    id: fullName.toLowerCase(), fullName, owner: fullName.split("/")[0], name: fullName.split("/")[1],
    description: "", topics: ["ai"], language: "Go", stargazerCount: 5000, forksCount: 7, openIssuesCount: 3,
    pushedAt: new Date(NOW), archived: false, lastReleaseAt: null,
  }));
});
const runFunction = db.call;
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  db.call = runFunction;
});

/** Lists the arguments of every call to one Convex function. `before` runs first and may throw. */
function intercept<Args>(name: string, before?: (args: Args, call: number) => void) {
  const sent: Args[] = [];
  db.call = (ref, args) => {
    if (getFunctionName(ref as Parameters<typeof getFunctionName>[0]) !== name) {
      return runFunction(ref, args);
    }
    sent.push(structuredClone(args) as Args);
    before?.(args as Args, sent.length);
    return runFunction(ref, args);
  };
  return sent;
}
type SaveArgs = { snapshots: { repoFullName: string }[] };
const importAll = async () => {
  const edges = await Promise.all(
    rows("repoCatalog").map(async (row) => ({ repo: await getRepo(String(row.fullName)), starredAt: new Date(NOW - 90 * DAY) }))
  );
  listStarred.mockResolvedValue({ edges, nextCursor: null });
  return await getPortfolioRuntime().importPortfolio({
    userId: USER, githubUserId: USER, githubLogin: "synthetic", accessToken: "synthetic",
  });
};

describe("what a click costs", () => {
  it.each([12, 60])("a state click writes the state, the event and two reports at %i stars", async (stars) => {
    await seed({ stars, days: 3 });
    await click(4);
    expect(count.writes).toEqual({ userRepoStates: 1, portfolioEvents: 1, reportSnapshots: 2 });
  });

  it.each([12, 60])("a note writes no snapshot rows at %i stars", async (stars) => {
    await seed({ stars, days: 3 });
    await note(4);
    expect(count.writes).toEqual({ userNotes: 1, userRepoStates: 2, portfolioEvents: 1, reportSnapshots: 2 });
  });

  it("a click reads the same number of documents however long the history is", async () => {
    await seed({ stars: 12, days: 2 });
    await click(4);
    const shortHistory = count.reads;
    await seed({ stars: 12, days: 16 });
    await click(4);
    expect(count.reads).toBe(shortHistory);
  });
});

describe("what a click leaves behind", () => {
  it.each([
    ["the sync day has a snapshot", TODAY],
    ["the sync day has no snapshot yet", TODAY - DAY],
  ])("stores the state, the event and the full-history reports when %s", async (_label, lastDay) => {
    await seed({ stars: 12, days: 5, lastDay });
    const snapshotsBefore = structuredClone(rows("repoSnapshots"));
    await click(3);

    const repoId = rows("repoCatalog").find((row) => row.fullName === nameOf(3))!._id;
    expect(rows("userRepoStates").find((row) => row.repoId === repoId)).toMatchObject({
      state: "started", lastTouchedAt: NOW,
    });
    expect(rows("portfolioEvents")).toMatchObject([
      { repoId, type: "state_changed", metadata: { from: "saved", to: "started" }, createdAt: NOW },
    ]);
    expect(storedReports()).toEqual(await reportsFromFullHistory());
    expect(storedReports()[0].summary).toContain("1 started");
    // Stored snapshots are never rewritten. A sync day that has none gets one per repo, once.
    expect(rows("repoSnapshots").slice(0, snapshotsBefore.length)).toEqual(snapshotsBefore);
    expect(rows("repoSnapshots")).toHaveLength(snapshotsBefore.length + (lastDay === TODAY ? 0 : 12));
  });
});

describe("a sync that saved the catalogue but not every snapshot", () => {
  it("is completed by the next click, which then writes no snapshot again", async () => {
    await seed({ stars: 12, days: 3 });
    const kept = rows("repoSnapshots").filter((row) => row.capturedAt !== TODAY || Number(row.stars) % 4 === 0);
    const missing = rows("repoSnapshots").length - kept.length;
    tables.repoSnapshots = structuredClone(kept);
    expect(missing).toBeGreaterThan(0);

    await click(3);
    expect(count.writes.repoSnapshots).toBe(missing);
    expect(snapshotsOn(TODAY).map((row) => row.stars).sort()).toEqual(Array.from({ length: 12 }, (_, index) => 1000 + index));
    expect(rows("repoSnapshots").slice(0, kept.length)).toEqual(kept);
    expect(storedReports()).toEqual(await reportsFromFullHistory());

    count = { reads: 0, writes: {} };
    await click(4);
    expect(count.writes.repoSnapshots).toBeUndefined();
  });

  it("does not fail the click when the fill-in cannot be saved", async () => {
    await seed({ stars: 12, days: 3, lastDay: TODAY - DAY });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    intercept<SaveArgs>("portfolio:saveRepoSnapshots", () => {
      throw new Error("[Request ID: 0123456789abcdef] Server Error");
    });

    await expect(click(3)).resolves.toMatchObject({ state: "started" });

    expect(count.writes).toEqual({ userRepoStates: 1, portfolioEvents: 1, reportSnapshots: 2 });
    expect(storedReports()).toEqual(await reportsFromFullHistory());
    expect(snapshotsOn(TODAY)).toHaveLength(0);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["the next click", () => click(3)],
    ["the same sync run again", importAll],
  ])("is completed by %s after the connection dropped part way through the save", async (_label, repair) => {
    await seed({ stars: 120, days: 2, lastDay: TODAY - DAY });
    intercept<SaveArgs>("portfolio:saveRepoSnapshots", (_args, call) => {
      if (call === 2) throw new TypeError("fetch failed");
    });
    await expect(importAll()).rejects.toThrow("fetch failed");
    expect(snapshotsOn(TODAY).length).toBeGreaterThan(0);
    expect(snapshotsOn(TODAY).length).toBeLessThan(120);

    db.call = runFunction;
    await repair();
    expect(snapshotsOn(TODAY).map((row) => row.stars)).toEqual(Array(120).fill(5000));
    expect(rows("repoSnapshots")).toHaveLength(360);
  });
});

describe("saving snapshots for a large account", () => {
  // One mutation looks every repo up by name, so its size must not grow with the account.
  const MOST_PER_CALL = 50;

  it("an import of 1,000 repos under one owner saves them in bounded calls and misses none", async () => {
    await seed({ stars: 1000, days: 0, name: (index) => `BigOwner/Repo${index}` });
    const saves = intercept<SaveArgs>("portfolio:saveRepoSnapshots");
    await importAll();
    expect(saves).toHaveLength(20);
    expect(Math.max(...saves.map((save) => save.snapshots.length))).toBeLessThanOrEqual(MOST_PER_CALL);
    expect(new Set(saves.flatMap((save) => save.snapshots.map((snapshot) => snapshot.repoFullName))).size).toBe(1000);
    expect(snapshotsOn(TODAY)).toHaveLength(1000);
  });

  it("the first refresh of a day saves them in bounded calls and misses none", async () => {
    await seed({ stars: 230, days: 1, lastDay: TODAY - DAY, watching: 2 });
    const saves = intercept<SaveArgs>("portfolio:saveRepoSnapshots");
    await priorityCron();
    expect(saves.map((save) => save.snapshots.length)).toEqual([50, 50, 50, 50, 30]);
    expect(snapshotsOn(TODAY)).toHaveLength(230);
  });
});

describe("Convex functions deployed before a click could ask for two snapshots per repo", () => {
  it.each([
    ["a development deployment", "ArgumentValidationError: Object contains extra field `limitPerRepo` that is not in the validator."],
    ["a production deployment", "[Request ID: 0123456789abcdef] Server Error"],
  ])("still store the click and the same reports on %s", async (_label, message) => {
    await seed({ stars: 12, days: 5 });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    // An older function rejects a call that carries an argument it does not declare.
    const lists = intercept<{ limitPerRepo?: number }>("portfolio:listRepoSnapshotsByFullNames", (args) => {
      if ("limitPerRepo" in JSON.parse(JSON.stringify(args))) throw new Error(message);
    });

    await click(3);

    expect(lists.map((args) => "limitPerRepo" in args)).toEqual([true, false]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(count.writes).toEqual({ userRepoStates: 1, portfolioEvents: 1, reportSnapshots: 2 });
    expect(storedReports()).toEqual(await reportsFromFullHistory());
    expect(storedReports()[0].summary).toContain("1 started");
  });
});

const snapshotsOn = (day: number) => rows("repoSnapshots").filter((row) => row.capturedAt === day);

it("an import still gives every repo a snapshot on a day that has none", async () => {
  await seed({ stars: 12, days: 3, lastDay: TODAY - DAY });
  const names = rows("repoCatalog").map((row) => String(row.fullName));
  const edges = await Promise.all(
    names.map(async (fullName) => ({ repo: await getRepo(fullName), starredAt: new Date(NOW - 90 * DAY) }))
  );
  listStarred.mockResolvedValue({ edges, nextCursor: null });
  await getPortfolioRuntime().importPortfolio({
    userId: USER, githubUserId: USER, githubLogin: "synthetic", accessToken: "synthetic",
  });
  expect(snapshotsOn(TODAY).map((row) => row.stars)).toEqual(Array(12).fill(5000));
});

describe("what the priority refresh writes", () => {

  it.each([12, 60])("rewrites only the snapshots that changed at %i stars", async (stars) => {
    await seed({ stars, days: 3, watching: 2 });
    await priorityCron();
    expect(count.writes.repoSnapshots).toBe(2);
    expect(snapshotsOn(TODAY).filter((row) => row.stars === 5000)).toHaveLength(2);
    expect(storedReports()).toEqual(await reportsFromFullHistory());
  });

  it("still gives every repo a snapshot on a day that has none", async () => {
    await seed({ stars: 12, days: 3, lastDay: TODAY - DAY, watching: 2 });
    await priorityCron();
    expect(snapshotsOn(TODAY)).toHaveLength(12);
    expect(storedReports()).toEqual(await reportsFromFullHistory());
  });
});
