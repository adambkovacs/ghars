import { getFunctionName } from "convex/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { refreshConnectedPortfolios } from "../../convex/github";
import { REPO_BATCH_SIZE } from "../../lib/adapters/github/githubApiGateway";

// One "truth" per repo, rendered in both shapes GitHub documents: the REST repo and release
// objects, and the GraphQL Repository object. No real GitHub response is recorded here.
type Truth = {
  fullName: string; // the name the user's portfolio stores
  currentFullName?: string; // set when the repo was renamed or transferred
  gone?: boolean; // deleted, or private and no longer visible to this token
  description?: string | null;
  homepage?: string | null;
  topics?: string[];
  language?: string | null;
  stars?: number;
  forks?: number;
  issues?: number;
  pullRequests?: number;
  pushedAt?: string | null;
  archived?: boolean;
  fork?: boolean;
  release?: string | null;
};

type Row = Record<string, unknown>;
type Call = { fn: string; args: Row };
type Reply = { status?: number; headers?: Record<string, string>; body?: unknown };
type GraphqlMode = "ok" | ((aliases: string[], names: string[]) => Reply | Promise<Reply>);

const NOW = new Date("2026-12-29T12:00:00.000Z");
const USER = "user-1";
const names = (truth: Truth) => (truth.currentFullName ?? truth.fullName).split("/");

function restRepo(truth: Truth) {
  return {
    full_name: truth.currentFullName ?? truth.fullName,
    name: names(truth)[1],
    owner: { login: names(truth)[0] },
    description: truth.description ?? null,
    html_url: `https://github.com/${truth.currentFullName ?? truth.fullName}`,
    homepage: truth.homepage ?? null,
    topics: truth.topics ?? [],
    language: truth.language ?? null,
    stargazers_count: truth.stars ?? 10,
    forks_count: truth.forks ?? 2,
    // REST counts open pull requests as open issues.
    open_issues_count: (truth.issues ?? 0) + (truth.pullRequests ?? 0),
    pushed_at: truth.pushedAt ?? null,
    archived: truth.archived ?? false,
    fork: truth.fork ?? false,
    created_at: "2020-01-02T03:04:05Z",
    updated_at: "2026-12-01T00:00:00Z",
  };
}

function graphqlRepo(truth: Truth) {
  return {
    nameWithOwner: truth.currentFullName ?? truth.fullName,
    name: names(truth)[1],
    owner: { login: names(truth)[0] },
    description: truth.description ?? null,
    homepageUrl: truth.homepage ?? null,
    repositoryTopics: {
      pageInfo: { hasNextPage: false },
      nodes: (truth.topics ?? []).map((name) => ({ topic: { name } })),
    },
    primaryLanguage: truth.language ? { name: truth.language } : null,
    stargazerCount: truth.stars ?? 10,
    forkCount: truth.forks ?? 2,
    issues: { totalCount: truth.issues ?? 0 },
    pullRequests: { totalCount: truth.pullRequests ?? 0 },
    pushedAt: truth.pushedAt ?? null,
    isArchived: truth.archived ?? false,
    isFork: truth.fork ?? false,
    createdAt: "2020-01-02T03:04:05Z",
    updatedAt: "2026-12-01T00:00:00Z",
    latestRelease: truth.release ? { publishedAt: truth.release } : null,
  };
}

function setup(truths: Truth[], graphql: GraphqlMode, users = [USER]) {
  const byName = new Map(truths.map((truth) => [truth.fullName.toLowerCase(), truth]));
  const catalog = new Map<string, Row>();
  const requests: string[] = [];
  const queries: Call[] = [];
  const mutations: Call[] = [];
  const json = (reply: Reply) =>
    new Response(reply.body === undefined ? "" : JSON.stringify(reply.body), {
      status: reply.status ?? 200,
      headers: reply.headers,
    });

  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const revoked = String(new Headers(init?.headers).get("Authorization")).includes("revoked");

    if (url.endsWith("/graphql")) {
      requests.push("graphql");
      if (revoked) {
        return json({ status: 401, body: { message: "Bad credentials" } });
      }
      const variables = JSON.parse(String(init?.body)).variables as Record<string, string>;
      const aliases = Object.keys(variables)
        .filter((key) => key.startsWith("o"))
        .map((key) => `r${key.slice(1)}`);
      const requested = aliases.map((alias) => `${variables[`o${alias.slice(1)}`]}/${variables[`n${alias.slice(1)}`]}`);
      if (graphql !== "ok") {
        return json(await graphql(aliases, requested));
      }
      const data: Row = {};
      const errors: Row[] = [];
      aliases.forEach((alias, index) => {
        const truth = byName.get(requested[index].toLowerCase());
        if (!truth || truth.gone) {
          data[alias] = null;
          errors.push({ type: "NOT_FOUND", path: [alias], message: "Could not resolve to a Repository." });
        } else {
          data[alias] = graphqlRepo(truth);
        }
      });
      return json({ body: errors.length ? { data, errors } : { data } });
    }

    const [, fullName, rest] = url.match(/\/repos\/([^/]+\/[^/]+)(\/.*)?$/) ?? [];
    const truth = byName.get(String(fullName).toLowerCase());
    requests.push(rest === "/readme" ? "readme" : rest === "/releases/latest" ? "release" : "repo");
    if (revoked) {
      return json({ status: 401, body: { message: "Bad credentials" } });
    }
    if (!truth || truth.gone) {
      return json({ status: 404, body: { message: "Not Found" } });
    }
    if (rest === "/readme") {
      return new Response(`# ${truth.fullName}\n\nA README long enough to make a meaningful first paragraph.`);
    }
    if (rest === "/releases/latest") {
      return truth.release ? json({ body: { published_at: truth.release } }) : json({ status: 404, body: {} });
    }
    return json({ body: restRepo(truth) });
  });

  const ctx = {
    runQuery: async (ref: unknown, args: Row) => {
      const fn = getFunctionName(ref as Parameters<typeof getFunctionName>[0]);
      queries.push({ fn, args });
      switch (fn) {
        case "portfolio:listGitHubConnectionsWithAccessToken":
          return users.map((authUserId) => ({
            authUserId,
            githubUserId: authUserId,
            githubLogin: authUserId,
            accessToken: authUserId.startsWith("revoked") ? "revoked" : "synthetic",
          }));
        case "portfolio:listUserRepoStates":
          return truths.map((truth, index) => ({
            repoFullName: truth.fullName,
            state: index % 2 ? "started" : "watching",
            starredAt: NOW.getTime() - index * 1000,
            tags: [],
            noteCount: 0,
          }));
        case "portfolio:listReposByFullNames":
          return (args.fullNames as string[]).flatMap((name) => catalog.get(name.toLowerCase()) ?? []);
        default:
          return [];
      }
    },
    runMutation: async (ref: unknown, args: Row) => {
      const fn = getFunctionName(ref as Parameters<typeof getFunctionName>[0]);
      mutations.push({ fn, args: structuredClone(args) });
      if (fn === "portfolio:upsertRepoCatalogs") {
        for (const repo of args.repos as Row[]) {
          catalog.set(String(repo.fullName).toLowerCase(), structuredClone(repo));
        }
      }
      return null;
    },
  };

  const run = () =>
    (
      refreshConnectedPortfolios as unknown as {
        _handler: (ctx: unknown, args: { mode: "priority" }) => Promise<{ refreshedUsers: number; refreshedRepos: number }>;
      }
    )._handler(ctx, { mode: "priority" });
  const count = (kind: string) => requests.filter((request) => request === kind).length;

  return { run, requests, queries, mutations, count };
}

/** Everything the cron writes, when every repo goes through the per-repo REST requests main uses today. */
async function writtenByRest(truths: Truth[], users = [USER]) {
  const rest = setup(truths, () => ({ status: 502 }), users);
  const result = await rest.run();
  return { result, mutations: rest.mutations };
}

const plain = (count: number): Truth[] =>
  Array.from({ length: count }, (_, index) => ({
    fullName: `owner${index}/repo${index}`,
    stars: 100 + index,
    topics: ["cli"],
    release: index % 3 ? "2026-11-01T00:00:00Z" : null,
  }));

const mixed: Truth[] = [
  { fullName: "Acme/Widget", description: "Mixed case name", homepage: "https://acme.test", language: "Go", topics: ["a", "b"], stars: 4321, forks: 99, issues: 7, pushedAt: "2026-12-20T10:00:00Z", release: "2026-12-10T08:00:00Z" },
  { fullName: "bare/nulls", description: null, homepage: null, language: null, topics: [], pushedAt: null, release: null },
  { fullName: "old/archived", archived: true, release: "2019-01-01T00:00:00Z" },
  { fullName: "someone/forked", fork: true, forks: 0 },
  { fullName: "old-owner/old-name", currentFullName: "New-Owner/new-name", stars: 55 },
  { fullName: "gone/deleted", gone: true },
  { fullName: "gone/private-now", gone: true },
  // REST and GraphQL report these differently: open issues include pull requests in REST only,
  // and the starred-repos query used elsewhere only asks for 12 topics.
  { fullName: "busy/pull-requests", issues: 4, pullRequests: 3 },
  { fullName: "many/topics", topics: Array.from({ length: 20 }, (_, index) => `topic-${index}`) },
];

describe("priority cron: batched repo refresh", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("refreshes 20 watched repos with 1 GitHub request instead of 40", async () => {
    const cron = setup(plain(20), "ok");

    expect(await cron.run()).toMatchObject({ refreshedUsers: 1, refreshedRepos: 20 });
    expect({ graphql: cron.count("graphql"), repo: cron.count("repo"), release: cron.count("release") }).toEqual({
      graphql: 1,
      repo: 0,
      release: 0,
    });
    // README requests are a separate step and are not changed here.
    expect(cron.count("readme")).toBe(20);
  });

  it(`sends one request per ${REPO_BATCH_SIZE} watched repos`, async () => {
    const cron = setup(plain(REPO_BATCH_SIZE * 2 + 1), "ok");

    await cron.run();

    expect({ graphql: cron.count("graphql"), repo: cron.count("repo"), release: cron.count("release") }).toEqual({
      graphql: 3,
      repo: 0,
      release: 0,
    });
  });

  it("writes exactly what the per-repo REST requests write, field by field", async () => {
    const rest = await writtenByRest(mixed);
    const batch = setup(mixed, "ok");
    const result = await batch.run();

    expect(result).toEqual(rest.result);
    expect(result.refreshedRepos).toBe(7);
    expect(batch.mutations.map((mutation) => mutation.fn)).toEqual(rest.mutations.map((mutation) => mutation.fn));
    batch.mutations.forEach((mutation, index) => {
      expect(mutation, mutation.fn).toStrictEqual(rest.mutations[index]);
    });

    const stored = (batch.mutations[0].args.repos as Row[]).map((repo) => repo.fullName);
    expect(stored).toEqual(["Acme/Widget", "bare/nulls", "old/archived", "someone/forked", "New-Owner/new-name", "busy/pull-requests", "many/topics"]);
    expect((batch.mutations[0].args.repos as Row[])[5].openIssues).toBe(7);
    expect((batch.mutations[0].args.repos as Row[])[6].topics).toHaveLength(20);
    // Repos that no longer resolve cost one REST request each, as they do today.
    expect({ graphql: batch.count("graphql"), repo: batch.count("repo"), release: batch.count("release") }).toEqual({
      graphql: 1,
      repo: 2,
      release: 0,
    });
  });

  it("keeps the rest of a batch when one repo comes back with an error", async () => {
    const truths = plain(5);
    const rest = await writtenByRest(truths);
    const batch = setup(truths, (aliases, requested) => ({
      body: {
        data: Object.fromEntries(
          aliases.map((alias, index) => [alias, graphqlRepo({ ...truths[index], fullName: requested[index], release: null })])
        ),
        // The release date of the third repo could not be loaded, so its null must not be trusted.
        errors: [{ type: "SERVICE_UNAVAILABLE", path: [aliases[2], "latestRelease"], message: "timeout" }],
      },
    }));

    await batch.run();

    expect({ repo: batch.count("repo"), release: batch.count("release") }).toEqual({ repo: 1, release: 1 });
    const repos = batch.mutations[0].args.repos as Row[];
    expect(repos).toHaveLength(5);
    expect(repos[2]).toStrictEqual((rest.mutations[0].args.repos as Row[])[2]);
    expect(repos[2].latestReleaseAt).toBe(Date.parse("2026-11-01T00:00:00Z"));
  });

  it.each<[string, GraphqlMode]>([
    ["a secondary rate limit (403 with retry-after)", () => ({ status: 403, headers: { "retry-after": "60" }, body: { message: "secondary rate limit" } })],
    ["a secondary rate limit (429)", () => ({ status: 429, headers: { "retry-after": "60" } })],
    ["a primary rate limit (200 with an error and no data)", () => ({ body: { errors: [{ type: "RATE_LIMITED", message: "API rate limit exceeded" }] } })],
    ["a timeout answer (502 with an HTML body)", () => ({ status: 502, body: "<html>" })],
    ["a dropped connection", () => { throw new TypeError("fetch failed"); }],
    ["a body that is not JSON", () => ({ body: undefined })],
    ["a response that leaves a repo out", (aliases) => ({ body: { data: Object.fromEntries(aliases.slice(1).map((alias) => [alias, null])) } })],
    ["a repo object with fields missing", (aliases) => ({ body: { data: Object.fromEntries(aliases.map((alias) => [alias, { nameWithOwner: "x/y" }])) } })],
    ["more topics than one page holds", (aliases, requested) => ({ body: { data: Object.fromEntries(aliases.map((alias, index) => [alias, { ...graphqlRepo({ fullName: requested[index] }), repositoryTopics: { pageInfo: { hasNextPage: true }, nodes: [] } }])) } })],
  ])("falls back to per-repo requests on %s and writes the same data", async (_label, mode) => {
    const truths = plain(4);
    const rest = await writtenByRest(truths);
    const batch = setup(truths, mode);

    expect(await batch.run()).toEqual(rest.result);
    expect(batch.mutations).toStrictEqual(rest.mutations);
    expect({ graphql: batch.count("graphql"), repo: batch.count("repo"), release: batch.count("release") }).toEqual({
      graphql: 1,
      repo: 4,
      release: 4,
    });
  });

  it("does not stop at a user whose token expired", async () => {
    const cron = setup(plain(3), "ok", ["revoked-user", USER]);

    expect(await cron.run()).toMatchObject({ refreshedUsers: 1, refreshedRepos: 3 });
    expect(cron.mutations.filter((mutation) => mutation.fn === "portfolio:upsertRepoCatalogs")[0].args.repos).toHaveLength(3);
    expect(cron.mutations.some((mutation) => mutation.args.authUserId === "revoked-user")).toBe(false);
  });

  it("does not log response bodies or tokens when a batch fails", async () => {
    const cron = setup(plain(2), () => ({ status: 403, body: { message: "SECRET-BODY" } }));

    await cron.run();

    const logged = JSON.stringify(vi.mocked(console.error).mock.calls.map((call) => call.map(String)));
    expect(logged).not.toMatch(/SECRET-BODY|synthetic/);
  });

  it("loads the portfolio once per user per run", async () => {
    const cron = setup(plain(3), "ok");

    await cron.run();

    const calls = (fn: string) => cron.queries.filter((query) => query.fn === fn).length;
    expect({
      repos: calls("portfolio:listReposByFullNames"),
      snapshots: calls("portfolio:listRepoSnapshotsByFullNames"),
      notes: calls("portfolio:listUserNotes"),
      events: calls("portfolio:listPortfolioEvents"),
    }).toEqual({ repos: 1, snapshots: 1, notes: 1, events: 1 });
  });
});
