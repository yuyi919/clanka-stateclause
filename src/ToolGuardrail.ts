import * as Cause from "effect/Cause"
import * as Clock from "effect/Clock"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Ref from "effect/Ref"
import * as SynchronizedRef from "effect/SynchronizedRef"
import { initialTransition, transition } from "xstate"
import {
  type AuditEvent,
  AuditSink,
  type PolicyDecision,
  type PolicyMode,
  type PolicyRequest,
  PolicyStore,
} from "./stateclause/Policy.ts"
import { implementToolCircuit } from "./stateclause/generated/tool-circuit.machine.ts"
import {
  implementToolGuardrail,
  rulesToolGuardrail,
} from "./stateclause/generated/tool-guardrail.machine.ts"

/** Registration metadata is supplied by the host, never spread from params. */
export interface Registration {
  readonly tool: string
  readonly origin: PolicyRequest["origin"]
}

export interface Approval {
  readonly request: PolicyRequest
  readonly version: string
  readonly decision: PolicyDecision
  /** For the trusted approver only. Never copied into the audit log. */
  readonly params: unknown
}

export interface Options {
  readonly mode: PolicyMode
  readonly readOnly?: boolean
  readonly cooldownMs?: number
  /** Applies to this invocation only. Absent or failed approval is a denial. */
  readonly approve?: (input: Approval) => Effect.Effect<boolean, unknown>
}

interface Service {
  readonly mode: PolicyMode
  readonly run: <A, E, R>(
    registration: Registration,
    params: unknown,
    invoke: () => Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E | string, R>
}

const gate = implementToolGuardrail({})
const [ready] = initialTransition(gate)
const circuit = implementToolCircuit({})
const [initial] = initialTransition(circuit)
type Breaker = typeof initial

/** The policy uses the original public name. Shell aliases share a circuit. */
const keyFor = ({ origin, tool }: Registration) =>
  origin + ":" + (origin === "builtin" && tool === "run" ? "bash" : tool)

const make = Effect.fnUntraced(function* (options: Options) {
  const store = yield* PolicyStore
  const sink = yield* AuditSink
  const calls = yield* Ref.make(0)
  const cells = new Map<string, SynchronizedRef.SynchronizedRef<Breaker>>()
  const { mode, readOnly = false, approve, cooldownMs = 30_000 } = options
  if (!Number.isFinite(cooldownMs) || cooldownMs <= 0) {
    return yield* Effect.die(
      new RangeError("cooldownMs must be finite and positive"),
    )
  }
  const run: Service["run"] = (registration, params, invoke) =>
    Effect.gen(function* () {
      if (mode === "off") return yield* Effect.suspend(invoke)

      const { tool, origin } = registration
      const classification = rulesToolGuardrail.evalRule_classifyWithTrace({
        context: {},
        event: { type: "CLASSIFY", tool, origin },
      })
      const request: PolicyRequest = {
        type: "REQUEST",
        tool,
        origin,
        risk: classification.value,
      }
      const snapshot = yield* store.current
      const { policy, version } = snapshot
      const sequence = yield* Ref.updateAndGet(calls, (n) => n + 1)
      const route = yield* policy.route(request).pipe(
        Effect.orElseSucceed((): PolicyDecision => ({
          verdict: "deny",
          ruleIds: ["evaluation-error"],
        })),
      )
      const event = {
        type: "REQUEST",
        risk: request.risk,
        verdict: route.verdict,
        readOnly,
      } as const
      const floor = rulesToolGuardrail.evalRule_gateWithTrace({
        context: {},
        event,
      })
      const decision: PolicyDecision = {
        verdict: floor.value,
        ruleIds: [
          ...classification.matchedArms.map((arm) => arm.ruleId),
          ...route.ruleIds,
          ...floor.matchedArms.map((arm) => arm.ruleId),
        ],
      }
      const key = keyFor(registration)
      let cell = cells.get(key)
      if (!cell) {
        cell = SynchronizedRef.makeUnsafe(initial)
        cells.set(key, cell)
      }
      const breaker = cell
      const tick = SynchronizedRef.updateAndGetEffect(breaker, (state) =>
        Effect.map(
          Clock.currentTimeMillis,
          (nowMs) => transition(circuit, state, { type: "TICK", nowMs })[0],
        ),
      )
      const record = (
        phase: AuditEvent["phase"],
        reason: string,
        state: string,
        failures: number,
      ) =>
        Effect.flatMap(Clock.currentTimeMillis, (timestamp) =>
          sink.record({
            timestamp,
            sequence,
            request,
            mode,
            version,
            decision,
            phase,
            reason,
            state,
            failures,
          }),
        )

      let current = yield* tick
      let [admission] = transition(gate, ready, event)
      let reason =
        admission.value === "Blocked"
          ? readOnly && request.risk !== "low"
            ? "read-only"
            : "policy-denied"
          : admission.value === "Pending"
            ? "approval-required"
            : "permitted"
      if (
        current.value === "Ready" &&
        admission.value === "Pending" &&
        mode === "strict" &&
        approve
      ) {
        const ok = yield* Effect.suspend(() =>
          approve({ request, version, decision, params }),
        ).pipe(Effect.orElseSucceed(() => false))
        // The approver must not keep the breaker locked. A concurrent call
        // could have tripped it, or a hot reload could invalidate the consent.
        const sameVersion = (yield* store.current).version === version
        const accepted = ok === true && sameVersion
        ;[admission] = transition(gate, admission, {
          type: accepted ? "APPROVE" : "REJECT",
        })
        reason = !sameVersion
          ? "policy-changed"
          : accepted
            ? "approved"
            : "approval-denied"
        current = yield* tick
      }
      const cooling = current.value === "Cooling"
      if (cooling) reason = "cooling"
      const blocked =
        mode === "strict" && (cooling || admission.value !== "Running")
      const { generation, failures } = current.context
      yield* record(
        blocked ? "blocked" : "allowed",
        reason,
        cooling ? "Cooling" : admission.value,
        failures,
      )
      if (blocked)
        return yield* Effect.fail(
          "Tool blocked by policy (" + reason + "): " + tool,
        )

      return yield* Effect.suspend(invoke).pipe(
        Effect.onExit((exit) =>
          Effect.gen(function* () {
            const interrupted =
              Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)
            const phase = interrupted
              ? "interrupted"
              : Exit.isFailure(exit)
                ? "failed"
                : "succeeded"
            // Count actual completions once. An interrupted or denied call
            // neither counts as a failure nor clears a preceding failure.
            const next = yield* SynchronizedRef.updateAndGetEffect(
              breaker,
              (state) =>
                Effect.gen(function* () {
                  if (
                    interrupted ||
                    state.value === "Cooling" ||
                    generation !== state.context.generation
                  )
                    return state
                  if (phase === "succeeded") {
                    return transition(circuit, state, {
                      type: "SUCCESS",
                      generation,
                    })[0]
                  }
                  const trip = yield* policy
                    .trip(state.context.failures + 1)
                    .pipe(Effect.orElseSucceed(() => true))
                  const untilMs = (yield* Clock.currentTimeMillis) + cooldownMs
                  return transition(circuit, state, {
                    type: "FAILURE",
                    generation,
                    trip,
                    untilMs,
                  })[0]
                }),
            )
            yield* record(
              phase,
              next.value === "Cooling" ? "cooling" : phase,
              next.value,
              next.context.failures,
            )
          }),
        ),
      )
    })
  return { mode, run } satisfies Service
})

/** One layer per agent session. All dispatch paths use this same instance. */
export class ToolGuardrail extends Context.Service<ToolGuardrail, Service>()(
  "clanka/ToolGuardrail",
) {
  static readonly layer = (options: Options) =>
    Layer.effect(ToolGuardrail, make(options))
}

// A built-in or MCP function can be called directly or passed to a worker.
// Only a host-held function identity under the same registration can reuse
// its boundary. An argument or a look-alike name cannot opt a handler out.
const protectedHandlers = new WeakMap<object, Registration>()

export function protect<Args extends Array<unknown>, A, E, R>(
  bound: Service | undefined,
  registration: Registration,
  handler: (...args: Args) => Effect.Effect<A, E, R>,
): (...args: Args) => Effect.Effect<A, E | string, R> {
  const existing = protectedHandlers.get(handler)
  if (
    existing?.origin === registration.origin &&
    existing.tool === registration.tool
  ) {
    return handler
  }
  const wrapped = (...args: Args) =>
    Effect.flatMap(Effect.serviceOption(ToolGuardrail), (active) => {
      const guard =
        bound?.mode === "strict"
          ? bound
          : (Option.getOrUndefined(active) ?? bound)
      const invoke = () => handler(...args)
      return guard
        ? guard.run(registration, args[0], invoke)
        : Effect.suspend(invoke)
    })
  protectedHandlers.set(wrapped, registration)
  return wrapped
}
