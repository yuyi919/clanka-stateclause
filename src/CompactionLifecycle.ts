/**
 * Runs the generated policy at safe points in the Agent loop. Only the host
 * touches prompts, fibers, progress or the clock. A fiber can finish at any
 * time, but it cannot publish a result into a later attempt.
 */
import * as Cause from "effect/Cause"
import * as Clock from "effect/Clock"
import * as Context from "effect/Context"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Layer from "effect/Layer"
import type * as MutableRef from "effect/MutableRef"
import * as Option from "effect/Option"
import type * as Scope from "effect/Scope"
import * as Semaphore from "effect/Semaphore"
import type * as AiError from "effect/ai/AiError"
import type * as Prompt from "effect/ai/Prompt"
import {
  type EventFromLogic,
  initialTransition,
  isUnhandled,
  transition,
} from "xstate"
import type * as AgentExecutor from "./AgentExecutor.ts"
import * as Compaction from "./Compaction.ts"
import { implementCompaction } from "./stateclause/generated/compaction.machine.ts"

const machine = implementCompaction({})

type History = MutableRef.MutableRef<Prompt.Prompt>
type Summary = Option.Option<Compaction.CompactionResult>

interface Pending {
  readonly snapshot: Prompt.Prompt
  readonly split: Compaction.Split
  readonly fiber: Fiber.Fiber<Summary, AiError.AiError | Cause.TimeoutError>
}

class Lifecycle {
  private snapshot = initialTransition(machine)[0]
  readonly lock = Semaphore.makeUnsafe(1)
  pending: Pending | undefined
  failedInput: Compaction.Split | undefined

  get state() {
    return this.snapshot.value
  }

  send(event: EventFromLogic<typeof machine>) {
    const result = transition(machine, this.snapshot, event)
    if (isUnhandled(this.snapshot, result)) return false
    this.snapshot = result[0]
    if (this.snapshot.context.remaining === 0) this.failedInput = undefined
    return true
  }
}

interface Rewrite {
  readonly prompt: Prompt.Prompt
  readonly refresh: AgentExecutor.EnvironmentUpdate
}

interface Run {
  readonly history: History
  readonly agentScope: Scope.Scope
  readonly runScope: Scope.Scope
  readonly turnTimeout: Duration.Duration
  readonly contextTokens: () => number | undefined
  readonly start: (reason: Compaction.CompactionReason) => void
  readonly refresh: () => Effect.Effect<AgentExecutor.EnvironmentUpdate>
  readonly end: (
    reason: Compaction.CompactionReason,
    rewrite: Option.Option<Rewrite>,
  ) => void
}

const make = () => {
  const histories = new WeakMap<History, Lifecycle>()
  const forRun = Effect.fnUntraced(function* (run: Run) {
    const history = run.history
    const lifecycle = histories.get(history) ?? new Lifecycle()
    histories.set(history, lifecycle)
    const config = yield* Compaction.CompactionConfig
    const detached = Option.isSome(
      yield* Effect.serviceOption(Compaction.SummarizerModel),
    )
    const clock = yield* Clock.Clock
    const timeoutMs = Duration.toMillis(run.turnTimeout)

    // Reset the idle deadline on every streamed part, including non-text parts.
    const summarize = (
      snapshot: Prompt.Prompt,
      reason: Compaction.CompactionReason,
    ) =>
      Effect.suspend(() => {
        let expires = clock.currentTimeMillisUnsafe() + timeoutMs
        const timeout = Effect.gen(function* () {
          while (true) {
            const remaining = expires - clock.currentTimeMillisUnsafe()
            if (remaining <= 0) {
              return yield* new Cause.TimeoutError(
                `The summarizer sent nothing for ${Duration.format(run.turnTimeout)}`,
              )
            }
            yield* Effect.sleep(remaining)
          }
        })
        return Effect.raceFirst(
          Compaction.compact({
            prompt: snapshot,
            reason,
            onActivity: () => {
              expires = clock.currentTimeMillisUnsafe() + timeoutMs
            },
          }),
          timeout,
        )
      })

    // Recheck the prefix *after* rendering the environment. The host commits
    // both synchronously, or leaves both untouched on interruption.
    const prepare = Effect.fnUntraced(function* (
      snapshot: Prompt.Prompt,
      result: Summary,
    ) {
      if (Option.isNone(result)) return Option.none<Rewrite>()
      const refresh = yield* run.refresh()
      return Option.map(
        Compaction.rebase({
          snapshot,
          current: history.current,
          compacted: result.value.prompt,
        }),
        (prompt) => ({ prompt, refresh }),
      )
    })
    const finish =
      (reason: Compaction.CompactionReason) =>
      <E>(exit: Exit.Exit<Option.Option<Rewrite>, E>) =>
        Effect.sync(() => {
          if (Exit.isFailure(exit)) {
            lifecycle.send({
              type: Cause.hasInterruptsOnly(exit.cause) ? "CANCEL" : "FAILED",
            })
            run.end(reason, Option.none())
          } else if (Option.isNone(exit.value)) {
            lifecycle.send({
              type: reason === "threshold" ? "STALE" : "CANCEL",
            })
            run.end(reason, Option.none())
          } else if (lifecycle.send({ type: "SWAP" })) {
            run.end(reason, exit.value)
          }
        })

    const settle = Effect.suspend(() => {
      const pending = lifecycle.pending
      const exit = pending?.fiber.pollUnsafe()
      if (pending === undefined || exit === undefined) return Effect.void
      lifecycle.pending = undefined
      if (Exit.isFailure(exit)) {
        run.end("threshold", Option.none())
        if (Cause.hasInterruptsOnly(exit.cause)) {
          lifecycle.send({ type: "CANCEL" })
          return Effect.void
        }
        const error = Cause.squash(exit.cause)
        lifecycle.failedInput = pending.split
        lifecycle.send({
          type: Cause.isTimeoutError(error) ? "TIMEOUT" : "FAILED",
        })
        return Effect.logWarning(
          "Compaction failed, continuing with the uncompacted prompt",
          error,
        )
      }
      lifecycle.send({ type: "READY" })
      return prepare(pending.snapshot, exit.value).pipe(
        Effect.onExit(finish("threshold")),
        Effect.asVoid,
      )
    })

    const start = Effect.gen(function* () {
      lifecycle.send({ type: "ROUND" })
      const snapshot = history.current
      if (
        lifecycle.state === "Compacting" ||
        !Compaction.shouldCompact({
          prompt: snapshot,
          contextTokens: run.contextTokens(),
          config,
        })
      ) {
        return
      }
      const split = Compaction.split(snapshot, config.keepRecentTokens)
      if (Option.isNone(split)) return
      const sameInput =
        lifecycle.failedInput !== undefined &&
        Compaction.sameSummarizerInput(lifecycle.failedInput, split.value)
      if (!lifecycle.send({ type: "THRESHOLD", sameInput, detached })) return

      run.start("threshold")
      const fiber = yield* summarize(snapshot, "threshold").pipe(
        Effect.forkIn(detached ? run.agentScope : run.runScope, {
          startImmediately: true,
        }),
      )
      lifecycle.pending = { snapshot, split: split.value, fiber }
    }).pipe(Effect.uninterruptible)

    const recover = Effect.gen(function* () {
      if (!lifecycle.send({ type: "OVERFLOW" })) return false
      if (lifecycle.pending !== undefined) {
        yield* Fiber.await(lifecycle.pending.fiber)
        yield* settle
        if (lifecycle.state === "Idle") return true
      }
      if (lifecycle.state !== "Overflow") return false

      const snapshot = history.current
      if (
        !config.enabled ||
        Option.isNone(Compaction.split(snapshot, config.keepRecentTokens))
      ) {
        lifecycle.send({ type: "CANCEL" })
        return false
      }
      run.start("overflow")
      return yield* summarize(snapshot, "overflow").pipe(
        Effect.retry({
          while: (error) => {
            if (error._tag !== "TimeoutError") return false
            lifecycle.send({ type: "TIMEOUT" })
            return lifecycle.state === "Overflow"
          },
        }),
        Effect.catchTag("TimeoutError", Effect.die),
        Effect.flatMap((result) => prepare(snapshot, result)),
        Effect.onExit(finish("overflow")),
        Effect.map(Option.isSome),
      )
    })

    const close = Effect.suspend(() => {
      lifecycle.send({ type: "END_RUN" })
      const pending = lifecycle.pending
      if (pending === undefined || lifecycle.state === "Compacting")
        return Effect.void
      lifecycle.pending = undefined
      run.end("threshold", Option.none())
      return Fiber.interrupt(pending.fiber)
    })

    return {
      // Also poll immediately after starting, so a synchronous summary can
      // replace the prompt before this very call.
      beforeCall: lifecycle.lock.withPermit(
        settle.pipe(Effect.andThen(start), Effect.andThen(settle)),
      ),
      recover: lifecycle.lock.withPermit(recover),
      finish: lifecycle.lock.withPermit(Effect.andThen(settle, close)),
      cancel: lifecycle.lock.withPermit(close),
    }
  })
  return { forRun }
}

export class CompactionLifecycle extends Context.Service<
  CompactionLifecycle,
  ReturnType<typeof make>
>()("clanka/CompactionLifecycle") {
  static readonly layer = Layer.sync(CompactionLifecycle, make)
}
