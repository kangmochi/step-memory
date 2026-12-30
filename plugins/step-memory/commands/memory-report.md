---
description: Generate a self-contained StepMemory HTML report and optionally publish it with Step Code's built-in steppage tools.
---

Call the `memory_export_report` MCP tool for the current repository.

- Use the default `.stepmemory/report` output directory unless the user supplies `outputDir`.
- Report the generated `reportPath`, memory count, and run count exactly as returned.
- Explain that the report is self-contained and can be published directly with Step Code's built-in steppage `page_deploy` tool.
- Offer to deploy the generated report folder, but do not publish or make it public until the user confirms.
- If report generation fails, report the actionable error and do not claim that a report exists.
