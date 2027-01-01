import * as Cause from "effect/Cause"
import * as Clock from "effect/Clock"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Ref from "effect/Ref"
import * as Schema from "effect/Schema"
import * as SynchronizedRef from "effect/SynchronizedRef"
import { deserialize, serialize } from "node:v8"
import { initialTransition, transition } from "xstate"
import { mutatesFiles, targetsPolicy } from "./stateclause/PolicyFiles.ts"
import {
  type AuditEvent,
  AuditSink,
  type PolicyDecision,
  PolicyMode,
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
const invalidArguments = Symbol("invalidArguments")

/** The policy uses the original public name. Shell aliases share a circuit. */
const keyFor = ({ origin, tool }: Registration) =>
  origin + ":" + (origin === "builtin" && tool === "run" ? "bash" : tool)

const make = Effect.fnUntraced(function* (options: Options) {
  const store = yield* PolicyStore
  const sink = yield* AuditSink
  const calls = yield* Ref.make(0)
  const cells = new Map<string, SynchronizedRef.SynchronizedRef<Breaker>>()
  const { mode, readOnly = false, approve, cooldownMs = 30_000 } = options
  if (!Schema.is(PolicyMode)(mode) || typeof readOnly !== "boolean") {
    return yield* Effect.die(
      new TypeError("Invalid tool guardrail mode or readOnly flag"),
    )
  }
  if (!Number.isFinite(cooldownMs) || cooldownMs <= 0) {
    return yield* Effect.die(
      new RangeError("cooldownMs must be finite and positive"),
    )
  }
  const run: Service["run"] = (registration, params, invoke) =>
    Effect.gen(function* () {
      const { tool, origin } = registration
      const invalid = params === invalidArguments
      const fileTool = origin === "builtin" && mutatesFiles(tool)
      // A shell can construct a filename at run time. A file-backed session
      // must not delegate arbitrary process execution, even in audit or off.
      const unrestricted =
        origin === "builtin" &&
        store.paths !== undefined &&
        (tool === "bash" || tool === "run" || tool === "gh")
      const reserved =
        fileTool &&
        !invalid &&
        (yield* targetsPolicy(store.paths, tool, params))
      const hardDenial = invalid
        ? "invalid-arguments"
        : reserved
          ? "policy-file"
          : unrestricted
            ? "unrestricted-process"
            : undefined
      const deny = (reason: string) =>
        Effect.fail("Tool blocked by policy (" + reason + "): " + tool)
      if (mode === "off")
        return yield* hardDenial ? deny(hardDenial) : Effect.suspend(invoke)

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
      const refusal =
        hardDenial ?? (snapshot.unavailable && "policy-unavailable")
      const route: PolicyDecision = refusal
        ? { verdict: "deny", ruleIds: [refusal] }
        : yield* policy.route(request).pipe(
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
        refusal ??
        (admission.value === "Blocked"
          ? readOnly && request.risk !== "low"
            ? "read-only"
            : "policy-denied"
          : admission.value === "Pending"
            ? "approval-required"
            : "permitted")
      if (
        current.value === "Ready" &&
        admission.value === "Pending" &&
        mode === "strict" &&
        approve
      ) {
        const ok = yield* Effect.suspend(() =>
          approve({ request, version, decision, params }),
        ).pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.interrupt
              : Effect.succeed(false),
          ),
        )
        // The approver must not keep the breaker locked. A concurrent call
        // could have tripped it, or a hot reload could invalidate the consent.
        const refreshed = yield* PolicyStore.refresh(store)
        const sameVersion =
          !refreshed.unavailable &&
          refreshed.version === version &&
          refreshed.revision === snapshot.revision
        const redirected =
          fileTool && (yield* targetsPolicy(store.paths, tool, params))
        const accepted = ok === true && sameVersion && !redirected
        ;[admission] = transition(gate, admission, {
          type: accepted ? "APPROVE" : "REJECT",
        })
        reason = redirected
          ? "policy-file"
          : !sameVersion
            ? "policy-changed"
            : accepted
              ? "approved"
              : "approval-denied"
        current = yield* tick
      }
      const cooling = current.value === "Cooling"
      if (cooling && !refusal) reason = "cooling"
      const blocked =
        !!hardDenial ||
        (mode === "strict" && (cooling || admission.value !== "Running"))
      const { generation, failures } = current.context
      yield* record(
        blocked ? "blocked" : "allowed",
        reason,
        cooling ? "Cooling" : admission.value,
        failures,
      )
      if (blocked) return yield* deny(reason)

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

// Only re-use authorization plumbing for an identical registration in
// the same session. Distinct host layers keep their own restrictions.
const protectedHandlers = new WeakMap<
  object,
  Registration & { readonly bound: Service | undefined }
>()

export function protect<Args extends Array<unknown>, A, E, R>(
  bound: Service | undefined,
  registration: Registration,
  handler: (...args: Args) => Effect.Effect<A, E, R>,
): (...args: Args) => Effect.Effect<A, E | string, R> {
  const existing = protectedHandlers.get(handler)
  const sameRegistration =
    existing?.origin === registration.origin &&
    existing.tool === registration.tool
  if (sameRegistration) {
    if (existing.bound === bound) return handler
    if (!existing.bound && bound) {
      // The first wrapper resolves its service when called.
      const provided = (...args: Args) =>
        handler(...args).pipe(Effect.provideService(ToolGuardrail, bound))
      protectedHandlers.set(provided, { ...registration, bound })
      return provided
    }
  }
  const wrapped = Effect.fnUntraced(function* (...inputs: Args) {
    const guard =
      bound ?? Option.getOrUndefined(yield* Effect.serviceOption(ToolGuardrail))
    if (!guard || (sameRegistration && existing.bound === guard)) {
      return yield* handler(...inputs)
    }

    // RPC and native callers may retain and mutate their argument during
    // review. V8 serialization copies the bytes of typed array views even
    // for shared backing memory, which structuredClone would keep shared.
    // Only clone tool data. The toolkit's service context stays intact.
    if (
      (guard.mode === "strict" ||
        (registration.origin === "builtin" &&
          mutatesFiles(registration.tool))) &&
      inputs.length > 0
    ) {
      inputs[0] = yield* Effect.try((): unknown =>
        deserialize(serialize(inputs[0])),
      ).pipe(Effect.orElseSucceed(() => invalidArguments))
    }
    return yield* guard.run(registration, inputs[0], () => handler(...inputs))
  })
  protectedHandlers.set(wrapped, { ...registration, bound })
  return wrapped
}
