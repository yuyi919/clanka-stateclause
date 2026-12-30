---
id: TASK-1
title: Reproduce the Clanka baseline and isolate StateClause
status: Done
assignee:
  - '@codex'
created_date: '2026-12-30T18:50:05Z'
updated_date: '2026-12-30T19:01:19Z'
labels: []
dependencies: []
documentation:
  - docs/ARCHITECTURE-STATECLAUSE.md
ordinal: 1000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
The compiler and the host pin incompatible toolchains. A new checkout must consume the same compiler without changing the host workspace.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [x] #1 Run the upstream check and test suites, then pin the compiler submodule at 0c891ec.
- [x] #2 A fresh worktree can install the local package and detect generated TypeScript drift.
- [x] #3 Effect 4 services expose policy decisions, audit, storage and offline evaluation. Document the four ownership boundaries.
<!-- AC:END -->

## Implementation Plan

<!-- SECTION:PLAN:BEGIN -->
Pin the upstream gitlink. Pack the compiler under its own Node and pnpm. Check generated machines byte-for-byte and expose validated rules, errors and offline tests through Effect services. Verify a fresh checkout and assign one file owner per worktree.
<!-- SECTION:PLAN:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Original clanka/master 1b9b071 passed 684 tests with one existing TODO on Node 26.15.0, pnpm 10.28.0 and one worker. GitHub rejected historical provider credentials. Imported the provider without defaults and replayed seven commits to 5efefbd. Credentials are required only at login and refresh. Pinned the submodule in 5cb5180.

The pinned compiler archive rebuilt byte-for-byte (7f622f0). A fresh detached worktree with no initialized submodule installed offline, detected modified, missing and orphan generated files, regenerated a clean tree, built Clanka and returned Ready → Cooling through the packaged MCP. The standalone SDK returned allow with route#0. GitHub Actions 52818437120 verified a155656 on Node 26 with check, 43 files, 689 passed and one inherited TODO, build and clean diff. The bundled rg executable fixed a clean runner failure in b743543.
<!-- SECTION:NOTES:END -->

## Final Summary

<!-- SECTION:FINAL_SUMMARY:BEGIN -->
Shipped the isolated compiler, deterministic v6 generation (2320ffb), Effect 4 services and ownership guide (a155656). Reproduce with pnpm install --frozen-lockfile, pnpm check, pnpm test and pnpm build. Policy generation requires only the committed local archive.
<!-- SECTION:FINAL_SUMMARY:END -->
