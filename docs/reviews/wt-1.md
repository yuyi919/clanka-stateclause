# WT-1 review · Compaction

Reviewed [PR 3](https://github.com/yuyi919/clanka-stateclause/pull/3)
(`080efe5`, merge `70e197d`) and the recovery change in
[PR 5](https://github.com/yuyi919/clanka-stateclause/pull/5). The
[phase 3 record](phase-3.md) describes the review method and test runs.

**Blocking finding, resolved in the incoming baseline.** In `70e197d`,
`src/CompactionLifecycle.ts:235` awaited a pending fiber while retaining
the permit needed by its owner to cancel or finish. In `a629f14`,
[recovery](../../src/CompactionLifecycle.ts#L232) takes the pending fiber
under the lock, awaits it outside the lock, then checks the swap count
under the lock. A concurrent swap satisfies the retry without triggering
a second rewrite. Cancellation during the wait leaves no urgent state.

Verified the owner cancellation and concurrent swap regressions in
`CompactionLifecycle.test.ts`, the generated machine traces and existing
Agent tests. The [built SDK example](../compaction.md#try-the-built-sdk-offline)
printed `summarize -> 413 -> retry recovered` and asserted one balanced
progress pair. The model and 413 response in that example are scripted.

**Disposition.** Keep the per-history service. It owns fibers and history
replacement, while the generated machines decide lifecycle transitions
and retry budgets. No open blocker was observed.
