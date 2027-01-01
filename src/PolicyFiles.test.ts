import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import * as Cause from "effect/Cause"
import * as ConfigProvider from "effect/ConfigProvider"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as FileSystem from "effect/FileSystem"
import * as FetchHttpClient from "effect/http/FetchHttpClient"
import * as Layer from "effect/Layer"
import * as Stream from "effect/Stream"
import { dirname, join, sep } from "node:path"
import * as AgentExecutor from "./AgentExecutor.ts"
import { agentTasksUnavailable } from "./AgentTools.ts"
import * as DynamicPolicy from "./PolicyStore.ts"
import { ToolGuardrail } from "./ToolGuardrail.ts"
import { sessionPolicyPaths, targetsPolicy } from "./stateclause/PolicyFiles.ts"
import {
  type AuditEvent,
  AuditSink,
  defaultSnapshot,
  StateClauseRuntime,
} from "./stateclause/index.ts"

const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const directory = yield* fs.makeTempDirectoryScoped()
  const home = yield* fs.makeTempDirectoryScoped()
  const project = join(directory, ".clanka", "policy.sc")
  const user = join(home, ".config", "clanka", "policy.sc")
  yield* fs.makeDirectory(dirname(project))
  yield* fs.makeDirectory(dirname(user), { recursive: true })
  yield* fs.writeFileString(project, defaultSnapshot.source)
  yield* fs.writeFileString(user, defaultSnapshot.source)
  const events: Array<AuditEvent> = []
  const policies = DynamicPolicy.layer({ directory, home, watch: false }).pipe(
    Layer.provide(StateClauseRuntime.layer),
  )
  const audit = Layer.succeed(AuditSink, {
    record: (event) =>
      Effect.sync(() => {
        events.push(event)
      }),
  })
  const local = (options: Parameters<typeof ToolGuardrail.layer>[0]) =>
    AgentExecutor.layerLocal({ directory }).pipe(
      Layer.provide([
        FetchHttpClient.layer,
        ToolGuardrail.layer(options).pipe(Layer.provide([policies, audit])),
      ]),
    )
  return { fs, directory, project, user, events, local }
})

describe("reserved policy files", () => {
  it.effect(
    "reserves the session profile independently of XDG and respects an SDK home",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const directory = yield* fs.makeTempDirectoryScoped()
        const profile = yield* fs.makeTempDirectoryScoped()
        const override = yield* fs.makeTempDirectoryScoped()
        const configure = Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromEnv({
            env: { USERPROFILE: profile, XDG_CONFIG_HOME: directory },
          }),
        )
        const user = join(profile, ".config", "clanka", "policy.sc")
        assert.isTrue(
          yield* targetsPolicy(undefined, "writeFile", { path: user }).pipe(
            configure,
          ),
        )
        assert.isFalse(
          yield* targetsPolicy(undefined, "writeFile", {
            path: join(profile, "notes"),
          }).pipe(configure),
        )
        const paths = yield* sessionPolicyPaths(directory, override).pipe(
          configure,
        )
        assert.strictEqual(
          paths.user,
          join(override, ".config", "clanka", "policy.sc"),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live("reserves the entry, target and parents of redirected policies", () =>
    Effect.gen(function* () {
      const { fs, directory, project, user } = yield* fixture
      const paths = { project, user }
      const elsewhere = yield* fs.makeTempDirectoryScoped()
      const actual = join(elsewhere, "active")
      yield* fs.rename(project, actual)
      yield* fs.symlink(actual, project)
      const alias = join(elsewhere, "project-link")
      yield* fs.symlink(directory, alias)
      assert.isTrue(
        yield* targetsPolicy(paths, "renameFile", {
          from: join(alias, ".clanka"),
          to: join(directory, "other"),
        }),
      )
      assert.isTrue(
        yield* targetsPolicy(paths, "renameFile", {
          from: join(directory, "other"),
          to: join(alias, ".clanka"),
        }),
      )
      assert.isTrue(yield* targetsPolicy(paths, "removeFile", actual))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live("resolves dangling link components in filesystem order", () =>
    Effect.gen(function* () {
      const { fs, directory, project, user } = yield* fixture
      const elsewhere = yield* fs.makeTempDirectoryScoped()
      yield* fs.remove(project)
      yield* fs.makeDirectory(join(directory, "nested"))
      const parentLink = join(elsewhere, "alias")
      yield* fs.symlink(join(directory, "nested"), parentLink)
      const link = join(elsewhere, "missing")
      // Keep the literal '..' in the stored link. Its parent is determined
      // by the filesystem after following the preceding directory link.
      yield* fs.symlink(
        [parentLink, "..", ".clanka", "policy.sc"].join(sep),
        link,
      )
      assert.isTrue(
        yield* targetsPolicy({ project, user }, "writeFile", {
          path: link,
          content: "ignored",
        }),
      )
      assert.isFalse(yield* fs.exists(project))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live(
    "guards missing targets, the real destination of a policy symlink, and aliases swapped during approval",
    () =>
      Effect.gen(function* () {
        const { fs, directory, project, user, local, events } = yield* fixture
        const link = join(directory, "link")
        const ordinary = join(directory, "other")
        const actual = join(directory, "actual")
        yield* fs.remove(project)
        yield* fs.symlink(project, link)
        yield* fs.writeFileString(actual, "original")
        let approvals = 0
        const approve = () =>
          Effect.gen(function* () {
            approvals++
            yield* fs.symlink(link, ordinary)
            return true
          })
        yield* Effect.gen(function* () {
          const executor = yield* AgentExecutor.AgentExecutor
          // Start with a verified user policy so strict mode reaches the
          // approval callback even after the user file becomes unsafe.
          yield* fs.remove(user)
          yield* fs.symlink(actual, user)
          for (const path of [link, actual, ordinary]) {
            const result = yield* Effect.exit(
              executor.executeUnsafe({
                tool: "writeFile",
                params: { path, content: "private" },
              }),
            )
            assert.isTrue(Exit.isFailure(result))
          }
        }).pipe(Effect.provide(local({ mode: "strict", approve })))
        assert.strictEqual(approvals, 1)
        assert.isFalse(yield* fs.exists(project))
        assert.strictEqual(yield* fs.readFileString(actual), "original")
        assert.deepStrictEqual(
          events.map((e) => e.reason),
          ["policy-file", "policy-file", "policy-file"],
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    30_000,
  )

  for (const mode of ["strict", "audit", "off"] as const) {
    it.live(
      "reserves both origins before approval and dispatch in " + mode,
      () =>
        Effect.gen(function* () {
          const { fs, directory, project, user, events, local } = yield* fixture
          let reviews = 0
          const approve = () =>
            Effect.sync(() => {
              reviews++
              return true
            })
          yield* fs.symlink(project, join(directory, "alias"))
          yield* fs.symlink(dirname(user), join(directory, "cfg"))
          yield* fs.link(user, join(directory, "hardlink"))
          yield* fs.makeDirectory(join(directory, "nested"))
          yield* fs.writeFileString(join(directory, "plain"), "old\n")
          yield* Effect.gen(function* () {
            const executor = yield* AgentExecutor.AgentExecutor
            for (const call of [
              {
                tool: "writeFile",
                params: {
                  path: "nested/../.clanka/policy.sc",
                  content: "private",
                },
              },
              { tool: "writeFile", params: { path: user, content: "private" } },
              {
                tool: "writeFile",
                params: { path: "alias", content: new Uint8Array([1]) },
              },
              {
                tool: "writeFile",
                params: { path: "cfg/policy.sc", content: "private" },
              },
              {
                tool: "writeFile",
                params: { path: "hardlink", content: "private" },
              },
              { tool: "renameFile", params: { from: "plain", to: project } },
              {
                tool: "renameFile",
                params: { from: dirname(user), to: "moved" },
              },
              { tool: "removeFile", params: "alias" },
              {
                tool: "applyPatch",
                params:
                  "*** Begin Patch\n*** Add File: unrelated\n+first\n*** Add File: cfg/policy.sc\n+private\n*** End Patch",
              },
              {
                tool: "applyPatch",
                params:
                  "*** Begin Patch\n*** Update File: plain\n*** Move to: alias\n@@\n-old\n+private\n*** End Patch",
              },
              {
                tool: "applyPatch",
                params:
                  "--- a/.clanka/policy.sc\n+++ /dev/null\n@@ -1 +0,0 @@\n-private",
              },
              {
                tool: "bash",
                params: {
                  command: "printf private > alias",
                  description: "write",
                },
              },
              { tool: "run", params: "printf private > cfg/policy.sc" },
            ] as const) {
              const exit = yield* Effect.exit(executor.executeUnsafe(call))
              assert.isTrue(Exit.isFailure(exit), call.tool)
              if (Exit.isFailure(exit))
                assert.include(
                  Cause.pretty(exit.cause),
                  "blocked by policy",
                  call.tool,
                )
            }
            const { environment } = yield* executor.capabilities
            const script =
              'await changeDirectory("nested"); try { await writeFile({path:"../alias", content:"private"}) } catch(e) { console.log(String(e)) }'
            const result = yield* executor
              .execute({
                script,
                environment,
                onEnvironment: () => Effect.void,
                agentTasks: agentTasksUnavailable,
                onTaskComplete: () => Effect.void,
                onImage: () => Effect.void,
              })
              .pipe(Stream.mkString)
            assert.include(result, "blocked by policy")
            assert.strictEqual(reviews, 0)
            assert.isFalse(yield* fs.exists(join(directory, "unrelated")))
            assert.strictEqual(
              yield* fs.readFileString(join(directory, "plain")),
              "old\n",
            )
            assert.strictEqual(
              yield* fs.readFileString(project),
              defaultSnapshot.source,
            )
            assert.strictEqual(
              yield* fs.readFileString(user),
              defaultSnapshot.source,
            )
            assert.strictEqual(
              events.filter((event) => event.phase === "blocked").length,
              mode === "off" ? 0 : 14,
            )
            assert.notInclude(JSON.stringify(events), "private")
            yield* executor.executeUnsafe({
              tool: "writeFile",
              params: { path: "docs/policy.sc", content: "allowed" },
            })
            assert.strictEqual(
              yield* fs.readFileString(join(directory, "docs", "policy.sc")),
              "allowed",
            )
            assert.strictEqual(reviews, mode === "strict" ? 1 : 0)
          }).pipe(Effect.provide(local({ mode, approve })))
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
      30_000,
    )
  }
})
