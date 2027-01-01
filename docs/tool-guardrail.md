# Guarding tool dispatch

CLI and ACP use `PolicySession.layer(directory, options)` with `strict` as
the default. The CLI uses its startup directory. ACP creates a scope per
session in that session's project directory, including on resume and load.
Set `--policy-mode` on the chosen command or `CLANKA_POLICY_MODE` in its
environment. `--trust-all-tools` only preserves launcher compatibility.

In the SDK, attach the session guard when building the executor
and MCP server layers. Reuse the same layer for the whole session so direct
and scripted invocations see the same circuit. Remote executors must install
the boundary on the RPC server that owns the tools.

| Mode     | Dispatch                                                                                                                       | Evidence                                             |
| -------- | ------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------- |
| `strict` | Enforce the current rules, the built-in minimum restrictions and the circuit. Failure to obtain approval blocks the operation. | Admission and completion, or a single blocked event. |
| `audit`  | Run ordinary calls even when a rule would block them or ask for approval. Never prompt.                                        | The proposed verdict, reason and actual outcome.     |
| `off`    | Skip rule evaluation, approvals and circuit updates.                                                                           | No guard events.                                     |

The CLI host writes JSON lines with `type` set to `clanka.tool` to stderr
in strict and audit modes. A record identifies the session-local call
sequence, tool, origin, risk, rule or transition evidence, policy version,
phase and failure count. Arguments, results and error bodies stay outside
the audit sink. A bare SDK executor needs an explicit guard layer.

## Reserved files in every mode

File-backed sessions protect the selected project and user policy names,
including when either is missing. The guard uses the executor's actual
working directory, resolves link targets and aliases, and checks file
identity for hard links. It covers creation, replacement, removal, both
rename endpoints, parent directories, staging files and lock directories.
It parses all file and move destinations in a patch before any edit.
After an interactive wait it checks the version and paths again.

`policy-file` refuses reserved operations before approval. `bash`, `run`
and `gh` return `unrestricted-process` in file-backed sessions. Their
arguments cannot reliably describe every write an arbitrary process
could perform. This restriction also applies in `audit` and `off`.
The host can still use [policy review](policy-evolution.md).

Only connect trusted MCP servers, including those started by `.mcp.json`,
and trusted extensions. Tool admission cannot limit I/O inside those
processes or coordinate with unrelated OS users changing paths. Use
filesystem permissions or an OS sandbox where that isolation is required.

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

The interactive CLI prompts at its controlling terminal. The CLI with
`--prompt` and `clanka acp` have no interactive approval callback. In the
default `strict` mode ACP denies calls requiring approval, even with
`--trust-all-tools`. SDK hosts can
provide a trusted approver to `PolicySession.layer` or `Acp` session
options. To support approval, supply `approve({ request, params, version, decision })`
in the layer options. Return an Effect containing the trusted person's
boolean decision for **that call**. Inspect the exact operation outside the
agent. Never read a grant from tool input. The host rechecks the policy
version, revision, availability and circuit when the callback resolves.
A change during review, a missing callback or a rejected request prevents
strict dispatch. If an invalid file has no previously verified snapshot,
`policy-unavailable` blocks calls until [repair or removal](dynamic-policy.md).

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
