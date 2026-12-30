---
description: Recall relevant citation-backed StepMemory engineering rules before planning or editing code, with automatic local fallback when Step 5 is unavailable.
---

Call the `memory_recall` MCP tool for the current repository.

- Build `query` from the user's request: `$ARGUMENTS`.
- Include likely `files` when known, keep `limit` at 12 unless the user asks for more, and leave `deepStep5: true` for a synthesized brief.
- If the user explicitly wants an offline deterministic recall, set `deepStep5: false`.
- Present the returned warnings in priority order with memory ID, severity, guidance, evidence commit, and relevant files.
- If the result has `mode: "local-fallback"`, state that Step 5 was unavailable and that the output came from local ranking. Do not present local recall as a model-generated semantic analysis.
- Use recalled rules to guide the implementation, but never invent additional commit hashes, memory IDs, file paths, or requirements.
