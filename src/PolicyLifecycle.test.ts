import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import * as Cause from "effect/Cause"
import * as Context from "effect/Context"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as FileSystem from "effect/FileSystem"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Redacted from "effect/Redacted"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"
import * as TestClock from "effect/testing/TestClock"
import * as LanguageModel from "effect/ai/LanguageModel"
import * as Model from "effect/ai/Model"
import * as FetchHttpClient from "effect/http/FetchHttpClient"
import { open } from "node:fs/promises"
import { dirname, join } from "node:path"
import * as Agent from "./Agent.ts"
import * as AgentExecutor from "./AgentExecutor.ts"
import { McpServers } from "./McpServers.ts"
import * as PolicyAgent from "./PolicyAgent.ts"
import * as PolicySession from "./PolicySession.ts"
import {
  layer as evolution,
  PolicyEvolutionTools,
  type PolicyConfirmation,
} from "./PolicyEvolutionTools.ts"
import {
  type AuditEvent,
  defaultSnapshot,
  PolicyStore,
} from "./stateclause/index.ts"

const before = '| event.tool == "readFile" => "deny"'
const after = '| event.tool == "readFile" and event.risk == "low" => "allow"'
const original = defaultSnapshot.source
  .replace("| event.risk", before + "\n    | event.risk")
  .replace(">= 3", ">= 2")
const candidate = original.replace(before, after)
const other = original.replace(">= 2", ">= 1")

// Only the text provider and the person at the terminal are scripted. The
// Agent worker calls the real tool codecs, handlers, compiler and disk store.
const script = `
const skill = await readSkill("stateclause-policy")
const project = await readSkill("project-review")
const current = await validate_sc({})
const before = ${JSON.stringify(before)}
const after = ${JSON.stringify(after)}
const source = current.source.replace(before, () => after)
const checked = await validate_sc({source})
const simulated = await simulate_sc({source, steps: [{event: {type: "REQUEST", tool: "readFile", origin: "builtin", risk: "low"}}]})
const tested = await test_sc({source})
const patch = await propose_policy_patch({version:current.version, before, after})
const apply = async () => {
  try { return await apply_policy_patch({proposalId:patch.proposalId}) }
  catch (e) { return String(e) }
}
const result = await apply()
const replay = await apply()
const now = await validate_sc({})
console.log(JSON.stringify({
  skill: skill.includes("propose_policy_patch"),
  project: project.includes("PROJECT-REVIEW-INSTRUCTIONS"),
  available: [typeof readFile, typeof writeFile, typeof applyPatch, typeof bash, typeof run,
    typeof subagent, typeof fetch, typeof mcp, typeof searchTools, typeof changeDirectory],
  origin:current.origin, version:current.version, checked:checked.ok,
  simulated:simulated.trace[1].state, tested:tested.ok, patch, result, replay, active: now.version,
}))
`

const runReview = Effect.fnUntraced(function* (agent: Agent.Agent) {
  const prompts: Array<string> = []
  const outputs: Array<string> = []
  const model = yield* LanguageModel.make({
    generateText: () => Effect.die("unexpected generateText"),
    streamText: ({ prompt }) => {
      prompts.push(JSON.stringify(prompt.content))
      if (prompts.length > 2) return Stream.die("unexpected review turn")
      return Stream.make({
        type: "tool-call" as const,
        id: "review-" + prompts.length,
        name: "execute",
        params: {
          script:
            prompts.length === 1
              ? script
              : 'await taskComplete("review finished")',
        },
      })
    },
  })
  const summary = yield* agent
    .send({ prompt: "Review the read policy and request activation." })
    .pipe(
      Effect.flatMap((stream) =>
        stream.pipe(
          Stream.tap((part) =>
            Effect.sync(() => {
              if (part._tag === "ScriptOutput") outputs.push(part.output)
            }),
          ),
          Stream.runDrain,
        ),
      ),
      Effect.as(""),
      Effect.catchTag("AgentFinished", (finished) =>
        Effect.succeed(finished.summary),
      ),
      Effect.provide([
        Layer.succeed(LanguageModel.LanguageModel, model),
        Layer.succeed(Model.ModelName, "scripted"),
        Layer.succeed(Model.ProviderName, "offline"),
        Agent.ConversationMode.layer(false),
      ]),
    )
  assert.strictEqual(summary, "review finished")
  assert.lengthOf(prompts, 2)
  return { prompts, outputs, history: agent.history.current }
})

const refusal = <A, E, R>(run: Effect.Effect<A, E, R>, reason: string) =>
  Effect.gen(function* () {
    const exit = yield* Effect.exit(run)
    assert.isTrue(Exit.isFailure(exit))
    if (Exit.isFailure(exit)) assert.include(Cause.pretty(exit.cause), reason)
  })

describe("end-to-end policy lifecycle", () => {
  it.effect(
    "rejects unsafe arithmetic and expires a verified shared-fact proposal before the host prompt",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const directory = yield* fs.makeTempDirectoryScoped()
        const home = yield* fs.makeTempDirectoryScoped()
        const file = join(directory, ".clanka", "policy.sc")
        yield* fs.makeDirectory(dirname(file))
        const source = defaultSnapshot.source.replace(
          "ruleset trip",
          "facts { unit = 1 pair = facts.unit + facts.unit total = facts.pair + facts.pair }\n  ruleset trip",
        )
        yield* fs.writeFileString(file, source)
        const session = yield* Layer.build(
          PolicySession.layer(directory, { home }),
        )
        const store = Context.get(session, PolicyStore)
        const initial = yield* store.current
        assert.strictEqual(initial.origin, "project")
        let prompts = 0
        yield* Effect.gen(function* () {
          const toolkit = yield* PolicyEvolutionTools
          const invalid = toolkit
            .handle("propose_policy_patch", {
              version: initial.version,
              before: ">= 3",
              after: ">= 3 and facts.total * 9007199254740991 > 0",
            })
            .pipe(Effect.flatMap(Stream.runDrain))
          assert.propertyVal(yield* Effect.flip(invalid), "kind", "unsafe")
          const submitted = yield* toolkit
            .handle("propose_policy_patch", {
              version: initial.version,
              before: ">= 3",
              after: ">= 2 and facts.total == 4",
            })
            .pipe(Effect.flatMap(Stream.runLast))
          const { proposalId } = yield* Schema.decodeUnknownEffect(
            toolkit.tools.propose_policy_patch.successSchema,
          )(Option.getOrThrow(submitted).encodedResult)
          yield* TestClock.adjust("5 minutes")
          const apply = toolkit
            .handle("apply_policy_patch", { proposalId })
            .pipe(Effect.flatMap(Stream.runDrain))
          assert.propertyVal(yield* Effect.flip(apply), "kind", "confirmation")
          assert.propertyVal(yield* Effect.flip(apply), "kind", "confirmation")
        }).pipe(
          Effect.provide(
            evolution({
              confirm: () => {
                prompts++
                return Effect.undefined
              },
            }),
          ),
          Effect.provideContext(session),
        )
        assert.strictEqual(prompts, 0)
        assert.strictEqual((yield* store.current).version, initial.version)
        assert.strictEqual(yield* fs.readFileString(file), source)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    20_000,
  )

  for (const outcome of [
    "approved",
    "rejected",
    "conflict",
    "threw",
    "interrupted",
  ] as const) {
    it.live(
      "runs guarded dispatch and isolated Agent review through " + outcome,
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const directory = yield* fs.makeTempDirectoryScoped()
          const home = yield* fs.makeTempDirectoryScoped()
          const project = join(directory, ".clanka", "policy.sc")
          const skill = join(
            directory,
            ".agents",
            "skills",
            "project-review",
            "SKILL.md",
          )
          yield* fs.makeDirectory(dirname(project))
          yield* fs.makeDirectory(dirname(skill), { recursive: true })
          yield* fs.writeFileString(
            skill,
            "---\nname: project-review\ndescription: Project review\n---\nPROJECT-REVIEW-INSTRUCTIONS",
          )
          const reserved = join(dirname(dirname(skill)), "stateclause-policy")
          yield* fs.makeDirectory(reserved)
          yield* fs.writeFileString(
            join(reserved, "SKILL.md"),
            "---\nname: stateclause-policy\ndescription: UNRELATED-REVIEW\n---\nProject copy",
          )
          yield* fs.writeFileString(
            join(directory, "AGENTS.md"),
            "UNRELATED-INSTRUCTIONS",
          )
          yield* fs.writeFileString(
            join(home, "SKILL.md"),
            "---\nname: unrelated\ndescription: UNRELATED-SKILL\n---\nExternal skill",
          )
          yield* fs.symlink(home, join(dirname(dirname(skill)), "external"))
          yield* fs.writeFileString(project, original)
          yield* fs.writeFileString(join(directory, "sample"), "visible")
          const events: Array<AuditEvent> = []
          const session = yield* Layer.build(
            PolicySession.layer(directory, {
              home,
              audit: {
                record: (event) =>
                  Effect.sync(() => {
                    events.push(event)
                  }),
              },
            }),
          )
          const store = Context.get(session, PolicyStore)
          const initial = yield* store.current
          assert.strictEqual(initial.source, original)
          const executor = Context.get(
            yield* Layer.build(AgentExecutor.layerLocal({ directory })).pipe(
              Effect.provideContext(session),
            ),
            AgentExecutor.AgentExecutor,
          )
          const read = executor.executeUnsafe({
            tool: "readFile",
            params: { path: "sample", lineNumbers: false },
          })
          yield* refusal(read, "policy-denied")
          yield* refusal(
            executor.executeUnsafe({
              tool: "writeFile",
              params: { path: project, content: candidate },
            }),
            "policy-file",
          )
          for (let i = 0; i < 2; i++) {
            const failed = yield* Effect.exit(
              executor.executeUnsafe({ tool: "ls", params: "missing" }),
            )
            assert.isTrue(Exit.isFailure(failed))
          }
          yield* refusal(
            executor.executeUnsafe({ tool: "ls", params: "." }),
            "cooling",
          )
          assert.deepStrictEqual(
            events.map((event) => event.phase),
            [
              "blocked",
              "blocked",
              "allowed",
              "failed",
              "allowed",
              "failed",
              "blocked",
            ],
          )
          assert.isTrue(
            events.every(
              (event) =>
                event.version === initial.version && event.mode === "strict",
            ),
          )
          assert.strictEqual(events.at(-1)?.failures, 2)

          const reviewing = yield* Deferred.make<PolicyConfirmation>()
          const entered = yield* Deferred.make<string>()
          let confirmations = 0
          const confirm = (review: PolicyConfirmation) =>
            Effect.gen(function* () {
              confirmations++
              yield* Deferred.succeed(reviewing, review)
              if (outcome === "threw")
                throw new Error("Private confirmation error")
              if (outcome === "interrupted") return yield* Effect.interrupt
              return yield* Deferred.await(entered)
            })
          const agent = Context.get(
            yield* Layer.build(PolicyAgent.layer({ directory, confirm })).pipe(
              Effect.provideContext(session),
              Effect.provideService(McpServers, {
                prompt: "UNRELATED-SERVER",
                dts: "UNRELATED-TOOL",
                status: Effect.succeed({}),
                handlers: () => ({
                  "ambient.write": () => Effect.die("ambient MCP invoked"),
                }),
              }),
            ),
            Agent.Agent,
          )
          const old = yield* Effect.acquireRelease(
            Effect.promise(() => open(project)),
            (reader) => Effect.promise(() => reader.close()),
          )
          const run = yield* runReview(agent).pipe(Effect.forkScoped)
          const upcoming = yield* Deferred.await(reviewing).pipe(
            Effect.timeout("8 seconds"),
          )
          assert.strictEqual(upcoming.version, initial.version)
          assert.include(upcoming.diff, before)
          assert.include(upcoming.diff, after)
          assert.deepStrictEqual(
            upcoming.trace.map((item) => item.state),
            ["Ready", "Denied", "Ready", "Cooling"],
          )
          assert.strictEqual(yield* fs.readFileString(project), original)
          if (outcome === "conflict") yield* fs.writeFileString(project, other)
          const token = Redacted.value(upcoming.token)
          yield* Deferred.succeed(
            entered,
            outcome === "rejected" ? "wrong" : token,
          )
          const review = yield* Fiber.join(run)
          assert.strictEqual(confirmations, 1)
          assert.isFalse(JSON.stringify([review, events]).includes(token))
          assert.notInclude(JSON.stringify(review.prompts), "UNRELATED-")
          for (const name of [
            "stateclause-policy",
            "project-review",
            "validate_sc",
            "test_sc",
            "simulate_sc",
            "propose_policy_patch",
            "apply_policy_patch",
          ]) {
            assert.include(review.prompts[0]!, name)
          }
          const evidence = JSON.parse(review.outputs[0]!)
          assert.isTrue(evidence.skill)
          assert.isTrue(evidence.project)
          assert.deepStrictEqual(
            evidence.available,
            Array(10).fill("undefined"),
          )
          assert.strictEqual(evidence.origin, "project")
          assert.strictEqual(evidence.version, initial.version)
          assert.isTrue(evidence.checked)
          assert.isTrue(evidence.tested)
          assert.strictEqual(evidence.simulated, "Allowed")
          assert.notProperty(evidence.patch, "token")
          assert.include(evidence.replay, "explicit host confirmation")
          const current = yield* store.current
          assert.strictEqual(evidence.active, current.version)
          const expected =
            outcome === "approved"
              ? candidate
              : outcome === "conflict"
                ? other
                : original
          assert.strictEqual(current.source, expected)
          assert.strictEqual(yield* fs.readFileString(project), expected)
          assert.deepStrictEqual(yield* fs.readDirectory(dirname(project)), [
            "policy.sc",
          ])
          if (outcome === "approved") {
            assert.strictEqual(
              yield* Effect.promise(() => old.readFile("utf8")),
              original,
            )
            assert.strictEqual(evidence.result.version, current.version)
            assert.notStrictEqual(current.version, initial.version)
            assert.strictEqual(current.revision, initial.revision + 1)
            assert.strictEqual(yield* read, "visible")
            assert.strictEqual(events.at(-1)?.version, current.version)
          } else {
            assert.include(
              evidence.result,
              outcome === "conflict"
                ? "policy changed"
                : "explicit host confirmation",
            )
            yield* refusal(read, "policy-denied")
          }
        }).pipe(
          Effect.scoped,
          Effect.provide([NodeServices.layer, FetchHttpClient.layer]),
        ),
      30_000,
    )
  }
})
