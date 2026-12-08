import { existsSync, readFileSync } from "node:fs";
import { execSync } from "node:child_process";

// Optional, gitignored config file. Env vars win over it.
export function loadConfig() {
  const url = new URL("../wrapped.config.json", import.meta.url);
  const file = existsSync(url) ? JSON.parse(readFileSync(url, "utf8")) : {};
  const list = (s) => (s ? s.split(",").map((x) => x.trim()).filter(Boolean) : null);
  return {
    emails: [...(file.emails || []), ...(list(process.env.WRAPPED_EMAILS) || [])],
    azureDevOps: {
      token: process.env.ADO_TOKEN || file.azureDevOps?.token || null,
      orgs: list(process.env.ADO_ORGS) || file.azureDevOps?.orgs || [],
    },
    gitlab: {
      token: process.env.GITLAB_TOKEN || file.gitlab?.token || null,
      host: (process.env.GITLAB_HOST || file.gitlab?.host || "https://gitlab.com").replace(/\/+$/, ""),
    },
  };
}

// Ask Git's credential helper (Git Credential Manager on Windows) for the login it already
// uses for `git pull` on this host. Never prompts: if nothing is stored, returns null.
// The token stays in memory and is only sent to that same host's API.
export function gitCredential(url) {
  try {
    const out = execSync("git credential fill", {
      input: `url=${url}\n\n`,
      encoding: "utf8",
      timeout: 30000,
      stdio: ["pipe", "pipe", "ignore"],
      env: { ...process.env, GCM_INTERACTIVE: "never", GIT_TERMINAL_PROMPT: "0", GCM_GUI_PROMPT: "false" },
    });
    const get = (k) => out.match(new RegExp(`^${k}=(.*)$`, "m"))?.[1];
    const password = get("password");
    return password ? { username: get("username") || "", password } : null;
  } catch {
    return null;
  }
}

// Azure DevOps orgs this machine knows about: GCM's per-org settings + local clone remotes.
export function knownAdoOrgs() {
  const orgs = new Set();
  try {
    const cfg = execSync("git config --global --list", { encoding: "utf8" });
    for (const m of cfg.matchAll(/^credential\.azrepos:org\/([^.]+)\./gm)) orgs.add(m[1]);
    for (const m of cfg.matchAll(/dev\.azure\.com\/([^/\s.]+)/g)) orgs.add(m[1]);
    for (const m of cfg.matchAll(/\/\/([^.\/\s]+)\.visualstudio\.com/g)) orgs.add(m[1]);
  } catch {}
  return [...orgs];
}

export function gitConfigEmail() {
  try { return execSync("git config --global user.email", { encoding: "utf8" }).trim() || null; } catch { return null; }
}

export function gitConfigName() {
  try { return execSync("git config --global user.name", { encoding: "utf8" }).trim() || null; } catch { return null; }
}

export function period(year) {
  const from = new Date(Date.UTC(year, 0, 1)).toISOString();
  const endOfYear = new Date(Date.UTC(year, 11, 31, 23, 59, 59));
  const to = (endOfYear > new Date() ? new Date() : endOfYear).toISOString();
  return { from, to };
}

// authoredDate keeps the author's UTC offset when git recorded one: use the wall-clock
// time from the string; if it's plain UTC ("Z"), convert to this machine's timezone.
export function localParts(iso) {
  const m = iso.match(/^(\d{4}-\d{2}-\d{2})T(\d{2}):\d{2}:\d{2}(?:\.\d+)?[+-]\d{2}:?\d{2}$/);
  if (m) return { date: m[1], hour: Number(m[2]) };
  const d = new Date(iso);
  const date = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  return { date, hour: d.getHours() };
}

export async function getJson(url, headers, { withHeaders = false } = {}) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const res = await fetch(url, { headers: { "User-Agent": "git-wrapped-local", Accept: "application/json", ...headers } });
    if (res.status === 429 || res.status >= 500) {
      await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
      continue;
    }
    const text = await res.text();
    if (!res.ok) throw new Error(`${res.status} ${res.statusText} for ${url.split("?")[0]}`);
    let body;
    try { body = JSON.parse(text); } catch { throw new Error(`Non-JSON response from ${url.split("?")[0]} (token rejected?)`); }
    return withHeaders ? { body, headers: res.headers } : body;
  }
  throw new Error(`Gave up after retries: ${url.split("?")[0]}`);
}

// Fallback colours for languages from platforms that don't send one (GitHub's linguist colours).
export const LANG_COLORS = {
  Python: "#3572A5", TypeScript: "#3178c6", JavaScript: "#f1e05a", "C#": "#178600", Java: "#b07219", Go: "#00ADD8",
  Rust: "#dea584", "C++": "#f34b7d", C: "#555555", HTML: "#e34c26", CSS: "#663399", SCSS: "#c6538c", Shell: "#89e051",
  PowerShell: "#012456", Dockerfile: "#384d54", Kotlin: "#A97BFF", Swift: "#F05138", Ruby: "#701516", PHP: "#4F5D95",
  Vue: "#41b883", Svelte: "#ff3e00", Dart: "#00B4AB", HCL: "#844FBA", SQL: "#e38c00", TSQL: "#e38c00", YAML: "#cb171e",
  Bicep: "#519aba", Lua: "#000080", "Jupyter Notebook": "#DA5B0B", Markdown: "#083fa1",
};
