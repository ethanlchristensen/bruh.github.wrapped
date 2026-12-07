// GitLab (gitlab.com or self-hosted): every project you're a member of, all branches,
// commits whose author email is yours. Auth: the login `git` uses (Git Credential Manager),
// or a PAT with `read_api` in GITLAB_TOKEN / wrapped.config.json.
// Self-hosted: GITLAB_HOST=https://gitlab.mycompany.com
import { getJson, gitCredential, LANG_COLORS } from "../lib/common.mjs";

export async function gitlab({ from, to, seenShas, emails, log, config }) {
  const { token, host } = config.gitlab;
  const api = `${host}/api/v4`;
  let headers = token ? { "PRIVATE-TOKEN": token } : null;
  if (!headers) {
    const c = gitCredential(host);
    if (!c) return null; // not logged in to this GitLab: skip quietly
    // GCM stores either an OAuth token (username "oauth2") or a PAT.
    const tries = [{ Authorization: `Bearer ${c.password}` }, { "PRIVATE-TOKEN": c.password }];
    for (const h of c.username === "oauth2" ? tries : tries.reverse()) {
      try { await getJson(`${api}/user`, h); headers = h; break; } catch {}
    }
    // Usually: GCM's GitLab OAuth token only carries git scopes (read/write_repository), not `api`.
    if (!headers) throw new Error(`git's login for ${host} only allows git push/pull, not the API. Set GITLAB_TOKEN to a PAT with read_api`);
  }

  // Follows GitLab's page headers.
  async function all(path, params = {}) {
    const out = [];
    for (let page = 1; page; ) {
      const q = new URLSearchParams({ per_page: "100", page: String(page), ...params });
      const { body, headers: h } = await getJson(`${api}${path}?${q}`, headers, { withHeaders: true });
      out.push(...body);
      page = Number(h.get("x-next-page")) || 0;
    }
    return out;
  }

  const me = await getJson(`${api}/user`, headers);
  const myEmails = new Set(emails);
  for (const e of [me.email, me.public_email, me.commit_email]) if (e) myEmails.add(e.toLowerCase());
  const isMine = (c) => myEmails.has((c.author_email || "").toLowerCase()) || c.author_name === me.name || c.author_name === me.username;

  const projects = (await all("/projects", { membership: "true", last_activity_after: from, archived: "false" }))
    .filter((p) => !p.empty_repo && p.default_branch);
  log(`GitLab (${host.replace(/^https?:\/\//, "")}): scanning ${projects.length} projects as @${me.username}`);

  const commits = [], repos = [];
  for (const p of projects) {
    const key = `gitlab:${p.path_with_namespace}`;
    try {
      // Default branch first, then everything else (all=true) to catch branch-only commits.
      const base = { since: from, until: to, with_stats: "true" };
      const onDefault = await all(`/projects/${p.id}/repository/commits`, { ...base, ref_name: p.default_branch });
      const defaultIds = new Set(onDefault.map((c) => c.id));
      const everything = await all(`/projects/${p.id}/repository/commits`, { ...base, all: "true" });
      for (const c of [...onDefault, ...everything]) {
        if (seenShas.has(c.id) || !isMine(c) || (c.parent_ids || []).length > 1) continue;
        seenShas.add(c.id);
        commits.push({
          id: c.id, authoredDate: c.authored_date, additions: c.stats?.additions || 0, deletions: c.stats?.deletions || 0,
          hasLines: true, message: c.title, repoKey: key, branchOnly: !defaultIds.has(c.id),
        });
      }
    } catch (e) {
      log(`  ! GitLab: skipped ${p.path_with_namespace} (${e.message})`);
      continue;
    }
    let langs = [];
    try {
      const l = await getJson(`${api}/projects/${p.id}/languages`, headers);
      langs = Object.entries(l).map(([name, pct]) => ({ name, color: LANG_COLORS[name], share: pct / 100 }));
    } catch {}
    repos.push({
      key, platform: "GitLab", name: p.path, fullName: p.path_with_namespace, isPrivate: p.visibility !== "public",
      stars: p.star_count || 0, url: p.web_url, language: langs.sort((a, b) => b.share - a.share)[0]?.name ?? null, langs,
    });
  }

  const events = [];
  const range = { created_after: from, created_before: to, scope: "created_by_me", state: "all" };
  try { for (const mr of await all("/merge_requests", range)) events.push({ type: "pr", date: mr.created_at }); } catch {}
  try { for (const is of await all("/issues", range)) events.push({ type: "issue", date: is.created_at }); } catch {}

  const owned = projects.filter((p) => p.namespace?.path === me.username);
  log(`GitLab: ${commits.length} commits`);
  return {
    platform: "GitLab", commits, repos, events,
    stars: owned.reduce((s, p) => s + (p.star_count || 0), 0),
    reposCreated: owned.filter((p) => p.created_at >= from && p.created_at <= to).length,
  };
}
