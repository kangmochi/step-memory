---
description: Check the current Git diff against stored StepMemory invariants with Step 5, the deterministic heuristic, or both, then fix and re-check any violations.
---

Call the `memory_check` MCP tool for the current repository.

- Default to `mode: "step5"`. Use `mode: "heuristic"` for a zero-API deterministic check, or `mode: "compare"` when the user wants to see where keyword heuristics miss semantic regressions.
- Pass `diffRef` only when the user names a base branch, tag, or commit. Otherwise inspect staged, unstaged, and untracked changes with `includeUntracked: true`.
- Present every `BLOCK` or `WARN` violation with its memory ID, severity, file, evidence commit SHA, reason, and suggested fix. Clearly distinguish Step 5 findings from heuristic findings in compare mode.
- For `BLOCK`, stop finalizing the change. Offer targeted fixes and apply them only with the user's approval. Avoid broad refactors or unrelated edits.
- After an approved fix, re-run `memory_check` on the updated diff. Confirm `PASS` only when the tool returns `PASS`; otherwise report the remaining violations.
- If no diff is found, say the working tree is clean. If the directory is not a Git repository, explain that Git must be initialized or a repository path supplied.
- If Step 5 is unavailable, offer `mode: "heuristic"` or `mode: "compare"` rather than claiming a semantic check passed.
