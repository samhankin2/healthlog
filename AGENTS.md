# AGENTS.md

Working notes for any agent (or human) picking up this repository.

## What this is

HealthLog — a personal weight + calorie tracker. Svelte 5 frontend on
GitHub Pages, a zero-dependency Node 24 API with SQLite on a free Oracle Cloud
VPS, and a chat-based food logger that asks two AI models and reconciles their
answers in code.

`SPEC.md` is the authoritative contract. Read it before changing behaviour; if a
change contradicts it, report the conflict instead of silently deviating.

## Read this first

`C:\Users\hanki\Development\vps-deploy-playbook\DEPLOYMENT.md` — the deployment
playbook. It carries every failure mode already paid for: the exact OCI launch
body, Oracle's iptables `REJECT` rule that silently drops 80/443, the GitHub
Pages sub-path trap, `sslip.io` rate limits, and the deploy-and-rollback pattern.
Do not re-derive any of it.

## Layout

```
SPEC.md               the contract
reference/
  svelte-contract.md  the component/state/backend contract the UI is built against
  legacy-ui/          the TypeScript DOM app the Svelte port replaced (reference
                      only — not built, not part of the app)
src/
  main.ts             entry: mount(App) — Svelte 5
  App.svelte          shell: auth gate, hash router, tab bar / side rail
  views/              Login, Chat, Dashboard, Weight, Calories, Lifting, Insights, YearReview, Foods, Settings, History, Activity
  lib/
    api.ts            the ONLY module that calls fetch
    auth.ts format.ts pwa.ts types.ts store.ts   framework-agnostic
    state.svelte.ts   the reactive state + actions (runes)
    icons.ts toast.svelte.ts
    components/       shared Svelte components
    panels/ charts/   view-specific components
    viz/              hand-drawn SVG charts for Insights (no chart library)
    review/           Year in review only: day wheel, night sky, barbell, month panels, count-ups, reveal/confetti
    yearReview.ts     Year in review numbers: chapters, comparisons, months, days that stood out (pure)
    zip.ts garminExport.ts insights.ts   Garmin export reader/normaliser + analysis (pure)
    lifting.ts        lift analysis: e1RM, records, status, load, Insights merge (pure)
    liftAnalysis.ts   lifting analytics: trends, strength index, form factors, rest, consistency (pure)
    progression.ts    the progression engine: rep ranges, next-session plan, mid-session next set, deload hint (pure)
    fatigue.ts        exercise order: pre-fatigue from related lifts done earlier in a workout, and its cost (pure)
    weightTrend.ts    weight trend (EMA over interpolated days), pace fit, weekly/monthly change, weekday pattern (pure)
    sides.ts          one side at a time: pairs each-arm entries into sets (pure)
    lifting.svelte.ts lifting state + offline outbox + rest timer
    clientLog.ts      device-side diagnostics: failed requests, outages, boots, errors; api.ts uploads them
    sharing.svelte.ts partner link + shared-meal inbox (components/SharedMealInbox, PartnerCard)
    lift/             the gym logger, exercise picker/page, routine editor, steppers, rest timer
  design/             tokens.css + ui.css — the design system, global CSS
index.html            Vite entry
public/               files Vite copies verbatim into dist/
  api-config.js       runtime API base — REWRITTEN by the Pages workflow
  .nojekyll           keep Pages from running Jekyll
server/               API — node:http + node:sqlite, zero runtime dependencies
  index.js            server, router, static fallback
  db.js auth.js ai.js lib/ routes/ cli.js   (cli.js: admin - stats, sql, backups, invites)
  lib/garminStore.js  the only writer of Garmin rows (live sync + export import)
  lib/cronometer.js   Cronometer food-diary sync (unofficial web API; keeps the session, never the password)
  lib/coros.js        COROS watch sync over COROS's official MCP (OAuth; corosMcp.js client, corosParse.js text parsers)
  lib/partners.js     partner link (mutual by email); routes/sharing.js: share a meal, inbox, accept/dismiss
  lib/oauth.js        OAuth for the MCP connector; routes/oauth.js: sign-in page, token endpoint
  lib/mcpTools.js     MCP tool catalogue; routes/mcp.js runs each tool through the real routes
  lib/laneway/        Laneway (the laneway frontend's API): store.js list/sits/calendar/ideas; nights.js its
                      dinners out as the meal plan shows them; types.js types and tags; films.js the watchlist;
                      box.js screenshots and links for Claude to look up; links.js reads a link's page (public
                      addresses only); geo.js Maps-link coordinates, Nominatim lookups; fields.js input checks
  lib/bingo/          Bingo (the bingo frontend's API): squares.js the 36 squares, store.js every rule,
                      feeds.js Letterboxd/Goodreads/Wikidata, sync.js schedule, push.js reminders
sync/
  garmin_sync.py      Garmin fetcher (python-garminconnect); spawned by server/lib/garmin.js
  requirements.txt    the pinned version — the only Python dependency
deploy/
  garmin-setup.sh     installs the Garmin venv at /opt/healthlog-garmin (idempotent)
  bootstrap.sh        one-shot VPS install (Node 24, Caddy, user, dirs, env, unit, firewall)
  healthlog-deploy.sh installed as /usr/local/bin/healthlog-deploy
  healthlog.service   systemd unit
  Caddyfile           the live /etc/caddy/Caddyfile, __PUBLIC_IP__ placeholder; other projects on the box
                      have their own files in /etc/caddy/sites/
  swap.sh             2 GB swap file (idempotent)
  install-vps.sh      scp + run bootstrap over ssh
.github/workflows/    test.yml (both others wait for it), pages.yml (frontend), deploy.yml (API)
qa/                   smoke / API / browser checks; run-all.mjs is `npm test`, what CI runs before a deploy
                      backup-test.mjs: snapshot retention
                      garmin-export-test.mjs <zip>: runs the browser importer on a real export
                      cronometer-test.mjs: Cronometer sync against a fake cronometer.com
                      cronometer-browser-test.mjs: the Settings card in headless Edge (after npm run build)
                      coros-test.mjs: COROS OAuth + MCP sync against a fake COROS
                      lifting-browser-test.mjs: headless-Edge run of the gym logger (after npm run build)
                      weight-trend-test.mjs: weight trend maths on synthetic weigh-ins with known answers
                      year-review-test.mjs: year in review on synthetic data with known answers
                      progression-test.mjs: progression engine on realistic training histories
                      lift-analysis-test.mjs: analytics on synthetic logs with known answers
                      model-bench-test.mjs: background model panel recording + scoring (AI_MOCK)
                      sharing-browser-test.mjs: partner meal sharing in headless Edge (after npm run build)
                      mcp-test.mjs: MCP connector - OAuth sign-in, every tool, refresh, scoping
                      target-periods-test.mjs: dated calorie targets - routes, overlaps, per-day dashboard targets
                      laneway-api-test.mjs: Laneway API with a fake Nominatim - list, sits, calendar,
                      meal-plan out nights and conflicts, ideas (ignored, deleted, found again), swipes, scoping, types and tags, films,
                      the box, reading links (saved pages, no web)
                      bingo-api-test.mjs: Bingo API with fake feeds and a movable day - counts, streaks,
                      watch matches, sync, reminders, MCP tools
```

## Commands

```bash
npm install && npm run build     # frontend: svelte-check + vite -> dist/
node server/index.js             # API + built site on http://127.0.0.1:8787
npm run dev                      # Vite dev server (:5173, proxies /api)
npm run check                    # svelte-check only
npm test                         # every suite without a browser (~15 s); npm test -- planner for one
node server/cli.js invite create --note "local"
node server/cli.js stats | users | sql "..." | backup   # admin; sql is read-only without --write
scripts/hl status | stats | sql "..." | shell | logs -f # the same, against the live box over SSH
```

`scripts/hl` is the way to inspect production (README → Operations). It goes
through `server/cli.js` on the box, so it needs the current `cli.js` deployed.

No `npm install` on the server: the API imports only Node built-ins
(`node:sqlite`, `node:http`, `node:crypto`). `package.json` is frontend-only.

## Hard rules

- **Plain Svelte 5, not SvelteKit.** No SSR, no adapter, no prerendering, no
  routing config. `vite-plugin-svelte` + `vite build` → `dist/`.
- **Hash routing, not path routing.** GitHub Pages has no rewrites, so a deep
  link or a refresh on `/healthlog/dashboard` would 404. The app routes on
  `#/dashboard`.
- **`base: './'`** in `vite.config.ts`, and `relative` asset paths everywhere.
- **Svelte 5 idioms:** `onclick={fn}` (not `on:click`), callback props (not
  `createEventDispatcher`), snippets (not slots). A `$state` primitive cannot be
  exported and reassigned — export an object, or a getter function like
  `route()` in `state.svelte.ts`.
- **Fix a11y warnings; do not silence them.** No `<!-- svelte-ignore -->`.
- **No secrets in the repo.** No keys, tokens or passwords in any file, test,
  fixture or commit message. Use placeholders (`OPENCODE_API_KEY=`). The AI key
  exists only in `/etc/healthlog/healthlog.env` on the box; the GitHub token only
  in Git Credential Manager; the OCI key only in `~/.oci/`.
- **Never print a token.** Read it into a shell variable, use it, drop it. Never
  `echo` it, never write it to a file, never put it in a log or an error message.
  The GitHub token on Windows:
  `$cred = "protocol=https`nhost=github.com`n`n" | git credential-manager get`
  then take the `password=` line.
- **Data lives outside the code directory.** `/var/lib/healthlog/` holds the
  database and `commit.txt`. Deploys and rollbacks must never touch it.
- **Relative asset paths.** GitHub Pages serves this at `/<repo>/`, so `/app.js`
  404s. `vite.config.ts` sets `base: './'`; keep it that way.
- **Never edit `public/api-config.js` by hand.** The Pages workflow overwrites
  `dist/api-config.js` from the `API_BASE_URL` repository variable (one origin,
  or a comma-separated failover list — SPEC §8). Change the
  variable, not the file.
- **Compare commits, not trees.** `git diff --quiet HEAD origin/main` compares
  content; after a revert that restores identical files it reports "up to date"
  and the box never advances. The deploy script uses
  `git rev-parse HEAD` vs `git rev-parse origin/main`.
- **Systemd unit name, paths, port are fixed:** service `healthlog`, code
  `/opt/healthlog`, data `/var/lib/healthlog`, env
  `/etc/healthlog/healthlog.env`, port 8787 on 127.0.0.1, Caddy site
  `healthlog.<ip>.sslip.io`. Changing one means changing `deploy/`, the
  workflows, the README and SPEC §9 together.
- **Never make the Garmin sync log in with a password.** Garmin rate-limits
  SSO logins per IP and keeps 429ing for days. Scheduled and manual syncs only
  resume saved tokens; the only full login is the interactive
  `cli.js garmin login`. Keep the scheduled-sync interval (minimum 1 h, nothing overnight), the
  fetch-only-unfinished-days range, and the 429 backoff (SPEC §6).
- **Respect Cronometer's export limit.** It allows about 10 exports per
  account per day. Keep the per-user daily cap, the scheduled interval
  (minimum 2 h, nothing overnight) and the 429 backoff, and never store the
  Cronometer password — only the session (SPEC §6 "Cronometer").
- **COROS: official MCP only.** Use the OAuth + MCP route (SPEC §6 "COROS").
  Never ask for or store the COROS password, and do not go back to the
  unofficial Training Hub or mobile APIs (the mobile login logs the user's
  phone app out). Save a rotated refresh token the moment it arrives. The MCP
  replies are text: tune `server/lib/corosParse.js` against
  `scripts/hl coros-dump`, never guess a value into the wrong column. Keep the
  scheduled interval (minimum 2 h, nothing overnight) and the 429 backoff.
- **Do not restart Caddy in a loop.** Let's Encrypt rate-limits `sslip.io`;
  `bootstrap.sh` only restarts it when the Caddyfile actually changed.
- **The deploy script self-refreshes** from `deploy/healthlog-deploy.sh` after a
  successful deploy. The run that *introduces* a change cannot refresh itself —
  install that one by hand (`install -m 0755 ... /usr/local/bin/healthlog-deploy`).

## Deploying

Push to `main`. Two workflows run independently, and each runs `test.yml` first
(to try a branch: `gh workflow run test.yml --ref <branch>`):

- `pages.yml` — `npm ci`, `npm run build`, inject `API_BASE_URL` into
  `dist/api-config.js`, upload `dist/` to Pages.
- `deploy.yml` — paths `server/**`, `deploy/**`, `package.json`, itself. SSH as
  `ubuntu` → `sudo /usr/local/bin/healthlog-deploy` (database snapshot, fetch, fast-forward,
  write `commit.txt`, restart, health-check 15 s, roll back on failure), then
  re-checks the **public** `https://healthlog.<host>.sslip.io/api/health` and
  fails the build if unhealthy.

Repository configuration: secret `DEPLOY_SSH_KEY`, variables `DEPLOY_HOST` and
`API_BASE_URL`, environment `production`.

## Verifying a change

- `curl https://healthlog.<ip>.sslip.io/api/health` → includes `commit`, which
  tells you exactly what is live. If it does not match `main`, the deploy either
  failed and rolled back or never ran.
- `curl https://<user>.github.io/healthlog/api-config.js` → the injected API base.
- CORS: `curl -i -X OPTIONS https://<api>/api/auth/me -H "Origin: https://<user>.github.io" -H "Access-Control-Request-Method: POST"` → `204` and the echoed origin.
- Service: `ssh ubuntu@<ip> 'systemctl status healthlog; journalctl -u healthlog -n 80'`.
- UI: drive the **live Pages URL** in headless Edge over CDP (playbook §7). That
  is the only way to catch mixed-content, CORS and relative-asset failures.
  Check `Runtime.exceptionThrown`, error-level console calls, and
  `document.documentElement.scrollWidth` for horizontal overflow.

## Testing the rollback

Push a commit that breaks `server/index.js` on purpose. Expect: workflow red,
public API still healthy on the previous commit, `commit.txt` back to the
previous SHA. Revert the break afterwards. An unexercised rollback is a rumour.
