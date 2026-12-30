---
id: TASK-3
title: WT-2 Gate tool calls and MCP
status: In Progress
assignee:
  - '@codex'
created_date: '2026-12-30T18:50:08Z'
updated_date: '2026-12-30T19:02:44Z'
labels: []
dependencies:
  - TASK-1
ordinal: 3000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Scripts and tool transports enter handlers through different paths. Authorization and failure accounting must precede side effects.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [ ] #1 Generated rules and machine enforce risk, approval, read-only, consecutive failures and cooldown.
- [ ] #2 Strict, audit and off cover local, worker and MCP calls with safe structured evidence.
<!-- AC:END -->

## Definition of Done
<!-- DOD:BEGIN -->
- [ ] #1 Run check, the full suite and drift check. Record independent review and public-entry validation.
<!-- DOD:END -->

## Implementation Plan

<!-- SECTION:PLAN:BEGIN -->
Classify trusted tool metadata with generated rules. Use the finite machine for read-only, review, execution, outcomes and a clock-driven cooldown. Gate built-ins, extension tools and MCP before I/O. Pin the policy version per call, make the strict floor independent of dynamic documents and check direct, worker and MCP paths for double accounting. Document a public SDK workflow for isolated acceptance.
<!-- SECTION:PLAN:END -->
