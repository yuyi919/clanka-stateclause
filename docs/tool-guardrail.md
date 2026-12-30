# Guarding tool dispatch

The guard belongs to a Clanka session. Attach it when building the executor
and MCP server layers. Reuse the same layer for the whole session so direct
and scripted invocations see the same circuit. Remote executors must install
the boundary on the RPC server that owns the tools.

| Mode     | Dispatch                                                                                                                       | Evidence                                             |
| -------- | ------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------- |
| `strict` | Enforce the current rules, the built-in minimum restrictions and the circuit. Failure to obtain approval blocks the operation. | Admission and completion, or a single blocked event. |
| `audit`  | Run even when a call would require approval or be blocked. Never prompt.                                                       | The proposed verdict, reason and actual outcome.     |
| `off`    | Skip rule evaluation, approvals and circuit updates.                                                                           | No guard events.                                     |

An SDK integration without a guard layer keeps Clanka's original tool
behavior. Use strict mode to enforce a policy. An audit log alone provides
no enforcement.

## Run an offline example

Build once with `pnpm install --frozen-lockfile` and `pnpm build`. Save this
as `guard.mjs` at the root of the checkout or in a client with the built
package installed and run `node guard.mjs`. It uses an empty temporary
directory, one allowed listing and one blocked write. It needs no model or
network access.

```js
import * as NodeServices from "@effect/platform-node/NodeServices"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as FileSystem from "effect/FileSystem"
import * as Layer from "effect/Layer"
import * as FetchHttpClient from "effect/http/FetchHttpClient"
import { AgentExecutor, StateClause } from "clanka"
import { ToolGuardrail } from "clanka/ToolGuardrail"

const guard = ToolGuardrail.layer({ mode: "strict", readOnly: true }).pipe(
  Layer.provide([
    StateClause.PolicyStore.defaults,
    Layer.succeed(StateClause.AuditSink, {
      record: (event) => Effect.sync(() => console.log(JSON.stringify(event))),
    }),
  ]),
)

const demo = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const directory = yield* fs.makeTempDirectoryScoped()
  const context = yield* Layer.build(
    AgentExecutor.layerLocal({ directory }).pipe(
      Layer.provide([guard, FetchHttpClient.layer]),
    ),
  )
  const executor = Context.get(context, AgentExecutor.AgentExecutor)
  console.log(
    "initial files",
    yield* executor.executeUnsafe({ tool: "ls", params: "." }),
  )
  const result = yield* Effect.exit(
    executor.executeUnsafe({
      tool: "writeFile",
      params: { path: "sample.txt", content: "private body" },
    }),
  )
  console.log("blocked", Exit.isFailure(result))
  console.log("remaining files", yield* fs.readDirectory(directory))
})

await Effect.runPromise(
  demo.pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
)
```

Expect `blocked true`, an empty directory and three JSON records. The two
records for `ls` share a sequence number. The write records `blocked` and
`read-only`. The body stays out of all records. `executeUnsafe` has an
infallible typed interface, so use `Effect.exit` to inspect denials. Script
calls reject their promises. Direct Toolkit calls use their failure schema.

## Authority, approval and recovery

Only the host classifies the registered tool and its origin. A custom or
MCP tool needs at least approval even when named `readFile`. Unknown
built-ins also need approval. Shell aliases, raw global fetch, GitHub CLI,
subagent delegation, messages to subagents and file removal are high risk
and blocked in strict mode. The host can approve a medium-risk operation
such as writing a file only when read-only is disabled and the active rule
allows review. A dynamic rule may also require approval for a low-risk
operation.

To support approval, supply `approve({ request, params, version, decision })`
in the layer options. Return an Effect containing the trusted person's
boolean decision for **that call**. Inspect the exact operation outside the
agent. Never read a grant from tool input. The host rechecks the policy
version and circuit when the callback resolves. A changed version, a
missing callback or a rejected request prevents dispatch.

Strict dispatch copies the arguments before review, including the bytes of
typed arrays backed by shared memory. A value that cannot be copied gets
one `invalid-arguments` denial without reaching the approver. A failed or
throwing approval callback produces one `approval-denied` record. Neither
record contains the exception or the input data.

A session counts completed failures per origin and tool, grouping `run`
with `bash`. Success resets a streak. Denied and interrupted calls do not.
Three consecutive failures open the circuit, and a policy can lower that
threshold. The default cooldown is 30,000 milliseconds, configurable via
`cooldownMs`. The next request at or after the deadline opens a new
generation. Older in-flight operations cannot reset its counters.

The guard covers registered Clanka dispatch and the worker's global Fetch
API. It does not isolate a process, constrain an external program's own
capabilities, or turn Node's VM into a security boundary. Run untrusted
programs in an OS sandbox with appropriately limited filesystem access.
