import type { GitHubGateway } from "../../ports";
import type { GitHubStarPage, RepoCatalog, RepoReadme } from "../../domain/types";

const GITHUB_GRAPHQL_URL = "https://api.github.com/graphql";
const GITHUB_REST_URL = "https://api.github.com";

function toRepoId(fullName: string) {
  return fullName.toLowerCase();
}

function parseRepo(fullName: string) {
  const [owner, name] = fullName.split("/");
  return { owner, name };
}

// Repos looked up per GraphQL request in getRepos. GitHub documents no limit on aliases; the
// documented bounds are 500,000 nodes per call and a 10 second server timeout. 50 repos is about
// 1,050 nodes (up to 20 topics each) and is the page size listStarred already uses for the same fields.
export const REPO_BATCH_SIZE = 50;

// REST lists every topic of a repo and GitHub allows 20 per repo, so one page of 20 is all of them.
const REPO_BATCH_FIELDS = `
  nameWithOwner
  name
  owner { login }
  description
  homepageUrl
  repositoryTopics(first: 20) {
    pageInfo { hasNextPage }
    nodes { topic { name } }
  }
  primaryLanguage { name }
  stargazerCount
  forkCount
  issues(states: OPEN) { totalCount }
  pullRequests(states: OPEN) { totalCount }
  isArchived
  isFork
  pushedAt
  createdAt
  updatedAt
  latestRelease { publishedAt }
`;

type BatchRepoNode = {
  nameWithOwner: string;
  name: string;
  owner: { login: string };
  description?: string | null;
  homepageUrl?: string | null;
  repositoryTopics: { pageInfo: { hasNextPage: boolean }; nodes: Array<{ topic?: { name?: string | null } | null } | null> };
  primaryLanguage?: { name?: string | null } | null;
  stargazerCount: number;
  forkCount: number;
  issues: { totalCount: number };
  pullRequests: { totalCount: number };
  isArchived: boolean;
  isFork: boolean;
  pushedAt?: string | null;
  createdAt?: string | null;
  updatedAt?: string | null;
  latestRelease?: { publishedAt?: string | null } | null;
};

function isCompleteBatchRepo(node: unknown): node is BatchRepoNode {
  const repo = node as Partial<BatchRepoNode> | null;
  return (
    typeof repo?.nameWithOwner === "string" &&
    typeof repo.name === "string" &&
    typeof repo.owner?.login === "string" &&
    typeof repo.stargazerCount === "number" &&
    typeof repo.forkCount === "number" &&
    typeof repo.issues?.totalCount === "number" &&
    typeof repo.pullRequests?.totalCount === "number" &&
    typeof repo.isArchived === "boolean" &&
    typeof repo.isFork === "boolean" &&
    Array.isArray(repo.repositoryTopics?.nodes) &&
    repo.repositoryTopics.pageInfo?.hasNextPage === false
  );
}

export class GitHubApiGateway implements GitHubGateway {
  constructor(private readonly accessToken: string) {}

  /**
   * Looks up many repos in one GraphQL request (at most REPO_BATCH_SIZE), with the same result per
   * repo as getRepo. An entry is null when that repo's answer is missing, incomplete or carries an
   * error: the caller then uses getRepo for it. Throws when the response as a whole cannot be trusted.
   */
  async getRepos(fullNames: string[]): Promise<Array<RepoCatalog | null>> {
    const variables: Record<string, string> = {};
    const lookups = fullNames.flatMap((fullName, index) => {
      const { owner, name } = parseRepo(fullName);
      if (!owner || !name) {
        return [];
      }
      variables[`o${index}`] = owner;
      variables[`n${index}`] = name;
      return [`r${index}: repository(owner: $o${index}, name: $n${index}) { ...RepoFields }`];
    });

    if (lookups.length === 0) {
      return fullNames.map(() => null);
    }

    const declarations = Object.keys(variables).map((key) => `$${key}: String!`).join(", ");
    const response = await fetch(GITHUB_GRAPHQL_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.accessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        query: `query WatchedRepos(${declarations}) { ${lookups.join(" ")} } fragment RepoFields on Repository { ${REPO_BATCH_FIELDS} }`,
        variables,
      }),
    });

    if (!response.ok) {
      throw new Error(`GitHub GraphQL request failed with ${response.status}`);
    }

    // Error messages and bodies are not passed on: they can quote the response.
    const payload = (await response.json().catch(() => null)) as {
      data?: Record<string, unknown> | null;
      errors?: Array<{ path?: unknown[] | null }> | null;
    } | null;
    const data = payload?.data;
    if (!data || typeof data !== "object") {
      throw new Error("GitHub GraphQL batch response had no data");
    }

    const failed = new Set<unknown>();
    for (const error of payload.errors ?? []) {
      if (!error?.path?.length) {
        // An error that names no repo (a rate limit, a timeout) says nothing about which repos are complete.
        throw new Error("GitHub GraphQL batch response had an error that names no repo");
      }
      failed.add(error.path[0]);
    }

    return fullNames.map((_fullName, index) => {
      const node = data[`r${index}`];
      if (failed.has(`r${index}`) || !isCompleteBatchRepo(node)) {
        return null;
      }

      return {
        id: toRepoId(node.nameWithOwner),
        fullName: node.nameWithOwner,
        owner: node.owner.login,
        name: node.name,
        description: node.description ?? "",
        url: `https://github.com/${node.nameWithOwner}`,
        homepage: node.homepageUrl ?? null,
        topics: node.repositoryTopics.nodes.flatMap((topic) => (topic?.topic?.name ? [topic.topic.name] : [])),
        language: node.primaryLanguage?.name ?? null,
        stargazerCount: node.stargazerCount,
        forksCount: node.forkCount,
        // REST open_issues_count counts open pull requests too.
        openIssuesCount: node.issues.totalCount + node.pullRequests.totalCount,
        pushedAt: node.pushedAt ? new Date(node.pushedAt) : null,
        archived: node.isArchived,
        isFork: node.isFork,
        lastReleaseAt: node.latestRelease?.publishedAt ? new Date(node.latestRelease.publishedAt) : null,
        createdAt: node.createdAt ? new Date(node.createdAt) : null,
        updatedAt: node.updatedAt ? new Date(node.updatedAt) : null,
      };
    });
  }

  async listStarred(cursor?: string | null): Promise<GitHubStarPage> {
    const query = `
      query StarredRepos($cursor: String) {
        viewer {
          starredRepositories(first: 50, after: $cursor, orderBy: { field: STARRED_AT, direction: DESC }) {
            pageInfo { hasNextPage endCursor }
            edges {
              starredAt
              node {
                nameWithOwner
                name
                owner { login }
                description
                homepageUrl
                repositoryTopics(first: 12) {
                  nodes {
                    topic { name }
                  }
                }
                primaryLanguage { name }
                stargazerCount
                forkCount
                issues(states: OPEN) { totalCount }
                isArchived
                isFork
                pushedAt
                updatedAt
                createdAt
                latestRelease { publishedAt }
                url
              }
            }
          }
        }
      }
    `;

    const response = await fetch(GITHUB_GRAPHQL_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.accessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ query, variables: { cursor: cursor ?? null } }),
    });

    if (!response.ok) {
      throw new Error(`GitHub GraphQL request failed with ${response.status}`);
    }

    const payload = (await response.json()) as {
      errors?: Array<{ message?: string }>;
      data?: {
        viewer?: {
          starredRepositories?: {
            pageInfo?: { hasNextPage?: boolean; endCursor?: string | null };
            edges?: Array<{
              starredAt: string;
              node: {
                nameWithOwner: string;
                name: string;
                owner: { login: string };
                description?: string | null;
                homepageUrl?: string | null;
                repositoryTopics?: { nodes?: Array<{ topic?: { name?: string | null } | null }> | null } | null;
                primaryLanguage?: { name?: string | null } | null;
                stargazerCount: number;
                forkCount: number;
                issues?: { totalCount: number } | null;
                isArchived: boolean;
                isFork: boolean;
                pushedAt?: string | null;
                updatedAt?: string | null;
                createdAt?: string | null;
                latestRelease?: { publishedAt?: string | null } | null;
                url: string;
              };
            }>;
          };
        };
      };
    };

    if (payload.errors?.length) {
      throw new Error(payload.errors.map((error) => error.message ?? "Unknown GitHub GraphQL error").join("; "));
    }

    const starred = payload.data?.viewer?.starredRepositories;

    return {
      edges:
        starred?.edges?.map((edge) => ({
          starredAt: new Date(edge.starredAt),
          repo: {
            id: toRepoId(edge.node.nameWithOwner),
            fullName: edge.node.nameWithOwner,
            owner: edge.node.owner.login,
            name: edge.node.name,
            description: edge.node.description ?? "",
            url: edge.node.url,
            homepage: edge.node.homepageUrl ?? null,
            topics:
              edge.node.repositoryTopics?.nodes
                ?.flatMap((node) => (node?.topic?.name ? [node.topic.name] : [])) ?? [],
            language: edge.node.primaryLanguage?.name ?? null,
            stargazerCount: edge.node.stargazerCount,
            forksCount: edge.node.forkCount,
            openIssuesCount: edge.node.issues?.totalCount ?? 0,
            pushedAt: edge.node.pushedAt ? new Date(edge.node.pushedAt) : null,
            archived: edge.node.isArchived,
            isFork: edge.node.isFork,
            lastReleaseAt: edge.node.latestRelease?.publishedAt
              ? new Date(edge.node.latestRelease.publishedAt)
              : null,
            createdAt: edge.node.createdAt ? new Date(edge.node.createdAt) : null,
            updatedAt: edge.node.updatedAt ? new Date(edge.node.updatedAt) : null,
          },
        })) ?? [],
      nextCursor: starred?.pageInfo?.hasNextPage ? starred.pageInfo.endCursor ?? null : null,
    };
  }

  async getRepo(fullName: string): Promise<RepoCatalog> {
    const response = await fetch(`${GITHUB_REST_URL}/repos/${fullName}`, {
      headers: {
        Authorization: `Bearer ${this.accessToken}`,
        Accept: "application/vnd.github+json",
      },
    });

    if (!response.ok) {
      throw new Error(`GitHub repo request failed with ${response.status}`);
    }

    const repo = (await response.json()) as {
      full_name: string;
      description?: string | null;
      html_url: string;
      homepage?: string | null;
      topics?: string[];
      language?: string | null;
      stargazers_count: number;
      forks_count: number;
      open_issues_count: number;
      pushed_at?: string | null;
      archived: boolean;
      fork: boolean;
      created_at?: string | null;
      updated_at?: string | null;
      owner: { login: string };
      name: string;
    };

    return {
      id: toRepoId(repo.full_name),
      fullName: repo.full_name,
      owner: repo.owner.login,
      name: repo.name,
      description: repo.description ?? "",
      url: repo.html_url,
      homepage: repo.homepage ?? null,
      topics: repo.topics ?? [],
      language: repo.language ?? null,
      stargazerCount: repo.stargazers_count,
      forksCount: repo.forks_count,
      openIssuesCount: repo.open_issues_count,
      pushedAt: repo.pushed_at ? new Date(repo.pushed_at) : null,
      archived: repo.archived,
      isFork: repo.fork,
      lastReleaseAt: await this.getLatestRelease(repo.full_name),
      createdAt: repo.created_at ? new Date(repo.created_at) : null,
      updatedAt: repo.updated_at ? new Date(repo.updated_at) : null,
    };
  }

  async getLatestRelease(fullName: string): Promise<Date | null> {
    const response = await fetch(`${GITHUB_REST_URL}/repos/${fullName}/releases/latest`, {
      headers: {
        Authorization: `Bearer ${this.accessToken}`,
        Accept: "application/vnd.github+json",
      },
    });

    if (response.status === 404) {
      return null;
    }

    if (!response.ok) {
      throw new Error(`GitHub release request failed with ${response.status}`);
    }

    const release = (await response.json()) as { published_at?: string | null };
    return release.published_at ? new Date(release.published_at) : null;
  }

  async getReadme(fullName: string): Promise<RepoReadme | null> {
    const response = await fetch(`${GITHUB_REST_URL}/repos/${fullName}/readme`, {
      headers: {
        Authorization: `Bearer ${this.accessToken}`,
        Accept: "application/vnd.github.raw+json",
      },
    });

    if (response.status === 404) {
      return null;
    }

    if (!response.ok) {
      throw new Error(`GitHub README request failed with ${response.status}`);
    }

    const content = (await response.text()).trim();
    if (!content) {
      return null;
    }

    return {
      repoId: toRepoId(fullName),
      content,
      fetchedAt: new Date(),
    };
  }
}

export function githubLoginFromFullName(fullName: string) {
  return parseRepo(fullName).owner;
}
