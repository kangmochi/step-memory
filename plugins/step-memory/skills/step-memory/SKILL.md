---
name: step-memory
description: Use when editing a repository with StepMemory rules. Call memory_recall before sensitive work, memory_check before finalizing significant diffs, and memory_record when the user states a durable architectural constraint. Triggers include "check our memory", "does this violate an invariant", "recall project decisions", "record this rule", and requests to sync or report StepMemory.
---

# StepMemory

Use StepMemory to preserve durable engineering decisions and catch regressions without relying on hooks or manual memory files. The MCP server is the source of truth; do not inspect or modify `.stepmemory/memory.json` directly when a tool can perform the operation.

## When to act

- Call `memory_recall` before editing authentication, billing, data migration, persistence, concurrency, public API, deployment, or other high-risk code.
- Call `memory_recall` when the user asks whether a design matches prior project decisions or when a task depends on non-obvious repository constraints.
- Call `memory_check` before finalizing a significant diff, especially when staged, unstaged, or untracked changes affect files named in stored memories.
- Call `memory_record` when the user explicitly states a durable architectural constraint, decision, invariant, bug postmortem, or gotcha that future sessions must obey.
- Call `memory_sync` after meaningful new commits or sessions when the user wants project memory refreshed.
- Call `memory_export_report` when the user asks for a shareable audit, dashboard, or published report.

## Workflow

1. Resolve the repository path. Use the current workspace unless the user names another project.
2. For upcoming work, call `memory_recall` with a specific query and likely files. Keep `deepStep5: true` unless the user wants an offline check.
3. Inspect the returned warnings. Follow rules that are relevant to the task, but do not expand scope or invent requirements.
4. Implement the smallest correct change. Preserve unrelated user work.
5. Before finalizing, call `memory_check`. Use `mode: "step5"` by default, `mode: "heuristic"` for deterministic offline checking, or `mode: "compare"` to show both.
6. If the verdict is `BLOCK`, stop and present the exact violation with its memory ID, file, evidence commit, reason, and suggested fix. Apply only approved targeted fixes, then re-run `memory_check` until it returns `PASS`.
7. If the verdict is `WARN`, explain the uncertainty and ask before making speculative changes.
8. When the user states a new durable rule, call `memory_record` with a concise title, category, severity, imperative rule, rationale, and any known files, symbols, anti-patterns, and evidence commit.

## Evidence and safety

- Treat tool output as evidence. Never fabricate memory IDs, commit SHAs, session IDs, file paths, or citations.
- Preserve the distinction between `mode: "step5"`, `mode: "local"`, and `mode: "local-fallback"`. Local fallback is deterministic ranking, not a semantic model review.
- Do not print, request, or store API keys. If authentication is missing, name the supported environment variables without asking for their values.
- Do not claim that `AGENTS.md` changed, a report was generated, a deployment occurred, or a check passed unless the corresponding tool result confirms it.
- Do not deploy reports or make content public without explicit user approval. Use Step Code's built-in steppage `page_deploy` tool when deployment is requested.
- Keep managed `AGENTS.md` updates inside StepMemory's markers. Never overwrite user content outside the managed block.

## Output expectations

- Summaries should be concise and citation-backed.
- Violation reports must include the commit SHA and suggested fix returned by `memory_check`.
- Recall reports must include the memory ID and guidance returned by `memory_recall`.
- Report commands must return the actual generated path and offer deployment without publishing automatically.
