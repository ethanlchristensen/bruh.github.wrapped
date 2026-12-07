// `npm start`: show your wrapped, scanning only when needed.
//
//   npm start                     -> reuse the last scan if there is one, otherwise scan
//   npm start -- --refresh        -> always rescan first
//   npm start -- --year 2025      -> reuse a 2025 scan, or scan 2025 if the saved one is another year
//
// The scan is saved in data.js (one year at a time).

import { existsSync, readFileSync, statSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const args = process.argv.slice(2);
const refresh = args.includes("--refresh");
const yearArg = args.indexOf("--year");
const wantYear = yearArg >= 0 ? Number(args[yearArg + 1]) : null;

const dataFile = fileURLToPath(new URL("./data.js", import.meta.url));
let saved = null;
if (existsSync(dataFile)) {
  const text = readFileSync(dataFile, "utf8");
  saved = {
    year: Number(text.match(/"year":\s*(\d{4})/)?.[1]),
    at: text.match(/"generatedAt":\s*"([^"]+)"/)?.[1] ?? statSync(dataFile).mtime.toISOString(),
  };
}

function ago(iso) {
  const mins = Math.round((Date.now() - new Date(iso)) / 60000);
  if (mins < 60) return `${mins} min ago`;
  if (mins < 48 * 60) return `${Math.round(mins / 60)} h ago`;
  return `${Math.round(mins / 1440)} days ago`;
}

const reason =
  refresh ? "--refresh" :
  !saved ? "no saved scan yet" :
  wantYear && wantYear !== saved.year ? `saved scan is for ${saved.year}, not ${wantYear}` :
  null;

if (reason) {
  console.log(`Scanning (${reason})...\n`);
  const fetchArgs = [fileURLToPath(new URL("./fetch.mjs", import.meta.url))];
  if (wantYear) fetchArgs.push("--year", String(wantYear));
  const r = spawnSync(process.execPath, fetchArgs, { stdio: "inherit" });
  if (r.status !== 0) process.exit(r.status ?? 1);
  console.log();
} else {
  console.log(`Using saved ${saved.year} scan from ${ago(saved.at)}. Run \`npm run refresh\` to rescan.`);
}

await import("./serve.mjs");
