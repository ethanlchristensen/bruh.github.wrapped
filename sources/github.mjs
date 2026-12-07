// GitHub: every repo you can access, every branch, commits authored by you.
// GitHub's own contribution API often drops private commits, so we don't use it for commits.
import { execSync } from "node:child_process";

function getToken() {
  if (process.env.GITHUB_TOKEN) return process.env.GITHUB_TOKEN.trim();
  try { return execSync("gh auth token", { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(); } catch { return null; }
}

export async function github({ from, to, seenShas, log }) {
  const TOKEN = getToken();
  if (!TOKEN) throw new Error("No GitHub token. Run `gh auth login` (repo scope) or set GITHUB_TOKEN.");

  async function gql(query, variables = {}) {
    const res = await fetch("https://api.github.com/graphql", {
      method: "POST",
      headers: { Authorization: `bearer ${TOKEN}`, "Content-Type": "application/json", "User-Agent": "git-wrapped-local" },
      body: JSON.stringify({ query, variables }),
    });
    const json = await res.json();
    if (json.errors) {
      for (const e of json.errors) log(`  ! GitHub: ${e.message}`);
      if (!json.data) throw new Error("GraphQL request failed");
    }
    return json.data;
  }

  const me = (
    await gql(
      `query($from: DateTime!, $to: DateTime!) {
        viewer {
          id login name avatarUrl createdAt
          followers { totalCount }
          repositories(first: 100, ownerAffiliations: OWNER, isFork: false, orderBy: { field: STARGAZERS, direction: DESC }) {
            nodes { stargazerCount createdAt }
          }
          contributionsCollection(from: $from, to: $to) {
            pullRequestContributions(first: 100) { nodes { occurredAt } }
            issueContributions(first: 100) { nodes { occurredAt } }
            pullRequestReviewContributions(first: 100) { nodes { occurredAt } }
          }
        }
      }`,
      { from, to }
    )
  ).viewer;
  const cc = me.contributionsCollection;

  // Every repo pushed to in the period (owned, collaborator, org) + public repos you contributed to.
  const REPO_FIELDS = `
    name nameWithOwner isPrivate stargazerCount url pushedAt
    owner { login }
    primaryLanguage { name color }
    languages(first: 10, orderBy: { field: SIZE, direction: DESC }) { totalSize edges { size node { name color } } }
    defaultBranchRef { name }`;
  const repoMap = new Map();
  let cursor = null;
  outer: for (;;) {
    const d = await gql(
      `query($after: String) {
        viewer {
          repositories(first: 100, after: $after,
            affiliations: [OWNER, COLLABORATOR, ORGANIZATION_MEMBER],
            ownerAffiliations: [OWNER, COLLABORATOR, ORGANIZATION_MEMBER],
            orderBy: { field: PUSHED_AT, direction: DESC }) {
            pageInfo { hasNextPage endCursor }
            nodes { ${REPO_FIELDS} }
          }
        }
      }`,
      { after: cursor }
    );
    const page = d.viewer.repositories;
    for (const r of page.nodes) {
      if (r.pushedAt < from) break outer;
      repoMap.set(r.nameWithOwner, r);
    }
    if (!page.pageInfo.hasNextPage) break;
    cursor = page.pageInfo.endCursor;
  }
  try {
    const d = await gql(
      `{ viewer { repositoriesContributedTo(first: 100, contributionTypes: [COMMIT], includeUserRepositories: true,
           orderBy: { field: PUSHED_AT, direction: DESC }) { nodes { ${REPO_FIELDS} } } } }`
    );
    for (const r of d.viewer.repositoriesContributedTo.nodes) if (r.pushedAt >= from) repoMap.set(r.nameWithOwner, r);
  } catch {}
  const repoNodes = [...repoMap.values()].filter((r) => r.defaultBranchRef);
  log(`GitHub: scanning ${repoNodes.length} repos`);

  // Walk a branch; commits already seen (on any branch, or any platform) are skipped.
  async function walkBranch(r, qualifiedName, seen, onNew) {
    let after = null;
    for (let page = 0; page < 50; page++) {
      const d = await gql(
        `query($owner: String!, $name: String!, $ref: String!, $id: ID!, $since: GitTimestamp!, $until: GitTimestamp!, $after: String) {
          repository(owner: $owner, name: $name) { ref(qualifiedName: $ref) { target { ... on Commit {
            history(first: 100, after: $after, author: { id: $id }, since: $since, until: $until) {
              pageInfo { hasNextPage endCursor }
              nodes { oid authoredDate additions deletions messageHeadline author { email } parents { totalCount } }
            }
          } } } }
        }`,
        { owner: r.owner.login, name: r.name, ref: qualifiedName, id: me.id, since: from, until: to, after }
      );
      const h = d?.repository?.ref?.target?.history;
      if (!h) return;
      let fresh = 0;
      for (const c of h.nodes) {
        if (seen.has(c.oid)) continue;
        seen.add(c.oid);
        fresh++;
        onNew(c);
      }
      // A whole page of commits we already have means we've reached shared history.
      if (!h.pageInfo.hasNextPage || (fresh === 0 && page > 0)) return;
      after = h.pageInfo.endCursor;
    }
  }

  const commits = [];
  const emails = new Set();
  const repos = [];
  for (const r of repoNodes) {
    const seen = new Set();
    const key = `github:${r.nameWithOwner}`;
    const push = (branchOnly) => (c) => {
      if (c.author?.email) emails.add(c.author.email.toLowerCase());
      if (c.parents.totalCount > 1 || seenShas.has(c.oid)) return; // merge commit, or counted elsewhere
      seenShas.add(c.oid);
      commits.push({ id: c.oid, authoredDate: c.authoredDate, additions: c.additions, deletions: c.deletions, message: c.messageHeadline, repoKey: key, branchOnly, hasLines: true });
    };
    try {
      const def = r.defaultBranchRef.name;
      await walkBranch(r, `refs/heads/${def}`, seen, push(false));
      let refAfter = null;
      const branches = [];
      for (;;) {
        const d = await gql(
          `query($owner: String!, $name: String!, $after: String) {
            repository(owner: $owner, name: $name) {
              refs(refPrefix: "refs/heads/", first: 100, after: $after) {
                pageInfo { hasNextPage endCursor }
                nodes { name target { oid ... on Commit { committedDate } } }
              }
            }
          }`,
          { owner: r.owner.login, name: r.name, after: refAfter }
        );
        branches.push(...d.repository.refs.nodes);
        if (!d.repository.refs.pageInfo.hasNextPage) break;
        refAfter = d.repository.refs.pageInfo.endCursor;
      }
      for (const b of branches) {
        if (b.name === def || seen.has(b.target.oid)) continue;
        if (b.target.committedDate && b.target.committedDate < from) continue;
        await walkBranch(r, `refs/heads/${b.name}`, seen, push(true));
      }
    } catch (e) {
      log(`  ! GitHub: skipped ${r.nameWithOwner} (${e.message}; maybe needs SSO authorization)`);
    }
    const total = r.languages.totalSize || 0;
    repos.push({
      key, platform: "GitHub", name: r.name, fullName: r.nameWithOwner, isPrivate: r.isPrivate, stars: r.stargazerCount, url: r.url,
      language: r.primaryLanguage?.name ?? null,
      langs: total ? r.languages.edges.map((e) => ({ name: e.node.name, color: e.node.color, share: e.size / total })) : [],
    });
  }

  let avatar = me.avatarUrl;
  try {
    const img = await fetch(`${me.avatarUrl}${me.avatarUrl.includes("?") ? "&" : "?"}s=400`);
    avatar = `data:${img.headers.get("content-type") || "image/png"};base64,${Buffer.from(await img.arrayBuffer()).toString("base64")}`;
  } catch {}

  return {
    platform: "GitHub",
    user: { login: me.login, name: me.name, avatar, followers: me.followers.totalCount, joined: me.createdAt },
    commits,
    repos,
    emails: [...emails],
    events: [
      ...cc.pullRequestContributions.nodes.map((n) => ({ type: "pr", date: n.occurredAt })),
      ...cc.issueContributions.nodes.map((n) => ({ type: "issue", date: n.occurredAt })),
      ...cc.pullRequestReviewContributions.nodes.map((n) => ({ type: "review", date: n.occurredAt })),
    ],
    stars: me.repositories.nodes.reduce((s, r) => s + r.stargazerCount, 0),
    reposCreated: me.repositories.nodes.filter((r) => r.createdAt >= from && r.createdAt <= to).length,
  };
}
