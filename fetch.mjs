// Builds your year in code from GitHub, Azure DevOps and GitLab, and writes data.js.
//
//   node fetch.mjs              -> current year
//   node fetch.mjs --year 2025  -> a past year
//
// GitHub uses your `gh` login. Azure DevOps and GitLab use the logins git already has
// (Git Credential Manager), or tokens from env vars / wrapped.config.json. Commits are de-duplicated by SHA across
// branches AND platforms, so a repo mirrored to two places counts once.

import { writeFileSync } from "node:fs";
import { loadConfig, gitConfigEmail, knownAdoOrgs, period, localParts, LANG_COLORS } from "./lib/common.mjs";
import { github } from "./sources/github.mjs";
import { azureDevOps } from "./sources/azure-devops.mjs";
import { gitlab } from "./sources/gitlab.mjs";

const args = process.argv.slice(2);
const yearArg = args.indexOf("--year");
const YEAR = yearArg >= 0 ? Number(args[yearArg + 1]) : new Date().getFullYear();
const { from, to } = period(YEAR);
const config = loadConfig();
const log = (s) => console.log(s);
console.log(`Git Wrapped ${YEAR}  (${from.slice(0, 10)} → ${to.slice(0, 10)})`);

const seenShas = new Set();
const results = [];

const gh = await github({ from, to, seenShas, log });
results.push(gh);

// Your author emails, used to recognise your commits on platforms that can't filter by account.
const emails = [...new Set([...config.emails, gitConfigEmail(), ...gh.emails].filter(Boolean).map((e) => e.toLowerCase()))];
const ctx = { from, to, seenShas, emails, log, config };

// Both use your existing git logins (Git Credential Manager) unless a token is configured.
if (config.azureDevOps.token || config.azureDevOps.orgs.length || knownAdoOrgs().length) {
  try { results.push(await azureDevOps(ctx)); } catch (e) { log(`  ! Azure DevOps failed: ${e.message}`); }
} else log("Azure DevOps: off (no orgs found in git config; set ADO_ORGS)");

try {
  const gl = await gitlab(ctx);
  if (gl) results.push(gl);
  else log(`GitLab: off (git has no login stored for ${config.gitlab.host})`);
} catch (e) { log(`  ! GitLab failed: ${e.message}`); }

// ---------- merge ----------
const repoByKey = new Map(results.flatMap((r) => r.repos).map((r) => [r.key, r]));
const commits = results.flatMap((r) => r.commits.map((c) => ({ ...c, ...localParts(c.authoredDate) })))
  .filter((c) => c.date.startsWith(String(YEAR)));
const events = results.flatMap((r) => r.events);

// ---------- daily calendar (commits + PRs + issues + reviews) ----------
const dayCounts = new Map();
const bump = (date) => dayCounts.set(date, (dayCounts.get(date) || 0) + 1);
const hours = Array(24).fill(0);
const words = {};
const perRepo = new Map();
let additions = 0, deletions = 0, privateCommits = 0, branchOnlyCommits = 0, noLineCommits = 0, longestMsg = "";
for (const c of commits) {
  bump(c.date);
  hours[c.hour]++;
  additions += c.additions || 0;
  deletions += c.deletions || 0;
  if (!c.hasLines) noLineCommits++;
  if (repoByKey.get(c.repoKey)?.isPrivate) privateCommits++;
  if (c.branchOnly) branchOnlyCommits++;
  perRepo.set(c.repoKey, (perRepo.get(c.repoKey) || 0) + 1);
  const first = (c.message || "").trim().split(/[\s:(\[]/)[0].toLowerCase().replace(/[^a-z]/g, "");
  if (first.length > 1 && first !== "merge" && first !== "merged") words[first] = (words[first] || 0) + 1;
  if ((c.message || "").length > longestMsg.length) longestMsg = c.message;
}
for (const e of events) bump(localParts(e.date).date);

const days = [];
for (let d = new Date(Date.UTC(YEAR, 0, 1)); d.toISOString() <= to; d.setUTCDate(d.getUTCDate() + 1)) {
  const date = d.toISOString().slice(0, 10);
  days.push({ date, count: dayCounts.get(date) || 0, weekday: d.getUTCDay() });
}
let longest = 0, run = 0, longestEnd = null;
for (const d of days) {
  run = d.count > 0 ? run + 1 : 0;
  if (run > longest) { longest = run; longestEnd = d.date; }
}
let current = 0;
for (let i = days.length - 1; i >= 0; i--) {
  if (days[i].count > 0) current++;
  else if (i === days.length - 1) continue; // today isn't over yet
  else break;
}
const months = Array(12).fill(0);
const weekdays = Array(7).fill(0);
for (const d of days) {
  months[Number(d.date.slice(5, 7)) - 1] += d.count;
  weekdays[d.weekday] += d.count;
}
const busiestDay = days.reduce((a, b) => (b.count > a.count ? b : a), days[0]);

// ---------- repos + languages (weighted by your commits) ----------
const repoList = [...perRepo.entries()]
  .map(([key, n]) => ({ ...repoByKey.get(key), commits: n }))
  .sort((a, b) => b.commits - a.commits);
const langW = {}, langC = {};
for (const r of repoList) {
  for (const l of r.langs) {
    langW[l.name] = (langW[l.name] || 0) + l.share * r.commits;
    if (l.color) langC[l.name] = l.color;
  }
}
const langSum = Object.values(langW).reduce((a, b) => a + b, 0) || 1;
const languages = Object.entries(langW)
  .map(([name, w]) => ({ name, color: langC[name] || LANG_COLORS[name] || "#888", pct: (w / langSum) * 100 }))
  .sort((a, b) => b.pct - a.pct)
  .slice(0, 6);

const platforms = results.map((r) => ({
  name: r.platform,
  commits: commits.filter((c) => repoByKey.get(c.repoKey)?.platform === r.platform).length,
  repos: repoList.filter((x) => x.platform === r.platform).length,
}));

const total = commits.length;
const night = [22, 23, 0, 1, 2, 3, 4].reduce((s, h) => s + hours[h], 0);
const morning = [5, 6, 7, 8, 9, 10].reduce((s, h) => s + hours[h], 0);
const count = (t) => events.filter((e) => e.type === t).length;

const data = {
  year: YEAR,
  generatedAt: new Date().toISOString(),
  user: gh.user,
  platforms,
  totals: {
    contributions: days.reduce((s, d) => s + d.count, 0),
    commits: total,
    privateCommits,
    publicCommits: total - privateCommits,
    branchOnlyCommits,
    noLineCommits,
    prs: count("pr"),
    issues: count("issue"),
    reviews: count("review"),
    reposTouched: repoList.length,
    privateRepos: repoList.filter((r) => r.isPrivate).length,
    reposCreated: results.reduce((s, r) => s + r.reposCreated, 0),
    stars: results.reduce((s, r) => s + r.stars, 0),
    activeDays: days.filter((d) => d.count > 0).length,
    daysInRange: days.length,
    additions,
    deletions,
  },
  streak: { longest, longestEnd, current },
  busiestDay,
  months,
  weekdays,
  hours,
  peakHour: hours.indexOf(Math.max(...hours)),
  nightShare: total ? night / total : 0,
  morningShare: total ? morning / total : 0,
  calendar: days.map((d) => d.count),
  calendarStart: days[0]?.date,
  repos: repoList.slice(0, 10).map(({ langs, key, ...r }) => r),
  languages,
  topWords: Object.entries(words).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([word, count]) => ({ word, count })),
  longestMsg,
};

writeFileSync(new URL("./data.js", import.meta.url), `window.WRAPPED = ${JSON.stringify(data, null, 2)};\n`);
console.log(
  `\nDone: ${total} commits (${privateCommits} private, ${branchOnlyCommits} branch-only) across ${repoList.length} repos.\n` +
    platforms.map((p) => `  ${p.name}: ${p.commits} commits in ${p.repos} repos`).join("\n") +
    `\nWrote data.js — now run: node serve.mjs`
);
