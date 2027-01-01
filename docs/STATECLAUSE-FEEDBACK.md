# StateClause integration feedback

Clanka tested the packed compiler from
[be70863](https://github.com/yuyi919/stateclause/commit/be708637057201d99315f7e4a7c08ce09bf9c8f4)
against the earlier `0c891ec` baseline. The host uses Effect 4.1.3 and
XState 6.0.0-beta.14. The [acceptance record](reviews/phase-3.md) covers
the host changes and the [build contract](ARCHITECTURE-STATECLAUSE.md)
documents offline reproduction.

## Resolved upstream

| Capability                | Result in Clanka                                                                                                                                                                                                                           |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Live XState machines      | `loadLiveMachine` executes graph edits including branch targets and guards. Reversing a target changes both dispatch and replay. The generated default uses the same transition adapter.                                                   |
| Offline replay            | `simulateStatechartSource` and `testStatechartSource` support data-only scenarios, indexed divergence and actual rule values. The host removed the compiler MCP subprocess. MCP connections to user tools are independent.                 |
| Structured `HostContract` | Exact event fields, ruleset domains, return types, first-match strategy and wildcard requirements are checked by the compiler. An equivalent reordered union works. A changed payload type fails with diagnostics.                         |
| Concurrent workspaces     | Concurrent validation, loading, simulation and tests on twelve alternating policy documents returned the correct results. The host needs no global parser permit.                                                                          |
| Live store rollback       | With two successful applies and a third pending, synchronous `rollback()` returned the first bundle. A second rollback returned `null`. The pending apply failed with `apply-superseded` and the next successful apply received version 3. |

These checks cover the public behavior delivered in `33d8f6a`,
`eea0e5c` and `6393bf0`. Clanka uses a private candidate from
`loadLiveMachine` during file replacement. Its disk-backed store owns the
cross-process version check, lock order and atomic rename. Publishing
another in-memory history before that rename would create two publication
points. An in-memory rollback cannot undo a committed filesystem write.

On Linux with Node 26.15.0 the built SDK completed a live load and 20
simulation/test pairs with child processes, networking and string code
generation disabled. Two local runs measured warm-pair medians of 15.5 ms and 12.5 ms.
These figures exclude the first load and are informational.

## Remaining integration requests

1. **Expose rule IDs on live transitions.** Replay can report values with
   `traceRules`. A public per-transition observation of matched arms would
   let the host record IDs from the exact execution without a separate
   evidence lookup. Clanka uses the observed state for the verdict and a
   transition ID for a valid graph override or an empty arm list. Failed
   trace evaluation now fails the decision.
2. **Describe the state protocol in the host contract.** The current
   signature checks leave the initial state, effect-free reset and the
   mapping from outcomes to host decisions to the application. A public
   graph view covering guarded edges and matching would also reduce the
   need to inspect parsed nodes when checking failure-count intervals.
3. **Distinguish replay limits.** The current `step-limit` code covers both
   the event cap and the aggregate work budget. An otherwise valid suite
   with forty additional first-match arms exhausted the 10,000-step work
   budget in a single batch. Clanka verifies complete decision/reset pairs
   and resumes at the first unfinished probe, with a cap of six replays.
   Distinct typed limit reasons and a reusable compiled replay handle would
   let callers handle these cases without re-parsing the document per batch.

The compiler need not own human approval, file admission, audit sinks,
wall-clock cooldowns or disk publication. These remain host responsibilities.
