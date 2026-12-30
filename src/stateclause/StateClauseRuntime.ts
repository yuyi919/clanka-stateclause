import type * as Compiler from "@stateclause/compiler/browser"
import { Client } from "@modelcontextprotocol/sdk/client"
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"
import * as Semaphore from "effect/Semaphore"
import { fileURLToPath } from "node:url"
import { type CompiledPolicy, PolicyError, Verdict } from "./Policy.ts"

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
}

const Simulation = Schema.Struct({
  ok: Schema.Boolean,
  machineName: Schema.NullOr(Schema.String),
  trace: Schema.Array(
    Schema.Struct({
      state: Schema.Json,
      calls: Schema.Array(Schema.String),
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

// StateClause caches Langium services. Serialize access to document building
// and deletion, while already validated immutable bundles can run concurrently.
const documents = Semaphore.makeUnsafe(1)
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
  }).pipe(documents.withPermits(1))

const validate = (source: string) =>
  parse(source, (compiler) => compiler.validateStatechartSource(source))

const contractError = (message: string) =>
  new PolicyError({ kind: "contract", message })

function checkContract(machine: Compiler.MachineOutline) {
  const contracts = machine.contracts
  if (
    machine.name !== "ToolPolicy" ||
    !contracts ||
    contracts.input.length ||
    contracts.slots.length ||
    machine.contextFields.length
  ) {
    throw contractError(
      "Expected a self-contained ToolPolicy without host bindings, input or context",
    )
  }
  for (const [name, fields] of Object.entries({
    REQUEST: ["origin:string", "risk:string", "tool:string"],
    FAILURE: ["consecutive:number"],
    RESET: [],
  })) {
    const event = contracts.events.find((e) => e.name === name)
    const actual = event?.input.map((p) => `${p.name}:${p.type}`).toSorted()
    if (
      !actual ||
      actual.length !== fields.length ||
      actual.some((v, i) => v !== fields[i])
    ) {
      throw contractError(`Expected event ${name}(${fields.join(", ")})`)
    }
  }
  for (const [name, domain, returns] of [
    ["route", "REQUEST", '"allow" | "approval" | "deny"'],
    ["trip", "FAILURE", "boolean"],
  ] as const) {
    const rule = machine.rulesets.find((r) => r.name === name)
    if (
      !rule ||
      rule.parameter ||
      rule.optionalEvent ||
      !rule.hasWildcard ||
      rule.strategy !== "first" ||
      rule.eventDomain?.length !== 1 ||
      rule.eventDomain[0] !== domain ||
      rule.returnType !== returns
    ) {
      throw contractError(
        `Expected total ruleset ${name}(event: ${domain}) -> ${returns}`,
      )
    }
  }
}

const compile = (source: string) =>
  parse<CompiledPolicy>(source, async (compiler) => {
    const report = await compiler.validateStatechartSource(source)
    if (!report.ok) {
      const issue = report.diagnostics.find((d) => d.severity === "error")
      throw new PolicyError({
        kind: "invalid",
        message: issue
          ? `${issue.line}:${issue.column} ${issue.message}`
          : "StateClause validation failed",
      })
    }
    const outline = await compiler.outlineStatechartSource(source)
    const [machine] = outline.machines
    if (
      !outline.ok ||
      outline.machines.length !== 1 ||
      !machine ||
      outline.services?.length
    ) {
      throw contractError("Expected exactly one ToolPolicy machine")
    }
    checkContract(machine)
    const loaded = await compiler.loadLiveRules(source, { maxSteps: 1_000 })
    if (!loaded.ok)
      throw contractError(loaded.errors[0]?.message ?? "No executable policy")
    const { bundle } = loaded
    return {
      route: (request) =>
        Effect.try({
          try: () =>
            bundle.evaluateRuleset("route", {
              context: {},
              event: { ...request },
            }),
          catch: error("evaluation"),
        }).pipe(
          Effect.flatMap((result) =>
            Schema.decodeUnknownEffect(Verdict)(result.value).pipe(
              Effect.map((verdict) => ({
                verdict,
                ruleIds: result.matchedArms.map((arm) => arm.ruleId),
              })),
              Effect.mapError(error("evaluation")),
            ),
          ),
        ),
      trip: (consecutive) =>
        Effect.try({
          try: () =>
            bundle.evaluateRuleset("trip", {
              context: {},
              event: { type: "FAILURE", consecutive },
            }).value,
          catch: error("evaluation"),
        }).pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(Schema.Boolean)),
          Effect.mapError(error("evaluation")),
        ),
    }
  })

// The pinned compiler exposes simulation via its public stdio MCP entry.
// No generated source or policy-supplied host code runs in the agent.
const replay = (name: "simulate_sc" | "test_sc", scenario: Scenario) =>
  Effect.tryPromise({
    try: async (signal) => {
      checkSize(scenario.source)
      if (scenario.steps.length > 256) {
        throw new PolicyError({
          kind: "invalid",
          message: "At most 256 simulation steps",
        })
      }
      const client = new Client({ name: "clanka-offline", version: "1" })
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [fileURLToPath(import.meta.resolve("@stateclause/compiler/mcp"))],
      })
      try {
        const options = { signal, timeout: 30_000 }
        await client.connect(transport, options)
        const result = await client.callTool(
          {
            name,
            arguments: { ...scenario, maxSteps: 256 },
          },
          undefined,
          options,
        )
        return result.structuredContent
      } finally {
        await client.close()
      }
    },
    catch: error("transport"),
  }).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Simulation)),
    Effect.mapError(error("transport")),
  )

export class StateClauseRuntime extends Context.Service<
  StateClauseRuntime,
  {
    readonly validate: (
      source: string,
    ) => Effect.Effect<Compiler.ValidateSourceReport, PolicyError>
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
      simulate: (scenario) => replay("simulate_sc", scenario),
      test: (scenario) => replay("test_sc", scenario),
    }),
  )
}
