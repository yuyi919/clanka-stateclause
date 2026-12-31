---
id: TASK-5
title: WT-4 Expose controlled policy evolution
status: In Progress
assignee:
  - '@wt-4'
created_date: '2026-12-30T18:50:13Z'
updated_date: '2026-12-30T19:03:30Z'
labels: []
dependencies:
  - TASK-1
ordinal: 5000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
The model needs offline tools and a traceable patch protocol without authority to activate its own changes.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [ ] #1 Agent tools expose validation, simulation, testing, diff and proposal evidence using the active source.
- [ ] #2 Built-in safety tests reject permissive and non-tripping patches. Explicit confirmation and a version check protect apply.
<!-- AC:END -->

## Definition of Done
<!-- DOD:BEGIN -->
- [ ] #1 Run check, the full suite and drift check. Record independent review and public-entry validation.
<!-- DOD:END -->

## Implementation Plan

<!-- SECTION:PLAN:BEGIN -->
1. Expose active source and version, validation, simulation and offline assertions via Effect 4 loop tools.
2. Bind exact patches to snapshots and run mandatory test_sc replay plus executable high-risk and breaker checks. Return a safe diff and trace.
3. Consume each proposal once. Require an expiring host-only confirmation token, recheck safety and use PolicyStore.replace with expectedVersion.
4. Exercise malicious and stale patches, token failures, built SDK calls, the full suite and drift check. Document the public workflow and leave independent review open.
<!-- SECTION:PLAN:END -->
