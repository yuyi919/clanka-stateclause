# Phase 3 · StateClause integration review

**Result.** The integrated tree through `6bc7d50` passed `pnpm check`,
`VITEST_MAX_WORKERS=1 pnpm test` and `pnpm build` with Node 26.15.0 and
pnpm 10.28.0 on Linux. All seven generated files matched. Vitest passed
785 tests across 54 files with no failures. The one existing TODO in
`src/Xai.test.ts:62` concerns upstream WebSocket history behavior.

## Scope and evidence

Codex reviewed the already merged branches against their first parents,
then reviewed the integration against `a629f14`, including the fixes from
[PR 5](https://github.com/yuyi919/clanka-stateclause/pull/5).
Each historical merge was checked out in a separate worktree and tested
again in merge order. Each row used a frozen offline install, `pnpm check`
including drift detection, and the full serial suite. Every row had the
same single TODO.

| Review                        | Merge     | Generated files | Test files | Passed |
| ----------------------------- | --------- | --------------: | ---------: | -----: |
| [WT-1 compaction](wt-1.md)    | `70e197d` |               4 |         44 |    706 |
| [WT-2 guardrail](wt-2.md)     | `468e46f` |               6 |         47 |    729 |
| [WT-3 dynamic store](wt-3.md) | `d453774` |               6 |         49 |    738 |
| [WT-4 evolution](wt-4.md)     | `0db225e` |               6 |         50 |    752 |

The review of the incoming changes was independent of their original
implementation. The phase 3 changes were self-reviewed. Public-entry
checks used built package exports, isolated project and home directories,
and the documented examples with known expected outcomes. No blind user
study or external human sign-off is claimed.

## Acceptance checks

| Boundary                   | Evidence                                                                                                                                                                                                                                                                                                                                                                                                                  |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Pinned compiler            | A clean `be70863` source checkout with no build outputs, prefilled package caches and zero Vite+ cache hits reproduced the committed bytes with `pnpm sync:stateclause --check --offline`. [Archive digest](../ARCHITECTURE-STATECLAUSE.md#reproduce-the-boundary)                                                                                                                                                        |
| Live decisions             | [Runtime tests](../../src/stateclause/StateClauseRuntime.test.ts) change transition targets and failure guards while preserving rule text. Concurrent documents stayed isolated. The built SDK also ran 20 replay pairs with child processes, networking and string code generation disabled.                                                                                                                             |
| Fast reads and publication | [Store tests](../../src/PolicyStore.test.ts) verify immutable, file-free reads and background refresh. Three pairs of separate Node writers raced on one version. Each pair produced one success and one conflict. CLI status matched each winner, with no staging or lock residue.                                                                                                                                       |
| CLI and ACP                | [Process tests](../../src/PolicyHost.test.ts) exercise both entry points with local model and MCP servers. Strict blocks denied calls, audit records ordinary calls and off emits no guard events. All modes reserve the policy paths. ACP replies remain JSON-RPC.                                                                                                                                                       |
| Agent lifecycle            | [End-to-end tests](../../src/PolicyLifecycle.test.ts) load a project document, reject a read and direct write, trip on two failed listings, discover both skills and use all five review tools. A single host confirmation installs the reviewed source. The original descriptor retains the old bytes and the same executor sees the new version. Rejection, replay and concurrent edits leave the expected file intact. |
| Terminal                   | The built `policy evolve` CLI ran against a local scripted provider. A Linux pseudo-terminal supplied an independent answer to the masked prompt. A matching answer published the draft. A wrong answer and a run without a terminal left the file unchanged. The code appeared once on the terminal and was absent from model requests, stderr and test project files.                                                   |

The model responses and human input in these tests were scripted. No
hosted provider credentials were needed. Native Windows terminal and
filesystem behavior remain untested here. The [guard boundary](../tool-guardrail.md)
assumes trusted external tools and project roots. The [file protocol](../dynamic-policy.md)
requires cooperating writers.

## Follow-up review

[Issue 6](https://github.com/yuyi919/clanka-stateclause/issues/6) was checked
against `1e3a017` with the same compiler pin. After the fixes, `pnpm check`
and `pnpm build` passed. The serial run passed 820 tests in 57 files with
the same existing TODO. The table maps the issue items to the regression suites.

| Items    | Outcome                                                                                                                                                          | Coverage                                                                       |
| -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| 1, 11    | The bundled skill takes precedence. Concurrent checks conflict and each confirmation is single-use.                                                              | `PolicyLifecycle`, `PolicyEvolutionTools`, `PolicyHost`                        |
| 2–4      | The host rejects inexact arithmetic and bounds dependency traversal, decision probes and source replays.                                                         | `TripAnalysis`, `PolicyEvolutionTools`                                         |
| 5, 6, 10 | The writer checks ownership, recovers local abandoned locks and verifies staged bytes. Refresh resumes after a fault. A cold invalid policy blocks strict calls. | `PolicyStore`, `PolicyFiles`, `PolicyCli`, `ToolGuardrail`                     |
| 7, 8     | Only one machine is accepted. Probes cover every origin. Failed audit evaluation fails the decision.                                                             | `StateClauseRuntime`, `TripAnalysis`                                           |
| 9        | Offline sync follows the staged gitlink and preserves the locked archive across packaging metadata changes.                                                      | `scripts/sync-stateclause.test.mjs`, `pnpm sync:stateclause --offline --check` |

The built CLI and ACP were exercised in all three modes with a local model
fixture. A Linux pseudo-terminal drove acceptance and rejection in temporary
projects. The test checked prompt isolation, disk contents and the outcome
when no terminal was present. Windows coverage used package manager and
profile fixtures on Linux. The cooperating-writer boundary still applies.

## Repeat the checks

```sh
pnpm install --offline --frozen-lockfile
pnpm check
VITEST_MAX_WORKERS=1 pnpm test
pnpm build
node dist/bin/cli.mjs policy status
node dist/bin/cli.mjs policy validate
```

See [archive reproduction](../ARCHITECTURE-STATECLAUSE.md#reproduce-the-boundary)
for the separate submodule and upstream toolchain requirements.
