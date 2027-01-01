import type * as Compiler from "@stateclause/compiler/browser"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"
import { type CompiledPolicy, machinePolicy, PolicyError } from "./Policy.ts"

/** Matches the compiler’s offline protocol limit, in UTF-16 code units. */
export const maxSourceLength = 131_072

export interface Scenario {
  readonly source: string
  readonly machine?: string
  readonly input?: Schema.JsonObject
  readonly initial?: Schema.JsonObject
  readonly steps: ReadonlyArray<Schema.JsonObject>
  readonly guards?: Schema.JsonObject
  readonly delays?: Schema.JsonObject
  readonly actors?: Schema.JsonObject
  readonly traceRules?: boolean
}

export const Simulation = Schema.Struct({
  ok: Schema.Boolean,
  machineName: Schema.NullOr(Schema.String),
  trace: Schema.Array(
    Schema.Struct({
      state: Schema.Json,
      calls: Schema.Array(Schema.String),
      rules: Schema.optionalKey(
        Schema.Array(
          Schema.Struct({
            ruleset: Schema.String,
            value: Schema.Json,
            undefinedPaths: Schema.optionalKey(Schema.Array(Schema.String)),
          }),
        ),
      ),
    }),
  ),
  diagnostics: Schema.Array(Schema.JsonObject),
  error: Schema.optional(
    Schema.Struct({
      code: Schema.String,
      message: Schema.String,
      step: Schema.optional(Schema.Finite),
    }),
  ),
  divergence: Schema.optional(Schema.JsonObject),
})
export type Simulation = typeof Simulation.Type

const error = (kind: PolicyError["kind"]) => (cause: unknown) =>
  cause instanceof PolicyError
    ? cause
    : new PolicyError({
        kind,
        message: cause instanceof Error ? cause.message : String(cause),
      })

const checkSize = (source: string) => {
  if (source.length > maxSourceLength) {
    throw new PolicyError({
      kind: "invalid",
      message: `StateClause source exceeds ${maxSourceLength} characters`,
    })
  }
}

// The upstream workspace owns the lifetime and lock of temporary documents.
// Do not serialize unrelated sessions or live machine transitions here.
const parse = <A>(
  source: string,
  run: (compiler: typeof Compiler) => Promise<A>,
) =>
  Effect.tryPromise({
    try: async () => {
      checkSize(source)
      return run(await import("@stateclause/compiler/browser"))
    },
    catch: error("invalid"),
  })

const validate = (source: string, target: "document" | "policy" = "document") =>
  parse(source, (compiler) =>
    compiler.validateStatechartSource(
      source,
      target === "policy" ? { contract } : undefined,
    ),
  )

const total = {
  strategy: "first",
  optionalEvent: false,
  hasWildcard: true,
  parameterType: null,
} as const

const contract: Compiler.HostContract = {
  machineName: "ToolPolicy",
  input: {},
  exact: true,
  events: {
    REQUEST: { tool: "string", origin: "string", risk: "string" },
    FAILURE: { consecutive: "number" },
    RESET: {},
  },
  rulesets: {
    route: {
      ...total,
      eventDomain: ["REQUEST"],
      returnType: '"allow" | "approval" | "deny"',
    },
    trip: { ...total, eventDomain: ["FAILURE"], returnType: "boolean" },
  },
}

const compile = (source: string) =>
  parse<CompiledPolicy>(source, async (compiler) => {
    const outline = await compiler.outlineStatechartSource(source, { contract })
    if (!outline.ok) {
      const issue = outline.diagnostics.find((d) => d.severity === "error")
      throw new PolicyError({
        kind: String(issue?.code).startsWith("host-") ? "contract" : "invalid",
        message: issue
          ? `${issue.line}:${issue.column} ${issue.message}`
          : "StateClause validation failed",
      })
    }
    const [machine] = outline.machines
    if (
      outline.machines.length !== 1 ||
      machine?.name !== "ToolPolicy" ||
      !machine?.contracts ||
      outline.services?.length ||
      machine.initial !== "Ready" ||
      machine.contextFields.length ||
      machine.contracts.slots.length ||
      machine.contracts.internalEvents.length ||
      machine.contracts.emitted.length ||
      machine.contracts.output !== null ||
      machine.states.some((state) => state.kind !== "atomic")
    ) {
      throw new PolicyError({
        kind: "contract",
        message:
          "Expected a flat, self-contained ToolPolicy starting in Ready without context, effects or host bindings",
      })
    }

    // This candidate stays private until PolicyStore publishes its complete
    // disk snapshot. A separate mutable live store would introduce a second
    // version authority, independent of the file compare-and-swap.
    const loaded = await compiler.loadLiveMachine(source, {
      contract,
      maxSteps: 1_000,
    })
    if (!loaded.ok)
      throw new PolicyError({
        kind: "contract",
        message: loaded.errors[0]?.message ?? "No executable policy",
      })
    return machinePolicy(loaded.machine, (event) =>
      loaded.rules.evaluateRuleset("route", {
        context: {},
        event: { ...event },
      }),
    )
  })

// The public compiler APIs validate every JSON step, binding and observation
// before executing it. The same validator also supplies indexed diagnostics
// for malformed tool input. Keep that single decoding boundary.
const replay = (check: boolean, scenario: Scenario) =>
  parse(scenario.source, async (compiler) => {
    if (scenario.steps.length > 256) {
      throw new PolicyError({
        kind: "invalid",
        message: "At most 256 simulation steps",
      })
    }
    const { source, ...options } = scenario
    const data: unknown = { ...options, maxSteps: 256 }
    return check
      ? compiler.testStatechartSource(source, data as Compiler.TestOptions)
      : compiler.simulateStatechartSource(
          source,
          data as Compiler.SimulationOptions,
        )
  }).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Simulation)),
    Effect.mapError(error("evaluation")),
  )

export class StateClauseRuntime extends Context.Service<
  StateClauseRuntime,
  {
    readonly validate: typeof validate
    readonly compile: (
      source: string,
    ) => Effect.Effect<CompiledPolicy, PolicyError>
    readonly evaluate: (
      source: string,
      input: Compiler.LiveEvalInput,
      ruleset: string,
    ) => Effect.Effect<Compiler.EvalSourceReport, PolicyError>
    readonly simulate: (
      scenario: Scenario,
    ) => Effect.Effect<Simulation, PolicyError>
    readonly test: (
      scenario: Scenario,
    ) => Effect.Effect<Simulation, PolicyError>
  }
>()("clanka/stateclause/StateClauseRuntime") {
  static readonly layer = Layer.succeed(
    StateClauseRuntime,
    StateClauseRuntime.of({
      validate,
      compile,
      evaluate: (source, input, ruleset) =>
        parse(source, (compiler) =>
          compiler.evalStatechartSource(source, input, {
            ruleset,
            maxSteps: 1_000,
          }),
        ),
      simulate: (scenario) => replay(false, scenario),
      test: (scenario) => replay(true, scenario),
    }),
  )
}
