---
id: TASK-8
title: Address the phase 3 policy review
status: Done
assignee:
  - '@codex'
created_date: '2027-01-01T18:35:55Z'
updated_date: '2027-01-01T19:07:16Z'
labels: []
dependencies: []
references:
  - https://github.com/yuyi919/clanka-stateclause/issues/6
type: bug
ordinal: 8000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Follow up the eleven review items in issue 6 against main after the Windows environment fix. Keep the vendored compiler independent.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [x] #1 The built-in policy skill is authoritative. Live machine compilation covers all origins and rejects invalid policy shapes and failed evidence.
- [x] #2 Bounded AST analysis and in-process verification handle numeric limits, shared expressions and relevant route literals without repeated unbounded replay.
- [x] #3 Writers recover abandoned local locks and check file identity, watchers survive a failed refresh and strict dispatch handles unusable policies explicitly.
- [x] #4 Concurrent proposals have deterministic ownership and tests cover expiry, failure, interruption and an interactive CLI confirmation.
- [x] #5 Archive sync supports staged gitlinks and Windows package managers, checks reproducibility offline, and documents the policy boundaries. Full checks and build pass.
<!-- AC:END -->

## Implementation Plan

<!-- SECTION:PLAN:BEGIN -->
Use small failing regressions for each boundary. Update the trusted review session, analyzer and dispatch, file store and sync script independently. Verify the built CLI, offline archive, generated policy drift and serial test suite.
<!-- SECTION:PLAN:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Reviewed all eleven items against 1e3a017. Regression-first checks covered the reserved skill, decision evidence, bounded analysis and replay, cold invalid overrides, local writer recovery, deferred approvals and concurrent proposals. Built CLI and ACP checks passed in strict, audit and off. The Linux PTY accepted and rejected simulated human responses in temporary projects. Profile-only and Windows launcher fixtures passed on Linux. Native Windows was not exercised. External editors must still coordinate with the file store.

Node 26.15.0, pnpm 10.28.0. Offline repack and check of be70863 left the archive and pnpm lockfile unchanged. pnpm check verified seven generated files. VITEST_MAX_WORKERS=1 pnpm test passed 820 tests across 57 files, with one existing TODO. pnpm build and all nine built entry-point checks passed.
<!-- SECTION:NOTES:END -->

## Final Summary

<!-- SECTION:FINAL_SUMMARY:BEGIN -->
Addressed the phase 3 review in issue 6. The bundled review skill takes precedence, policy verification has explicit limits and proposal ownership is deterministic. Strict sessions block unverifiable overrides, file writers check ownership and staged content, and watchers survive a failed refresh. Documented the behavior and offline sync checks in the phase 3 acceptance record.
<!-- SECTION:FINAL_SUMMARY:END -->
