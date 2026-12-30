---
id: TASK-4
title: WT-3 Load dynamic policy snapshots
status: In Progress
assignee:
  - '@codex'
created_date: '2026-12-30T18:50:11Z'
updated_date: '2026-12-30T19:12:37Z'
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

## Implementation Plan

<!-- SECTION:PLAN:BEGIN -->
1. Implement the existing PolicyStore tag with project, user and built-in precedence. Re-read bounded files on current, compiling new content through StateClauseRuntime and preserving the last valid snapshot on errors.
2. Protect replacements with a shared filesystem lock, expectedVersion recheck, validated source, private temporary file and same-directory rename. Exercise concurrent instances, bad edits and recovery.
3. Expose offline status, show and validate commands. Document the public service and CLI. Verify targeted tests, the full suite, drift check, build and an isolated CLI before independent review.
<!-- SECTION:PLAN:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
The original built-in store failed the new discovery test (builtin instead of user) and retained the wrong trip threshold. The file store in c827057 and follow-up hardening passed all six targeted tests, including unchanged timestamps, damaged UTF-8, valid StateClause with incompatible signatures, deletion, cold fallback, recovery, stale writers, competing stores and symlink refusals. The previous CLI reported unknown subcommand policy. Offline CLI verification is next.
<!-- SECTION:NOTES:END -->
