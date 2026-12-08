# Git Wrapped

A Spotify-Wrapped-style recap of your year in code. It covers **GitHub, Azure DevOps and GitLab**, includes **private repos**, and runs on your machine only.

```
npm start                      # scan once, then reuse that scan on later runs
npm run refresh                # rescan, then open
npm start -- --year 2025       # a past year (rescans if the saved scan is a different year)
npm run refresh -- --only ado  # rescan just one platform: github, ado or gitlab (or github,ado)
```

Then open http://localhost:4173. The first run scans every repo and branch, which takes a minute or two. The scan is saved to `data.js`, so later `npm start` runs open right away. Run `npm run refresh` when you want new numbers.

Each platform's results are also saved separately (in `cache/`). So if you set up Azure DevOps or GitLab later, `npm run refresh -- --only ado` scans just that platform and reuses your saved GitHub results. `--only` never scans the platforms you didn't list: if one has nothing saved yet (say, a fresh clone), it's left out until you run `--only` with it, and the scan says so.

Click or use the arrow keys to move through the story. The last slide is a summary card in four styles (Pop, Midnight, Terminal, Receipt) that you can download as a PNG. Tick "Hide private repo names" before sharing it. Open `http://localhost:4173/#card` to go straight to the card.

## Sources

| Platform | How it signs in | What it counts |
|---|---|---|
| GitHub | your `gh` login (or `GITHUB_TOKEN`), `repo` scope | commits on every branch, line counts, PRs, issues, reviews, stars |
| Azure DevOps | **your existing git login** (Git Credential Manager), or `ADO_TOKEN` | commits on every branch, PRs opened, PRs you voted on. No line counts (ADO's API doesn't return them). |
| GitLab | `GITLAB_TOKEN`: a PAT with **read_api** (git's own GitLab login can only push/pull, not read the API) | commits on every branch, line counts, MRs, issues, stars |

Azure DevOps works with no setup: the script asks Git Credential Manager for the login `git pull` already uses (it never prompts, and the token only goes to dev.azure.com). Orgs are read from your git config. GitLab needs a token. To set tokens or orgs yourself, copy `wrapped.config.example.json` to `wrapped.config.json`, or use env vars:

```powershell
$env:ADO_TOKEN = "..."; $env:ADO_ORGS = "your-org"
$env:GITLAB_TOKEN = "..."   # plus $env:GITLAB_HOST for self-hosted GitLab
node fetch.mjs
```

If you leave out the ADO orgs, they're discovered automatically. That only works if the PAT was created for "All accessible organizations".

**Matching your commits.** GitHub knows which commits are yours. Azure DevOps and GitLab match commits by author email. The script uses your `git config user.email`, the emails on your GitHub commits, and your ADO / GitLab account emails. If you commit at work with another address, add it to `"emails"` in the config.

**No double counting.** Commits are de-duplicated by SHA across branches *and* platforms. A repo mirrored from Azure DevOps to GitHub counts once.

## Why online wrapped tools miss private work

They use GitHub's contribution API (`contributionsCollection`), which often leaves private commits out, even for your own token. This script lists every repo you can access instead and reads every branch's history.

What it still can't see:
- commits on branches that were deleted after a squash or rebase merge (the merged result still counts)
- commits made with an email the script doesn't know about (see above)
- GitHub org repos that need SSO authorization for the `gh` token

`data.js` and `cache/` (your private repo names) and `wrapped.config.json` (your tokens) are all in `.gitignore`.
