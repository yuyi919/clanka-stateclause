---
id: TASK-7
title: Resolve Windows home and share host environment settings
status: Done
assignee:
  - '@codex'
created_date: '2027-01-01T17:10:52Z'
updated_date: '2027-01-01T17:24:09Z'
labels: []
dependencies: []
type: bug
ordinal: 7000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
A Windows shell can have USERPROFILE without HOME. CLI storage fails to initialize and MCP user config is skipped, while policy and skill paths follow independent resolvers.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [x] #1 CLI and ACP start with Windows profile variables alone and MCP loads the matching user file.
- [x] #2 Environment resolution is shared by host consumers. XDG, explicit overrides, home-based policies and optional skill behavior retain their precedence.
- [x] #3 Regression tests cover missing and empty HOME, path precedence and persisted file locations.
<!-- AC:END -->

## Implementation Plan

<!-- SECTION:PLAN:BEGIN -->
Reproduce the failure at the public entry points. Move environment reads to a shared Effect module, then verify the affected consumers, generated files, full suite and build.
<!-- SECTION:PLAN:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Reproduced the CLI and ACP startup failures with USERPROFILE alone before the fix. Verified on Linux with Node 26.15.0 and pnpm 10.28.0, including Node win32 path semantics, a local provider and MCP server, and six built CLI and ACP runs with missing HOME, empty HOME and a drive/path pair. pnpm check verified seven generated files. VITEST_MAX_WORKERS=1 pnpm test passed 795 tests across 55 files with one existing TODO. pnpm build passed.
<!-- SECTION:NOTES:END -->

## Final Summary

<!-- SECTION:FINAL_SUMMARY:BEGIN -->
Shared profile, config directory and host environment resolution across CLI, ACP, MCP, skills and policies. Added Windows profile fallbacks and regression coverage for precedence, session persistence and policy protection. Updated the README, policy docs and changeset.
<!-- SECTION:FINAL_SUMMARY:END -->
