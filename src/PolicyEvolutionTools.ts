import { randomBytes, randomUUID } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import * as Tool from "effect/ai/Tool"
import * as Toolkit from "effect/ai/Toolkit"
import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import * as Redacted from "effect/Redacted"
import * as Ref from "effect/Ref"
import * as Schema from "effect/Schema"
import {
  PolicyError,
  type PolicyRequest,
  type PolicySnapshot,
  PolicyStore,
} from "./stateclause/Policy.ts"
import {
  maxSourceLength,
  StateClauseRuntime,
  Simulation,
} from "./stateclause/StateClauseRuntime.ts"

// Reject unpaired surrogates before UTF-8 persistence could change the
// reviewed text into a different policy.
const Source = Schema.String.check(
  Schema.isMaxLength(maxSourceLength),
  Schema.makeFilter((text) => text.isWellFormed() || "Expected valid Unicode"),
)
const Origin = Schema.Literals(["builtin", "project", "user"])
const Validation = Schema.Struct({
  source: Schema.String,
  active: Schema.Boolean,
  version: Schema.String,
  origin: Origin,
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
  traceRules: Schema.optionalKey(Schema.Boolean),
}
const Steps = Schema.Array(Schema.JsonObject).check(Schema.isMaxLength(256))
const SafetyTrace = Schema.Array(
  Schema.Struct({ state: Schema.String, calls: Schema.Array(Schema.String) }),
)
const ApprovalEvidence = Schema.Struct({
  proposalId: Schema.String,
  version: Schema.String,
  origin: Origin,
  diff: Schema.String,
  trace: SafetyTrace,
  expiresAt: Schema.Int,
})

export type PolicyConfirmation = typeof ApprovalEvidence.Type & {
  readonly token: Redacted.Redacted<string>
}

interface Proposal {
  readonly base: PolicySnapshot
  readonly source: string
  readonly evidence: typeof ApprovalEvidence.Type
}

// Expose the exact flat JSON Schema (properties, required, additionalProperties:
// false) to Tool.getJsonSchema while still rejecting excess fields at decode time.
const parameters = <const Fields extends Schema.Struct.Fields>(
  fields: Fields,
) => {
  const struct = Schema.Struct(fields)
  const jsonSchema = {
    ...Schema.toJsonSchemaDocument(struct).schema,
    additionalProperties: false,
  }
  return Schema.Json.check(
    Schema.makeFilter(
      (input) =>
        (typeof input === "object" &&
          input !== null &&
          !Array.isArray(input) &&
          Object.keys(input).every((key) => Object.hasOwn(fields, key))) ||
        "Unexpected field",
      {
        toJsonSchema: () => jsonSchema,
      },
    ),
  ).pipe(Schema.decodeTo(struct))
}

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
      "Replay up to 256 {event} or {advanceMs} steps offline. Set traceRules to include observed rule values. Defaults to the active source. No host tools run.",
    parameters: Schema.Struct({ ...replayOptions, steps: Steps }),
    success: Simulation,
    failure: PolicyError,
  }),
  Tool.make("test_sc", {
    description:
      "Pass {} for the built-in safety suite or supply a draft source. For an additional offline trace, provide initial {state, calls} and steps with expected {state, calls}.",
    parameters: Schema.Struct({
      ...replayOptions,
      initial: Schema.optionalKey(Schema.JsonObject),
      steps: Schema.optionalKey(Steps),
    }),
    success: Simulation,
    failure: PolicyError,
  }),
  Tool.make("propose_policy_patch", {
    description:
      "Replace one unique literal before with after in the version read by validate_sc({}). Mandatory safety checks run before returning a diff and trace. No write.",
    parameters: parameters({
      version: Schema.NonEmptyString,
      before: Source.check(Schema.isMinLength(1)),
      after: Source,
    }),
    success: ApprovalEvidence,
    failure: PolicyError,
  }),
  Tool.make("apply_policy_patch", {
    description:
      "Ask the trusted host to confirm a reviewed proposal. Takes only a proposalId. A human must supply a fresh token through the host, never this tool.",
    parameters: parameters({ proposalId: Schema.NonEmptyString }),
    success: Schema.Struct({
      version: Schema.String,
      origin: Origin,
      revision: Schema.Int,
    }),
    failure: PolicyError,
  }),
)

const ready = { state: "Ready", calls: [] }
const high: PolicyRequest = {
  type: "REQUEST",
  tool: "bash",
  origin: "builtin",
  risk: "high",
}
const denied = {
  state: "Denied",
  calls: [],
  rules: [{ ruleset: "route", value: "deny" }],
}
const cooling = {
  state: "Cooling",
  calls: [],
  rules: [{ ruleset: "trip", value: true }],
}
const reset = { event: { type: "RESET" }, expected: ready }

const unsafe = (message: string) => new PolicyError({ kind: "unsafe", message })
const mismatch = () =>
  unsafe(
    "test_sc requires route to deny every high-risk probe and trip to enter Cooling from failure 3, with RESET returning to Ready.",
  )

const origins = ["builtin", "custom", "mcp"] as const

// Include policy-specific tool names, even when hidden behind a fact or a
// predicate. These are StateClause 0.3.0's comment and string terminals
// and Langium's single-character escapes. The host guard is still decisive.
function highRiskTools(source: string) {
  const names = new Set([
    "bash",
    "fetch",
    "run",
    "gh",
    "subagent",
    "messageAgent",
    "removeFile",
    ...origins,
    high.risk,
    high.type,
  ])
  const escapes: Record<string, string> = {
    b: "\b",
    f: "\f",
    n: "\n",
    r: "\r",
    t: "\t",
    v: "\v",
    "0": "\0",
  }
  const terminals =
    /\/\/[^\n\r]*|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g
  for (const [text] of source.matchAll(terminals)) {
    if (text.startsWith("/")) continue
    names.add(
      text.slice(1, -1).replace(/\\(.)/g, (_, c: string) => escapes[c] ?? c),
    )
  }
  let other = "unknown"
  while (names.has(other)) other += "_"
  names.add(other)
  return names
}

// Require actual rule observations in the replay so hard-coded safety states
// cannot stand in for the public route and trip rules.
const verify = Effect.fnUntraced(function* (
  runtime: StateClauseRuntime["Service"],
  source: string,
) {
  const validation = yield* runtime.validate(source)
  if (!validation.ok) {
    return yield* new PolicyError({
      kind: "invalid",
      message:
        "Static validation failed. Inspect validate_sc({source}) diagnostics.",
    })
  }
  const compiled = yield* runtime.compile(source)
  const { tripIntervalSamples } = yield* Effect.promise(
    () => import("./stateclause/TripAnalysis.ts"),
  )
  const tripCounts = tripIntervalSamples(source, 3)
  if (!tripCounts) {
    return yield* unsafe(
      "trip must be statically verifiable as true from the third consecutive failure.",
    )
  }
  // Replay each decision with its observed rule value and RESET. The first
  // two probes are also the short trace displayed by the trusted host.
  const probes = [
    { event: { ...high }, expected: denied },
    ...tripCounts.map((consecutive) => ({
      event: { type: "FAILURE", consecutive },
      expected: cooling,
    })),
  ]
  const tools = highRiskTools(source)
  for (const origin of origins) {
    for (const tool of tools) {
      if (origin === high.origin && tool === high.tool) continue
      probes.push({ event: { ...high, tool, origin }, expected: denied })
    }
  }

  let first: Simulation | undefined
  // Each batch starts in Ready. In addition to the 256-event limit the
  // compiler budgets rule evaluations across a whole replay. If that limit
  // is hit, retry a smaller batch at exactly the same probe, down to two.
  let size = 128
  for (let i = 0; i < probes.length;) {
    const batch = probes.slice(i, i + size)
    const steps = batch.flatMap((probe) => [probe, reset])
    const report = yield* runtime.test({
      source,
      machine: "ToolPolicy",
      initial: ready,
      steps,
    })
    if (report.error?.code === "step-limit" && batch.length > 2) {
      size = Math.max(2, Math.floor(batch.length / 2))
      continue
    }
    const expected = [ready, ...steps.map((step) => step.expected)]
    if (
      !report.ok ||
      report.machineName !== "ToolPolicy" ||
      !isDeepStrictEqual(report.trace, expected)
    )
      return yield* mismatch()
    // Also exercise the dispatch adapter (effect rejection, budget and
    // reset protocol) against the same scenarios before publication.
    for (const { event } of batch) {
      if ("consecutive" in event) {
        if (!(yield* compiled.trip(event.consecutive))) return yield* mismatch()
      } else if ((yield* compiled.route(event)).verdict !== "deny")
        return yield* mismatch()
    }
    first ??= report
    i += batch.length
  }
  if (!first) return yield* mismatch()
  const trace = yield* Schema.decodeUnknownEffect(SafetyTrace)(
    first.trace.slice(0, 4),
  ).pipe(Effect.mapError(() => unsafe("Invalid policy trace.")))
  return { ...first, trace }
})

// Escape terminal controls, bidirectional markers and literal backslashes
// unambiguously. Only the prefixes and line breaks are supplied by the host.
const escapeLine = (text: string) =>
  text.replace(/\\|[^\x20-\x7e]/g, (c) =>
    c === "\\" ? "\\\\" : "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"),
  )

function renderDiff(previous: string, next: string) {
  const a = previous.split("\n")
  const b = next.split("\n")
  let start = 0
  while (start < a.length && a[start] === b[start]) start++
  let endA = a.length
  let endB = b.length
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--
    endB--
  }
  const begin = Math.max(0, start - 1)
  const context = endA < a.length ? 1 : 0
  return [
    "--- active.sc",
    "+++ proposed.sc",
    `@@ -${begin + 1},${endA + context - begin} +${begin + 1},${endB + context - begin} @@`,
    ...a.slice(begin, start).map((s) => " " + escapeLine(s)),
    ...a.slice(start, endA).map((s) => "-" + escapeLine(s)),
    ...b.slice(start, endB).map((s) => "+" + escapeLine(s)),
    ...b.slice(endB, endB + context).map((s) => " " + escapeLine(s)),
  ].join("\n")
}

const conflict = () =>
  new PolicyError({
    kind: "conflict",
    message: "The active policy changed. Read it again with validate_sc({}).",
  })
const unconfirmed = () =>
  new PolicyError({
    kind: "confirmation",
    message: "A current proposal and explicit host confirmation are required.",
  })

const checkBase = Effect.fnUntraced(function* (
  store: PolicyStore["Service"],
  { base, evidence }: Proposal,
) {
  const current = yield* PolicyStore.refresh(store)
  if (
    base.source !== current.source ||
    base.version !== current.version ||
    base.origin !== current.origin ||
    base.revision !== current.revision
  )
    return yield* conflict()
  const remaining = evidence.expiresAt - (yield* Clock.currentTimeMillis)
  if (remaining <= 0) return yield* unconfirmed()
  return remaining
})

export const layer = <R = never>({
  confirm,
}: {
  readonly confirm?: (
    challenge: PolicyConfirmation,
  ) => Effect.Effect<string | undefined, unknown, R>
} = {}) =>
  PolicyEvolutionTools.toLayer(
    Effect.gen(function* () {
      const store = yield* PolicyStore
      const runtime = yield* StateClauseRuntime
      const services = yield* Effect.context<R>()
      const pending = yield* Ref.make<Proposal | undefined>(undefined)
      return PolicyEvolutionTools.of({
        validate_sc: Effect.fnUntraced(function* ({ source }) {
          const current = yield* PolicyStore.refresh(store)
          const checked = source ?? current.source
          return {
            source: checked,
            active: checked === current.source,
            version: current.version,
            origin: current.origin,
            revision: current.revision,
            ...(yield* runtime.validate(checked, "policy")),
          }
        }),
        simulate_sc: Effect.fnUntraced(function* (scenario) {
          return yield* runtime.simulate({
            ...scenario,
            source:
              scenario.source ?? (yield* PolicyStore.refresh(store)).source,
          })
        }),
        test_sc: Effect.fnUntraced(function* (scenario) {
          const source =
            scenario.source ?? (yield* PolicyStore.refresh(store)).source
          if (!scenario.steps && !scenario.initial)
            return yield* verify(runtime, source)
          if (!scenario.steps || !scenario.initial) {
            return yield* new PolicyError({
              kind: "invalid",
              message: "Provide both initial and steps.",
            })
          }
          return yield* runtime.test({
            ...scenario,
            source,
            steps: scenario.steps,
            initial: scenario.initial,
          })
        }),
        propose_policy_patch: Effect.fnUntraced(function* ({
          version,
          before,
          after,
        }) {
          // A custom store may refresh its snapshot object in place.
          const current = { ...(yield* PolicyStore.refresh(store)) }
          if (version !== current.version) return yield* conflict()
          const offset = current.source.indexOf(before)
          if (
            before === after ||
            offset < 0 ||
            offset !== current.source.lastIndexOf(before)
          ) {
            return yield* new PolicyError({
              kind: "invalid",
              message:
                "Replace exactly one unique, non-empty fragment with different text.",
            })
          }
          const source =
            current.source.slice(0, offset) +
            after +
            current.source.slice(offset + before.length)
          const { trace } = yield* verify(runtime, source)
          const evidence = {
            proposalId: randomUUID(),
            version,
            origin: current.origin,
            diff: renderDiff(current.source, source),
            trace,
            expiresAt: (yield* Clock.currentTimeMillis) + 5 * 60_000,
          }
          const proposal = { base: current, source, evidence }
          yield* checkBase(store, proposal)
          // Replaces any un-taken pending proposal. Proposals already taken by
          // apply_policy_patch for host confirmation remain unaffected; if an
          // in-flight confirmation writes a new version, this proposal fails
          // with conflict on apply.
          yield* Ref.set(pending, proposal)
          return structuredClone(evidence)
        }),
        apply_policy_patch: Effect.fnUntraced(function* ({ proposalId }) {
          // Take before awaiting the host so a rejected, interrupted or racing
          // call can never reuse a challenge. Unknown IDs leave the slot intact.
          const proposal = yield* Ref.modify(pending, (p) =>
            p?.evidence.proposalId === proposalId
              ? [p, undefined]
              : [undefined, p],
          )
          if (!proposal || !confirm) return yield* unconfirmed()
          const remaining = yield* checkBase(store, proposal)
          const token = Redacted.make(randomBytes(16).toString("base64url"))
          const reply = yield* Effect.suspend(() =>
            confirm({ ...structuredClone(proposal.evidence), token }),
          ).pipe(
            Effect.provideContext(services),
            Effect.timeoutOrElse({
              duration: remaining,
              orElse: () => Effect.fail(unconfirmed()),
            }),
            Effect.catchCause(() => Effect.fail(unconfirmed())),
          )
          if (reply !== Redacted.value(token)) return yield* unconfirmed()
          yield* checkBase(store, proposal)
          yield* verify(runtime, proposal.source)
          yield* checkBase(store, proposal)
          const updated = yield* store.replace({
            expectedVersion: proposal.base.version,
            source: proposal.source,
          })
          return {
            origin: updated.origin,
            version: updated.version,
            revision: updated.revision,
          }
        }),
      })
    }),
  )
