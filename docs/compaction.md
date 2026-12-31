# Background compaction

Clanka starts a summary when the live prompt crosses the configured threshold
and has an older prefix to summarize. The model can keep streaming. At the
next model call or at the end of the run, the Agent applies the summary
only if the original non-system messages still form the same prefix by
identity. It retains the current system instructions and any messages
appended during summarization.

Each history has its own [StateClause machine](../policies/compaction.sc).
An Effect service owns the scoped work. A summary using the current model
ends with its run. A separate `SummarizerModel` can carry work into the
next send on the same history. Overlapping sends share the history and
background result. Each model call owns a separate `CompactionRetry`
machine so a second send cannot reopen the first call's retry budget.
Only the send that owns a run-scoped summary may cancel it. Its progress
events stay on that send's stream.

| Trigger                              | Result                                                                                                                                                          |
| ------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Threshold crossed                    | `Idle` → `Compacting`                                                                                                                                           |
| Successful summary and valid prefix  | `Compacting` → `ReadyToSwap` → `Idle`                                                                                                                           |
| Background failure or idle timeout   | `Cooldown` retries the same input on the 4th, then 8th, then 16th subsequent model call. Delays double up to 2⁵² calls. A changed input can start immediately.  |
| HTTP 413 or another context overflow | Reuse any running summary first. If needed, `Overflow` bypasses cooldown and forces a rewrite. Two idle timeouts exhaust recovery, including one spent waiting. |
| Successful forced rewrite            | `Retrying` permits one model attempt. Another overflow fails the turn.                                                                                          |
| Run cancellation                     | Cancel work that uses the run's model without counting a failure.                                                                                               |

## Try the built SDK offline

From this checkout, build the package and run the example with Node 26.
The model below holds a summary open until the first model call returns
HTTP 413. It uses the public SDK, a local executor stub and no credentials or
network service.

```sh
pnpm install --frozen-lockfile
pnpm build
```

Save the following as `demo.mjs` in the checkout root and run `node demo.mjs`.
A successful run prints `summarize -> 413 -> retry recovered`. The assertions
check that the retry saw the summary and only one progress pair was emitted.

```js
import assert from "node:assert/strict"
import { Agent, AgentExecutor, Compaction } from "clanka"
import { Deferred, Effect, Layer, Option, Stream } from "effect"
import * as AiError from "effect/ai/AiError"
import * as LanguageModel from "effect/ai/LanguageModel"
import * as Model from "effect/ai/Model"

const executor = AgentExecutor.AgentExecutor.of({
  capabilities: Effect.succeed(
    new AgentExecutor.Capabilities({
      toolsDts: "",
      tools: [],
      skills: [],
      instructions: Option.none(),
      environment: new AgentExecutor.ExecutionEnvironment({
        cwd: process.cwd(),
        baseline: [],
        seen: [],
      }),
    }),
  ),
  execute: () => Stream.empty,
  executeUnsafe: () => Effect.die("No commands expected"),
})
const text = (delta) =>
  Stream.fromIterable([
    { type: "text-start", id: "1" },
    { type: "text-delta", id: "1", delta },
    { type: "text-end", id: "1" },
  ])
const tooLarge = AiError.make({
  module: "demo",
  method: "streamText",
  reason: new AiError.InvalidRequestError({
    http: {
      response: { status: 413, headers: {} },
    },
  }),
})

await Effect.runPromise(
  Effect.scoped(
    Effect.gen(function* () {
      const unblock = yield* Deferred.make()
      const calls = []
      const progress = []
      const model = yield* LanguageModel.make({
        generateText: () => Effect.die("Streaming only"),
        streamText: ({ tools, prompt }) => {
          if (tools.length === 0) {
            calls.push("summarize")
            return Stream.fromEffect(Deferred.await(unblock)).pipe(
              Stream.flatMap(() => text("Previous work")),
            )
          }
          if (!prompt.content.some(Compaction.isSummaryMessage)) {
            calls.push("413")
            return Stream.fromEffect(Deferred.succeed(unblock, undefined)).pipe(
              Stream.flatMap(() => Stream.fail(tooLarge)),
            )
          }
          calls.push("retry")
          return text("recovered")
        },
      })
      const agent = yield* Agent.make.pipe(
        Effect.provideService(AgentExecutor.AgentExecutor, executor),
      )
      const answer = yield* agent
        .send({
          prompt: [
            { role: "user", content: "past ".repeat(1000) },
            { role: "user", content: "continue" },
          ],
        })
        .pipe(
          Effect.flatMap(
            Stream.runForEach((part) =>
              Effect.sync(() => {
                if (
                  part._tag === "CompactionStarted" ||
                  part._tag === "CompactionEnded"
                ) {
                  progress.push([part._tag, part.reason])
                }
              }),
            ),
          ),
          Effect.catchTag("AgentFinished", (done) =>
            Effect.succeed(done.summary),
          ),
          Effect.provide(
            Layer.mergeAll(
              Layer.succeed(LanguageModel.LanguageModel, model),
              Layer.succeed(Model.ProviderName, "demo"),
              Layer.succeed(Model.ModelName, "demo"),
              Agent.ConversationMode.layer(true),
              Compaction.CompactionConfig.layer({
                thresholdTokens: 64,
                keepRecentTokens: 8,
              }),
            ),
          ),
        )
      assert.equal(answer, "recovered")
      assert.deepEqual(calls, ["summarize", "413", "retry"])
      assert.deepEqual(progress, [
        ["CompactionStarted", "threshold"],
        ["CompactionEnded", "threshold"],
      ])
      console.log(calls.join(" -> "), answer)
    }),
  ),
)
```

## Verify changes to the model

Run `pnpm gen:policies` after editing the model. Then run
`pnpm check:policies` and `pnpm exec vitest run src/Compaction*.test.ts src/Agent.test.ts`.
The policy tests use pure XState transitions. Agent tests use a scripted
model, deferred signals and a virtual clock to exercise timeout boundaries.
The compiler flags context and guarded transitions as unsupported in its
data-only structure view. Use the generated machine for full lifecycle traces.
