---
id: TASK-3
title: WT-2 Gate tool calls and MCP
status: Done
assignee:
  - '@codex'
created_date: '2026-12-30T18:50:08Z'
updated_date: '2027-01-01T16:59:19Z'
labels: []
dependencies:
  - TASK-1
documentation:
  - docs/tool-guardrail.md
ordinal: 3000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Scripts and tool transports enter handlers through different paths. Authorization and failure accounting must precede side effects.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [x] #1 Generated rules and machine enforce risk, approval, read-only, consecutive failures and cooldown.
- [x] #2 Strict, audit and off cover local, worker and MCP calls with safe structured evidence.
<!-- AC:END -->

## Definition of Done
<!-- DOD:BEGIN -->
- [x] #1 Run check, the full suite and drift check. Record independent review and public-entry validation.
<!-- DOD:END -->

## Implementation Plan

<!-- SECTION:PLAN:BEGIN -->
Classify trusted tool metadata with generated rules. Use the finite machine for read-only, review, execution, outcomes and a clock-driven cooldown. Gate built-ins, extension tools and MCP before I/O. Pin the policy version per call, make the strict floor independent of dynamic documents and check direct, worker and MCP paths for double accounting. Document a public SDK workflow for isolated acceptance.
<!-- SECTION:PLAN:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Generated independent admission and circuit machines (634d857). The Effect 4 service pins policy versions (3f5a26d). Four boundary tests first failed before wiring and passed at 2e9119c, including real worker and in-memory MCP calls. The RPC suite passed all 5 targeted checks on rerun with the unchanged 2-second watchdog. Two more tests caught reuse across session layers and mutable pending arguments, repaired in ffdd506. A built SDK run returned blocked true, an empty directory and three argument-free JSON audit records. Full-suite checks and independent validation follow.

Reviewed WT-2 at 468e46f (729 passed) and repeated the public SDK, CLI, worker and MCP checks. The file boundary now covers every mode. See docs/reviews/wt-2.md and docs/reviews/phase-3.md.
<!-- SECTION:NOTES:END -->

## Final Summary

<!-- SECTION:FINAL_SUMMARY:BEGIN -->
CLI and ACP share strict-by-default, session-scoped admission and structured audit. Full serial tests, drift, check and build passed. File-backed sessions block unrestricted process tools in every mode. Trust external servers separately.
<!-- SECTION:FINAL_SUMMARY:END -->
