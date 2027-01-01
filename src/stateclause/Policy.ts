import { hash } from "node:crypto"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"
import { defaultSource } from "./generated/default.source.ts"
import { initialTransition, transition, type AnyStateMachine } from "xstate"
import {
  implementToolPolicy,
  rulesToolPolicy,
} from "./generated/tool-policy.machine.ts"

export const PolicyMode = Schema.Literals(["strict", "audit", "off"])
export type PolicyMode = typeof PolicyMode.Type
export const Verdict = Schema.Literals(["allow", "approval", "deny"])
export type Verdict = typeof Verdict.Type

/** The trusted dispatcher supplies these fields, never a tool argument. */
export interface PolicyRequest {
  readonly type: "REQUEST"
  readonly tool: string
  readonly origin: "builtin" | "custom" | "mcp"
  readonly risk: "low" | "medium" | "high"
}

export interface PolicyDecision {
  readonly verdict: Verdict
  readonly ruleIds: ReadonlyArray<string>
}

export class PolicyError extends Schema.TaggedError<PolicyError>()(
  "PolicyError",
  {
    kind: Schema.Literals([
      "invalid",
      "contract",
      "evaluation",
      "transport",
      "conflict",
      "io",
      "confirmation",
      "unsafe",
    ]),
    message: Schema.String,
  },
) {}

export interface CompiledPolicy {
  readonly route: (
    request: PolicyRequest,
  ) => Effect.Effect<PolicyDecision, PolicyError>
  readonly trip: (consecutive: number) => Effect.Effect<boolean, PolicyError>
}

export interface PolicySnapshot {
  readonly origin: "builtin" | "user" | "project"
  /** Opaque compare-and-swap token. revision is only local to this store. */
  readonly version: string
  readonly revision: number
  readonly source: string
  readonly policy: CompiledPolicy
  readonly issues: ReadonlyArray<string>
}

const invalid = () =>
  new PolicyError({
    kind: "evaluation",
    message: "Unexpected ToolPolicy transition or effect",
  })

/** One decision starts in Ready. The per-tool circuit owns the streak and
 * cooldown across calls. No actor, mutable cursor or timer is shared. */
export function machinePolicy(
  machine: AnyStateMachine,
  trace: (event: PolicyRequest) => {
    readonly value: unknown
    readonly matchedArms: ReadonlyArray<{ readonly ruleId: string }>
  },
): CompiledPolicy {
  const [ready, startup] = initialTransition(machine)
  if (ready.value !== "Ready" || ready.status !== "active" || startup.length) {
    throw new PolicyError({
      kind: "contract",
      message: "ToolPolicy must start in Ready without effects",
    })
  }
  function step(
    event: PolicyRequest | { type: "FAILURE"; consecutive: number },
  ) {
    const [next, effects] = transition(machine, ready, event)
    if (effects.length || next.status !== "active") throw invalid()
    if (next.value !== "Ready") {
      const [reset, actions] = transition(machine, next, { type: "RESET" })
      if (
        reset.value !== "Ready" ||
        reset.status !== "active" ||
        actions.length
      )
        throw invalid()
    }
    return next.value
  }
  function requestState(event: PolicyRequest) {
    const state = step(event)
    if (state !== "Allowed" && state !== "Pending" && state !== "Denied")
      throw invalid()
    return state
  }
  function route(event: PolicyRequest): PolicyDecision {
    const state = requestState(event)
    const verdict =
      state === "Allowed" ? "allow" : state === "Pending" ? "approval" : "deny"
    // LiveMachine does not expose matched arms on transitions. The rules
    // bundle supplies audit evidence only. Never let it choose the verdict
    // or attribute a graph override to an arm with a different result.
    try {
      const result = trace(event)
      if (result.value === verdict && result.matchedArms.length)
        return { verdict, ruleIds: result.matchedArms.map((arm) => arm.ruleId) }
    } catch {
      // A graph may skip a rule entirely. Audit the observed transition.
    }
    return { verdict, ruleIds: [`ToolPolicy.Ready.REQUEST->${state}`] }
  }
  function trip(consecutive: number) {
    const state = step({ type: "FAILURE", consecutive })
    if (state !== "Ready" && state !== "Cooling") throw invalid()
    return state === "Cooling"
  }
  // Check the state protocol before replacing the last good snapshot. These
  // probes constrain shapes and RESET, never the policy's choice of verdict.
  // The same checks still run on every actual event, including custom names.
  try {
    for (const [tool, risk] of [
      ["readFile", "low"],
      ["writeFile", "medium"],
      ["bash", "high"],
    ] as const) {
      requestState({ type: "REQUEST", tool, origin: "builtin", risk })
    }
    trip(1)
    trip(3)
  } catch {
    throw new PolicyError({
      kind: "contract",
      message:
        "Expected effect-free ToolPolicy decisions with RESET returning to Ready",
    })
  }
  return Object.freeze({
    route: (event: PolicyRequest) =>
      Effect.try({ try: () => route(event), catch: invalid }),
    trip: (count: number) =>
      Effect.try({ try: () => trip(count), catch: invalid }),
  })
}

export const defaultSnapshot: PolicySnapshot = Object.freeze({
  origin: "builtin",
  version: "builtin:" + hash("sha256", defaultSource),
  revision: 0,
  source: defaultSource,
  issues: Object.freeze([]),
  policy: machinePolicy(implementToolPolicy({}), (event) =>
    rulesToolPolicy.evalRule_routeWithTrace({ context: {}, event }),
  ),
})

export interface PolicyUpdate {
  readonly source: string
  readonly expectedVersion: string
  readonly target?: "project" | "user"
}

export interface PolicyPaths {
  readonly project: string
  readonly user: string
}

export class PolicyStore extends Context.Service<
  PolicyStore,
  {
    /** Read a single already published snapshot, including during a write. */
    readonly current: Effect.Effect<PolicySnapshot>
    /** Explicit freshness barrier for host review, never ordinary dispatch. */
    readonly refresh?: Effect.Effect<PolicySnapshot>
    readonly paths?: PolicyPaths
    readonly replace: (
      update: PolicyUpdate,
    ) => Effect.Effect<PolicySnapshot, PolicyError>
  }
>()("clanka/stateclause/PolicyStore") {
  static refresh(store: PolicyStore["Service"]) {
    return store.refresh ?? store.current
  }

  static readonly defaults = Layer.succeed(
    PolicyStore,
    PolicyStore.of({
      current: Effect.succeed(defaultSnapshot),
      replace: () =>
        Effect.fail(
          new PolicyError({
            kind: "io",
            message: "No writable policy store is configured",
          }),
        ),
    }),
  )
}

/** Intentionally excludes arguments, output, error contents and approval tokens. */
export interface AuditEvent {
  readonly timestamp: number
  readonly sequence: number
  readonly mode: PolicyMode
  readonly request: PolicyRequest
  readonly version: string
  readonly decision: PolicyDecision
  readonly phase: "allowed" | "blocked" | "succeeded" | "failed" | "interrupted"
  readonly reason: string
  readonly state: string
  readonly failures: number
}

export class AuditSink extends Context.Service<
  AuditSink,
  {
    readonly record: (event: AuditEvent) => Effect.Effect<void>
  }
>()("clanka/stateclause/AuditSink") {
  static readonly silent = Layer.succeed(
    AuditSink,
    AuditSink.of({ record: () => Effect.void }),
  )
}
