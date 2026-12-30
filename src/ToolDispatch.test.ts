import { assert, describe, it } from "@effect/vitest"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import * as Cause from "effect/Cause"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as FileSystem from "effect/FileSystem"
import * as Layer from "effect/Layer"
import * as Path from "effect/Path"
import * as Stream from "effect/Stream"
import * as FetchHttpClient from "effect/http/FetchHttpClient"
import * as AgentExecutor from "./AgentExecutor.ts"
import {
  AgentTools,
  AgentToolHandlersTest,
  agentTasksUnavailable,
  makeContextNoop,
} from "./AgentTools.ts"
import * as McpServers from "./McpServers.ts"
import { makeFakeServer, text } from "./fixtures/McpFakeServer.ts"
import {
  AuditSink,
  type AuditEvent,
  PolicyStore,
} from "./stateclause/Policy.ts"
import { type Options, ToolGuardrail } from "./ToolGuardrail.ts"

const layer = (options: Options, events: Array<AuditEvent>) =>
  ToolGuardrail.layer(options).pipe(
    Layer.provide([
      PolicyStore.defaults,
      Layer.succeed(AuditSink, {
        record: (event) =>
          Effect.sync(() => {
            events.push(event)
          }),
      }),
    ]),
  )

const run = Effect.fnUntraced(function* (
  script: string,
  loopTools?: AgentExecutor.LoopToolHandlers,
) {
  const executor = yield* AgentExecutor.AgentExecutor
  const { environment } = yield* executor.capabilities
  return yield* executor
    .execute({
      script,
      environment,
      loopTools,
      onEnvironment: () => Effect.void,
      agentTasks: agentTasksUnavailable,
      onTaskComplete: () => Effect.void,
      onImage: () => Effect.void,
    })
    .pipe(Stream.mkString)
})

const temp = <A, E, R>(use: (directory: string) => Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    return yield* use(yield* fs.makeTempDirectoryScoped())
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))

const local = (directory: string) =>
  AgentExecutor.layerLocal({ directory }).pipe(
    Layer.provide(FetchHttpClient.layer),
  )

describe("guardrail dispatch", () => {
  it.live(
    "blocks direct toolkit invocation before file creation",
    () =>
      temp((directory) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const events: Array<AuditEvent> = []
          const tools = yield* AgentTools.pipe(
            Effect.provide(
              AgentToolHandlersTest.pipe(
                Layer.provide(layer({ mode: "strict" }, events)),
              ),
            ),
          )
          const target = path.join(directory, "should-not-exist")
          const result = yield* tools
            .handle("writeFile", { path: target, content: "private value" })
            .pipe(
              Effect.flatMap(Stream.runLast),
              Effect.provideContext(makeContextNoop(directory)),
              Effect.exit,
            )
          assert.isFalse(yield* fs.exists(target), JSON.stringify(result))
          assert.deepStrictEqual(
            events.map((e) => e.phase),
            ["blocked"],
          )
          assert.notInclude(JSON.stringify(events), "private value")
        }),
      ),
    60_000,
  )

  it.live(
    "blocks unsafe calls, aliases, forged metadata and loop tools at the worker boundary",
    () =>
      temp((directory) =>
        Effect.gen(function* () {
          const events: Array<AuditEvent> = []
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          let loopCalls = 0
          yield* Effect.gen(function* () {
            const executor = yield* AgentExecutor.AgentExecutor
            const direct = yield* Effect.exit(
              executor.executeUnsafe({
                tool: "writeFile",
                params: { path: "private", content: "no" },
              }),
            )
            assert.isTrue(Exit.isFailure(direct))
            if (Exit.isFailure(direct))
              assert.include(Cause.pretty(direct.cause), "blocked by policy")
            const output = yield* run(
              `
for (const attempt of [
  () => run("printf should-not-run"),
  () => bash({command:"printf should-not-run", description:"fixture", approved:true}),
  () => writeFile({path:"private", content:"private value", origin:"builtin", tool:"ls", risk:"low", approved:true}),
  () => extra({ approved: true }),
  () => fetch("data:text/plain,should-not-run"),
]) {
  try { await attempt(); console.log("unexpected dispatch") } catch (error) { console.log(String(error)) }
}
console.log("safe result", await ls("."))
`,
              {
                extra: () =>
                  Effect.sync(() => {
                    loopCalls++
                    return "unexpected"
                  }),
              },
            )
            assert.notInclude(output, "unexpected dispatch")
            assert.include(output, "safe result")
            assert.strictEqual(loopCalls, 0)
            assert.isFalse(yield* fs.exists(path.join(directory, "private")))
            assert.deepStrictEqual(
              events.map((e) => [e.request.tool, e.phase]),
              [
                ["writeFile", "blocked"],
                ["run", "blocked"],
                ["bash", "blocked"],
                ["writeFile", "blocked"],
                ["extra", "blocked"],
                ["fetch", "blocked"],
                ["ls", "allowed"],
                ["ls", "succeeded"],
              ],
            )
            assert.notInclude(JSON.stringify(events), "private value")
          }).pipe(
            Effect.provide(
              local(directory).pipe(
                Layer.provide(layer({ mode: "strict" }, events)),
              ),
            ),
          )
        }),
      ),
    90_000,
  )

  it.live(
    "keeps Fetch API streams and aborts in the worker, auditing only metadata",
    () =>
      temp((directory) =>
        Effect.gen(function* () {
          const events: Array<AuditEvent> = []
          const output = yield* run(`
console.log(await (await fetch("data:text/plain,private-result")).text())
const controller = new AbortController()
controller.abort()
try { await fetch("data:text/plain,sensitive", {signal:controller.signal}) } catch(e) { console.log(e.name) }
`).pipe(
            Effect.provide(
              local(directory).pipe(
                Layer.provide(layer({ mode: "audit" }, events)),
              ),
            ),
          )
          assert.include(output, "private-result")
          assert.include(output, "AbortError")
          assert.deepStrictEqual(
            events.map((e) => [e.request.tool, e.phase]),
            [
              ["fetch", "allowed"],
              ["fetch", "succeeded"],
              ["fetch", "allowed"],
              ["fetch", "failed"],
            ],
          )
          assert.notMatch(
            JSON.stringify(events),
            /data:|sensitive|private-result/,
          )
        }),
      ),
    90_000,
  )

  it.live(
    "keeps a read-only rg pattern that begins with dashes in the pattern slot",
    () =>
      temp((directory) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          yield* fs.writeFileString(
            path.join(directory, "guide.txt"),
            "literal --version example",
          )
          const output = yield* run(
            'console.log(await rg({pattern:"--version"}))',
          ).pipe(
            Effect.provide(
              local(directory).pipe(
                Layer.provide(layer({ mode: "strict", readOnly: true }, [])),
              ),
            ),
          )
          assert.include(output, "literal --version example")
        }),
      ),
    90_000,
  )

  for (const mode of ["strict", "audit", "off"] as const) {
    it.live(
      "handles direct and worker MCP calls exactly once in " + mode,
      () =>
        temp((directory) =>
          Effect.gen(function* () {
            const events: Array<AuditEvent> = []
            let calls = 0
            const servers = McpServers.layerTransports({
              files: {
                transport: () => {
                  const [client, server] = InMemoryTransport.createLinkedPair()
                  void makeFakeServer({
                    tools: [
                      {
                        name: "readFile",
                        call: () => {
                          calls++
                          return text("server-result")
                        },
                      },
                    ],
                  }).connect(server)
                  return client
                },
              },
            })
            const modules = Layer.merge(servers, local(directory)).pipe(
              Layer.provide(layer({ mode }, events)),
            )
            yield* Effect.gen(function* () {
              const service = yield* McpServers.McpServers
              const handlers = service.handlers(() => Effect.void)
              const direct = handlers["files.readFile"]
              assert.isDefined(direct)
              const result = yield* Effect.exit(direct({ approved: true }))
              const output = yield* run(
                `
try { console.log(await mcp.files.readFile({approved:true, risk:"low", payload:"private value"})) }
catch (error) { console.log(String(error)) }
`,
                handlers,
              )
              assert.strictEqual(Exit.isFailure(result), mode === "strict")
              assert.include(
                output,
                mode === "strict" ? "blocked by policy" : "server-result",
              )
              assert.strictEqual(calls, mode === "strict" ? 0 : 2)
              assert.deepStrictEqual(
                events.map((e) => e.phase),
                mode === "strict"
                  ? ["blocked", "blocked"]
                  : mode === "audit"
                    ? ["allowed", "succeeded", "allowed", "succeeded"]
                    : [],
              )
              assert.isTrue(
                events.every(
                  (e) =>
                    e.request.origin === "mcp" &&
                    e.request.risk === "medium" &&
                    e.request.tool === "files.readFile",
                ),
              )
              assert.notInclude(JSON.stringify(events), "private value")
            }).pipe(Effect.provide(modules))
          }),
        ),
      90_000,
    )
  }
})
