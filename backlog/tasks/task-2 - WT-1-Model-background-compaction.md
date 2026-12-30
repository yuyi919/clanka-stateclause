---
id: TASK-2
title: WT-1 Model background compaction
status: In Progress
assignee:
  - '@codex'
created_date: '2026-12-30T18:50:07Z'
updated_date: '2026-12-30T19:13:49Z'
labels: []
dependencies:
  - TASK-1
ordinal: 2000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Compaction work may outlive a turn and interact with overflow recovery. The current lifecycle is spread across mutable closures.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [ ] #1 AOT machine traces cover start, swap, 413, cancellation and failure or timeout backoff.
- [ ] #2 Existing Agent and Compaction tests stay green.
<!-- AC:END -->

## Definition of Done
<!-- DOD:BEGIN -->
- [ ] #1 Run check, the full suite and drift check. Record independent review and public-entry validation.
<!-- DOD:END -->

## Implementation Plan

<!-- SECTION:PLAN:BEGIN -->
1. Preserve the per-history behavior of Agent.send. Encode background start, ready/swap, cancellation, overflow priority, and the existing 4/8/16-call cooldown in policies/compaction.sc. Generate XState v6 with pnpm gen:policies.
2. Exercise deterministic traces against the generated machine. Move orchestration into an Effect 4 service, keeping scoped fibers, incremental history rebasing and progress in the host.
3. Test Agent and Compaction behavior, including race boundaries. Run drift, check, full tests and build. Document and exercise a public SDK example. Leave independent review to phase 2.
<!-- SECTION:PLAN:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
69ab3a4 introduced a pure AOT policy with eight deterministic traces. StateClause 0.3.0 validated the complete module with zero diagnostics. On 1689fe4 the TestClock regression in Agent.test.ts recorded two progress starts and one end when an overflow summary retried after timing out. The integrated lifecycle now keeps that logical operation open across its retry.
<!-- SECTION:NOTES:END -->
