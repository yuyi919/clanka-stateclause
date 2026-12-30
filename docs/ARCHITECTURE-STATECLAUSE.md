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
pnpm test
pnpm build
```

The submodule is pinned at
`0c891ecf3b6c89c4de4c59ce74bd9685a8e3174b`. To verify the archive from
source, initialize the submodule and run the following commands.

```sh
git submodule update --init vendor/stateclause
pnpm sync:stateclause --check
```

The sync script checks the gitlink and the clean checkout, then uses npm
exec to run the Node and pnpm versions declared by StateClause inside that
checkout. Its own frozen workspace installs only the root and compiler
projects. Vite+ builds the compiler, and pnpm pack resolves its catalog.
A deliberate upgrade starts with a committed gitlink change. Run
`pnpm sync:stateclause`, update the host lockfile with `pnpm install`, then
regenerate and review policies. No step publishes a package.

Clanka consumes the archive via a relative file dependency. Its lockfile
pins the archive integrity and XState 6.0.0-beta.14. The host retains
Effect 4.1.3, TypeScript 7.0.2 and Vitest 5.1.0. Keep the vendor workspace
out of host resolution, formatting and source compilation.

## Ownership during parallel development

| Worktree and branch           | Owns                                                                                                                                             | Integration boundary                                                                                  |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------- |
| WT-1 `feat/sc-compaction-fsm` | `policies/compaction.sc`, its generated machine, compaction service, lifecycle sections of `src/Agent.ts` and `src/Compaction.ts`, related tests | Per-history state owns pending work. The host owns fibers, progress and prompt replacement.           |
| WT-2 `feat/sc-tool-guardrail` | `policies/tool-guardrail.sc`, its generated machine, guard service, `AgentTools.ts`, `AgentExecutor.ts`, `McpServers.ts`, related tests          | Trusted metadata and the current policy decide before dispatch. Count outcomes exactly once.          |
| WT-3 `feat/sc-dynamic-policy` | `src/PolicyStore.ts`, policy CLI and `src/cli.ts`, store and CLI tests                                                                           | Implements the shared PolicyStore tag. Retain the previous valid snapshot on errors.                  |
| WT-4 `feat/sc-self-evolve`    | `src/PolicyEvolutionTools.ts`, related tests and `.agents/skills/stateclause-policy/`                                                            | Agent proposals use the same runtime and store as dispatch. Only the host may attest to confirmation. |

Each branch owns its review record under `docs/reviews/wt-N.md` and its
assigned Backlog card. The integrator owns the files in
`src/stateclause/` outside the assigned generated machines, the dependency
graph, CLI composition across branches, public exports, documentation and
cross-feature tests. Merge in numeric order. Test the combined tree after
every merge.

## Shared contracts

- `pnpm gen:policies` validates the complete `policies/` module and emits
  TypeScript for XState v6. The generation step also embeds the editable
  default source so the built CLI can run from another directory.
  `pnpm check:policies` compares a fresh generation byte for byte, including
  unexpected files. Edit the models and regenerate. The emitted code has no
  Effect adapter.
- `StateClauseRuntime.layer` uses the compiler's public browser API for
  validation, outlines and bounded evaluation. Offline simulation and
  assertions use the compiler's local MCP stdio endpoint, with recorded
  actions, virtual time and data-only inputs. They never dispatch host tools.
- `policies/default.sc` defines the dynamic contract. A single self-contained
  `ToolPolicy` declares `REQUEST(tool: string, origin: string, risk: string)`,
  `FAILURE(consecutive: number)` and `RESET`. The total first rules are
  `route(event: REQUEST) -> "allow" | "approval" | "deny"` and
  `trip(event: FAILURE) -> boolean`. The host supplies no context or
  implementation slots. A document can be valid StateClause and still
  violate this application contract.
- `PolicyStore.current` supplies one snapshot containing its source, origin,
  opaque version, local revision, compiled policy and current diagnostics.
  A decision and its outcome use the same snapshot. Replacements specify
  `expectedVersion` and must fail on conflict. `PolicyStore.defaults` exposes
  only the AOT rules and refuses writes.
- `PolicyDecision` carries a verdict and matched rule identifiers.
  `AuditSink.record` takes an `AuditEvent` describing the operation, version,
  enforcement mode, state and outcome. Keep raw arguments, tokens, tool
  output and unrestricted error messages out of audit records.
