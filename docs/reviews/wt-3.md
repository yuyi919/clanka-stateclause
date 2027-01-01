# WT-3 review · Dynamic store

Reviewed [PR 1](https://github.com/yuyi919/clanka-stateclause/pull/1)
(`442ec04`, merge `d453774`) and the combined runtime at `a629f14`.
See the [phase 3 record](phase-3.md) for reproduction.

**Blocking findings, resolved during integration.** At `a629f14`,
`src/stateclause/StateClauseRuntime.ts:158` loaded rules alone, so changing
a transition could change replay without changing dispatch. Both live and
generated policies now use [the same state protocol](../../src/stateclause/Policy.ts#L73).
A graph-only regression changes a low-risk verdict to denial and trips
on the first failure. Dispatch agrees with replay. A broken reset keeps
the last working snapshot.

At `a629f14`, `src/PolicyStore.ts:317` acquired a single permit and ran
file discovery for each read. [The file layer](../../src/PolicyStore.ts#L212)
now refreshes in its scope, outside dispatch. Sixty-four concurrent
`current` reads returned one frozen object with zero `lstat` and `open`
calls. A paused compiler left the old snapshot readable. Watcher tests
covered creation, invalid content, repair, replacement and deletion.
Writers still recheck the highest-priority file under ordered locks.

The [offline CLI workflow](../dynamic-policy.md#try-it-offline) selected
`builtin`, `user` and `project` in order. Renaming `RESET` yielded exit
status 1 and a contract diagnostic. The built SDK reported a threshold
above two for the default.

**Disposition.** Retain the host store for disk version checks and atomic
publication. External editors that ignore its locks can race the last
rename. Use trusted roots and cooperate with the lock protocol.
