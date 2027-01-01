---
id: TASK-2
title: WT-1 Model background compaction
status: Done
assignee:
  - '@codex'
created_date: '2026-12-30T18:50:07Z'
updated_date: '2027-01-01T16:59:19Z'
labels: []
dependencies:
  - TASK-1
documentation:
  - docs/compaction.md
ordinal: 2000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Compaction work may outlive a turn and interact with overflow recovery. The current lifecycle is spread across mutable closures.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [x] #1 AOT machine traces cover start, swap, 413, cancellation and failure or timeout backoff.
- [x] #2 Existing Agent and Compaction tests stay green.
<!-- AC:END -->

## Definition of Done
<!-- DOD:BEGIN -->
- [x] #1 Run check, the full suite and drift check. Record independent review and public-entry validation.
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

7c877ea integrated the generated machine with Agent. The four added Agent regression checks passed using deferred signals, scripted model rounds and TestClock. The model walk on the built output covered 338 distinct snapshots and 4,394 transitions through depth 10, including all six persistent states. It checked no host effects, immutable inputs, bounded retry, legal start and swap, and detached cancellation. The standalone structure projection reports UNSUPPORTED_STRUCTURE for context and guards, as expected. Pure v6 transitions include these features.

Node 26.15.0 with pnpm 10.28.0 and Effect 4.1.3 passed pnpm build. The offline clanka SDK example emitted summarize -> 413 -> retry recovered and one threshold progress pair. Two cross-send SDK probes reused a detached summary on an extended history and forced a fresh summary for a replaced history. Neither used a provider account.

Verification at 7c877ea on Node 26.15.0, pnpm 10.28.0 and Vitest 5.1.0 passed pnpm check (three generated files matched), then pnpm test (44 files, 703 passed, one inherited TODO, no failures). Existing Agent and Compaction assertions are unchanged. The deterministic runs verify 4/8/16-round backoff and saturation, stale and cancelled work, 413 preemption, a two-timeout budget and balanced progress. Independent phase 2 review and public-entry validation remain open.

Phase 3 independently reviewed the incoming WT-1 changes and the recovery repair. Rechecked 70e197d in isolation (706 passed). The built SDK reproduced 413 recovery with one progress pair. See docs/reviews/wt-1.md and docs/reviews/phase-3.md.
<!-- SECTION:NOTES:END -->

## Final Summary

<!-- SECTION:FINAL_SUMMARY:BEGIN -->
The per-history lifecycle coordinates retries, cancellation and prompt replacement. The integrated check, drift, full serial suite and build passed. The offline public example used a scripted model.
<!-- SECTION:FINAL_SUMMARY:END -->
