# Review a policy patch

Clanka exposes five loop tools through `clanka/PolicyEvolutionTools`. Give an
Agent `loopTools: PolicyEvolutionTools` and provide its handlers from
`layer({ confirm })`. Use the **same** `PolicyStore` instance as dispatch
and provide `StateClauseRuntime.layer`. Scope the handlers to the session.
The project skill lives in
[.agents/skills/stateclause-policy](../.agents/skills/stateclause-policy/SKILL.md).

## What the agent can do

| Tool                   | Input                      | Result                                                                                                                                                     |
| ---------------------- | -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `validate_sc`          | `{}` or `{source}`         | Checked source, active version and origin, local revision and static diagnostics. `active` indicates whether the checked text matches the active snapshot. |
| `simulate_sc`          | `{steps, source?}`         | Initial observation and one observation per event or virtual time advance. Host actions are recorded by name.                                              |
| `test_sc`              | `{}` or `{source}`         | Built-in safety checks on the active or supplied source. For a custom test also supply `initial` and `steps` with `expected` observations.                 |
| `propose_policy_patch` | `{version, before, after}` | One unique literal replacement. Returns a pending proposal ID, expiration time, review diff and verified trace.                                            |
| `apply_policy_patch`   | `{proposalId}`             | Requests a separate host confirmation. Success returns the new version, origin and revision.                                                               |

Simulation and custom assertions accept the offline compiler's optional
`machine`, `input`, `guards`, `delays` and `actors` data. Use at most 256
steps and 131,072 UTF-16 code units of well-formed source. Unpaired
surrogates are rejected before a UTF-8 write could change the reviewed
text. A custom assertion mismatch
returns `ok: false` and the failing step. An unsafe proposal fails the
tool call and issues no proposal ID.

## Verify the public SDK offline

From a checkout with the frozen dependencies installed, run the following
example on Node 26. It uses the built-in read-only store and no confirmation
channel. It exercises the local package exports without a model, a network
connection or writes to any policy.

```sh
pnpm build
node --input-type=module <<'JS'
import assert from "node:assert/strict"
import { Effect, Layer, Option, Stream } from "effect"
import { PolicyEvolutionTools, layer } from "clanka/PolicyEvolutionTools"
import { PolicyStore, StateClauseRuntime } from "clanka/stateclause/index"

const handlers = layer().pipe(
  Layer.provide([PolicyStore.defaults, StateClauseRuntime.layer]),
)
const example = Effect.gen(function* () {
  const tools = yield* PolicyEvolutionTools
  const call = Effect.fnUntraced(function* (name, input) {
    const stream = yield* tools.handle(name, input)
    return Option.getOrThrow(yield* Stream.runLast(stream)).encodedResult
  })
  const current = yield* call("validate_sc", {})
  const before = "event.consecutive >= 3"
  const after = "event.consecutive >= 2"
  const source = current.source.replace(before, () => after)
  assert.equal((yield* call("validate_sc", { source })).ok, true)
  const event = { type: "FAILURE", consecutive: 2 }
  const replay = yield* call("simulate_sc", { source, steps: [{ event }] })
  assert.equal(replay.trace[1].state, "Cooling")
  assert.equal((yield* call("test_sc", { source })).ok, true)
  const proposal = yield* call("propose_policy_patch", {
    version: current.version, before, after,
  })
  console.log(proposal.diff)
  console.log(proposal.trace)
  const refused = yield* Effect.flip(call("apply_policy_patch", {
    proposalId: proposal.proposalId,
  }))
  assert.equal(refused.kind, "confirmation")
  assert.equal((yield* call("validate_sc", {})).version, current.version)
  console.log("No confirmation channel. The active version is unchanged.")
})
await Effect.runPromise(example.pipe(Effect.provide(handlers)))
JS
```

The trace must read `Ready → Denied → Ready → Cooling`. The proposed
threshold of two trips sooner than the default of three.

## Host responsibilities

A proposal belongs to one handler instance. Each accepted proposal replaces
its pending predecessor and expires after five minutes. The first matching
apply attempt consumes it, including cancellation, a wrong answer and
failure. Re-read the active source and start a fresh review after a conflict.

The host's `confirm` callback receives a `PolicyConfirmation`. Display the
version, current origin, diff and trace from that object on a trusted
human channel. Tell the reviewer that applying writes a project override. The diff escapes backslashes, terminal controls and
non-ASCII code units. Treat its contents as data. Display
`Redacted.value(challenge.token)` only to the human on that channel.
Return the independently typed string in an Effect, or `undefined` to
decline. Never echo the generated token back automatically, include it in
a model message, log it or delegate the prompt to an agent tool. With no
trusted interactive channel, omit the callback.

The host reruns validation, compiles the application contract, and executes
the fixed `test_sc` replay before each proposal and again after confirmation.
The replay asserts that a high-risk request reaches `Denied`, reset returns
to `Ready`, and failure three enters `Cooling`. Compiled `route` and `trip`
are checked separately because a machine can hard-code a convincing trace
while its dispatch rules return different results. For each origin, the host
probes high-risk built-ins, string literals found in the policy and a name
absent from the source. It checks the breaker at failure counts 3, 4, 5 and 10. These finite regression checks complement the dispatcher's enforcement
of the high-risk and breaker limits.

The active source, version, origin and revision must still match. Only
`PolicyStore.replace({source, expectedVersion})` can commit the checked
source. The dynamic store writes a project override. Do not grant other
agent capabilities access to the policy files or the confirmation channel.
