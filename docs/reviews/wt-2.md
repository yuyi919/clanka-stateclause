# WT-2 review · Tool admission

Reviewed [PR 4](https://github.com/yuyi919/clanka-stateclause/pull/4)
(`28b6195`, merge `468e46f`) and the combined dispatcher at `a629f14`.
See the [phase 3 record](phase-3.md) for the independent integration checks.

**Blocking finding, resolved during integration.** In `a629f14`,
`src/ToolGuardrail.ts:87` and `:312` bypassed all checks in off mode.
No mode reserved the two policy paths before an ordinary write. File-backed
sessions now check [file destinations](../../src/stateclause/PolicyFiles.ts)
before [admission](../../src/ToolGuardrail.ts#L90) and again after an
approval wait. Process tools with unrestricted write capability are
unavailable in these sessions. File mutations use copied arguments in
every mode. The per-tool circuit still pins the admission snapshot and
records one outcome per invocation.

The [built SDK example](../tool-guardrail.md#run-an-offline-example)
produced three records and an empty directory. The guarded write returned
`read-only` and the body was absent from the records. `PolicyFiles.test.ts`
covers links, directory aliases, hard links, working-directory changes and
whole-patch refusal. `PolicyHost.test.ts` verifies CLI and ACP through
real workers and a local MCP server. The blocked MCP call had zero server
hits. The two permissive modes each produced one hit.

**Disposition.** No open blocker observed within Clanka's registered
dispatch boundary. Trust external servers and extensions separately.
