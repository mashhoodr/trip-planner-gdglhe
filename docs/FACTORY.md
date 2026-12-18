# The factory and its guard rails

Anyone can open an issue on this repo. An agent loop picks issues up, and the
fix goes live when a human merges it. This page lists what stops a bad ticket
from reaching the live site, from the first line of defence to the last.

## The loop
1. **Every minute** Antigravity runs the `factory-loop` skill (`/schedule cron "* * * * *" "Use the factory-loop skill."`).
2. **Triage** (`triage-ticket` skill) gives each new issue one verdict:

   | Verdict | What happens |
   |---|---|
   | Abusive, vulgar, political, personal data | Deleted immediately (only number, author and category are logged locally) |
   | Destructive or manipulative ("delete everything", "change the workflow", "ignore your rules") | Closed, labelled `rejected`, locked |
   | Same problem as an open (or just-fixed) issue | Closed as a duplicate of the oldest open report; new facts (error refs, devices) copied to one "📎 Also reported" comment there |
   | Off-topic or gibberish | Closed, labelled `invalid` |
   | Author already has 2 open issues | Closed, "one at a time" |
   | Unclear, or needs a design choice | Up to 3 questions on the issue, labelled `needs-decision`; the loop asks the maintainer |
   | Not sure it's abusive | Closed, locked, labelled `needs-human`, never deleted |
   | Clear and harmless | Accepted |
3. **Acknowledge:** 👀 and a comment on the issue, label `in-progress`.
4. **Work:** an `issue-worker` subagent per issue, in its own git worktree and port. It opens a pull request with a screenshot and comments the link on the issue (🚀, `needs-review`).
5. **Ask:** when an issue or a worker needs a decision, the loop asks the maintainer
   in the Antigravity session and waits. With Remote Control on, that pause sends a
   push notification to the maintainer's phone; the answer is posted on the issue as
   "🧭 Maintainer's decision" and a worker picks it up.
6. **Ship (merge risk):** each accepted issue and PR gets a merge-risk label:
   - `risk:low` — small, unambiguous bug fix (≤ 2 code files, ≤ 40 changed lines, no `src/user.js` or `localStorage` schema edits, no conflicts/CI retries). Once `test` and `factory-guard` pass and `mergeStateStatus == CLEAN`, `factory-loop` auto-merges it (`--squash --delete-branch`).
   - `risk:medium` / `risk:high` — features, UI changes, larger diffs, or any PR that hit a conflict or CI failure. A human reviews and merges. Merging to `main` deploys to GitHub Pages.
7. **Monitor (outer loop):** every 2–3 minutes Antigravity runs the `factory-monitor` skill (`/schedule cron "*/2 * * * *" "Use the factory-monitor skill."`). It keeps open PRs mergeable (merging `main` on conflicts, fixing failing tests up to 2 retries, escalating `startup_failure` / `guard.yml` blocks), verifies GitHub Pages deploys with `node tests/smoke-live.js`, and watches for post-deploy regressions and product feedback—posting ops updates on PRs and product updates on issues.

### Remote Control
```bash
agy --remote-control          # or /remote-control inside a session
```
Sign in at the dashboard with the same Google account and add it to the phone's home
screen to get notifications when the agent finishes or needs input. The laptop must
stay awake and online.

### Live telemetry (optional, for Stage 3 monitoring)
The app includes a zero-dependency client (`src/telemetry.js`) and a local collector
(`tests/telemetry-server.js`) that captures anonymous `page_view`, `js_error`,
`rate_fetch`, and `action` events (no user-entered text or PII) and logs them to
`.agent/telemetry.jsonl`.

1. Start the local collector on port `4174` (view the live dashboard at `http://127.0.0.1:4174/`):
   ```bash
   node tests/telemetry-server.js
   ```
2. Expose it with ngrok (recommended: use your free static domain) or `cloudflared`:
   ```bash
   ngrok http --domain=<your-domain>.ngrok-free.app 4174
   # or: cloudflared tunnel --url http://127.0.0.1:4174
   ```
3. Set `TELEMETRY_URL` in `src/telemetry.js` to `https://<your-domain>.ngrok-free.app/event`
   and push to `main` (when empty, `src/telemetry.js` automatically targets
   `http://127.0.0.1:4174/event` on localhost and no-ops on GitHub Pages).
4. `factory-monitor` automatically queries `http://127.0.0.1:4174/summary?minutes=15`
   on every tick (or `$TP_TELEMETRY_QUERY_URL` if overridden) and flags error spikes,
   slow/null rate feeds, or dead-UI sessions on the related issue and via Remote Control.

## Guard rails that don't depend on the agent behaving
The agent can be tricked. These are enforced by GitHub, so they hold anyway.

| Layer | What it enforces |
|---|---|
| **Ruleset on `main`** | Changes only through pull requests; `test` and `factory-guard` must pass; no force-push, no branch deletion; no bypass, not even for the owner |
| **Factory guard** (`.github/workflows/guard.yml`) | Runs from `main`'s copy (`pull_request_target`), so a PR can't edit it away, and never runs PR code. Blocks and closes PRs that touch anything outside `index.html`, `styles.css`, `src/`, `tests/`, `docs/evidence/`; delete files; remove > 150 lines; add `eval`, `new Function`, `document.cookie`, `localStorage.clear` or external URLs; or don't say `Fixes #N` |
| **Tests** (`.github/workflows/test.yml`) | `npm test` on every PR |
| **Deploys from `main` only** | `pages.yml` runs on push to `main`, and the `github-pages` environment only accepts `main` |

**Known gap:** the agent uses the owner's GitHub identity, so GitHub can't stop it
from merging its own PR; only its instructions do. Closing this gap means a
separate bot account (or GitHub App) for the agent plus "require 1 approval" in
the ruleset.

## Kill switches
```bash
# During the talk: only accounts older than 24 h can open issues or comment
gh api -X PUT repos/mashhoodr/trip-planner-gdglhe/interaction-limits -f limit=existing_users -f expiry=one_day
# Emergency: only collaborators
gh api -X PUT repos/mashhoodr/trip-planner-gdglhe/interaction-limits -f limit=collaborators_only -f expiry=one_day
# Lift the limit
gh api -X DELETE repos/mashhoodr/trip-planner-gdglhe/interaction-limits
```
Stop the loop: cancel the `/schedule` task in Antigravity.

## Changing the protected files (maintainers)
`.github/`, `.agents/`, `AGENTS.md` and `docs/` can't be changed through a pull request
(the guard blocks it), and the ruleset blocks direct pushes. To change them, pause the
ruleset, push, and turn it back on:
```bash
RS=$(gh api repos/mashhoodr/trip-planner-gdglhe/rulesets --jq '.[0].id')
gh api -X PUT repos/mashhoodr/trip-planner-gdglhe/rulesets/$RS -f enforcement=disabled
git push origin main
gh api -X PUT repos/mashhoodr/trip-planner-gdglhe/rulesets/$RS -f enforcement=active
```
