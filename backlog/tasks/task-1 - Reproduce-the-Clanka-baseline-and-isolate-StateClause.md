---
id: TASK-1
title: Reproduce the Clanka baseline and isolate StateClause
status: In Progress
assignee:
  - '@codex'
created_date: '2026-12-30T18:50:05Z'
updated_date: '2026-12-30T18:50:26Z'
labels: []
dependencies: []
ordinal: 1000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
The compiler and the host pin incompatible toolchains. A new checkout must consume the same compiler without changing the host workspace.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [x] #1 Run the upstream check and test suites, then pin the compiler submodule at 0c891ec.
- [ ] #2 A fresh worktree can install the local package and detect generated TypeScript drift.
- [ ] #3 Effect 4 services expose policy decisions, audit, storage and offline evaluation. Document the four ownership boundaries.
<!-- AC:END -->

## Implementation Plan

<!-- SECTION:PLAN:BEGIN -->
Pin the upstream gitlink. Pack the compiler under its own Node and pnpm. Check generated machines byte-for-byte and expose validated rules, errors and offline tests through Effect services. Verify a fresh checkout and assign one file owner per worktree.
<!-- SECTION:PLAN:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Original clanka/master 1b9b071 passed 684 tests with one existing TODO on Node 26.15.0, pnpm 10.28.0 and one worker. GitHub rejected historical provider credentials. Imported the provider without defaults and replayed seven commits to 5efefbd. Credentials are required only at login and refresh. Pinned the submodule in 5cb5180.
<!-- SECTION:NOTES:END -->
