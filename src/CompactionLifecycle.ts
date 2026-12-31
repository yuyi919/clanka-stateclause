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
import { implementCompactionRetry } from "./stateclause/generated/compaction-retry.machine.ts"

const machine = implementCompaction({})
const retryMachine = implementCompactionRetry({})
const [firstAttempt] = initialTransition(retryMachine)

type History = MutableRef.MutableRef<Prompt.Prompt>
type Summary = Option.Option<Compaction.CompactionResult>

interface Pending {
  /** A dedicated summarizer may outlive its run and has no run owner. */
  readonly owner: Run | undefined
  readonly snapshot: Prompt.Prompt
  readonly split: Compaction.Split
  readonly fiber: Fiber.Fiber<Summary, AiError.AiError | Cause.TimeoutError>
}

class Lifecycle {
  private snapshot = initialTransition(machine)[0]
  readonly lock = Semaphore.makeUnsafe(1)
  pending: Pending | undefined
  failedInput: Compaction.Split | undefined
  swaps = 0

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
    // Each send advances one model call at a time. Other sends may share
    // the history and its background work, but never this retry budget.
    let attempt = firstAttempt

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
      (reason: Compaction.CompactionReason, end = run.end) =>
      <E>(exit: Exit.Exit<Option.Option<Rewrite>, E>) =>
        Effect.sync(() => {
          if (Exit.isFailure(exit)) {
            lifecycle.send({
              type: Cause.hasInterruptsOnly(exit.cause) ? "CANCEL" : "FAILED",
            })
            end(reason, Option.none())
          } else if (Option.isNone(exit.value)) {
            lifecycle.send({
              type: reason === "threshold" ? "STALE" : "CANCEL",
            })
            end(reason, Option.none())
          } else if (lifecycle.send({ type: "SWAP" })) {
            lifecycle.swaps++
            end(reason, exit.value)
          }
        })

    const settle = Effect.suspend(() => {
      const pending = lifecycle.pending
      const exit = pending?.fiber.pollUnsafe()
      if (pending === undefined || exit === undefined) return Effect.void
      lifecycle.pending = undefined
      const end = pending.owner?.end ?? run.end
      if (Exit.isFailure(exit)) {
        end("threshold", Option.none())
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
        Effect.onExit(finish("threshold", end)),
        Effect.asVoid,
      )
    })

    const start = Effect.gen(function* () {
      attempt = firstAttempt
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
      lifecycle.pending = {
        owner: detached ? undefined : run,
        snapshot,
        split: split.value,
        fiber,
      }
    }).pipe(Effect.uninterruptible)

    const recover = Effect.gen(function* () {
      if (attempt.status === "done") return false
      // Await any in-flight background summary *outside* lifecycle.lock so its
      // owner can still acquire the lock to cancel or finish without stalling.
      // OVERFLOW is only sent once we re-acquire the lock, so cancelling this
      // caller while awaiting never leaves an urgent flag behind.
      let swapsBefore: number | undefined
      while (true) {
        const step = yield* lifecycle.lock.withPermit(
          Effect.gen(function* () {
            if (attempt.status === "done") return { done: false } as const
            if (swapsBefore === undefined) swapsBefore = lifecycle.swaps
            if (lifecycle.swaps > swapsBefore) {
              attempt = transition(retryMachine, attempt, { type: "REUSED" })[0]
              return { done: true } as const
            }
            const pending = lifecycle.pending
            if (
              pending !== undefined &&
              pending.fiber.pollUnsafe() === undefined
            ) {
              return { wait: pending.fiber } as const
            }
            if (!lifecycle.send({ type: "OVERFLOW" }))
              return { done: false } as const
            if (lifecycle.pending !== undefined) {
              yield* settle
              if (lifecycle.state === "Idle") {
                attempt = transition(retryMachine, attempt, {
                  type: "REUSED",
                })[0]
                return { done: true } as const
              }
            }
            if (lifecycle.state !== "Overflow") return { done: false } as const

            const snapshot = history.current
            if (
              !config.enabled ||
              Option.isNone(Compaction.split(snapshot, config.keepRecentTokens))
            ) {
              lifecycle.send({ type: "CANCEL" })
              return { done: false } as const
            }
            run.start("overflow")
            const rewrite = yield* summarize(snapshot, "overflow").pipe(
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
            )
            if (Option.isNone(rewrite)) return { done: false } as const
            attempt = transition(retryMachine, attempt, { type: "FORCED" })[0]
            return { done: true } as const
          }),
        )
        if ("done" in step) return step.done
        yield* Fiber.await(step.wait)
      }
    })

    const close = Effect.suspend(() => {
      const pending = lifecycle.pending
      if (pending?.owner && pending.owner !== run) return Effect.void
      lifecycle.send({ type: "END_RUN" })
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
      recover,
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
