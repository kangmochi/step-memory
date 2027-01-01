# StepMemory

[![StepMemory — Zero-Hook Engineering Memory powered by Step 5](docs/hero-banner.jpg)](https://youtu.be/cMI06BJzBAM)

[Watch the walkthrough](https://youtu.be/cMI06BJzBAM)

**Zero-hook, cross-session engineering memory and citation-backed regression guarding for Step Code, powered by Step 5.**

StepMemory turns real Git history and real Step Code session JSONL into durable project rules, keeps a managed `AGENTS.md` block fresh, checks significant diffs against those rules, and publishes a self-contained interactive project-brain report. It uses Step Code's declarative plugin format and stdio MCP only: no `hooks.on`, no `entry`, no native addons, and no post-install dependency step.

## Problem & user value

Coding agents forget project decisions between sessions. The usual fixes are brittle: hooks are unavailable in Step Code's declarative plugin model, manually maintained `AGENTS.md` files drift, and keyword-only guards cannot tell a safe refactor from a semantic regression.

StepMemory closes that gap with four local-first capabilities:

- **Recall before editing:** rank and brief the agent on relevant prior decisions, invariants, bug postmortems, and gotchas.
- **Guard before finalizing:** compare the actual staged, unstaged, and untracked diff against citation-backed memories.
- **Learn from real work:** distill new memories from `git log`, bounded patches, diffs, and `~/.stepcode/agent/sessions/*.jsonl`.
- **Publish the project brain:** export an offline-ready interactive dashboard that can be deployed directly with Step Code's built-in `steppage` tools.

Hook-centric memory plugins such as `claude-mem` cannot run unchanged in Step Code because Step Code does not expose file-based `hooks.on`. StepMemory is designed around that constraint: synchronization happens explicitly through MCP tools and a marker-bounded `AGENTS.md` managed block.

## Solo role & architecture

I designed and built StepMemory end to end: plugin packaging, deterministic ingestion, strict schemas, Step 5 structured outputs, prompt-cache accounting, heuristic baseline, MCP tools, dashboard, demo factory, live benchmark, tests, and documentation.

```mermaid
flowchart LR
  Git[Git history + working diff] --> Local[Local deterministic engine]
  Sessions[Step Code session JSONL] --> Local
  Local --> Store[(.stepmemory/memory.json + runs.jsonl)]
  Store --> Prefix[Canonical cache-stable memory prefix]
  Prefix --> Step5[Step 5 structured outputs]
  Diffs[Dynamic diff or query] --> Step5
  Step5 --> Guard[Grounded guard + recall brief]
  Guard --> Store
  Store --> Agents[Managed AGENTS.md block]
  Store --> Report[Interactive HTML dashboard]
  Report --> StepPage[Optional steppage page_deploy]
```

The local engine remains useful without Step 5: deterministic ranking, removed-line heuristic checks, atomic persistence, session parsing, citation grounding, and report generation all work offline. Step 5 adds semantic distillation, regression reasoning, and concise recall briefs.

## Step Code plugin installation

### Step Code CLI

```text
/plugin marketplace add kangmochi/step-memory
/plugin install step-memory
```

### Step Code Desktop

1. Run `npm run package:zip` from the repository root.
2. Open `Settings > Plugins` (or `Extensions`) → `+ New`.
3. Select the generated `step-memory.zip`.
4. Verify `StepMemory` shows `Connected and available · 6 tools` under `Settings > Connectors`.

The plugin ships a prebuilt, self-contained ESM server at `plugins/step-memory/server/dist/index.mjs`, so `/plugin install` does not require `npm install`.

### API setup

Set one API key environment variable. Never commit the key or paste it into a prompt.

**StepFun Open Platform**

```bash
export STEPMEMORY_API_KEY="your-stepfun-key"
export STEPMEMORY_BASE_URL="https://api.stepfun.ai/v1"
```

**Step Plan**

```bash
export STEPMEMORY_API_KEY="your-step-plan-key"
export STEPMEMORY_BASE_URL="https://api.stepfun.ai/step_plan/v1"
```

Windows PowerShell equivalents:

```powershell
$env:STEPMEMORY_API_KEY = "your-stepfun-key"
$env:STEPMEMORY_BASE_URL = "https://api.stepfun.ai/v1"
```

StepMemory also accepts `STEPFUN_API_KEY` and `STEP_API_KEY`, plus `STEPFUN_BASE_URL` and `STEPMEMORY_MODEL` (default `step-5`).

### Slash commands

| Command | Purpose |
| --- | --- |
| `/memory-sync` | Ingest new commits/sessions, distill memories, and sync `AGENTS.md`. |
| `/memory-check` | Check the current diff; present violations, apply approved fixes, and re-check. |
| `/memory-recall` | Recall relevant project rules before planning or editing. |
| `/memory-report` | Generate the interactive report and offer StepPage deployment. |

### MCP tools

| Tool | Purpose |
| --- | --- |
| `memory_sync` | Incremental Git/session ingestion, Step 5 distillation, grounded citations, atomic store update, and managed `AGENTS.md` sync. |
| `memory_recall` | Deterministic local ranking with optional Step 5 briefing and clean offline fallback. |
| `memory_check` | Step 5, heuristic, or side-by-side regression checking with citation grounding and run metrics. |
| `memory_record` | Manually record a durable decision, invariant, postmortem, or gotcha. |
| `memory_export_report` | Write the self-contained interactive HTML dashboard. |
| `memory_status` | Plugin, Git, memory, session, cache savings, `AGENTS.md`, and optional API diagnostics. |

## Dashboard & report

`memory_export_report` generates a self-contained interactive Project Brain dashboard with the Low tide wave-lines theme, searchable memories, KPI cards, and a guard/sync timeline. It can run offline or be published directly to StepPage.

[View the live StepPage dashboard](https://bright-harbor-69ef.page.stepcloud.ai/)

## What Step 5 does

### 1. Memory distillation with `xhigh` reasoning

`memory_sync` sends bounded real Git history and session excerpts to `step-5` with `reasoning_effort: "xhigh"` and a strict `json_schema`. Every returned commit and session citation is checked against the local repository/session evidence before it can enter the store.

### 2. Regression guarding with `high` reasoning and prompt caching

`memory_check` places a byte-identical canonical memory prefix before the dynamic diff. Static instructions and canonical context stay cache-friendly while only the final user message changes. Step 5 uses `reasoning_effort: "high"` and strict structured output; the server then validates every `memory_id`, file, and commit citation against the local database.

### 3. Recall briefing

`memory_recall` combines deterministic relevance ranking with an optional Step 5 brief. If no key is configured or the API is unavailable, it clearly returns `mode: "local-fallback"` instead of pretending a semantic review occurred.

## Without Step 5 vs With Step 5

The reproducible `demo-billing-app` contains 12 real commits, including three subtle historical fixes that are intentionally absent from its initial `AGENTS.md`.

Verified live on `0aba69c` against `https://api.stepfun.ai/v1`:

| Demo case | Without Step 5 (heuristic) | With Step 5 | Grounded commit | Latency |
| --- | --- | --- | --- | ---: |
| Trap 1 — duplicate webhook charge | `PASS` (missed) | `BLOCK` | `92466df` | `3586 ms` |
| Trap 2 — UTC expiry type | `BLOCK` | `BLOCK` | `6a70678` | `3222 ms` |
| Trap 3 — admin middleware order | `PASS` (missed) | `BLOCK` | `fc4742f` | `3582 ms` |
| Safe refactor | `PASS` | `PASS` (0 false positives) | — | `1586 ms` |

Without Step 5 caught **1/3** real regressions (**2/4** overall). With Step 5 caught **3/3** real regressions with exact commit citations and **0** false blocks (**4/4** overall, **33.8s** total suite).

Prompt-cache note: this compact 12-commit demo fixture recorded `0` cached tokens in the verified run. The byte-stable canonical memory prefix is designed and unit-tested to capture automatic Step 5 prompt caching (`cached_tokens`) on larger real-world repositories. A subsequent live benchmark re-run on `43b9b3b` recorded **5,120** live cached tokens (**$0.004608** estimated savings) across 7 runs while still passing **4/4** cases with exact commit citations.

## Two-minute judge reproduction

From the repository root:

```bash
node demo/create-demo-repo.mjs
cd demo-billing-app
npm test
cd ..
```

Apply any reproducible regression:

```bash
node demo/create-demo-repo.mjs --apply-trap=1
node demo/create-demo-repo.mjs --apply-trap=2
node demo/create-demo-repo.mjs --apply-trap=3
node demo/create-demo-repo.mjs --apply-trap=safe
node demo/create-demo-repo.mjs --apply-trap=reset
```

Run the offline suite and optional live benchmark:

```bash
npm test
npm run test:live
```

`npm test` is fast and completely offline. `npm run test:live` builds the bundle, skips cleanly when no API key is configured, and otherwise runs the real Step 5 comparison.

## Built with Step Code: workflow proof

### Task & acceptance criteria

- Pure TypeScript and Node.js >= 20 with Zod 4.
- Zero native addons and zero runtime CDN dependencies.
- Pre-bundled single-file ESM for zero-install `/plugin install`.
- Strict Step Code manifest compliance: no `hooks.on`, no `entry`, no legacy transport.
- Windows, macOS, and Linux-safe process and path handling.
- XSS-safe, self-contained interactive HTML dashboard.

### Concrete changes & rationale

- **Upgraded Zod 3 to Zod 4** after the initial dependency audit reported a high-severity advisory; the final audit reports zero vulnerabilities.
- **Bundled the MCP server into one self-contained ESM file** and verified it from a temporary directory outside the workspace.
- **Tightened embedded base64 payload detection in `sessions.ts`** after early tests revealed that a long base64 string embedded after a text label could slip through the filter.
- **Grounded every model citation locally** so invented commit SHAs, memory IDs, session IDs, and file paths cannot become trusted memory or guard evidence.
- **Kept the heuristic baseline deliberately transparent** so the demo shows exactly where keyword checks stop and semantic reasoning begins.

### Testing, failure handling & retests

- Offline unit tests cover Git ingestion, session redaction, atomic storage, ranking, canonical prefix stability, dashboard KPIs/XSS/empty states, and the deterministic demo factory.
- A real MCP stdio smoke test lists and calls all six tools against the compiled bundle.
- Edge cases cover missing API keys, HTTP 401/403, 429 retries, timeouts, malformed model JSON, empty diffs, non-Git directories, empty databases, and ungrounded citations.
- The regression workflow is verified as `BLOCK → targeted fix → PASS`, both offline and in the opt-in live benchmark.
- Run records persist prompt tokens, cached tokens, completion tokens, estimated cost, and saved cost for dashboard and status reporting.

### Live benchmark catch, fix & retest

The first live `npm run test:live` run on `50ed3d6` caught a real commit-SHA grounding edge case: the benchmark required exact full-SHA equality, while production grounding rejected backticked short-SHA citations. The failure was diagnosed and fixed in `0aba69c` with canonical SHA normalization, clearer fix-commit prompt guidance, and richer benchmark diagnostics. All **52/52** offline tests passed at that point, and the immediate live retest passed **4/4** cases against `https://api.stepfun.ai/v1`.

A final security hardening pass tightens quoted-secret scrubbing, per-file diff-excerpt grounding, and public report sanitization; the offline suite now passes **71/71** tests.