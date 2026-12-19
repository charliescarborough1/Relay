# Relay · G5 Release Test Matrix (`R-25`)

**Branch:** `relay/25-qa` (base `fb75ab3`)  
**Suite:** `tests/release/release-matrix.test.ts`  
**Recommendation:** **Conditional Go** (all offline security, recovery, load, usability, and backup/restore gates pass on Intel macOS; live paid provider trials, Apple Silicon, and LaunchAgent login checks remain explicitly pending).

---

## 1. Host Environment

| Component | Measured Value |
| --- | --- |
| Hardware | Intel Mac (`x86_64`) |
| OS | macOS 15 |
| Node / npm | `v24.14.1` / `11.11.0` |
| Git / tmux | `git version 2.39.5 (Apple Git-154)` / `tmux 3.8a` |
| Browser | Google Chrome via `playwright-core` (offline loopback + `file:` only) |

---

## 2. Reproducible Commands

```sh
npm ci --no-audit --no-fund --offline
npm run build
npx vitest run --maxWorkers=2 tests/release
```

| Command | Result | Notes |
| --- | --- | --- |
| `npm ci --no-audit --no-fund --offline` | Pass (exit 0) | Installed 131 packages offline |
| `npm run build` | Pass (exit 0) | `tsc --noEmit`, `vite build apps/web` (595 ms), `tsc -p tsconfig.server.json`, `copy-migrations.mjs` |
| `npx vitest run --maxWorkers=2 tests/release` | **5 passed (5)** | Duration: 5.01s total (3.46s test execution) |

---

## 3. Release Gate Coverage & Measured Timings

| Gate | Test Case | Status | Measured Evidence |
| --- | --- | --- | --- |
| Security & Privacy | `release[security]` | **Pass** | Rejects foreign `Host`, foreign `Origin`, and missing CSRF (`403`); enforces `remoteAllowed: false` & `trust: "metadata"` (`requireTrust`); blocks cross-project role routing in drafts; fails closed (`not_found`) on unknown decisions. |
| Recovery & Reliability | `release[recovery]` | **Pass** | Duplicate `POST /projects` `requestId` is idempotent (`cursor` stays 1); server restart invalidates in-memory sessions (`401 unauthenticated`), preserves SQLite projects/tasks/runs (`[]`), and replays `WS /events` `seq` 1–3. |
| Load & Performance | `release[load]` | **Pass** | Seeded 100 fixture projects into SQLite + `createLocalServer` warm `GET /snapshot` + 40-chunk terminal backlog check completed in **234 ms** total (well under the **1000 ms** warm overview target); terminal backlog remained `<= 4096` bytes with `droppedBytes > 0`. |
| Usability (Chrome) | `release[usability]` | **Pass** | Built UI (`/?demo=1`) verified at `390x844` and `1440x900` across `Work`, `Team`, `Activity`, `Terminals`, `Inbox`, and `All projects` with `scrollWidth <= clientWidth` (zero horizontal overflow). |
| Backup & Restore | `release[backup]` | **Pass** | Consistent SQLite snapshot via `VACUUM INTO` restored into a fresh temp profile preserves `manualNote`, task `predecessors`, and artifact `contentHash` with zero active `sessions` or `runs`. |

---

## 4. Issue Severity Summary

| ID | Severity | Description | Status / Mitigation |
| --- | --- | --- | --- |
| QA-01 | Low (P3) | Running all Chrome browser test suites concurrently without worker bounds on 8 GiB RAM can trigger 30s timeouts under multi-agent contention. | Mitigated by running browser/release suites with `--maxWorkers=2`. |
| QA-02 | Info | Vite build emits `INEFFECTIVE_DYNAMIC_IMPORT` for `apps/web/src/workspace/fixtureHarness.ts`. | Non-blocking; bundle builds cleanly (`428.95 kB` / `126.87 kB` gzip). |

No P0 (data loss, cross-project leak, accidental external write, or false completed status) or P1 defects were observed.

---

## 5. Pending Hardware & Live-Provider Checks

The following checks were **not** executed in this offline release matrix and remain explicitly **pending** operator/hardware verification:

1. **Apple Silicon (`arm64`) hardware check** — native `node-pty` prebuild/rebuild and Chrome rendering on Apple Silicon.
2. **Live paid cloud provider trials** — real Codex app-server and Claude Code / Agent SDK runs using live credentials and billing.
3. **Ollama local model download & inference** — real local model pull and streaming chat verification.
4. **macOS `LaunchAgent` login startup** — real user-session login, sleep/wake, and reboot recovery under `launchd`.
5. **Packaged `RELAY_RUN_MAC_PTY=1` gate** — live `tmux` + `node-pty` `spawn-helper` execution on the final packaged artifact.

---

## 6. Go / No-Go Recommendation

**Recommendation: Conditional Go** for local loopback deployment on Intel macOS 15 using synthetic/local workflows. Complete the pending live-provider and `LaunchAgent` checks above before enabling unattended cloud-provider runs or login-time background startup.
