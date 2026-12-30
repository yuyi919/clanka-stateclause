import * as Tool from "effect/ai/Tool"
import * as Toolkit from "effect/ai/Toolkit"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { PolicyError, PolicyStore } from "./stateclause/Policy.ts"
import {
  maxSourceLength,
  StateClauseRuntime,
} from "./stateclause/StateClauseRuntime.ts"

const Source = Schema.String.check(Schema.isMaxLength(maxSourceLength))
const Validation = Schema.Struct({
  source: Schema.String,
  active: Schema.Boolean,
  version: Schema.String,
  origin: Schema.Literals(["builtin", "project", "user"]),
  revision: Schema.Int,
  ok: Schema.Boolean,
  machineName: Schema.NullOr(Schema.String),
  errorCount: Schema.Int,
  warningCount: Schema.Int,
  diagnostics: Schema.Array(
    Schema.Struct({
      severity: Schema.String,
      message: Schema.String,
      line: Schema.Int,
      column: Schema.Int,
    }),
  ),
})
const replayOptions = {
  source: Schema.optionalKey(Source),
  machine: Schema.optionalKey(Schema.String),
  input: Schema.optionalKey(Schema.JsonObject),
  guards: Schema.optionalKey(Schema.JsonObject),
  delays: Schema.optionalKey(Schema.JsonObject),
  actors: Schema.optionalKey(Schema.JsonObject),
}
const Steps = Schema.Array(Schema.JsonObject).check(Schema.isMaxLength(256))
const Replay = Schema.Struct({
  ok: Schema.Boolean,
  machineName: Schema.NullOr(Schema.String),
  trace: Schema.Array(
    Schema.Struct({ state: Schema.Json, calls: Schema.Array(Schema.String) }),
  ),
  diagnostics: Schema.Array(Schema.JsonObject),
  error: Schema.optional(
    Schema.Struct({
      code: Schema.String,
      message: Schema.String,
      step: Schema.optional(Schema.Int),
    }),
  ),
  divergence: Schema.optional(Schema.JsonObject),
})

/** Provide as Agent's loopTools. All tool calls stay on the host. */
export const PolicyEvolutionTools = Toolkit.make(
  Tool.make("validate_sc", {
    description:
      "Pass {} to read and validate the active .sc and its version. Supply source to validate a draft offline.",
    parameters: Schema.Struct({ source: Schema.optionalKey(Source) }),
    success: Validation,
    failure: PolicyError,
  }),
  Tool.make("simulate_sc", {
    description:
      "Replay up to 256 {event} or {advanceMs} steps offline. Defaults to the active source. No host tools run.",
    parameters: Schema.Struct({ ...replayOptions, steps: Steps }),
    success: Replay,
    failure: PolicyError,
  }),
  Tool.make("test_sc", {
    description:
      "Assert a recorded trace offline. Supply initial {state, calls} and expected {state, calls} per step. Defaults to the active source.",
    parameters: Schema.Struct({
      ...replayOptions,
      initial: Schema.JsonObject,
      steps: Steps,
    }),
    success: Replay,
    failure: PolicyError,
  }),
)

export const layer = () =>
  PolicyEvolutionTools.toLayer(
    Effect.gen(function* () {
      const store = yield* PolicyStore
      const runtime = yield* StateClauseRuntime
      return PolicyEvolutionTools.of({
        validate_sc: Effect.fnUntraced(function* ({ source }) {
          const current = yield* store.current
          const checked = source ?? current.source
          return {
            source: checked,
            active: checked === current.source,
            version: current.version,
            origin: current.origin,
            revision: current.revision,
            ...(yield* runtime.validate(checked)),
          }
        }),
        simulate_sc: Effect.fnUntraced(function* (scenario) {
          return yield* runtime.simulate({
            ...scenario,
            source: scenario.source ?? (yield* store.current).source,
          })
        }),
        test_sc: Effect.fnUntraced(function* (scenario) {
          return yield* runtime.test({
            ...scenario,
            source: scenario.source ?? (yield* store.current).source,
          })
        }),
      })
    }),
  )
