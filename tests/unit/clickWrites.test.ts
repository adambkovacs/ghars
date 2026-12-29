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

async function seed(input: { stars: number; days: number; lastDay?: number; watching?: number }) {
  tables = {};
  count = { reads: 0, writes: {} };
  const lastDay = input.lastDay ?? TODAY;
  for (let index = 0; index < input.stars; index += 1) {
    const fullName = nameOf(index);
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
afterEach(() => {
  vi.useRealTimers();
});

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
    expect(rows("repoSnapshots")).toEqual(snapshotsBefore);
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
