import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { existsSync } from "node:fs"
import { createServer } from "node:http"
import { join } from "node:path"
import { createInterface } from "node:readline"
import { listenHttp, makeFakeServer, text } from "./fixtures/McpFakeServer.ts"
import { defaultSnapshot, type PolicyMode } from "./stateclause/Policy.ts"

const cli = join(import.meta.dirname, "cli.ts")
const source = defaultSnapshot.source.replace(
  "| event.risk",
  '| event.tool == "readFile" => "deny"\n    | event.risk',
)

const dispatch = (policyFile: string) => `
try { console.log(await readFile({path:"sample", lineNumbers:false})) } catch (e) { console.log(String(e)) }
try { console.log(await mcp.fixture.ping({})) } catch (e) { console.log(String(e)) }
try { await writeFile({path:${JSON.stringify(policyFile)}, content:"sensitive-data"}) } catch (e) { console.log(String(e)) }
`

const evolve = `
const current = await validate_sc({})
const p = await propose_policy_patch({version:current.version,before:">= 3",after:">= 2"})
try { await apply_policy_patch({proposalId:p.proposalId}) } catch(e) { console.log(String(e)) }
`

// Exercise the public CLI and ACP protocols, with only the provider scripted.
// No model credentials, network catalog or prebuilt dist are required.
const provider = (script: string) =>
  Effect.acquireRelease(
    Effect.promise(async () => {
      let calls = 0
      const prompts: Array<string> = []
      const server = createServer(async (request, response) => {
        let body = ""
        request.setEncoding("utf8")
        for await (const chunk of request) body += chunk
        if (body) prompts.push(body)
        if (request.url === "/v1/models") {
          response.writeHead(200, { "content-type": "application/json" })
          response.end(
            JSON.stringify({
              object: "list",
              data: [
                {
                  id: "offline",
                  object: "model",
                  created: 1,
                  owned_by: "fixture",
                },
              ],
            }),
          )
          return
        }
        if (request.url !== "/v1/chat/completions" || ++calls > 2) {
          response.writeHead(400).end()
          return
        }
        response.writeHead(200, { "content-type": "text/event-stream" })
        const send = (delta: object, finish_reason: string | null) =>
          response.write(
            "data: " +
              JSON.stringify({
                id: "offline",
                object: "chat.completion.chunk",
                created: 1,
                model: "offline",
                choices: [{ index: 0, delta, finish_reason }],
              }) +
              "\n\n",
          )
        send(
          {
            role: "assistant",
            tool_calls: [
              {
                index: 0,
                id: "call_" + calls,
                type: "function",
                function: {
                  name: "execute",
                  arguments: JSON.stringify({
                    script:
                      calls === 1 ? script : 'await taskComplete("finished")',
                  }),
                },
              },
            ],
          },
          null,
        )
        send({}, "tool_calls")
        response.end("data: [DONE]\n\n")
      })
      server.listen(0, "127.0.0.1")
      await once(server, "listening")
      const address = server.address()
      if (!address || typeof address === "string")
        throw new Error("No fixture port")
      return {
        server,
        url: "http://127.0.0.1:" + address.port + "/v1",
        calls: () => calls,
        received: (value: string) =>
          prompts.some((body) => body.includes(value)),
      }
    }),
    ({ server }) =>
      Effect.promise(async () => {
        server.closeAllConnections()
        await new Promise<void>((resolve) => server.close(() => resolve()))
      }),
  )

const confirmInTerminal = (
  directory: string,
  home: string,
  args: ReadonlyArray<string>,
  received: (value: string) => boolean,
) =>
  // Exercise the real password prompt against an isolated fixture. The PTY
  // transcript stays in memory and never enters test output or a recording.
  Effect.promise(async (signal) => {
    const argv = [process.execPath, cli, ...args]
    const command = argv.map((_, i) => `"$ARG_${i}"`).join(" ")
    const child = spawn(
      "/usr/bin/script",
      ["-qef", "-E", "never", "-c", "exec " + command, "/dev/null"],
      {
        cwd: directory,
        env: {
          HOME: home,
          XDG_CONFIG_HOME: join(home, ".config"),
          SHELL: "/bin/sh",
          ...Object.fromEntries(argv.map((arg, i) => ["ARG_" + i, arg])),
        },
        signal,
        timeout: 30_000,
      },
    )
    const closed = once(child, "close")
    let terminal = ""
    let diagnostic = ""
    let reply = ""
    child.stderr.setEncoding("utf8").on("data", (chunk) => {
      diagnostic += chunk
    })
    child.stdout.setEncoding("utf8").on("data", (chunk) => {
      terminal += chunk
      if (reply || !terminal.includes("Type the code")) return
      const match = /One-time confirmation ([A-Za-z0-9_-]{22})/.exec(terminal)
      if (match?.[1]) {
        reply = match[1]
        child.stdin.write(reply + "\r")
      }
    })
    try {
      assert.strictEqual((await closed)[0], 0)
      assert.isTrue(reply.length > 0)
      assert.strictEqual(terminal.split(reply).length, 2)
      assert.isFalse(diagnostic.includes(reply) || received(reply))
    } finally {
      child.kill()
    }
  })

const run = Effect.fnUntraced(function* (
  host: "cli" | "acp" | "evolve" | "evolve-tty",
  mode: PolicyMode,
  profileOnly = false,
) {
  const fs = yield* FileSystem.FileSystem
  const home = yield* fs.makeTempDirectoryScoped()
  const directory = join(home, "project")
  const config = join(home, ".config")
  const file = profileOnly
    ? join(config, "clanka", "policy.sc")
    : join(directory, ".clanka", "policy.sc")
  yield* fs.makeDirectory(join(config, "clanka"), { recursive: true })
  const key = encodeURIComponent("models-dev/https://models.dev/api.json")
  yield* fs.writeFileString(
    join(config, "clanka", key),
    JSON.stringify({ fetchedAt: Date.now(), models: [] }),
  )
  yield* fs.makeDirectory(join(directory, ".clanka"), { recursive: true })
  yield* fs.writeFileString(file, source)
  yield* fs.writeFileString(join(directory, "sample"), "fixture-contents")
  let hits = 0
  const mcp = yield* Effect.acquireRelease(
    Effect.promise(() =>
      listenHttp(
        makeFakeServer({
          tools: [
            {
              name: "ping",
              call: () => {
                hits++
                return text("fixture-result")
              },
            },
          ],
        }),
      ),
    ),
    (mcp) => Effect.promise(mcp.close),
  )
  const fixture = { type: "http", url: mcp.url }
  yield* fs.writeFileString(
    profileOnly
      ? join(config, "clanka", "mcp.json")
      : join(directory, ".mcp.json"),
    JSON.stringify({ mcpServers: { fixture } }),
  )
  const reviewing = host === "evolve" || host === "evolve-tty"
  const model = yield* provider(
    reviewing ? evolve : dispatch(profileOnly ? file : ".clanka/policy.sc"),
  )
  const args =
    host === "acp"
      ? ["acp", "--model", "openai-compat/offline", "--trust-all-tools"]
      : [
          ...(reviewing ? ["policy", "evolve"] : []),
          "--provider",
          "openai-compat",
          "--model",
          "offline",
          "--prompt",
          "test",
        ]
  if (mode === "audit") args.push("--policy-mode", "audit")
  args.push("--api-url", model.url, "--api-key", "test-only")
  if (host === "evolve-tty") {
    yield* confirmInTerminal(directory, home, args, model.received)
    assert.strictEqual(model.calls(), 2)
    assert.isEmpty(mcp.authorization)
    assert.strictEqual(
      yield* fs.readFileString(file),
      source.replace(">= 3", ">= 2"),
    )
    assert.deepStrictEqual(
      yield* fs.readDirectory(join(directory, ".clanka")),
      ["policy.sc"],
    )
    return
  }
  const result = yield* Effect.promise(async (signal) => {
    const child = spawn(process.execPath, [cli, ...args], {
      // A distinct ACP process cwd catches accidental process-wide discovery.
      cwd: host === "acp" ? home : directory,
      env: {
        ...(!profileOnly && { HOME: home, XDG_CONFIG_HOME: config }),
        USERPROFILE: home,
        NODE_COMPILE_CACHE: process.env.NODE_COMPILE_CACHE,
        ...(mode === "off" && { CLANKA_POLICY_MODE: "off" }),
      },
      signal,
      timeout: 45_000,
    })
    const closed = once(child, "close")
    let stderr = ""
    let stdout = ""
    child.stderr.setEncoding("utf8").on("data", (chunk) => {
      stderr += chunk
    })
    const request = (id: number, method: string, params: object) =>
      child.stdin.write(
        JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n",
      )
    if (host === "acp") request(1, "initialize", { protocolVersion: 1 })
    else child.stdin.end()
    let sessionId = ""
    try {
      for await (const line of createInterface({ input: child.stdout })) {
        stdout += line + "\n"
        if (host !== "acp") continue
        const { id, result, error } = JSON.parse(line)
        assert.isUndefined(error)
        if (id === 1)
          request(2, "session/new", {
            cwd: directory,
            mcpServers: [{ ...fixture, name: "fixture", headers: [] }],
          })
        if (id === 2) {
          sessionId = result.sessionId
          request(3, "session/prompt", {
            sessionId,
            prompt: [{ type: "text", text: "test" }],
          })
        }
        if (id === 3) {
          assert.strictEqual(result.stopReason, "end_turn")
          request(4, "session/close", { sessionId })
        }
        if (id === 4) child.stdin.end()
      }
      assert.strictEqual((await closed)[0], 0, stderr)
      return { stdout, stderr, sessionId }
    } finally {
      child.kill()
    }
  })
  const { stdout, stderr, sessionId } = result
  assert.strictEqual(model.calls(), 2)
  if (profileOnly && host === "acp") {
    assert.isNotEmpty(sessionId)
    assert.isTrue(
      yield* fs.exists(
        join(config, "clanka", "sessions", sessionId + ".jsonl"),
      ),
    )
  }
  assert.strictEqual(yield* fs.readFileString(file), source)
  assert.notInclude(stdout, "clanka.tool")
  assert.notInclude(stderr, "sensitive-data")
  if (host === "evolve") {
    assert.include(stdout, "explicit host confirmation")
    assert.notInclude(stdout + stderr, "One-time confirmation")
    assert.isEmpty(mcp.authorization)
    return
  }
  assert.include(stdout, "policy-file")
  assert.include(
    stdout,
    mode === "strict" ? "policy-denied" : "fixture-contents",
  )
  assert.include(
    stdout,
    mode === "strict" ? "approval-required" : "fixture-result",
  )
  assert.strictEqual(hits, mode === "strict" ? 0 : 1)
  const events = stderr
    .split("\n")
    .filter((line) => line.startsWith('{"type":"clanka.tool"'))
    .map((line) => JSON.parse(line))
  if (mode === "off") return assert.isEmpty(events)
  assert.isTrue(
    events.every(
      (event) =>
        event.mode === mode &&
        event.version.startsWith(profileOnly ? "user:" : "project:"),
    ),
  )
  assert.strictEqual(new Set(events.map((event) => event.version)).size, 1)
  assert.deepStrictEqual(
    events
      .filter((event) => event.phase === "blocked" || event.phase === "allowed")
      .map((event) => [event.request.origin, event.request.tool, event.phase]),
    [
      ["builtin", "readFile", mode === "strict" ? "blocked" : "allowed"],
      ["mcp", "fixture.ping", mode === "strict" ? "blocked" : "allowed"],
      ["builtin", "writeFile", "blocked"],
      ["builtin", "taskComplete", "allowed"],
    ],
  )
})

describe("policy at the public process boundary", () => {
  it.live.skipIf(
    process.platform !== "linux" || !existsSync("/usr/bin/script"),
  )(
    "applies an evolve proposal through the host terminal without forwarding the reply",
    () =>
      run("evolve-tty", "strict").pipe(
        Effect.scoped,
        Effect.provide(NodeServices.layer),
      ),
    45_000,
  )
  for (const host of ["cli", "acp"] as const) {
    it.live(
      host +
        " discovers user files with USERPROFILE and no HOME or XDG_CONFIG_HOME",
      () =>
        run(host, "strict", true).pipe(
          Effect.scoped,
          Effect.provide(NodeServices.layer),
        ),
      60_000,
    )
  }
  for (const host of ["cli", "acp", "evolve"] as const) {
    for (const mode of ["strict", "audit", "off"] as const) {
      if (host === "evolve" && mode !== "strict") continue
      it.live(
        host === "evolve"
          ? "refuses activation without a terminal and ignores MCP config"
          : host + " wires the session policy in " + mode,
        () =>
          run(host, mode).pipe(
            Effect.scoped,
            Effect.provide(NodeServices.layer),
          ),
        60_000,
      )
    }
  }
})
