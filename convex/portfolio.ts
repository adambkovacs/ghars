import { v } from "convex/values";
import { mutation, query } from "./_generated/server";
import type { Doc, Id } from "./_generated/dataModel";
import type { MutationCtx, QueryCtx } from "./_generated/server";

const repoStateValidator = v.union(
  v.literal("saved"),
  v.literal("watching"),
  v.literal("started"),
  v.literal("parked")
);

const portfolioEventTypeValidator = v.union(
  v.literal("repo_starred"),
  v.literal("note_added"),
  v.literal("state_changed"),
  v.literal("start_session_started"),
  v.literal("start_session_ended"),
  v.literal("repo_refreshed")
);

const repoInputValidator = v.object({
  fullName: v.string(),
  owner: v.string(),
  name: v.string(),
  description: v.optional(v.string()),
  homepage: v.optional(v.string()),
  primaryLanguage: v.optional(v.string()),
  topics: v.array(v.string()),
  stars: v.number(),
  forks: v.number(),
  openIssues: v.number(),
  watchers: v.number(),
  archived: v.boolean(),
  pushedAt: v.optional(v.number()),
  latestReleaseAt: v.optional(v.number()),
  readmeSummary: v.optional(v.string()),
  readmeExcerpt: v.optional(v.string()),
  readmeFetchedAt: v.optional(v.number()),
  createdAt: v.optional(v.number()),
  updatedAt: v.optional(v.number()),
});

const repoReadmeInputValidator = v.object({
  repoFullName: v.string(),
  content: v.string(),
  fetchedAt: v.number(),
});

const starEdgeInputValidator = v.object({
  fullName: v.string(),
  starredAt: v.number(),
});

const eventInputValidator = v.object({
  type: portfolioEventTypeValidator,
  occurredAt: v.number(),
  repoFullName: v.optional(v.string()),
  payload: v.optional(v.any()),
});

/** The smallest spelling of `lower` (any letter upper or lower case) that sorts after `key`. */
function nextSpelling(lower: string, key: string) {
  const upper = lower.replace(/[a-z]/g, (letter) => letter.toUpperCase());
  let shared = 0;
  while (shared < lower.length && (key[shared] === upper[shared] || key[shared] === lower[shared])) {
    shared += 1;
  }

  for (let index = Math.min(shared, lower.length - 1); index >= 0; index -= 1) {
    const letter = [upper[index], lower[index]].find((option) => option > (key[index] ?? ""));
    if (letter) {
      return key.slice(0, index) + letter + upper.slice(index + 1);
    }
  }

  return null;
}

const INDEX_RANGE_LIMIT = 4096;

const MAX_INDEXED_READ_NAMES = 16;
const SINGLE_ROW_HOPS = 64;
const DENSE_PAGE_SIZE = 16;

/**
 * Follow the earliest possible spelling of any requested name through by_fullName.
 * The index is case-sensitive and GitHub names are ASCII. Every hop advances the
 * whole group past the last row read, even when several names share a prefix.
 */
async function indexedRepoSpellings(
  ctx: QueryCtx | MutationCtx,
  names: string[],
  rangesLeft: number
) {
  const matches = new Map<string, Doc<"repoCatalog">[]>(names.map((name) => [name, []]));
  const next = new Map(names.map((name) => [name, nextSpelling(name, "")]));
  let hops = 0;
  for (;;) {
    let start: string | null = null;
    for (const candidate of next.values()) {
      if (candidate !== null && (start === null || candidate < start)) {
        start = candidate;
      }
    }
    if (start === null) {
      break;
    }

    const remaining = ctx.db
      .query("repoCatalog")
      .withIndex("by_fullName", (q) => q.gte("fullName", start));
    // Sparse lookups need only the next row. On dense prefixes, small batches
    // avoid thousands of single-row queries. Only the unread suffix can be scanned.
    const size = hops++ < SINGLE_ROW_HOPS ? 1 : DENSE_PAGE_SIZE;
    const rows = rangesLeft <= 1 ? await remaining.collect() : await remaining.take(size);
    for (const row of rows) {
      matches.get(row.fullName.toLowerCase())?.push(row);
    }
    if (rangesLeft <= 1 || rows.length < size) {
      break;
    }
    rangesLeft -= 1;
    const lastName = rows[rows.length - 1].fullName;
    for (const [name, candidate] of next) {
      if (candidate !== null && candidate <= lastName) {
        next.set(name, nextSpelling(name, lastName));
      }
    }
  }

  for (const rows of matches.values()) {
    rows.sort((left, right) => left._creationTime - right._creationTime);
  }
  return matches;
}

/** Every spelling, oldest first, in the order of the distinct requested names. */
async function findRepoSpellingsByName(ctx: QueryCtx, fullNames: string[]) {
  const names = [...new Set(fullNames.map((fullName) => fullName.toLowerCase()))];
  if (names.length <= MAX_INDEXED_READ_NAMES) {
    // Reserve room for user states and their catalogue rows, or the latest snapshots.
    const matches = await indexedRepoSpellings(ctx, names, INDEX_RANGE_LIMIT - 2 * MAX_INDEXED_READ_NAMES);
    return [...matches.values()];
  }

  // Large portfolio reads already fetch the whole catalogue once.
  const matches = new Map<string, Doc<"repoCatalog">[]>(names.map((name) => [name, []]));
  for (const repo of await ctx.db.query("repoCatalog").collect()) {
    matches.get(repo.fullName.toLowerCase())?.push(repo);
  }
  return [...matches.values()];
}

async function findExactRepo(ctx: QueryCtx | MutationCtx, fullName: string) {
  return await ctx.db
    .query("repoCatalog")
    .withIndex("by_fullName", (q) => q.eq("fullName", fullName))
    .unique();
}

async function findRepoByFullName(ctx: QueryCtx | MutationCtx, fullName: string) {
  const exact = await findExactRepo(ctx, fullName);
  if (exact) {
    return exact;
  }
  const lower = fullName.toLowerCase();
  const matches = await indexedRepoSpellings(ctx, [lower], INDEX_RANGE_LIMIT - 2);
  return matches.get(lower)?.[0] ?? null;
}

/** Resolve a write batch before touching dependent tables. Exact spelling wins, then the oldest row. */
async function repoIdsForBatch(ctx: MutationCtx, fullNames: string[], dependentReads: number) {
  const names = new Set(fullNames);
  const exact = new Map<string, Id<"repoCatalog">>();
  const missing = new Set<string>();
  for (const name of names) {
    const repo = await findExactRepo(ctx, name);
    if (repo) {
      exact.set(name, repo._id);
    } else {
      missing.add(name.toLowerCase());
    }
  }

  // Reserve the lookups still needed for the dependent rows.
  const remaining = INDEX_RANGE_LIMIT - names.size - dependentReads;
  const matches = await indexedRepoSpellings(ctx, [...missing], remaining);
  return (name: string) => exact.get(name) ?? matches.get(name.toLowerCase())?.[0]?._id;
}

function serializeRepoCatalog(repo: {
  fullName: string;
  owner: string;
  name: string;
  description?: string;
  homepage?: string;
  primaryLanguage?: string;
  topics: string[];
  stars: number;
  forks: number;
  openIssues: number;
  watchers: number;
  archived: boolean;
  pushedAt?: number;
  latestReleaseAt?: number;
  readmeSummary?: string;
  readmeExcerpt?: string;
  readmeFetchedAt?: number;
  createdAt: number;
  updatedAt: number;
}) {
  return {
    fullName: repo.fullName,
    owner: repo.owner,
    name: repo.name,
    description: repo.description,
    homepage: repo.homepage,
    primaryLanguage: repo.primaryLanguage,
    topics: repo.topics,
    stars: repo.stars,
    forks: repo.forks,
    openIssues: repo.openIssues,
    watchers: repo.watchers,
    archived: repo.archived,
    pushedAt: repo.pushedAt,
    latestReleaseAt: repo.latestReleaseAt,
    readmeSummary: repo.readmeSummary,
    readmeExcerpt: repo.readmeExcerpt,
    readmeFetchedAt: repo.readmeFetchedAt,
    createdAt: repo.createdAt,
    updatedAt: repo.updatedAt,
  };
}

/** The user's states in creation order: all of them, only those for `repoFullNames`, or the first `limit`. */
async function findUserRepoStates(
  ctx: QueryCtx,
  args: { authUserId: string; repoFullNames?: string[]; limit?: number }
) {
  const { authUserId, repoFullNames, limit = Infinity } = args;
  const states: Doc<"userRepoStates">[] = [];

  if (repoFullNames) {
    const repos = (await findRepoSpellingsByName(ctx, repoFullNames)).flat();
    const found = await Promise.all(
      repos.map((repo) =>
        ctx.db
          .query("userRepoStates")
          .withIndex("by_authUserId_repoId", (q) => q.eq("authUserId", authUserId).eq("repoId", repo._id))
          .collect()
      )
    );
    states.push(...found.flat().sort((left, right) => left._creationTime - right._creationTime));
    return states.slice(0, limit);
  }

  const all = ctx.db.query("userRepoStates").withIndex("by_authUserId", (q) => q.eq("authUserId", authUserId));
  if (limit === Infinity) {
    return await all.collect();
  }
  for await (const state of all) {
    if (states.length >= limit) {
      break;
    }
    // A state whose repo is gone is not listed, so it does not count.
    if (await ctx.db.get(state.repoId)) {
      states.push(state);
    }
  }
  return states;
}

export const listUserRepoStates = query({
  args: {
    authUserId: v.string(),
    repoFullNames: v.optional(v.array(v.string())),
    limit: v.optional(v.number()),
  },
  returns: v.array(
    v.object({
      repoFullName: v.string(),
      state: repoStateValidator,
      starredAt: v.number(),
      lastViewedAt: v.optional(v.number()),
      lastTouchedAt: v.optional(v.number()),
      tags: v.array(v.string()),
      noteCount: v.number(),
    })
  ),
  handler: async (ctx, args) => {
    const states = await findUserRepoStates(ctx, args);

    const repoIds = [...new Set(states.map((state) => state.repoId))];
    const repos = await Promise.all(repoIds.map((repoId) => ctx.db.get(repoId)));
    const fullNameByRepoId = new Map(
      repos
        .filter((repo): repo is NonNullable<typeof repo> => Boolean(repo))
        .map((repo) => [repo._id, repo.fullName])
    );

    return states.flatMap((state) => {
      const repoFullName = fullNameByRepoId.get(state.repoId);
      if (!repoFullName) {
        return [];
      }

      return [
        {
          repoFullName,
          state: state.state,
          starredAt: state.starredAt,
          lastViewedAt: state.lastViewedAt,
          lastTouchedAt: state.lastTouchedAt,
          tags: state.tags,
          noteCount: state.noteCount,
        },
      ];
    });
  },
});

async function findUserNotes(ctx: QueryCtx, authUserId: string, repoFullName?: string) {
  if (repoFullName === undefined) {
    return await ctx.db
      .query("userNotes")
      .withIndex("by_authUserId_repoId", (q) => q.eq("authUserId", authUserId))
      .collect();
  }

  const [spellings] = await findRepoSpellingsByName(ctx, [repoFullName]);
  const repoIds = spellings.map((repo) => repo._id).sort();
  const notes = await Promise.all(
    repoIds.map((repoId) =>
      ctx.db
        .query("userNotes")
        .withIndex("by_authUserId_repoId", (q) => q.eq("authUserId", authUserId).eq("repoId", repoId))
        .collect()
    )
  );
  return notes.flat();
}

export const listUserNotes = query({
  args: {
    authUserId: v.string(),
    repoFullName: v.optional(v.string()),
  },
  returns: v.array(
    v.object({
      id: v.string(),
      repoFullName: v.string(),
      body: v.string(),
      createdAt: v.number(),
      updatedAt: v.number(),
    })
  ),
  handler: async (ctx, args) => {
    const notes = await findUserNotes(ctx, args.authUserId, args.repoFullName);

    const repoIds = [...new Set(notes.map((note) => note.repoId))];
    const repos = await Promise.all(repoIds.map((repoId) => ctx.db.get(repoId)));
    const fullNameByRepoId = new Map(
      repos
        .filter((repo): repo is NonNullable<typeof repo> => Boolean(repo))
        .map((repo) => [repo._id, repo.fullName])
    );

    return notes.flatMap((note) => {
      const repoFullName = fullNameByRepoId.get(note.repoId);
      if (!repoFullName) {
        return [];
      }

      return [
        {
          id: note._id,
          repoFullName,
          body: note.body,
          createdAt: note.createdAt,
          updatedAt: note.updatedAt ?? note.createdAt,
        },
      ];
    });
  },
});

export const listPortfolioEvents = query({
  args: {
    authUserId: v.string(),
  },
  returns: v.array(
    v.object({
      id: v.string(),
      repoFullName: v.optional(v.string()),
      type: portfolioEventTypeValidator,
      createdAt: v.number(),
      metadata: v.optional(v.any()),
    })
  ),
  handler: async (ctx, args) => {
    const events = await ctx.db
      .query("portfolioEvents")
      .withIndex("by_authUserId", (q) => q.eq("authUserId", args.authUserId))
      .order("desc")
      .collect();

    const repoIds = [...new Set(events.map((event) => event.repoId).filter(Boolean))];
    const repos = await Promise.all(repoIds.map((repoId) => ctx.db.get(repoId!)));
    const fullNameByRepoId = new Map(
      repos
        .filter((repo): repo is NonNullable<typeof repo> => Boolean(repo))
        .map((repo) => [repo._id, repo.fullName])
    );

    return events.map((event) => ({
      id: event._id,
      repoFullName: event.repoId ? fullNameByRepoId.get(event.repoId) : undefined,
      type: event.type,
      createdAt: event.createdAt,
      metadata: event.metadata,
    }));
  },
});

export const listReposByFullNames = query({
  args: {
    fullNames: v.array(v.string()),
  },
  returns: v.array(
    v.object({
      fullName: v.string(),
      owner: v.string(),
      name: v.string(),
      description: v.optional(v.string()),
      homepage: v.optional(v.string()),
      primaryLanguage: v.optional(v.string()),
      topics: v.array(v.string()),
      stars: v.number(),
      forks: v.number(),
      openIssues: v.number(),
      watchers: v.number(),
      archived: v.boolean(),
      pushedAt: v.optional(v.number()),
      latestReleaseAt: v.optional(v.number()),
      readmeSummary: v.optional(v.string()),
      readmeExcerpt: v.optional(v.string()),
      readmeFetchedAt: v.optional(v.number()),
      createdAt: v.number(),
      updatedAt: v.number(),
    })
  ),
  handler: async (ctx, args) => {
    const spellings = await findRepoSpellingsByName(ctx, args.fullNames);
    return spellings.flatMap((repos) => repos.slice(-1).map(serializeRepoCatalog));
  },
});

export const getRepoReadmeByFullName = query({
  args: {
    repoFullName: v.string(),
  },
  returns: v.union(
    v.null(),
    v.object({
      content: v.string(),
      fetchedAt: v.number(),
    })
  ),
  handler: async (ctx, args) => {
    const repo = await findRepoByFullName(ctx, args.repoFullName);
    if (!repo) {
      return null;
    }

    const readme = await ctx.db
      .query("repoReadmes")
      .withIndex("by_repoId", (q) => q.eq("repoId", repo._id))
      .unique();

    if (!readme) {
      return null;
    }

    return {
      content: readme.content,
      fetchedAt: readme.fetchedAt,
    };
  },
});

export const getGitHubConnection = query({
  args: {
    authUserId: v.string(),
  },
  returns: v.union(
    v.null(),
    v.object({
      githubUserId: v.string(),
      githubLogin: v.string(),
      lastSyncedAt: v.optional(v.number()),
      createdAt: v.number(),
      updatedAt: v.number(),
    })
  ),
  handler: async (ctx, args) => {
    const connection = await ctx.db
      .query("githubConnections")
      .withIndex("by_authUserId", (q) => q.eq("authUserId", args.authUserId))
      .unique();

    if (!connection) {
      return null;
    }

    return {
      githubUserId: connection.githubUserId,
      githubLogin: connection.githubLogin,
      lastSyncedAt: connection.lastSyncedAt,
      createdAt: connection.createdAt,
      updatedAt: connection.updatedAt,
    };
  },
});

export const getGitHubConnectionWithAccessToken = query({
  args: {
    authUserId: v.string(),
  },
  returns: v.union(
    v.null(),
    v.object({
      githubUserId: v.string(),
      githubLogin: v.string(),
      accessToken: v.optional(v.string()),
      lastSyncedAt: v.optional(v.number()),
      createdAt: v.number(),
      updatedAt: v.number(),
    })
  ),
  handler: async (ctx, args) => {
    const connection = await ctx.db
      .query("githubConnections")
      .withIndex("by_authUserId", (q) => q.eq("authUserId", args.authUserId))
      .unique();

    if (!connection) {
      return null;
    }

    return {
      githubUserId: connection.githubUserId,
      githubLogin: connection.githubLogin,
      accessToken: connection.accessToken,
      lastSyncedAt: connection.lastSyncedAt,
      createdAt: connection.createdAt,
      updatedAt: connection.updatedAt,
    };
  },
});

export const listGitHubConnectionsWithAccessToken = query({
  args: {},
  returns: v.array(
    v.object({
      authUserId: v.string(),
      githubUserId: v.string(),
      githubLogin: v.string(),
      accessToken: v.string(),
      lastSyncedAt: v.optional(v.number()),
    })
  ),
  handler: async (ctx) => {
    const connections = await ctx.db.query("githubConnections").collect();
    return connections.flatMap((connection) =>
      connection.accessToken
        ? [
            {
              authUserId: connection.authUserId,
              githubUserId: connection.githubUserId,
              githubLogin: connection.githubLogin,
              accessToken: connection.accessToken,
              lastSyncedAt: connection.lastSyncedAt,
            },
          ]
        : []
    );
  },
});

export const upsertRepoCatalogs = mutation({
  args: {
    repos: v.array(repoInputValidator),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    // A patch can read the catalogue row again by id.
    const repoIdFor = await repoIdsForBatch(ctx, args.repos.map((repo) => repo.fullName), args.repos.length);
    // A later entry in this batch can refer to a row just inserted with another spelling.
    const inserted = new Map<string, Id<"repoCatalog">>();
    for (const repo of args.repos) {
      const key = repo.fullName.toLowerCase();
      const existingId = repoIdFor(repo.fullName) ?? inserted.get(key);

      const payload = {
        fullName: repo.fullName,
        owner: repo.owner,
        name: repo.name,
        description: repo.description,
        homepage: repo.homepage,
        primaryLanguage: repo.primaryLanguage,
        topics: repo.topics,
        stars: repo.stars,
        forks: repo.forks,
        openIssues: repo.openIssues,
        watchers: repo.watchers,
        archived: repo.archived,
        pushedAt: repo.pushedAt,
        latestReleaseAt: repo.latestReleaseAt,
        readmeSummary: repo.readmeSummary,
        readmeExcerpt: repo.readmeExcerpt,
        readmeFetchedAt: repo.readmeFetchedAt,
        createdAt: repo.createdAt ?? Date.now(),
        updatedAt: repo.updatedAt ?? Date.now(),
      };

      if (existingId) {
        await ctx.db.patch(existingId, payload);
      } else {
        inserted.set(key, await ctx.db.insert("repoCatalog", payload));
      }
    }

    return null;
  },
});

export const upsertRepoReadmes = mutation({
  args: {
    readmes: v.array(repoReadmeInputValidator),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const repoIdFor = await repoIdsForBatch(
      ctx, args.readmes.map((readme) => readme.repoFullName), args.readmes.length
    );
    for (const readme of args.readmes) {
      const repoId = repoIdFor(readme.repoFullName);
      if (!repoId) {
        continue;
      }

      const existing = await ctx.db
        .query("repoReadmes")
        .withIndex("by_repoId", (q) => q.eq("repoId", repoId))
        .unique();

      const payload = {
        repoId,
        content: readme.content,
        fetchedAt: readme.fetchedAt,
        updatedAt: Date.now(),
      };

      if (existing) {
        await ctx.db.patch(existing._id, payload);
      } else {
        await ctx.db.insert("repoReadmes", payload);
      }
    }

    return null;
  },
});

export const upsertStarEdges = mutation({
  args: {
    authUserId: v.string(),
    edges: v.array(starEdgeInputValidator),
    touchedAt: v.number(),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const repoIdFor = await repoIdsForBatch(
      ctx, args.edges.map((edge) => edge.fullName), args.edges.length
    );
    for (const edge of args.edges) {
      const repoId = repoIdFor(edge.fullName);

      if (!repoId) {
        continue;
      }

      const existing = await ctx.db
        .query("userRepoStates")
        .withIndex("by_authUserId_repoId", (q) =>
          q.eq("authUserId", args.authUserId).eq("repoId", repoId)
        )
        .unique();

      if (existing) {
        await ctx.db.patch(existing._id, {
          state: existing.state,
          starredAt: existing.starredAt ?? edge.starredAt,
          lastTouchedAt: args.touchedAt,
          tags: existing.tags,
          noteCount: existing.noteCount,
          updatedAt: args.touchedAt,
        });
        continue;
      }

      await ctx.db.insert("userRepoStates", {
        authUserId: args.authUserId,
        repoId,
        state: "saved",
        starredAt: edge.starredAt,
        lastViewedAt: undefined,
        lastTouchedAt: args.touchedAt,
        tags: [],
        noteCount: 0,
        importance: undefined,
        createdAt: args.touchedAt,
        updatedAt: args.touchedAt,
      });
    }

    return null;
  },
});

export const appendPortfolioEvents = mutation({
  args: {
    authUserId: v.string(),
    events: v.array(eventInputValidator),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const names = args.events.flatMap((event) => event.repoFullName ? [event.repoFullName] : []);
    const repoIdFor = await repoIdsForBatch(ctx, names, 0);
    for (const event of args.events) {
      await ctx.db.insert("portfolioEvents", {
        authUserId: args.authUserId,
        repoId: event.repoFullName ? repoIdFor(event.repoFullName) : undefined,
        type: event.type,
        metadata: event.payload,
        createdAt: event.occurredAt,
      });
    }

    return null;
  },
});

export const upsertGitHubConnection = mutation({
  args: {
    authUserId: v.string(),
    githubUserId: v.string(),
    githubLogin: v.string(),
    accessToken: v.optional(v.string()),
    scopes: v.array(v.string()),
    lastSyncedAt: v.optional(v.number()),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const existing = await ctx.db
      .query("githubConnections")
      .withIndex("by_authUserId", (q) => q.eq("authUserId", args.authUserId))
      .unique();

    const payload = {
      authUserId: args.authUserId,
      githubUserId: args.githubUserId,
      githubLogin: args.githubLogin,
      accessToken: args.accessToken,
      scopes: args.scopes,
      lastSyncedAt: args.lastSyncedAt,
      updatedAt: Date.now(),
    };

    if (existing) {
      await ctx.db.patch(existing._id, payload);
      return null;
    }

    await ctx.db.insert("githubConnections", {
      ...payload,
      createdAt: Date.now(),
    });
    return null;
  },
});

export const changeRepoState = mutation({
  args: {
    authUserId: v.string(),
    repoFullName: v.string(),
    state: repoStateValidator,
    starredAt: v.optional(v.number()),
    lastViewedAt: v.optional(v.number()),
    lastTouchedAt: v.optional(v.number()),
    tags: v.optional(v.array(v.string())),
    noteCount: v.optional(v.number()),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const repo = await findRepoByFullName(ctx, args.repoFullName);

    if (!repo) {
      return null;
    }

    const existing = await ctx.db
      .query("userRepoStates")
      .withIndex("by_authUserId_repoId", (q) =>
        q.eq("authUserId", args.authUserId).eq("repoId", repo._id)
      )
      .unique();

    if (!existing) {
      return null;
    }

    await ctx.db.patch(existing._id, {
      state: args.state,
      starredAt: args.starredAt ?? existing.starredAt,
      lastViewedAt: args.lastViewedAt ?? existing.lastViewedAt,
      lastTouchedAt: args.lastTouchedAt ?? Date.now(),
      tags: args.tags ?? existing.tags,
      noteCount: args.noteCount ?? existing.noteCount,
      updatedAt: args.lastTouchedAt ?? Date.now(),
    });

    return null;
  },
});

export const addNote = mutation({
  args: {
    authUserId: v.string(),
    repoFullName: v.string(),
    body: v.string(),
    createdAt: v.optional(v.number()),
    updatedAt: v.optional(v.number()),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const repo = await findRepoByFullName(ctx, args.repoFullName);

    if (!repo) {
      return null;
    }

    await ctx.db.insert("userNotes", {
      authUserId: args.authUserId,
      repoId: repo._id,
      body: args.body,
      createdAt: args.createdAt ?? Date.now(),
      updatedAt: args.updatedAt ?? args.createdAt ?? Date.now(),
    });

    const state = await ctx.db
      .query("userRepoStates")
      .withIndex("by_authUserId_repoId", (q) =>
        q.eq("authUserId", args.authUserId).eq("repoId", repo._id)
      )
      .unique();

    if (state) {
      await ctx.db.patch(state._id, {
        noteCount: state.noteCount + 1,
        lastTouchedAt: args.updatedAt ?? args.createdAt ?? Date.now(),
        updatedAt: args.updatedAt ?? args.createdAt ?? Date.now(),
      });
    }

    return null;
  },
});

export const listRepoSnapshotsByFullNames = query({
  args: {
    fullNames: v.array(v.string()),
  },
  returns: v.array(
    v.object({
      repoFullName: v.string(),
      capturedAt: v.number(),
      stars: v.number(),
      forks: v.number(),
      openIssues: v.number(),
      pushedAt: v.optional(v.number()),
      latestReleaseAt: v.optional(v.number()),
      momentumScore: v.optional(v.number()),
      neglectScore: v.optional(v.number()),
    })
  ),
  handler: async (ctx, args) => {
    const repos = (await findRepoSpellingsByName(ctx, args.fullNames)).flatMap((spellings) => spellings.slice(0, 1));
    const repoIds = repos.map((repo) => repo._id);
    const fullNameByRepoId = new Map(repos.map((repo) => [repo._id, repo.fullName]));

    const snapshots = await Promise.all(
      repoIds.map(async (repoId) => ({
        repoId,
        items: await ctx.db
          .query("repoSnapshots")
          .withIndex("by_repoId", (q) => q.eq("repoId", repoId))
          .order("desc")
          .take(16),
      }))
    );

    return snapshots.flatMap(({ repoId, items }) => {
      const repoFullName = fullNameByRepoId.get(repoId);
      if (!repoFullName) {
        return [];
      }

      return items.map((snapshot) => ({
        repoFullName,
        capturedAt: snapshot.capturedAt,
        stars: snapshot.stars,
        forks: snapshot.forks,
        openIssues: snapshot.openIssues,
        pushedAt: snapshot.pushedAt,
        latestReleaseAt: snapshot.latestReleaseAt,
        momentumScore: snapshot.momentumScore,
        neglectScore: snapshot.neglectScore,
      }));
    });
  },
});

export const saveRepoSnapshots = mutation({
  args: {
    snapshots: v.array(
      v.object({
        repoFullName: v.string(),
        capturedAt: v.number(),
        stars: v.number(),
        forks: v.number(),
        openIssues: v.number(),
        pushedAt: v.optional(v.number()),
        latestReleaseAt: v.optional(v.number()),
        momentumScore: v.optional(v.number()),
        neglectScore: v.optional(v.number()),
      })
    ),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const repoIdFor = await repoIdsForBatch(
      ctx, args.snapshots.map((snapshot) => snapshot.repoFullName), args.snapshots.length
    );
    for (const snapshot of args.snapshots) {
      const repoId = repoIdFor(snapshot.repoFullName);
      if (!repoId) {
        continue;
      }

      const existing = await ctx.db
        .query("repoSnapshots")
        .withIndex("by_repoId_capturedAt", (q) =>
          q.eq("repoId", repoId).eq("capturedAt", snapshot.capturedAt)
        )
        .unique();

      const payload = {
        repoId,
        capturedAt: snapshot.capturedAt,
        stars: snapshot.stars,
        forks: snapshot.forks,
        openIssues: snapshot.openIssues,
        pushedAt: snapshot.pushedAt,
        latestReleaseAt: snapshot.latestReleaseAt,
        momentumScore: snapshot.momentumScore,
        neglectScore: snapshot.neglectScore,
      };

      if (existing) {
        await ctx.db.patch(existing._id, payload);
      } else {
        await ctx.db.insert("repoSnapshots", payload);
      }
    }

    return null;
  },
});
