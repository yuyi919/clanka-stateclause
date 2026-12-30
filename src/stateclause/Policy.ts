import { hash } from "node:crypto"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"
import { defaultSource } from "./generated/default.source.ts"
import { rulesToolPolicy } from "./generated/tool-policy.machine.ts"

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

export const defaultSnapshot: PolicySnapshot = Object.freeze({
  origin: "builtin",
  version: "builtin:" + hash("sha256", defaultSource),
  revision: 0,
  source: defaultSource,
  issues: Object.freeze([]),
  policy: Object.freeze({
    route: (event: PolicyRequest) =>
      Effect.sync(() => {
        const result = rulesToolPolicy.evalRule_routeWithTrace({
          context: {},
          event,
        })
        return {
          verdict: result.value,
          ruleIds: result.matchedArms.map((arm) => arm.ruleId),
        }
      }),
    trip: (consecutive: number) =>
      Effect.sync(() =>
        rulesToolPolicy.evalRule_trip({
          context: {},
          event: { type: "FAILURE", consecutive },
        }),
      ),
  }),
})

export interface PolicyUpdate {
  readonly source: string
  readonly expectedVersion: string
  readonly target?: "project" | "user"
}

export class PolicyStore extends Context.Service<
  PolicyStore,
  {
    readonly current: Effect.Effect<PolicySnapshot>
    readonly replace: (
      update: PolicyUpdate,
    ) => Effect.Effect<PolicySnapshot, PolicyError>
  }
>()("clanka/stateclause/PolicyStore") {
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
