# StateClause in Clanka

Clanka owns tool execution, approval authority, the filesystem and Effect
scopes. StateClause decides finite transitions and rules on data supplied
by that host. Compiling a checked-in model is a maintainer operation. An
edited configuration is always interpreted as data.

## Reproduce the boundary

The base is [Effectful-Tech/clanka at 1b9b071](https://github.com/Effectful-Tech/clanka/commit/1b9b071427e20702dcf7b56941441a08f3d560f1).
GitHub push protection rejected credentials in the historical Antigravity
provider. The fork preserves history through `f424c3f`, imports the provider
with explicit client configuration in `04809d0`, and replays the seven
remaining commits through `5efefbd`. The only differences at that point are
the provider credentials, their fixtures and the corresponding documentation.

Use Node 26.15.0 and the project's pnpm 10.28.0. A regular clone or new
worktree only needs the local archive, its lockfile and these commands.

```sh
pnpm install --frozen-lockfile
pnpm check
VITEST_MAX_WORKERS=1 pnpm test
pnpm build
```

The submodule is pinned at
`be708637057201d99315f7e4a7c08ce09bf9c8f4`. To verify the archive from
source, initialize the submodule and run the following commands.

```sh
git submodule update --init vendor/stateclause
pnpm sync:stateclause --check
```

With both package caches populated, `pnpm sync:stateclause --check --offline`
regenerates the archive without fetching packages. It first compares bytes.
For differences in packaging metadata it verifies the regular file paths,
contents and executable bits in memory. Matching packages retain the locked
archive across changes in timestamps, ownership, umask or entry order.
The SHA-256 at this pin is
`afa95e81486ba6d41798083cacbdf17429f1876974f1353b169a40e1d8b10d7f`.
A host build can use `pnpm install --offline --frozen-lockfile` without
an initialized submodule. The initial npm and pnpm cache fills require
registry access or a prepared dependency store.

The sync script checks the staged gitlink and the clean checkout, then uses npm
exec to run the Node and pnpm versions declared by StateClause inside that
checkout (Node 26.15.0 and pnpm 12.29.0). Its own frozen workspace installs only the root and compiler
projects. Vite+ builds the compiler, and pnpm pack resolves its catalog.
On Windows the script invokes native executables or the package managers'
Node entry points directly. For an upgrade, stage the new gitlink first. Run
`pnpm sync:stateclause`, update the host lockfile with `pnpm install`, then
regenerate and review policies. No step publishes a package.

Clanka consumes the archive via a relative file dependency. Its lockfile
pins the archive integrity and XState 6.0.0-beta.14. The host retains
Effect 4.1.3, TypeScript 7.0.2 and Vitest 5.1.0. Keep the vendor workspace
out of host resolution, formatting and source compilation.

## Integration history

| Worktree and branch           | Owns                                                                                                                                             | Integration boundary                                                                                  |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------- |
| WT-1 `feat/sc-compaction-fsm` | `policies/compaction.sc`, its generated machine, compaction service, lifecycle sections of `src/Agent.ts` and `src/Compaction.ts`, related tests | Per-history state owns pending work. The host owns fibers, progress and prompt replacement.           |
| WT-2 `feat/sc-tool-guardrail` | `policies/tool-guardrail.sc`, its generated machine, guard service, `AgentTools.ts`, `AgentExecutor.ts`, `McpServers.ts`, related tests          | Trusted metadata and the current policy decide before dispatch. Count outcomes exactly once.          |
| WT-3 `feat/sc-dynamic-policy` | `src/PolicyStore.ts`, policy CLI and `src/cli.ts`, store and CLI tests                                                                           | Implements the shared PolicyStore tag. Retain the previous valid snapshot on errors.                  |
| WT-4 `feat/sc-self-evolve`    | `src/PolicyEvolutionTools.ts`, related tests and `.agents/skills/stateclause-policy/`                                                            | Agent proposals use the same runtime and store as dispatch. Only the host may attest to confirmation. |

[Phase 3 review](reviews/phase-3.md) lists each merge, its serial recheck
and the corresponding review record. The public SDK exports the policy
runtime, guard, session and review Agent. Keep shared contracts, generated
artifacts and the dependency graph consistent across all entry points.

## Shared contracts

- `pnpm gen:policies` validates the complete `policies/` module and emits
  TypeScript for XState v6. The generation step also embeds the editable
  default source and the trusted policy review skill. A project skill with
  the same name is ignored during policy review.
  `pnpm check:policies` compares a fresh generation byte for byte, including
  unexpected files. Edit the models and regenerate. The emitted code has no
  Effect adapter.
- `StateClauseRuntime.layer` uses the compiler's public browser API for
  validation, host contracts and `loadLiveMachine`. The compiler owns
  concurrent workspace access. `simulateStatechartSource` and
  `testStatechartSource` replay data in process with recorded actions and
  virtual time. No model, child process or real host tool is involved.
- `policies/default.sc` defines the dynamic contract. A single self-contained
  `ToolPolicy` declares `REQUEST(tool: string, origin: string, risk: string)`,
  `FAILURE(consecutive: number)` and `RESET`. The total first rules are
  `route(event: REQUEST) -> "allow" | "approval" | "deny"` and
  `trip(event: FAILURE) -> boolean`. The host supplies no context or
  implementation slots. A document can be valid StateClause and still
  violate this application contract. Both the generated default and the live
  machine start each decision in `Ready`. A `REQUEST` must reach `Allowed`,
  `Pending` or `Denied`. A `FAILURE` stays in `Ready` or reaches `Cooling`.
  Non-ready outcomes must reset to `Ready` without effects. The session's
  per-tool circuit owns failure counts and cooldown across calls. Loading
  probes all three origins and requires high-risk denial and cooling on the
  third failure. Proposal verification checks a wider range of events.
- `PolicyStore.current` supplies one snapshot containing its source, origin,
  opaque version, local revision, compiled policy and current diagnostics.
  A decision and its outcome use the same snapshot. Replacements specify
  `expectedVersion` and must fail on conflict. `PolicyStore.defaults` exposes
  only the generated machine and refuses writes. A file store discovers
  policies once and publishes frozen snapshots on refresh. Readers take
  the current pointer without acquiring a lock, reading or hashing a file.
  Review uses `PolicyStore.refresh(store)` to reconcile before approval.
  If a higher-priority file has no verified version, `unavailable` identifies
  its origin and the strict guard refuses dispatch.
  The store is the sole publication authority for disk-backed versions.
- `PolicyDecision` carries the verdict selected by XState. An independent
  lookup of matched rule IDs supplies audit evidence only. A valid graph
  override or an empty arm list uses the observed transition ID. A thrown
  lookup or invalid rule value fails the evaluation.
  `AuditSink.record` takes an `AuditEvent` describing the operation, version,
  enforcement mode, state and outcome. Keep raw arguments, tokens, tool
  output and unrestricted error messages out of audit records.
