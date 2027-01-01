---
id: TASK-6
title: Integrate and verify the policy lifecycle
status: Done
assignee:
  - '@codex'
created_date: '2026-12-30T18:50:15Z'
updated_date: '2027-01-01T17:03:38Z'
labels: []
dependencies:
  - TASK-2
  - TASK-3
  - TASK-4
  - TASK-5
ordinal: 6000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
The user needs a single reproducible workflow across dynamic loading, tool dispatch and confirmed evolution.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [x] #1 Merge all four reviewed branches in order and run check and test after each.
- [x] #2 Prove denial, tripping, validated patch and confirmed activation in an end-to-end test.
- [x] #3 Summarize upstream feedback and verification, push main and remove merged temporary branches and worktrees.
<!-- AC:END -->

## Implementation Plan

<!-- SECTION:PLAN:BEGIN -->
1. Pin be70863 and verify a repeated offline compiler pack, frozen host install and policy generation. Recheck the four merged parents in isolated worktrees.
2. Run ToolPolicy through XState transitions with the upstream HostContract and in-process replay. Separate scoped file refresh and CAS publication from immutable reads.
3. Reserve policy paths at the trusted dispatch boundary, bind CLI and ACP including MCP to session-scoped guards, and expose the five review tools and policy skill in a restricted Agent.
4. Exercise real rejection, tripping, proposal, review, confirmation, conflict and activation. Record review findings and upstream feedback, run the serial suite, drift, build and public-entry checks. Merge and push main, verify ancestry and clean merged worktrees and branches.
<!-- SECTION:PLAN:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Git history shows WT-1 through WT-4 merged in order at 70e197d, 468e46f, d453774, 0db225e and remediation at a629f14. The individual cards still await review evidence. Repacked the compiler from be70863 and compared it byte for byte offline. pnpm install --offline --frozen-lockfile and all six generated files passed.

See docs/reviews/phase-3.md for the four isolated merge checks, the integrated run at 6bc7d50 (54 files, 785 passed and one inherited TODO), public examples and real worker/CLI/ACP exercises. Seven generated files matched after adding the fallback project skill. The archive was rebuilt offline from a clean submodule checkout with zero build cache hits. Pushed and verified the implementation checkpoint 6bc7d50.

Reverified af1e373 in a clean worktree with no initialized submodule. Frozen offline install, pnpm check, 785 serial tests with one inherited TODO, pnpm build and four public examples passed. A temporary extra generated file triggered drift detection and removing it restored a clean seven-file check. Merged and pushed 863123c. Verified each branch tip was an ancestor of origin/main before removing the four WT branches, the remediation and integration branches, and five clean detached worktrees. Verified only main remains.
<!-- SECTION:NOTES:END -->

## Final Summary

<!-- SECTION:FINAL_SUMMARY:BEGIN -->
Completed phase 3 with compiler be70863, offline reproducible packaging, live XState decisions, in-process replay, immutable policy reads, trusted CLI and ACP guards and a restricted review Agent. See docs/reviews/phase-3.md and docs/STATECLAUSE-FEEDBACK.md. Linux acceptance used scripted model and terminal inputs. External processes remain a separate trust boundary.
<!-- SECTION:FINAL_SUMMARY:END -->
