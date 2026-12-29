import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RepoCatalog, RepoSnapshotDaily, UserRepoState } from "../../lib/domain/types";
import {
  buildCurrentSnapshots,
  buildDerivedArtifacts,
  buildRuntimeRepoClusters,
  buildSnapshotMap,
  deriveUserTouchCount14d,
} from "../../lib/server/portfolio/artifacts";
import { buildClusterNarratives } from "../../lib/services/buildClusterNarratives";
import { computeMomentumScore } from "../../lib/services/computeMomentumScore";
import { generateReport } from "../../lib/services/generateReports";

// Pass-through spy: ReportSnapshot drops most of metrics and momentum, so compare the inputs too.
vi.mock("../../lib/services/generateReports", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/services/generateReports")>();
  return { generateReport: vi.fn(actual.generateReport) };
});

const DAY = 86_400_000;
const now = new Date("2026-03-11T12:00:00.000Z");
const today = Date.parse("2026-03-11T00:00:00.000Z");

type Input = Parameters<typeof buildDerivedArtifacts>[0];

function seededInput(seed: number, size: number): Input {
  let s = seed;
  const rand = (n: number) => (s = (s * 48271) % 2147483647) % n;
  const id = () => `o/r${rand(size)}`; // drawn with replacement: duplicates and gaps
  const times = <T>(count: number, make: () => T) => Array.from({ length: count }, make);

  const repositories = times(size, (): RepoCatalog => {
    const repoId = id();
    return {
      id: repoId,
      fullName: repoId,
      owner: "o",
      name: repoId,
      description: "",
      url: "",
      homepage: null,
      topics: times(rand(4), () => `t${rand(12)}`), // may repeat a topic within one repo
      language: [null, "", "Go", "TS", "Py"][rand(5)],
      stargazerCount: rand(1000),
      forksCount: rand(100),
      openIssuesCount: rand(10),
      pushedAt: new Date(today - rand(60) * DAY),
      archived: false,
      isFork: false,
      lastReleaseAt: null,
      readmeSummary: null,
      readmeExcerpt: null,
      readmeFetchedAt: null,
      createdAt: now,
      updatedAt: now,
    };
  });
  const states = times(size, (): UserRepoState => ({
    userId: "u",
    repoId: id(),
    state: (["saved", "watching", "started", "parked"] as const)[rand(4)],
    starredAt: new Date(today - 90 * DAY),
    tags: [],
    noteCount: rand(2),
    lastTouchedAt: new Date(today - rand(40) * DAY),
  }));
  const existingSnapshots = times(size * 4, (): RepoSnapshotDaily => ({
    repoId: id(),
    snapshotDate: new Date(today - rand(3) * DAY), // includes repeated (repo, today) rows
    stargazersCount: rand(1000),
    forksCount: rand(100),
    openIssuesCount: rand(10),
    pushedAt: now,
    archived: false,
  }));

  return { userId: "u", githubLogin: null, lastSyncedAt: now, repositories, states, notes: [], events: [], existingSnapshots };
}

// The lookups as they were before they were indexed: first match wins, one full scan each.
async function reference(input: Input) {
  const { repositories, states } = input;
  const snapshots = buildCurrentSnapshots({ ...input, now });
  const all = [...input.existingSnapshots];
  for (const snapshot of snapshots) {
    const index = all.findIndex(
      (c) => c.repoId === snapshot.repoId && c.snapshotDate.getTime() === snapshot.snapshotDate.getTime()
    );
    if (index >= 0) all[index] = snapshot;
    else all.push(snapshot);
  }
  const momentum = new Map(
    repositories.map((repo) => {
      const history = buildSnapshotMap(all).get(repo.id) ?? [];
      const state = states.find((c) => c.repoId === repo.id);
      const current = history[0] ?? {
        ...repo,
        repoId: repo.id,
        snapshotDate: now,
        stargazersCount: repo.stargazerCount,
      };
      return [
        repo.id,
        computeMomentumScore({
          repo,
          currentSnapshot: current,
          previousSnapshot: history[1] ?? null,
          userTouchCount14d: state ? deriveUserTouchCount14d(state, now) : 0,
          now,
        }),
      ] as const;
    })
  );
  const topLanguages = [
    ...new Map(
      repositories
        .map((repo) => repo.language)
        .filter((language): language is string => Boolean(language))
        .map((language) => [language, repositories.filter((r) => r.language === language).length])
    ),
  ]
    .map(([language, count]) => ({ language, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 6);
  const topTopics = [
    ...new Map(
      repositories
        .flatMap((repo) => repo.topics)
        .map((topic) => [topic, repositories.filter((r) => r.topics.includes(topic)).length])
    ),
  ]
    .map(([topic, count]) => ({ topic, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 8);
  const clusters = await buildClusterNarratives({
    clusters: buildRuntimeRepoClusters(input),
    repositories,
    momentumByRepoId: new Map([...momentum].map(([repoId, m]) => [repoId, m.score])),
  });

  return { snapshots, momentum: [...momentum.values()], topLanguages, topTopics, clusters };
}

describe("buildDerivedArtifacts", () => {
  beforeEach(() => {
    vi.mocked(generateReport).mockClear();
  });

  it.each([
    [1, 0],
    [2, 1],
    [3, 12],
    [4, 40],
    [5, 150],
  ])("matches the unindexed lookups (seed %i, size %i)", async (seed, size) => {
    const input = seededInput(seed, size);
    const expected = await reference(input);
    const actual = await buildDerivedArtifacts(input);
    const calls = vi.mocked(generateReport).mock.calls.map(([args]) => args);

    expect(actual.snapshots).toEqual(expected.snapshots);
    expect(calls).toHaveLength(2);
    for (const args of calls) {
      expect(args.momentum).toEqual(expected.momentum);
      expect(args.clusters).toEqual(expected.clusters);
      expect(args.metrics.topLanguages).toEqual(expected.topLanguages);
      expect(args.metrics.topTopics).toEqual(expected.topTopics);
    }
    expect(actual.reports).toEqual(vi.mocked(generateReport).mock.results.map((r) => r.value));
  });

  it("reads grow linearly with the number of stars", async () => {
    async function countReads(size: number) {
      let reads = 0;
      const input = seededInput(7, size);
      for (const row of [...input.repositories, ...input.states, ...input.existingSnapshots]) {
        for (const key of ["id", "repoId", "topics", "language"]) {
          const value: unknown = Reflect.get(row, key);
          if (value === undefined) continue;
          Object.defineProperty(row, key, { enumerable: true, get: () => (reads++, value) });
        }
      }
      await buildDerivedArtifacts(input);
      return reads;
    }

    // 4x the stars: about 4x the reads when linear, about 16x when quadratic.
    expect(await countReads(400)).toBeLessThan(4.5 * (await countReads(100)));
  });
});
