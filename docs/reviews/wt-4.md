# WT-4 review · Policy evolution

Reviewed [PR 2](https://github.com/yuyi919/clanka-stateclause/pull/2)
(`a8a5f84`, merge `0db225e`), [PR 5](https://github.com/yuyi919/clanka-stateclause/pull/5)
and the restricted session. See [phase 3](phase-3.md) for the test matrix.

**Blocking findings, resolved.** At `0db225e`,
`src/PolicyEvolutionTools.ts:133` and `:255` exposed a nested tool schema
and sampled four fixed counts. PR 5 flattened both patch schemas, retained
strict input decoding and partitioned failure counts from the parsed AST.
The integration retains these checks.

At `a629f14`, `src/stateclause/StateClauseRuntime.ts:210` opened a stdio
transport per replay. The [in-process adapter](../../src/stateclause/StateClauseRuntime.ts#L172)
now uses the public compiler. Review of the live migration also identified
a gap between one observed rule value and a larger set of state checks.
[Mandatory verification](../../src/PolicyEvolutionTools.ts#L224) now tests
rule values, states, effect-free resets and dispatch for every probe.
[Interval analysis](../../src/stateclause/TripAnalysis.ts) includes predicates
on the failure transition. Both new counterexamples failed before the fix
and passed afterward, including coverage in later batches.

The [public toolkit example](../policy-evolution.md#verify-the-public-sdk-offline)
returned a diff and `Ready → Denied → Ready → Cooling`. Applying without
a host channel left the version unchanged. The actual Agent worker ran
all five tools in `PolicyLifecycle.test.ts`. Tests also cover expiry,
replay, simultaneous apply, rejection, interruption, stale versions,
failed revalidation and a lost compare-and-swap.

**Disposition.** Only the scoped host handler holds pending proposals and
issues confirmations. Review inputs have no token field. No open blocker
was observed within this boundary.
