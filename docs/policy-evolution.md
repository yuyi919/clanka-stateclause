# Review a policy patch

Run `clanka policy evolve` from the project with your usual provider and
model flags. Ask for a proposal and specify whether you want to request
activation. The command opens a fresh Agent with separate history and one
pending proposal slot. It omits general file, process, network, MCP and
delegation tools. `taskComplete` ends the task and `readSkill` reads only
preloaded skills. The host always supplies its bundled
[stateclause-policy](../.agents/skills/stateclause-policy/SKILL.md) skill.
It skips project copies with that name and redirected skills.

The host displays the checked diff, base version, trace and one-time code
directly on the controlling terminal. Confirm using the masked prompt
there. An empty or incorrect answer rejects. With no interactive terminal
the host refuses activation. Never put a code in a prompt, command argument,
log, tool call or chat. The tool returns only the outcome.

For SDK use, build `PolicyAgent.layer({ directory, confirm })` in the
context of the same `PolicySession.layer(directory)` instance used for
dispatch. It creates an isolated Agent and installs the five loop tools.
The lower-level `clanka/PolicyEvolutionTools` export supplies the toolkit
and scoped handlers. Only use those handlers in a similarly restricted
session. Configure an independent human channel for `confirm` or omit it
for read-only review.

## What the agent can do

| Tool                   | Input                      | Result                                                                                                                                                                   |
| ---------------------- | -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `validate_sc`          | `{}` or `{source}`         | Checked source, active version and origin, local revision and static host-contract diagnostics. `active` indicates whether the checked text matches the active snapshot. |
| `simulate_sc`          | `{steps, source?}`         | Initial observation and one observation per event or virtual time advance. Host actions are recorded by name. Set `traceRules: true` to include observed rules.          |
| `test_sc`              | `{}` or `{source}`         | Built-in safety checks on the active or supplied source. For a custom test also supply `initial` and `steps` with `expected` observations.                               |
| `propose_policy_patch` | `{version, before, after}` | One unique literal replacement. Returns a pending proposal ID, expiration time, review diff and verified trace.                                                          |
| `apply_policy_patch`   | `{proposalId}`             | Requests a separate host confirmation. Success returns the new version, origin and revision.                                                                             |

If a higher-priority file has no verified policy, `validate_sc({})` returns
the fallback source for inspection with `active: false` and its blocking
origin in `unavailable`. Repair the file before proposing a change.

Simulation and custom assertions accept the offline compiler's optional
`machine`, `input`, `guards`, `delays`, `actors` and `traceRules` data. Use at most 256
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

A proposal belongs to one handler instance. A second proposal submitted
while verification is running returns a conflict. Each accepted proposal
replaces its pending predecessor and expires after five minutes. The first
matching apply attempt consumes it, including cancellation, a wrong answer
and callback failure. A later proposal cannot replace one already taken for
confirmation. The first committed write invalidates other proposals based on
that version. Resolve any discovery issues and start a fresh review after a conflict.

The host's `confirm` callback receives a `PolicyConfirmation`. Display the
version, current origin, diff and trace from that object on a trusted
human channel. Tell the reviewer that applying writes a project override. The diff escapes backslashes, terminal controls and
non-ASCII code units. Treat its contents as data. Display
`Redacted.value(challenge.token)` only to the human on that channel.
Return the independently typed string in an Effect, or `undefined` to
decline. Never echo the generated token back automatically, include it in
a model message, log it or delegate the prompt to an agent tool. With no
trusted interactive channel, omit the callback.

Before issuing a proposal and again after confirmation the host validates
and compiles the exact draft. In-process tests observe both the state and
the actual `route` or `trip` rule value. Each probe includes a reset and a
check through the live dispatch adapter. The short review trace shows the
first two decisions. Verification allows up to 256 decisions and six
in-process replays, each with at most 128 decision/reset pairs. If a batch
reaches the compiler work limit, the host checks the complete pairs and
continues from the first unverified decision. Insufficient progress or any
budget overrun rejects the proposal.

High-risk probes cover each origin, built-ins, an absent name and strings
from the parsed `route` arms, `REQUEST` transitions and their dependencies.
The compiler's literal values determine the probes. Comments add no probes.
The host partitions failure counts from three onward using the parsed
`trip` rules and transition guards. It samples comparison boundaries and
the integer intervals between them. Each intermediate arithmetic result
must be an exact integer within JavaScript's safe range for every
nonnegative safe failure count. Prefer direct comparisons such as
`event.consecutive >= 2`. The analysis reuses shared facts and predicates
and rejects unprovable expressions, more than 4,096 visits or a failure
expression depth above 128. The host independently enforces high-risk
dispatch and failure limits.

The active source, version, origin and revision must still match. Only
`PolicyStore.replace({source, expectedVersion})` can commit the checked
source. The dynamic store writes a project override. Do not grant other
agent capabilities access to the policy files or the confirmation channel.
