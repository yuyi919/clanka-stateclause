# Dynamic tool policies

Run `policy status`, `policy show` and `policy validate` from the project
root. They work offline without a model, credentials, a model cache or an
MCP server. The [review Agent](policy-evolution.md) requires a model. Clanka reads one complete
StateClause document, in this order.

1. `./.clanka/policy.sc` in the current directory, or the SDK's `directory`.
2. `~/.config/clanka/policy.sc` in the user's home, or the SDK's `home`.
3. The bundled [default policy](../policies/default.sc).

The first applicable document determines the policy. There is no parent
directory search or rule merging. An explicit SDK `home` takes precedence.
Otherwise Clanka tries `HOME`, `USERPROFILE`, then `HOMEDRIVE` plus `HOMEPATH`,
and finally the OS account's home. The user policy path stays under that
directory even when `XDG_CONFIG_HOME` changes the model cache location. Use
regular UTF-8 files and real policy directories. Clanka rejects symlinks at the
file or policy directory.

## Try it offline

After `pnpm build`, run the following from the repository root to work in a
fresh directory with an isolated home. The installed CLI accepts the same
arguments as `node "$cli"`.

```sh
cli="$PWD/dist/bin/cli.mjs"
work=$(mktemp -d)
(
  export HOME="$work/home"
  mkdir -p "$HOME/.config/clanka" "$work/project/.clanka"
  cd "$work/project" || exit 1
  node "$cli" policy status
  node "$cli" policy show > candidate.sc
  node "$cli" policy validate candidate.sc && mv candidate.sc "$HOME/.config/clanka/policy.sc"
  node "$cli" policy status
  cp "$HOME/.config/clanka/policy.sc" .clanka/policy.sc
  node "$cli" policy status
)
```

The three status reports should show `builtin`, `user`, then `project`. Edit
`$work/project/.clanka/policy.sc` to test a change. For instance, changing
`event.consecutive >= 3` to `event.consecutive >= 2` trips the rule one failure
earlier. Run these commands from the same shell to check the edit.

```sh
(
  export HOME="$work/home"
  cd "$work/project" || exit 1
  node "$cli" policy validate
  node "$cli" policy status
)
```

- `clanka policy status` prints JSON with the snapshot's `origin`, opaque
  `version`, store-local `revision` and `issues`. An optional `unavailable`
  names the file origin blocking strict dispatch.
- `clanka policy show` writes only the snapshot source to stdout. Diagnostics
  go to stderr. Redirect to a separate candidate file to avoid truncating the
  active policy before the command starts.
- `clanka policy validate` exits with status 1 and reports issues on stderr
  when discovery encountered an invalid document. An explicit file argument
  checks only that candidate, without installing it. Success prints
  `{"valid":true}`. The compiler and the
  [Clanka contract](ARCHITECTURE-STATECLAUSE.md#shared-contracts) must both pass.

Try renaming `RESET` throughout the project document. The result can still be
valid StateClause, but the Clanka contract requires that event. The next
`policy validate` fails with a contract diagnostic. A new `policy status`
process reports the valid user file for inspection, the project issue and
`"unavailable":"project"`. The strict guard blocks calls until repair or removal.

## Keep a snapshot in an Effect session

```ts
import { StateClause } from "clanka"
import * as DynamicPolicy from "clanka/PolicyStore"
import { Effect, Layer } from "effect"

const policies = DynamicPolicy.layer({ directory: process.cwd() }).pipe(
  Layer.provide(StateClause.StateClauseRuntime.layer),
)

const inspect = Effect.gen(function* () {
  const store = yield* StateClause.PolicyStore
  const snapshot = yield* store.current
  const trips = yield* snapshot.policy.trip(2)
  return { version: snapshot.version, issues: snapshot.issues, trips }
})

console.log(await Effect.runPromise(inspect.pipe(Effect.provide(policies))))
```

Provide the layer once around a session. The initial discovery finishes
before the layer is available. `yield* store.current` returns an immutable
snapshot from memory, even during compilation or replacement. Keep that
snapshot for the whole operation and its outcome.

By default a scoped `watchFile` listener observes both names every 500 ms,
including missing parents and atomic replacements. A one-element queue
coalesces saves for 40 ms. A reconciliation after 30 seconds of inactivity
also catches changes that preserve file size and timestamps. Unexpected
refresh failures produce a warning on stderr and leave the watcher running. Closing the
session releases its listeners. Use `watch: false` for one-shot commands.
For an explicit freshness barrier, use
`yield* StateClause.PolicyStore.refresh(store)`. Only refresh and replacement
share a publication lock. Writers still check the on-disk version under
the file locks.

Each store retains the last verified policy per origin. A broken edit
keeps that origin's working source, compiled machine and version, and adds
diagnostics. If the first file found is invalid or unsafe and has no verified
snapshot, `strict` denies calls with `policy-unavailable`. A lower-priority
snapshot remains available for inspection. `audit` records the denial and
runs ordinary calls. `off` skips evaluation. File protections apply in all modes.
Deletion removes an override and repair clears its issue on refresh.
Revisions advance when the version or availability changes. An outstanding
approval cannot survive such a change, even if the fallback version matches.

The public `PolicySession.layer(directory)` composes the runtime, file
store, audit sink and guard for normal dispatch. The low-level replacement
method below is for a trusted host after review. Keep it out of agent tool
registrations. Use [the review workflow](policy-evolution.md) to collect
human approval for an Agent proposal.

To commit an approved change in the same session, pass the reviewed source
and the `snapshot.version` used to prepare it to this Effect.

```ts
const install = (approvedSource: string, expectedVersion: string) =>
  StateClause.PolicyStore.use((store) =>
    store.replace({ source: approvedSource, expectedVersion }),
  )
```

Writes default to a project override even when the proposal started from the
user policy. An explicit `target: "user"` requires that no project override is
present. Any discovery issue blocks replacement. Repair the invalid file
first. For `PolicyError` with `kind: "conflict"`, inspect the current snapshot
and review the edited source again before retrying.

Store writers take the project's `policy.sc.lock` directory first. Writes based
on a user or builtin snapshot also hold the shared user lock through rename,
including when creating a project override. This may create the home and user
configuration directories. Updating an existing project policy requires only
the project lock. Each writer stages an exclusive private file in the destination
directory. It syncs and checks the contents, file identity, lock ownership
and on-disk version before atomic rename. The store checks open descriptors
against directory entries and uses `O_NOFOLLOW` where available. External
editors that ignore this protocol can still race the final rename. Use
trusted project and home directories.

A lock carries a unique owner marker. A writer can reclaim it when the local
owner process has exited. An empty lock has a five-minute grace period.
A live owner, an unrecognized marker or an owner on another host causes a
conflict regardless of age. Verify that no writer is running before manually
removing a leftover lock or staging file.
