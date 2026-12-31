---
id: TASK-4
title: WT-3 Load dynamic policy snapshots
status: In Progress
assignee:
  - '@codex'
created_date: '2026-12-30T18:50:11Z'
updated_date: '2026-12-30T19:34:46Z'
labels: []
dependencies:
  - TASK-1
documentation:
  - docs/dynamic-policy.md
ordinal: 4000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Users need to edit local policies without activating corrupt data or losing concurrent updates.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [x] #1 User and project files are discovered and revalidated from CLI and service.
- [x] #2 Invalid documents and incompatible event or rule contracts retain a good snapshot. Writes are atomic and conflict-aware.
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

At aee4dae, pnpm check (including generated policy drift) and pnpm build passed with Node 26.15.0, pnpm 10.28.0 and Effect 4.1.3. All six store tests and the offline CLI test passed. From a fresh home and working directory the built CLI reported builtin, user, then project. Validation returned 1 for damaged source and incompatible trip, and status reported the valid user fallback. Two invalid documents fell through to builtin with both diagnostics. Both public SDK examples ran and a strict TypeScript consumer rejected a numeric revision as a version.

Two independent Node processes submitted the same expectedVersion. One update won and the other returned conflict. The CLI matched the winning version. Interrupting a pending validation released the store, an open reader retained the complete previous file after rename, and no temporary files remained. External editors can race the final rename if they ignore the lock protocol.

The first full suite passed 693 tests with one inherited TODO. Three existing Acp MCP cases at src/Acp.test.ts lines 1593, 1681 and 1746 each hit the 5000 ms timeout during concurrent work. A serialized rerun uses the original configuration and timeouts.

The serialized rerun on aee4dae passed pnpm check, including the two generated outputs, and pnpm test. All 45 test files passed with 696 tests and one inherited TODO. The three ACP cases passed unchanged. Independent review and public-entry validation remain open for phase 2.
<!-- SECTION:NOTES:END -->
