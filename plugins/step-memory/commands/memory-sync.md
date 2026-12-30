---
description: Ingest new Git commits and Step Code sessions into durable StepMemory engineering memories and sync the managed AGENTS.md block.
---

Call the `memory_sync` MCP tool for the current repository.

- Pass the current repository as `projectPath` when the working directory is ambiguous.
- Use `maxCommits: 40`, `includeSessions: true`, and `updateAgentsMd: true` unless the user requests different limits.
- Set `forceFull: true` only when the user explicitly asks to rebuild memory from the full retained history.
- Report the number of new commits and sessions, memories added, total memories, citation-backed memory IDs, cached tokens, and estimated savings returned by the tool.
- If the tool reports that memory is already up to date, say so without implying that a model call occurred.
- If authentication is missing, explain that `STEPMEMORY_API_KEY`, `STEPFUN_API_KEY`, or `STEP_API_KEY` must be configured. Never ask for or print the key itself.
- Do not claim that `AGENTS.md` changed unless the tool result confirms it.
