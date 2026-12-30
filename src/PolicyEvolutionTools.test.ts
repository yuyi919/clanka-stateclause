import { assert, describe, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"
import { layer, PolicyEvolutionTools } from "./PolicyEvolutionTools.ts"
import { defaultSnapshot, PolicyStore } from "./stateclause/Policy.ts"
import { StateClauseRuntime } from "./stateclause/StateClauseRuntime.ts"

const readOnly = layer().pipe(
  Layer.provide([PolicyStore.defaults, StateClauseRuntime.layer]),
)

const tools = Effect.gen(function* () {
  const toolkit = yield* PolicyEvolutionTools
  return <Name extends keyof typeof toolkit.tools>(
    name: Name,
    input: Schema.JsonObject,
  ) =>
    toolkit.handle(name, input).pipe(
      Effect.flatMap(Stream.runLast),
      Effect.flatMap((last) =>
        Schema.decodeUnknownEffect<
          (typeof toolkit.tools)[Name]["successSchema"]
        >(toolkit.tools[name].successSchema)(
          Option.getOrThrow(last).encodedResult,
        ),
      ),
    )
})

describe("policy evolution tools", () => {
  it.live(
    "reads the current source, validates drafts and replays a failed assertion using the offline MCP",
    () =>
      Effect.gen(function* () {
        const call = yield* tools
        const current = yield* call("validate_sc", {})
        assert.isTrue(current.ok)
        assert.isTrue(current.active)
        assert.strictEqual(current.source, defaultSnapshot.source)
        assert.strictEqual(current.version, defaultSnapshot.version)

        const draft = yield* call("validate_sc", { source: "machine {" })
        assert.isFalse(draft.active)
        assert.isFalse(draft.ok)
        assert.isNotEmpty(draft.diagnostics)
        assert.strictEqual(
          (yield* call("validate_sc", {})).source,
          current.source,
        )

        const event = { type: "FAILURE", consecutive: 3 }
        const initial = { state: "Ready", calls: [] }
        const replay = yield* call("simulate_sc", { steps: [{ event }] })
        assert.deepStrictEqual(replay.trace, [
          initial,
          { state: "Cooling", calls: [] },
        ])
        const failed = yield* call("test_sc", {
          source: current.source,
          initial,
          steps: [{ event, expected: initial }],
        })
        assert.isFalse(failed.ok)
        assert.strictEqual(failed.error?.code, "assertion-failed")
        assert.strictEqual(failed.error?.step, 1)
      }).pipe(Effect.provide(readOnly)),
    90_000,
  )
})
