// Azure DevOps: every repo in each org, every branch, commits whose author email is yours.
// Auth: by default, the same login `git` uses (Git Credential Manager). Or a PAT in ADO_TOKEN /
//   wrapped.config.json with Code (Read) + Project and Team (Read).
// Orgs: ADO_ORGS / config, else the orgs your git config knows, else (PAT only) all your orgs.
// ADO's commit API has no line counts, so ADO commits count toward everything except +/− lines.
import { getJson, gitCredential, knownAdoOrgs } from "../lib/common.mjs";

const API = "api-version=7.1";

export async function azureDevOps({ from, to, seenShas, emails, log, config }) {
  const { token } = config.azureDevOps;
  const b64 = (s) => Buffer.from(s).toString("base64");
  const headersFor = (org) => {
    if (token) return { Authorization: `Basic ${b64(`:${token}`)}` };
    const c = gitCredential(`https://dev.azure.com/${org}`);
    if (!c) return null;
    // GCM hands out either an Entra OAuth token (a JWT) or a PAT.
    return { Authorization: c.password.startsWith("eyJ") ? `Bearer ${c.password}` : `Basic ${b64(`${c.username}:${c.password}`)}` };
  };

  let orgs = config.azureDevOps.orgs.length ? config.azureDevOps.orgs : knownAdoOrgs();
  if (!orgs.length && token) {
    const h = headersFor();
    const profile = await getJson(`https://app.vssps.visualstudio.com/_apis/profile/profiles/me?${API}`, h);
    const accounts = await getJson(`https://app.vssps.visualstudio.com/_apis/accounts?memberId=${profile.id}&${API}`, h);
    orgs = accounts.value.map((a) => a.accountName);
  }
  if (!orgs.length) throw new Error("no organizations found (set ADO_ORGS or azureDevOps.orgs)");
  log(`Azure DevOps: orgs ${orgs.join(", ")}`);

  const commits = [], repos = [], events = [];
  const myEmails = new Set(emails);
  let myName = null;

  for (const org of orgs) {
    const base = `https://dev.azure.com/${encodeURIComponent(org)}`;
    const headers = headersFor(org);
    if (!headers) {
      log(`  ! Azure DevOps: no git login stored for ${org} (run any git command against it once, or set ADO_TOKEN)`);
      continue;
    }
    const get = (url) => getJson(url, headers);
    let me;
    try {
      me = (await get(`${base}/_apis/connectionData`)).authenticatedUser;
    } catch (e) {
      log(`  ! Azure DevOps: can't open ${org} (${e.message})`);
      continue;
    }
    const acct = me.properties?.Account?.$value;
    if (acct) myEmails.add(acct.toLowerCase());
    myName = me.providerDisplayName || myName;
    const isMine = (a) => a && ((a.email && myEmails.has(a.email.toLowerCase())) || (myName && a.name === myName));

    const repoList = (await get(`${base}/_apis/git/repositories?${API}`)).value.filter((r) => !r.isDisabled && r.size > 0);

    // Language breakdown per repo, from project analytics (optional; may be off for the org).
    const langsByRepo = new Map();
    for (const project of new Set(repoList.map((r) => r.project.id))) {
      try {
        const m = await get(`${base}/${project}/_apis/projectanalysis/languagemetrics?${API}-preview.1`);
        for (const ra of m.repositoryLanguageAnalytics || [])
          langsByRepo.set(ra.id, (ra.languageBreakdown || []).filter((l) => l.languagePercentage).map((l) => ({ name: l.name, share: l.languagePercentage / 100 })));
      } catch {}
    }

    for (const r of repoList) {
      const key = `ado:${org}/${r.project.name}/${r.name}`;
      const seen = new Set();
      const repoBase = `${base}/${r.project.id}/_apis/git/repositories/${r.id}`;
      const def = (r.defaultBranch || "").replace(/^refs\/heads\//, "");
      let refs = [];
      try {
        refs = (await get(`${repoBase}/refs?filter=heads/&${API}`)).value;
      } catch (e) {
        log(`  ! Azure DevOps: skipped ${key} (${e.message})`);
        continue;
      }
      const branches = refs.map((x) => ({ name: x.name.replace(/^refs\/heads\//, ""), tip: x.objectId }))
        .sort((a, b) => (a.name === def ? -1 : b.name === def ? 1 : 0));

      for (const b of branches) {
        if (b.name !== def && seen.has(b.tip)) continue; // already merged into something we walked
        for (let skip = 0; skip < 20000; skip += 1000) {
          const q = new URLSearchParams({
            "searchCriteria.itemVersion.version": b.name,
            "searchCriteria.itemVersion.versionType": "branch",
            "searchCriteria.fromDate": from,
            "searchCriteria.toDate": to,
            "searchCriteria.$top": "1000",
            "searchCriteria.$skip": String(skip),
          });
          let page;
          try { page = (await get(`${repoBase}/commits?${q}&${API}`)).value; } catch { break; }
          for (const c of page) {
            if (seen.has(c.commitId)) continue;
            seen.add(c.commitId);
            if (!isMine(c.author) || seenShas.has(c.commitId)) continue;
            if (c.parents?.length > 1 || /^Merge (branch|remote-tracking|pull request)/.test(c.comment || "")) continue;
            seenShas.add(c.commitId);
            commits.push({
              id: c.commitId, authoredDate: c.author.date, additions: 0, deletions: 0, hasLines: false,
              message: (c.comment || "").split("\n")[0], repoKey: key, branchOnly: b.name !== def,
            });
          }
          if (page.length < 1000) break;
        }
      }
      repos.push({
        key, platform: "Azure DevOps", name: r.name, fullName: `${org}/${r.project.name}/${r.name}`,
        isPrivate: r.project.visibility !== "public", stars: 0, url: r.webUrl,
        language: langsByRepo.get(r.id)?.[0]?.name ?? null, langs: langsByRepo.get(r.id) || [],
      });
    }

    // Pull requests you opened (and ones you voted on as a reviewer).
    for (const project of new Set(repoList.map((r) => r.project.id))) {
      for (const [type, crit] of [["pr", "creatorId"], ["review", "reviewerId"]]) {
        try {
          const prs = (await get(`${base}/${project}/_apis/git/pullrequests?searchCriteria.${crit}=${me.id}&searchCriteria.status=all&$top=1000&${API}`)).value;
          for (const pr of prs) {
            if (type === "review" && !(pr.reviewers || []).some((rv) => rv.id === me.id && rv.vote !== 0)) continue;
            const date = type === "pr" ? pr.creationDate : pr.closedDate || pr.creationDate;
            if (date >= from && date <= to) events.push({ type, date });
          }
        } catch {}
      }
    }
  }
  log(`Azure DevOps: ${commits.length} commits in ${repos.filter((r) => commits.some((c) => c.repoKey === r.key)).length} repos`);
  return { platform: "Azure DevOps", commits, repos, events, stars: 0, reposCreated: 0 };
}
