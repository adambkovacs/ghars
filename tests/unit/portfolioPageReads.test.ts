// @vitest-environment node
import { getFunctionName } from "convex/server";
import type { FunctionReference } from "convex/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as portfolio from "@/convex/portfolio";
import * as reports from "@/convex/reports";
import { FakeConvexDb } from "./fakeConvexDb";

const DAY = 86_400_000;
const START = Date.UTC(2026, 0, 1);
const USER = "user-1";
const OTHER = "user-2";
// Documents one page view may read, whatever the size of the portfolio.
const REPO_PAGE_LIMIT = 80;
const REPORTS_PAGE_LIMIT = 80;

const convex = vi.hoisted(() => {
  process.env.NEXT_PUBLIC_CONVEX_URL = "https://synthetic.convex.cloud";
  process.env.CONVEX_DEPLOYMENT = "synthetic";
  process.env.E2E_TEST_MODE = "false";
  return { run: async (_ref: unknown, _args: unknown): Promise<unknown> => [_ref, _args] };
});

vi.mock("convex/browser", () => ({
  ConvexHttpClient: class {
    query = (ref: unknown, args: unknown) => convex.run(ref, args);
    mutation = (ref: unknown, args: unknown) => convex.run(ref, args);
  },
}));

import { getPortfolioRuntime } from "@/lib/server/portfolio/runtime";

type Handler = { _handler: (ctx: { db: FakeConvexDb }, args: unknown) => Promise<unknown> };
type RepoSeed = {
  fullName: string;
  user?: string | null;
  notes?: number;
  snapshots?: number;
  readme?: boolean;
};

let db: FakeConvexDb;

beforeEach(() => {
  db = new FakeConvexDb();
  convex.run = async (ref, args) => {
    const [file, name] = getFunctionName(ref as FunctionReference<"query">).split(":");
    const functions = { portfolio, reports }[file] as unknown as Record<string, Handler>;
    const result = await functions[name]._handler({ db }, JSON.parse(JSON.stringify(args)));
    return JSON.parse(JSON.stringify(result));
  };
});

afterEach(() => vi.unstubAllGlobals());

function seed(repos: RepoSeed[]) {
  const ids = db.insertMany(
    "repoCatalog",
    repos.map(({ fullName }, index) => ({
      fullName,
      owner: fullName.split("/")[0],
      name: fullName.split("/")[1],
      topics: [],
      stars: index,
      forks: 0,
      openIssues: 0,
      watchers: 0,
      archived: false,
      createdAt: START,
      updatedAt: START,
    }))
  );
  repos.forEach(({ user = USER, notes = 0, snapshots = 0, readme }, index) => {
    const repoId = ids[index];
    if (user) {
      db.insertMany("userRepoStates", [
        { authUserId: user, repoId, state: "saved", starredAt: START + index, tags: [], noteCount: notes },
      ]);
    }
    for (const authUserId of [USER, OTHER]) {
      db.insertMany(
        "userNotes",
        Array.from({ length: notes }, (_, note) => ({
          authUserId,
          repoId,
          body: `${authUserId} note ${note}`,
          createdAt: START + note,
        }))
      );
    }
    db.insertMany(
      "repoSnapshots",
      // Newest capture first, so creation order and capture order disagree.
      Array.from({ length: snapshots }, (_, day) => ({
        repoId,
        capturedAt: START - day * DAY,
        stars: index * 1000 + day,
        forks: 0,
        openIssues: 0,
        momentumScore: day / 100,
      }))
    );
    if (readme) {
      db.insertMany("repoReadmes", [{ repoId, content: `readme ${index}`, fetchedAt: START, updatedAt: START }]);
    }
  });
  return ids;
}

function connect(accessToken?: string) {
  db.insertMany("githubConnections", [
    { authUserId: USER, githubUserId: "1", githubLogin: "octo", accessToken, lastSyncedAt: START, createdAt: 1, updatedAt: 1 },
  ]);
}

function report(period: "weekly" | "monthly", evidenceRepoIds: string[]) {
  db.insertMany("reportSnapshots", [
    {
      authUserId: USER,
      period,
      title: period,
      summary: "summary",
      highlights: [],
      topRepoIds: [],
      sections: [{ id: "s", title: "t", summary: "s", evidenceRepoIds }],
      generatedAt: START,
    },
  ]);
}

async function call<T>(name: string, args: unknown) {
  return (await (portfolio as unknown as Record<string, Handler>)[name]._handler({ db }, args)) as T;
}

/**
 * The repo page as it was built before: load the whole portfolio, then keep one repo. Which catalogue
 * row, README and snapshots win is read from the tables, so it does not depend on the code under test.
 * The repos compared have at most 16 snapshots, so it also does not depend on which 16 a longer
 * history would load.
 */
async function loadWholePortfolio() {
  const { repositories, states, notes, githubLogin } = await getPortfolioRuntime().getSearchModel(USER);
  return (fullName: string) => {
    const lower = fullName.toLowerCase();
    const catalog = db.rows("repoCatalog").filter((row) => String(row.fullName).toLowerCase() === lower);
    const newest = catalog[catalog.length - 1];
    const listed = repositories.find((entry) => entry.id === lower);
    const repo = listed ? { ...listed, fullName: newest.fullName, stargazerCount: newest.stars } : null;
    const readmeRepo = catalog.find((row) => row.fullName === lower) ?? catalog[0];
    const readme = repo && db.rows("repoReadmes").find((row) => row.repoId === readmeRepo._id);

    return {
      hasImport: states.length > 0,
      githubLogin,
      repo,
      state: repo ? states.find((entry) => entry.repoId === lower) ?? null : null,
      notes: repo ? notes.filter((entry) => entry.repoId === lower) : [],
      readme: readme ? { repoId: lower, content: readme.content, fetchedAt: new Date(readme.fetchedAt as number) } : null,
      starHistory: repo
        ? db
            .rows("repoSnapshots")
            .filter((snapshot) => snapshot.repoId === catalog[0]._id)
            .sort((left, right) => Number(left.capturedAt) - Number(right.capturedAt))
            .slice(-10)
            .map((snapshot) => ({
              capturedAt: new Date(Number(snapshot.capturedAt)),
              stars: snapshot.stars,
              momentumScore: snapshot.momentumScore ?? null,
            }))
        : [],
    };
  };
}

async function repoPage(fullName: string) {
  const [owner, name] = fullName.split("/");
  return await getPortfolioRuntime().getRepoDetailModel(USER, owner, name);
}

async function docsRead(action: () => Promise<unknown>) {
  const before = db.docsRead;
  await action();
  return db.docsRead - before;
}

const starName = (index: number) =>
  index % 3 === 0 ? `OwnerName${index}/RepoName${index}` : `ownername${index}/reponame${index}`;
const portfolioOf = (stars: number) =>
  Array.from({ length: stars }, (_, index) => ({ fullName: starName(index), snapshots: 20, readme: index % 2 === 0 }));

describe("repo page", () => {
  it.each([30, 300, 1500])("reads a bounded number of documents with %i stars", async (stars) => {
    seed(portfolioOf(stars));
    connect();

    for (const name of [starName(21), starName(20), starName(21).toLowerCase(), "nobody/missing"]) {
      expect(await docsRead(() => repoPage(name)), name).toBeLessThanOrEqual(REPO_PAGE_LIMIT);
    }
  });

  it("stays bounded, and shows the README, when the first view of a mixed-case repo fetches it", async () => {
    seed(portfolioOf(300));
    connect("synthetic");
    vi.stubGlobal("fetch", async () => new Response("# Title\n\nFetched on demand."));

    let page: Awaited<ReturnType<typeof repoPage>> | undefined;
    const docs = await docsRead(async () => {
      page = await repoPage("OwnerName21/RepoName21");
    });

    expect(docs).toBeLessThanOrEqual(REPO_PAGE_LIMIT);
    expect(page?.readme?.content).toContain("Fetched on demand.");
    expect(page?.repo?.readmeFetchedAt).toBeInstanceOf(Date);
    expect(db.rows("repoReadmes").filter((row) => String(row.content).includes("Fetched"))).toHaveLength(1);
  });

  it("matches the whole-portfolio model", async () => {
    seed([
      { fullName: "OwnerName1/RepoName1", notes: 2, snapshots: 3, readme: true },
      { fullName: "plain/lower", snapshots: 16 },
      { fullName: "Busy/Notes", notes: 400, snapshots: 5 },
      { fullName: "quiet/no-snapshots", readme: true },
      { fullName: "Someone/Else", user: OTHER, notes: 1, snapshots: 2, readme: true },
      { fullName: "nobody/starred", user: null },
    ]);
    connect();
    const before = await loadWholePortfolio();

    for (const name of [
      "OwnerName1/RepoName1",
      "ownername1/reponame1",
      "OWNERNAME1/REPONAME1",
      "plain/lower",
      "Plain/Lower",
      "Busy/Notes",
      "quiet/no-snapshots",
      "Someone/Else",
      "nobody/starred",
      "ownername1/reponame",
      "ownername1/reponame11",
      "missing/repo",
      "",
    ]) {
      expect(await repoPage(name), name).toEqual(before(name));
    }
  });

  it("matches the whole-portfolio model for every casing in a crowded catalogue", async () => {
    let random = 7;
    const next = (limit: number) => (random = (random * 48271) % 2147483647) % limit;
    const word = () => Array.from({ length: 1 + next(2) }, () => "aAbB-1"[next(6)]).join("");
    const names = [...new Set(Array.from({ length: 120 }, () => `${word()}/${word()}`))];
    seed(
      names.map((fullName) => ({
        fullName,
        user: [USER, USER, OTHER, null][next(4)],
        notes: next(3),
        snapshots: Math.min(next(20), 16),
        readme: next(2) === 0,
      }))
    );
    const before = await loadWholePortfolio();

    for (const name of [...names, ...Array.from({ length: 40 }, () => `${word()}/${word()}`)]) {
      expect(await repoPage(name), name).toEqual(before(name));
    }
  });

  it("tells an empty account from a missing repo", async () => {
    seed([{ fullName: "Someone/Else", user: OTHER }]);
    expect((await repoPage("Someone/Else")).hasImport).toBe(false);

    seed([{ fullName: "mine/repo" }]);
    expect(await repoPage("Someone/Else")).toMatchObject({ hasImport: true, repo: null, state: null });
  });
});

describe("narrowed lists", () => {
  it("return only rows the full list already returns for the same user", async () => {
    seed([
      { fullName: "OwnerName1/RepoName1", notes: 2 },
      { fullName: "plain/lower", notes: 3 },
      { fullName: "Someone/Else", user: OTHER, notes: 1 },
    ]);
    type Row = { repoFullName: string };
    const allStates = await call<Row[]>("listUserRepoStates", { authUserId: USER });
    const allNotes = await call<Row[]>("listUserNotes", { authUserId: USER });
    const only = (rows: Row[], name: string) => rows.filter((row) => row.repoFullName === name);

    expect(
      await call("listUserRepoStates", { authUserId: USER, repoFullNames: ["ownername1/reponame1", "someone/else"] })
    ).toEqual(only(allStates, "OwnerName1/RepoName1"));
    expect(await call("listUserRepoStates", { authUserId: USER, repoFullNames: [] })).toEqual([]);
    expect(await call("listUserRepoStates", { authUserId: USER, limit: 1 })).toEqual(allStates.slice(0, 1));
    expect(await call("listUserNotes", { authUserId: USER, repoFullName: "ownername1/reponame1" })).toEqual(
      only(allNotes, "OwnerName1/RepoName1")
    );
    expect(await call("listUserNotes", { authUserId: USER, repoFullName: "missing/repo" })).toEqual([]);
  });
});

describe("reports page", () => {
  it.each([30, 300, 1500])("reads a bounded number of documents with %i stars", async (stars) => {
    seed(portfolioOf(stars));
    connect();
    report("weekly", [21, 20, 3, 4].map((index) => starName(index).toLowerCase()));
    report("monthly", [21, 6].map((index) => starName(index).toLowerCase()));

    expect(await docsRead(() => getPortfolioRuntime().getReportsModel(USER))).toBeLessThanOrEqual(REPORTS_PAGE_LIMIT);
  });

  it("names the evidence repos exactly as the portfolio stores them", async () => {
    seed([
      { fullName: "OwnerName1/RepoName1" },
      { fullName: "plain/lower" },
      { fullName: "Someone/Else", user: OTHER },
    ]);
    connect();
    report("weekly", ["plain/lower", "gone/repo", "ownername1/reponame1", "someone/else"]);
    report("monthly", ["OwnerName1/RepoName1"]);

    const model = await getPortfolioRuntime().getReportsModel(USER);

    expect(model).toMatchObject({ hasImport: true, githubLogin: "octo", lastSyncedAt: new Date(START) });
    expect(model.reports.map((entry) => [entry.period, entry.sections[0].evidenceRepoNames])).toEqual([
      ["monthly", []],
      ["weekly", ["plain/lower", "OwnerName1/RepoName1"]],
    ]);
  });

  it("reports whether anything was imported when there are no reports yet", async () => {
    expect(await getPortfolioRuntime().getReportsModel(USER)).toMatchObject({ hasImport: false, reports: [] });
    seed([{ fullName: "mine/repo" }]);
    expect(await getPortfolioRuntime().getReportsModel(USER)).toMatchObject({ hasImport: true, reports: [] });
  });
});

describe("Convex functions deployed before the narrowing arguments existed", () => {
  it.each([
    ["a development deployment", "ArgumentValidationError: Object contains extra field `repoFullNames` that is not in the validator."],
    ["a production deployment", "[Request ID: 0123456789abcdef] Server Error"],
  ])("still show the same repo and reports pages on %s", async (_label, message) => {
    seed([
      { fullName: "OwnerName1/RepoName1", notes: 2, snapshots: 3, readme: true },
      { fullName: "plain/lower", notes: 1, snapshots: 16 },
      { fullName: "Someone/Else", user: OTHER, notes: 1, snapshots: 2 },
    ]);
    connect();
    report("weekly", ["plain/lower", "ownername1/reponame1", "someone/else"]);
    const names = ["OwnerName1/RepoName1", "ownername1/reponame1", "plain/lower", "Someone/Else", "missing/repo"];
    const pages = async () => ({
      repos: await Promise.all(names.map(repoPage)),
      reports: await getPortfolioRuntime().getReportsModel(USER),
    });
    const expected = await pages();

    // An older function rejects a call that carries an argument it does not declare.
    const current = convex.run;
    let rejected = 0;
    convex.run = async (ref, args) => {
      const sent = JSON.parse(JSON.stringify(args)) as Record<string, unknown>;
      const added: Record<string, string[]> = {
        "portfolio:listUserRepoStates": ["repoFullNames", "limit"],
        "portfolio:listUserNotes": ["repoFullName"],
      };
      if (added[getFunctionName(ref as FunctionReference<"query">)]?.some((key) => key in sent)) {
        rejected += 1;
        throw new Error(message);
      }
      return await current(ref, args);
    };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    expect(await pages()).toEqual(expected);
    expect(rejected).toBeGreaterThan(0);
    expect(warn).toHaveBeenCalledTimes(rejected);
    warn.mockRestore();
  });
});
