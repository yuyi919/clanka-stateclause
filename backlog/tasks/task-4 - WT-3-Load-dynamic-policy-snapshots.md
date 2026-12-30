---
id: TASK-4
title: WT-3 Load dynamic policy snapshots
status: To Do
assignee: []
created_date: '2026-12-30T18:50:11Z'
labels: []
dependencies:
  - TASK-1
ordinal: 4000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Users need to edit local policies without activating corrupt data or losing concurrent updates.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [ ] #1 User and project files are discovered and revalidated from CLI and service.
- [ ] #2 Invalid documents and incompatible event or rule contracts retain a good snapshot. Writes are atomic and conflict-aware.
<!-- AC:END -->

## Definition of Done
<!-- DOD:BEGIN -->
- [ ] #1 Run check, the full suite and drift check. Record independent review and public-entry validation.
<!-- DOD:END -->
