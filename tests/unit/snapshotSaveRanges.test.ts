// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  appendPortfolioEvents,
  listRepoSnapshotsByFullNames,
  listReposByFullNames,
  saveRepoSnapshots,
  upsertRepoCatalogs,
  upsertRepoReadmes,
  upsertStarEdges,
} from "../../convex/portfolio";
import { FakeConvexDb } from "./fakeConvexDb";

const INDEX_RANGE_LIMIT = 4096;
const DOCUMENT_READ_LIMIT = 32_000;
const capturedAt = Date.UTC(2026, 0, 1);

async function mutate(db: FakeConvexDb, mutation: unknown, args: unknown) {
  const handler = mutation as {
    _handler: (ctx: { db: FakeConvexDb }, args: unknown) => Promise<null>;
  };
  await handler._handler({ db }, args);
}

function repoInput(fullName: string) {
  const [owner, name] = fullName.split("/");
  return {
    fullName, owner, name, topics: [], stars: 1, forks: 0, openIssues: 0, watchers: 0, archived: false,
  };
}

function setup() {
  const db = new FakeConvexDb();
  let ranges = 0;
  const query = db.query;
  const countCalls = (cursor: ReturnType<FakeConvexDb["query"]>): typeof cursor => ({
    ...cursor,
    withIndex: (...args) => countCalls(cursor.withIndex(...args)),
    collect: () => {
      ranges += 1;
      return cursor.collect();
    },
    order: (...args) => countCalls(cursor.order(...args)),
    take: (limit) => {
      ranges += 1;
      return cursor.take(limit);
    },
    first: () => {
      ranges += 1;
      return cursor.first();
    },
    unique: () => {
      ranges += 1;
      return cursor.unique();
    },
  });
  db.query = (table) => countCalls(query(table));

  const save = async (names: string[]) => {
    const mutation = saveRepoSnapshots as unknown as {
      _handler: (ctx: { db: FakeConvexDb }, args: unknown) => Promise<null>;
    };
    await mutation._handler({ db }, {
      snapshots: names.map((repoFullName) => ({ repoFullName, capturedAt, stars: 1, forks: 0, openIssues: 0 })),
    });
    return { docs: db.docsRead, ranges };
  };

  return { db, save, rangeCount: () => ranges };
}

describe("snapshot save query limits", () => {
  it.each([2027, 2042])("fits with %i snapshots and 12 mixed-case names", async (size) => {
    const { db, save } = setup();
    const names = Array.from({ length: size }, (_, index) => {
      const id = String(index).padStart(5, "0");
      return index < 12 ? `OwnerName${id}/RepoName${id}` : `ownername${id}/reponame${id}`;
    });
    const ids = db.insertMany("repoCatalog", names.map((fullName) => ({ fullName })));

    const { docs, ranges } = await save(names.map((name) => name.toLowerCase()));

    expect(ranges).toBeLessThanOrEqual(INDEX_RANGE_LIMIT);
    expect(docs).toBeLessThanOrEqual(DOCUMENT_READ_LIMIT);
    expect(db.rows("repoSnapshots").map((snapshot) => snapshot.repoId)).toEqual(ids);
  });

  it("does not scan the catalogue when every name matches exactly", async () => {
    const { db, save } = setup();
    const names = Array.from({ length: 100 }, (_, index) => `Owner/ExactRepo${index}`);
    db.insertMany("repoCatalog", names.map((fullName) => ({ fullName })));
    db.insertMany("repoCatalog", [{ fullName: "unrelated/repo" }]);

    expect(await save(names)).toEqual({ docs: 100, ranges: 200 });
    expect(db.rows("repoSnapshots")).toHaveLength(names.length);
  });

  it.each([50, 100])("fits a %i-item mixed-case save when the global catalogue exceeds the read limit", async (size) => {
    const { db, save } = setup();
    const names = Array.from({ length: size }, (_, index) => `MixedOwner/MixedRepo${index}`);
    const ids = db.insertMany("repoCatalog", names.map((fullName) => ({ fullName })));
    db.insertMany("repoCatalog", Array.from({ length: 32_000 }, (_, index) => ({
      fullName: `unrelated/other${index}`,
    })));

    const { docs, ranges } = await save(names.map((name) => name.toLowerCase()));

    expect(docs).toBeLessThanOrEqual(DOCUMENT_READ_LIMIT);
    expect(ranges).toBeLessThanOrEqual(INDEX_RANGE_LIMIT);
    expect(db.rows("repoSnapshots").map((snapshot) => snapshot.repoId)).toEqual(ids);
  });

  it("keeps sparse casing misses indexed on a large, mostly exact save", async () => {
    const { db, save } = setup();
    const exact = Array.from({ length: 1365 }, (_, i) => `owner/repo${i}`);
    const names = ["MixedOwner/MixedRepo", ...exact];
    const ids = db.insertMany("repoCatalog", names.map((fullName) => ({ fullName })));
    db.insertMany("repoCatalog", Array.from({ length: 31_000 - names.length }, (_, i) => ({
      fullName: `other/item${i}`,
    })));

    const { docs, ranges } = await save(["mixedowner/mixedrepo", ...exact]);
    expect(docs).toBeLessThanOrEqual(DOCUMENT_READ_LIMIT);
    expect(ranges).toBeLessThanOrEqual(INDEX_RANGE_LIMIT);
    expect(db.rows("repoSnapshots").map((snapshot) => snapshot.repoId)).toEqual(ids);
  });

  it("shares the fallback range across misses so a batch can keep using the index", async () => {
    const { db, save } = setup();
    const names = Array.from({ length: 1400 }, (_, i) => `${String(i).padStart(4, "0")}/${i < 500 ? "A" : "a"}`);
    const ids = db.insertMany("repoCatalog", names.map((fullName) => ({ fullName })));
    db.insertMany("repoCatalog", Array.from({ length: 31_000 - names.length }, (_, i) => ({
      fullName: `other/item${i}`,
    })));

    const { docs, ranges } = await save(names.map((name) => name.toLowerCase()));
    expect(docs).toBeLessThanOrEqual(DOCUMENT_READ_LIMIT);
    expect(ranges).toBeLessThanOrEqual(INDEX_RANGE_LIMIT);
    expect(db.rows("repoSnapshots").map((snapshot) => snapshot.repoId)).toEqual(ids);
  });

  it("uses the exact row first and otherwise uses the oldest row during a bulk save", async () => {
    const { db, save } = setup();
    const [oldest, exact] = db.insertMany("repoCatalog", [
      { fullName: "Owner/Repo" },
      { fullName: "owner/repo" },
    ]);
    const missing = Array.from({ length: 1365 }, (_, index) => `missing/repo${index}`);

    await save(["OWNER/REPO", "owner/repo", ...missing, "OWNER/REPO"]);

    expect(db.rows("repoSnapshots").map((snapshot) => snapshot.repoId)).toEqual([oldest, exact]);
  });

  it("keeps the first inserted identity when a catalogue batch repeats a new name", async () => {
    const { db } = setup();
    const rows = ["Org/A", "Org/B", "org/a", "ORG/A", "Org/B"];
    await mutate(db, upsertRepoCatalogs, {
      repos: rows.map((name, stars) => ({ ...repoInput(name), stars })),
    });
    expect(db.rows("repoCatalog").map(({ fullName, stars }) => [fullName, stars])).toEqual([
      ["ORG/A", 3],
      ["Org/B", 4],
    ]);
  });

  it.each([0, 24_500])("bounds preloads and saves on a crowded index with %i unrelated rows", async (unrelated) => {
    const { db, save, rangeCount } = setup();
    const prefix = "abcdefghij";
    const owners = Array.from({ length: 7 }, (_, index) => `tenant-${index}`);
    const ids = db.insertMany("repoCatalog", owners.map((owner) => ({ fullName: `${owner}/${prefix}Repo` })));
    const caseVariant = (variant: number) => [...prefix].map((letter, index) =>
      (variant & (1 << index)) ? letter : letter.toUpperCase()).join("");
    db.insertMany("repoCatalog", owners.flatMap((owner) => Array.from({ length: 600 }, (_, index) => ({
      fullName: `${owner}/${caseVariant(index)}sentinel-${index}`,
    }))));

    db.insertMany("repoCatalog", Array.from({ length: unrelated }, (_, i) => ({
      fullName: `other/repo-${i}`,
    })));

    const fullNames = owners.map((owner) => `${owner}/${prefix}repo`);
    const counts = await save(fullNames);
    expect(counts.ranges).toBeLessThanOrEqual(INDEX_RANGE_LIMIT);
    expect(counts.docs).toBeLessThanOrEqual(DOCUMENT_READ_LIMIT);
    expect(db.rows("repoSnapshots").map((snapshot) => snapshot.repoId)).toEqual(ids);

    for (const query of [listReposByFullNames, listRepoSnapshotsByFullNames]) {
      const handler = query as unknown as {
        _handler: (ctx: { db: FakeConvexDb }, args: { fullNames: string[] }) => Promise<{ fullName?: string; repoFullName?: string }[]>;
      };
      const before = { docs: db.docsRead, ranges: rangeCount() };
      const rows = await handler._handler({ db }, { fullNames });
      expect(rows.map((row) => row.fullName ?? row.repoFullName)).toEqual(
        owners.map((owner) => `${owner}/${prefix}Repo`)
      );
      expect(rangeCount() - before.ranges).toBeLessThanOrEqual(INDEX_RANGE_LIMIT);
      expect(db.docsRead - before.docs).toBeLessThanOrEqual(DOCUMENT_READ_LIMIT);
    }

    const writes = [
      [upsertRepoReadmes, { readmes: fullNames.map((repoFullName) => ({
        repoFullName, content: "sample", fetchedAt: capturedAt,
      })) }, "repoReadmes"],
      [upsertStarEdges, { authUserId: "test", touchedAt: capturedAt,
        edges: fullNames.map((fullName) => ({ fullName, starredAt: capturedAt })),
      }, "userRepoStates"],
      [appendPortfolioEvents, { authUserId: "test",
        events: fullNames.map((repoFullName) => ({ repoFullName, occurredAt: capturedAt, type: "repo_refreshed" })),
      }, "portfolioEvents"],
      [upsertRepoCatalogs, { repos: fullNames.map(repoInput) }, "repoCatalog"],
    ] as const;
    for (const [mutation, args, table] of writes) {
      const before = { docs: db.docsRead, ranges: rangeCount() };
      await mutate(db, mutation, args);
      expect(rangeCount() - before.ranges, table).toBeLessThanOrEqual(INDEX_RANGE_LIMIT);
      expect(db.docsRead - before.docs, table).toBeLessThanOrEqual(DOCUMENT_READ_LIMIT);
      if (table === "repoCatalog") {
        expect(db.rows(table).filter((row) => fullNames.includes(String(row.fullName))).map((row) => row._id)).toEqual(ids);
      } else {
        expect(db.rows(table).map((row) => row.repoId)).toEqual(ids);
      }
    }
  });
});
