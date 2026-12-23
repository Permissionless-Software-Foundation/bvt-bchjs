# BVT Expansion Plan — x402 File Pinning Service

**Status:** Tier 1 IN PROGRESS (started 2026-12-23) · Tiers 2 & 3 NOT STARTED
**Author:** devops bot (2026-12-23, Chris approved the direction in Matrix `devops` room)
**Purpose:** Handoff document. If the session ends abruptly, pick up from the
"Current State" section below.

---

## 0. Background

The BVT (Build Verification Test) lives at `~/repos/bvt-bchjs` (repo:
`Permissionless-Software-Foundation/bvt-bchjs`) and runs on **UN65Ub
(10.0.20.103, VLAN 20 Infra)** under `/home/bot/work/bvt-bchjs`, launched daily
by cron `35 12 * * * /home/bot/work/run-bvt.sh` (sources `/home/bot/.bvt-env`,
600-perm, for the Telegram token; `timeout 300 node bvt.js`). Results are
served at https://metrics.fullstack.cash (5.78.149.147) and failures page
Telegram `@bchjs_bvt` via `lib/telegram.js` (`utils.logAll()`).

Current BVT passes:

| Pass | Source | What it covers |
|---|---|---|
| Liveness (`lib/liveness.js`) | direct probes | Full Node, Fulcrum, psf-slp-indexer, free-bch consumer |
| Log analytics (`lib/bchn-log-analysis.js`) | `psf-bch-api-logs/*.sh` scp from api2 | `noauth`, `x402`, `x402-base` request/error trends |
| PSF token metrics (`lib/psf-token.js`) | on-chain | minted/burned/circulating |
| PSFFPP metrics (`lib/psffpp.js`) | `free-bch.fullstack.cash/ipfs/pins/1` | total pins + 24h delta (LevelDB snapshots) |

**The gap:** nothing ever probes the **x402 pinning service itself** —
`https://file-hosting.cashstack.nl` (the ipfs-file-stager prod instance,
running on the devops Pi 10.0.1.10:5011, served through a reverse SSH tunnel
terminated by nginx on vps192). If the stager wedges (helia `addFile` hang —
hit twice in the week of 2026-12-22/23) or 502s during a deploy, the BVT
stays green.

**Target endpoints (verified live 2026-12-23):**

- `GET /.well-known/x402` → 200, JSON manifest: `x402Version: 2`,
  `network: "eip155:8453"`, facilitator = Coinbase CDP, `resources[0].resource`
  = `/ipfs/*`
- `GET /ipfs` → 200, JSON: `status.ipfsId` (`12D3KooW…`), `status.multiAddrs`
- `GET /ipfs/stat/<cid>` → 200, JSON: `{ cid, fileSize }`
- `GET /ipfs/claim-status/<cid>` → 200/404 (x402-ledger pins only)
- `POST /ipfs/upload` → multipart; free (payment only happens at
  `generatePinClaim`); **known wedge mode**: helia `addFile` can hang forever
  while the process stays alive with ports bound
- `GET /skill.md` → 200 (static nginx alias on vps192, survives app outage —
  NOT a valid app-liveness signal)

**Topology caveats for alarm design:**

- The public URL goes: nginx (vps192, TLS) → reverse SSH tunnel → Pi:5011.
  During stager deploys (stop-first pattern) the tunnel reports
  connection-reset → **fast 502s for ~7–8 min are EXPECTED** until the new
  instance finishes booting (~80 s to listen, ~7–8 min to full init incl.
  helia + mongo + wallet).
- BVT runs at 12:35 **PDT** (19:35 UTC) daily. A single run is one snapshot;
  the check must tolerate one failure and alarm only on consecutive failures.

---

## 1. Tier 1 — Liveness checks for the x402 pinning service ⏳ IN PROGRESS

**Goal:** three pattern-consistent liveness probes added to `lib/liveness.js`,
so a wedged or down stager pages Telegram like every other DOWN service.

### Design

New methods in `lib/liveness.js` (same style as `livenessFullNode()` etc. —
try/catch, `utils.log()` on success, `utils.logAll()` on failure), wired into
`runTests()` after `await this.livenessFreeBch()`:

1. **`livenessX402Manifest()`** — `GET https://file-hosting.cashstack.nl/.well-known/x402`
   - Assert HTTP 200, `x402Version === 2`, `network === "eip155:8453"`.
   - Proves: app up + x402 middleware wired. This is the route that 502s when
     the process is down.
2. **`livenessX402IpfsStatus()`** — `GET https://file-hosting.cashstack.nl/ipfs`
   - Assert HTTP 200, `status.ipfsId` is a non-empty string starting `12D3KooW`.
   - Proves: helia actually initialized (not just Koa listening).
3. **`livenessX402Stat()`** — `GET https://file-hosting.cashstack.nl/ipfs/stat/bafkreihay2cpe3lclemu5fqw3psdczobb5xpb2c56nduc7cgs7pryq5bcy`
   - Assert HTTP 200 and `fileSize === 23` (known 23-byte probe file uploaded
     2026-12-23; stable, re-verified).
   - Proves: full path tunnel→nginx→app→mongo→IPFS read path works.

### Requirements baked into the implementation

- **Request timeout ~10 s** (AbortController) so a wedged-but-alive process
  reads as DOWN instead of hanging the whole run (the exact 2026-12-23 failure
  mode: process alive, ports bound, uploads hang forever).
- **Consecutive-failure tolerance:** a single failed run must NOT page. Track
  a module-level counter per check; alarm only when the same check fails
  **2 consecutive runs**. State can live in memory (the process is
  re-launched daily by cron, so in-memory = "within this run's lifetime" is
  wrong — use a tiny JSON state file, e.g. `private/x402-liveness-state.json`,
  gitignored, holding `{ check: { lastFailTs, consecutiveFailures } }`).
- Success message format mirrors existing lines, e.g.
  `x402 pinning service (file-hosting.cashstack.cash) is OK.` — wait, correct
  domain is `file-hosting.cashstack.nl`.
- Failure messages go through `utils.logAll()` → Telegram `@bchjs_bvt` +
  `html/logs/liveness.txt`.

### Files touched (Tier 1)

- `lib/liveness.js` — 3 new methods + wiring in `runTests()` + small
  consecutive-failure helper.
- `.gitignore` — add `private/x402-liveness-state.json` (the `private/` dir is
  already ignored; confirm).

### Testing before PR

- Run `node lib/liveness.js`-equivalent locally (import the class, call
  `runTests()`) against prod with all three endpoints healthy → 3 OK lines.
- Simulate failure: point the base URL at a dead port → DOWN lines, Telegram
  NOT sent on first failure, state file shows consecutiveFailures: 1. Second
  run → alarm sent. (If Telegram send is undesirable during testing, set
  `TELEGRAMTOKEN` env empty — `utils.logAll()` still logs, telegram.send()
  will throw and be caught by its own try/catch.)

### PR & deploy checklist

1. Branch `x402-liveness` off `master` (head `1d3b472` at time of writing).
2. `standard` lint must pass (`npm run lint`).
3. PR → Chris merge → on UN65Ub: `cd /home/bot/work/bvt-bchjs && git pull &&
   npm ci` (no new deps planned — plain `fetch` is built into Node 18+).
4. Verify next cron run (`/home/bot/work/bvt-run.log`) shows the three new
   OK lines, and metrics.fullstack.cash / liveness.txt include them.

---

## 2. Tier 2 — Upload round-trip probe (OPTIONAL, not started)

**Goal:** catch the helia `addFile` wedge directly. During the 2026-12-23
wedge, `/ipfs` and `/skill.md` still answered 200 — only uploads hung. A
static-endpoint liveness check alone would have missed it.

**Design:** `POST /ipfs/upload` with a tiny generated file (~30 B, multipart,
same shape as a browser upload) → assert 200 + `success: true` + CID present →
`GET /ipfs/stat/<fresh-cid>` → assert `fileSize` matches.

**Costs / caveats:**

- Writes one tiny test file to the stager per run (~30 B). Harmless; uploads
  are free (payment only at `generatePinClaim`). No payment is taken.
- Adds ~1–3 s per run. **Must respect the ~10 s timeout** so a wedged upload
  fails fast.
- Decision point: enable it every run, or only when tier-1 static checks pass
  (cheap gating)? Recommend every run with the timeout; the wedge is the thing
  we're hunting.
- Do NOT put the *paid* claim path here. Real USDC spend belongs in the e2e
  tier and should never run every 2 hours/daily automatically.

**Status:** not started. Prerequisite: Tier 1 merged.

---

## 3. Tier 3 — Stager log analytics as a new BVT variant (not started)

**Goal:** request/error-rate/top-endpoint trends for the stager on
metrics.fullstack.cash, same shape as the existing `noauth`/`x402`/
`x402-base` passes.

**Design:**

1. New script `download-stager-logs.sh` in the `psf-bch-api-logs` directory on
   UN65Ub (`/home/bot/work/psf-bch-api-logs/`, sibling of the bvt-bchjs
   checkout):
   - scp from the devops Pi: `/home/devops/apps/ipfs-file-stager-prod/logs/koa-prod-*.log*`
     (UN65Ub can reach the Pi over the LAN; key-based SSH already works — the
     `un65ub` host alias pattern used by `download-x402-base-logs.sh` is the
     template, which pulls from `api2` with retry ×3 + fail-loud 0-files
     check + 14-day cutoff cleanup).
   - Same fail-loud semantics: exit 1 on 0 files so stale paths can never
     silently pass.
2. New pass in `bvt.js`: `bchnLogAnalysis.runTests({ variant: 'stager',
   downloadScript: 'download-stager-logs.sh', outputSuffix: 'stager' })`.
3. `lib/bchn-log-analysis.js`: the parser reads koa/morgan-style JSON lines —
   confirm the stager's koa log format parses with the existing regex/JSON
   logic (the logs are JSON lines with method/path/status/timestamp; may need
   a small `variant`-specific field mapping if field names differ from the
   bch-api rest logs).
4. Title via `getSummaryTitle()`:
   `file-hosting.cashstack.nl Analytics [stager]:`.

**Notes:**

- The stager logs already rotate daily (`koa-prod-YYYY-MM-DD.log`). The Pi
  keeps them under the app dir; confirm retention (delete >14 d locally if
  needed to bound scp volume).
- The devops Pi SSH exposure to UN65Ub must respect the zero-trust LAN rules —
  UN65Ub (VLAN 20) → Pi (VLAN 1?) SSH may need a pfSense rule; check before
  wiring (the existing scripts only reach api2 on VLAN 25).
- Alternative if scp-from-Pi is awkward: the stager exposes
  `GET /usage`, `/usage/ips`, `/usage/endpoints` (its own analytics endpoints)
  — a metrics pull could read those instead of raw logs. Evaluate during
  implementation; raw logs give richer error signatures.

**Status:** not started. Prerequisite: Tier 1 merged (independent of Tier 2).

---

## 4. Sequencing & ownership

| Step | Owner | State |
|---|---|---|
| Tier 1 branch + implementation + local test | devops | **IN PROGRESS 2026-12-23** |
| Tier 1 PR review/merge | Chris | pending |
| Tier 1 deploy on UN65Ub + verify cron run | devops | pending merge |
| Tier 2 decision (enable upload probe?) | Chris | pending |
| Tier 3 implementation (needs pfSense rule check Pi↔UN65Ub) | devops | pending |

**Key context if resuming:** the devops Pi holds the stager prod deploy at
`/home/devops/apps/ipfs-file-stager-prod` (PID + boot details in the daily
memory log 2026-12-23). The `12D3KooWNmoyFHXaXyhceuzospUrPaaYBr5bYhRdseqN8ZuD3wKt`
IPFS node ID is the current stager helia identity (changes on re-init — don't
hard-code it in tests; the checks assert only the `12D3KooW` prefix shape).
