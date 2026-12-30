---
id: TASK-2
title: WT-1 Model background compaction
status: To Do
assignee: []
created_date: '2026-12-30T18:50:07Z'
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
