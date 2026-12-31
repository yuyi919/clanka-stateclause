import { assert, describe, it } from "@effect/vitest"
import * as Deferred from "effect/Deferred"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Layer from "effect/Layer"
import * as MutableRef from "effect/MutableRef"
import * as Option from "effect/Option"
import * as Scope from "effect/Scope"
import * as Stream from "effect/Stream"
import * as LanguageModel from "effect/ai/LanguageModel"
import * as Prompt from "effect/ai/Prompt"
import type * as Response from "effect/ai/Response"
import * as AgentExecutor from "./AgentExecutor.ts"
import * as Compaction from "./Compaction.ts"
import { CompactionLifecycle } from "./CompactionLifecycle.ts"

const makePrompt = () =>
  Prompt.make([
    Prompt.makeMessage("system", { content: "System prompt." }),
    Prompt.makeMessage("user", {
      content: [Prompt.makePart("text", { text: "alpha ".repeat(400) })],
    }),
    Prompt.makeMessage("assistant", {
      content: [Prompt.makePart("text", { text: "beta ".repeat(400) })],
    }),
    Prompt.makeMessage("user", {
      content: [Prompt.makePart("text", { text: "gamma ".repeat(100) })],
    }),
    Prompt.makeMessage("assistant", {
      content: [Prompt.makePart("text", { text: "delta ".repeat(100) })],
    }),
  ])

const summaryStream = (
  text: string,
): Stream.Stream<Response.StreamPartEncoded> =>
  Stream.make(
    { type: "text-delta", id: "1", delta: text },
    {
      type: "finish",
      reason: "stop",
      usage: {
        inputTokens: {
          uncached: 10,
          total: 10,
          cacheRead: undefined,
          cacheWrite: undefined,
        },
        outputTokens: { total: 5, text: 5, reasoning: undefined },
      },
      response: undefined,
    },
  )

const emptyRefresh = new AgentExecutor.EnvironmentUpdate({
  environment: new AgentExecutor.ExecutionEnvironment({
    cwd: "/",
    baseline: [],
    seen: [],
  }),
  update: Option.none(),
})

const fakeModelLayer = (
  onCall: (callIndex: number) => Stream.Stream<Response.StreamPartEncoded>,
) => {
  let calls = 0
  return Layer.effect(
    LanguageModel.LanguageModel,
    LanguageModel.make({
      generateText: () => Effect.die("unexpected generateText"),
      streamText: () => onCall(++calls),
    }),
  )
}

const configLayer = Layer.succeed(Compaction.CompactionConfig, {
  enabled: true,
  contextWindow: 1000,
  reserveTokens: 200,
  thresholdTokens: 500,
  keepRecentTokens: 100,
})

describe("CompactionLifecycle concurrency", () => {
  it.effect(
    "does not deadlock when the pending summary owner cancels while another run recovers",
    () =>
      Effect.gen(function* () {
        const firstStarted = yield* Deferred.make<void>()
        const firstInterrupted = yield* Deferred.make<void>()
        const neverResolve = yield* Deferred.make<void>()

        yield* Effect.gen(function* () {
          const lifecycle = yield* CompactionLifecycle
          const history = MutableRef.make(makePrompt())
          const agentScope = yield* Scope.make()
          const runAScope = yield* Scope.make()
          const runBScope = yield* Scope.make()
          const events: Array<string> = []

          const makeRun = (name: string, runScope: Scope.Scope) =>
            lifecycle.forRun({
              history,
              agentScope,
              runScope,
              turnTimeout: Duration.minutes(5),
              contextTokens: () => 900,
              start: (reason) => {
                events.push(`${name}:start:${reason}`)
              },
              refresh: () => Effect.succeed(emptyRefresh),
              end: (reason, rewrite) => {
                if (Option.isSome(rewrite)) {
                  MutableRef.set(history, rewrite.value.prompt)
                }
                events.push(
                  `${name}:end:${reason}:${Option.isSome(rewrite) ? "rewritten" : "none"}`,
                )
              },
            })

          const runA = yield* makeRun("A", runAScope)
          const runB = yield* makeRun("B", runBScope)

          // Run A starts a threshold background summary owned by Run A.
          yield* runA.beforeCall
          yield* Deferred.await(firstStarted)

          // Run B hits overflow and waits on Run A's in-flight summary.
          const recoverFiber = yield* Effect.forkChild(runB.recover)
          for (let i = 0; i < 10; i++) {
            yield* Effect.yieldNow
          }

          // Run A cancels while Run B is awaiting Run A's summary.
          // Without releasing lifecycle.lock across Fiber.await, cancel() stalls
          // forever waiting for lifecycle.lock while recover() waits on Run A's fiber.
          const cancelFiber = yield* Effect.forkChild(runA.cancel)
          for (let i = 0; i < 20; i++) {
            yield* Effect.yieldNow
          }
          const cancelExit = cancelFiber.pollUnsafe()
          assert.isDefined(
            cancelExit,
            "owner cancel() must not block on recovering run holding lifecycle.lock",
          )
          assert.isTrue(Exit.isSuccess(cancelExit!))
          yield* Deferred.await(firstInterrupted)

          // Run B should immediately proceed to foreground overflow compaction.
          const recovered = yield* Fiber.join(recoverFiber)
          assert.isTrue(recovered)
          assert.include(events, "A:end:threshold:none")
          assert.include(events, "B:start:overflow")
          assert.include(events, "B:end:overflow:rewritten")

          yield* Scope.close(runBScope, Exit.void)
          yield* Scope.close(runAScope, Exit.void)
          yield* Scope.close(agentScope, Exit.void)
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              CompactionLifecycle.layer,
              configLayer,
              fakeModelLayer((callIndex) =>
                callIndex === 1
                  ? Stream.unwrap(
                      Effect.gen(function* () {
                        yield* Deferred.succeed(firstStarted, undefined)
                        yield* Deferred.await(neverResolve).pipe(
                          Effect.onInterrupt(() =>
                            Deferred.succeed(firstInterrupted, undefined),
                          ),
                        )
                        return summaryStream("background summary")
                      }),
                    )
                  : summaryStream("overflow summary"),
              ),
            ),
          ),
        )
      }),
  )

  it.effect(
    "reuses a concurrent swap without running a redundant overflow compaction",
    () =>
      Effect.gen(function* () {
        const firstStarted = yield* Deferred.make<void>()
        const releaseSummary = yield* Deferred.make<void>()
        let modelCalls = 0

        yield* Effect.gen(function* () {
          const lifecycle = yield* CompactionLifecycle
          const history = MutableRef.make(makePrompt())
          const agentScope = yield* Scope.make()
          const runAScope = yield* Scope.make()
          const runBScope = yield* Scope.make()
          const events: Array<string> = []

          const makeRun = (name: string, runScope: Scope.Scope) =>
            lifecycle.forRun({
              history,
              agentScope,
              runScope,
              turnTimeout: Duration.minutes(5),
              contextTokens: () => 900,
              start: (reason) => {
                events.push(`${name}:start:${reason}`)
              },
              refresh: () => Effect.succeed(emptyRefresh),
              end: (reason, rewrite) => {
                if (Option.isSome(rewrite)) {
                  MutableRef.set(history, rewrite.value.prompt)
                }
                events.push(
                  `${name}:end:${reason}:${Option.isSome(rewrite) ? "rewritten" : "none"}`,
                )
              },
            })

          const runA = yield* makeRun("A", runAScope)
          const runB = yield* makeRun("B", runBScope)

          yield* runA.beforeCall
          yield* Deferred.await(firstStarted)

          const recoverFiber = yield* Effect.forkChild(runB.recover)
          for (let i = 0; i < 10; i++) {
            yield* Effect.yieldNow
          }

          // Let the background summary finish and settle via Run A's finish()
          // concurrently with Run B waking up from Fiber.await.
          yield* Deferred.succeed(releaseSummary, undefined)
          yield* runA.finish
          const recovered = yield* Fiber.join(recoverFiber)
          assert.isTrue(recovered)
          assert.strictEqual(modelCalls, 1)
          assert.notInclude(events, "B:start:overflow")

          yield* Scope.close(runBScope, Exit.void)
          yield* Scope.close(runAScope, Exit.void)
          yield* Scope.close(agentScope, Exit.void)
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              CompactionLifecycle.layer,
              configLayer,
              fakeModelLayer(() => {
                modelCalls++
                return Stream.unwrap(
                  Effect.gen(function* () {
                    yield* Deferred.succeed(firstStarted, undefined)
                    yield* Deferred.await(releaseSummary)
                    return summaryStream("background summary")
                  }),
                )
              }),
            ),
          ),
        )
      }),
  )
})
