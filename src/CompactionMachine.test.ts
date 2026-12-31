import { assert, describe, it } from "@effect/vitest"
import {
  type EventFromLogic,
  initialTransition,
  isUnhandled,
  transition,
} from "xstate"
import { implementCompaction } from "./stateclause/generated/compaction.machine.ts"
import { implementCompactionRetry } from "./stateclause/generated/compaction-retry.machine.ts"

const machine = implementCompaction({})
type Event = EventFromLogic<typeof machine>
const threshold = {
  type: "THRESHOLD",
  sameInput: true,
  detached: false,
} satisfies Event

const history = () => {
  let [snapshot] = initialTransition(machine)
  return (event: Event) => {
    const result = transition(machine, snapshot, event)
    const handled = !isUnhandled(snapshot, result)
    assert.deepStrictEqual(result[1], [])
    snapshot = result[0]
    return { handled, state: snapshot.value, ...snapshot.context }
  }
}

describe("Compaction policy", () => {
  it("swaps once and ignores duplicate, late and out-of-order events", () => {
    const send = history()
    assert.deepStrictEqual(
      [
        send({ type: "SWAP" }),
        send(threshold),
        send(threshold),
        send({ type: "READY" }),
        send({ type: "READY" }),
        send({ type: "SWAP" }),
        send({ type: "FAILED" }),
      ].map(({ state, handled }) => [state, handled]),
      [
        ["Idle", false],
        ["Compacting", true],
        ["Compacting", false],
        ["ReadyToSwap", true],
        ["ReadyToSwap", false],
        ["Idle", true],
        ["Idle", false],
      ],
    )
  })

  it("reuses a running summary on 413 and gives a stale one no swap", () => {
    for (const result of ["SWAP", "STALE"] as const) {
      const send = history()
      send(threshold)
      const waiting = send({ type: "OVERFLOW" })
      assert.strictEqual(waiting.state, "Compacting")
      assert.isTrue(waiting.urgent)
      assert.strictEqual(send({ type: "READY" }).state, "ReadyToSwap")
      assert.strictEqual(
        send({ type: result }).state,
        result === "SWAP" ? "Idle" : "Overflow",
      )
    }
  })

  it("permits one foreground timeout retry and releases the history after swap", () => {
    const send = history()
    assert.strictEqual(send({ type: "OVERFLOW" }).state, "Overflow")
    assert.isFalse(send({ type: "TIMEOUT" }).retryTimeout)
    assert.strictEqual(send({ type: "SWAP" }).state, "Idle")
    send({ type: "OVERFLOW" })
    assert.strictEqual(send({ type: "TIMEOUT" }).state, "Overflow")
    assert.strictEqual(send({ type: "TIMEOUT" }).state, "Idle")
  })

  it("limits each model call to one forced rewrite even across overlapping sends", () => {
    const retry = implementCompactionRetry({})
    const [first] = initialTransition(retry)
    const [afterBackground] = transition(retry, first, { type: "REUSED" })
    assert.strictEqual(afterBackground.value, "AfterBackground")
    for (const previous of [first, afterBackground]) {
      const [last] = transition(retry, previous, { type: "FORCED" })
      assert.strictEqual(last.value, "Retrying")
      assert.strictEqual(last.status, "done")
      assert.strictEqual(first.status, "active")
    }
    assert.strictEqual(
      transition(retry, afterBackground, { type: "REUSED" })[0].status,
      "done",
    )
  })

  it("counts an awaited timeout toward the limit and lets 413 bypass cooldown", () => {
    const send = history()
    send(threshold)
    send({ type: "OVERFLOW" })
    const forced = send({ type: "TIMEOUT" })
    assert.strictEqual(forced.state, "Overflow")
    assert.isFalse(forced.retryTimeout)
    const failure = send({ type: "TIMEOUT" })
    assert.strictEqual(failure.state, "Cooldown")
    assert.strictEqual(failure.remaining, 4)
    assert.strictEqual(send({ type: "OVERFLOW" }).state, "Overflow")
    assert.strictEqual(send({ type: "SWAP" }).delay, 4)
  })

  it("backs off 4, 8 and 16 calls for identical inputs, resetting on success", () => {
    const send = history()
    send(threshold)
    for (const rounds of [4, 8, 16]) {
      const failure = send({ type: rounds === 8 ? "TIMEOUT" : "FAILED" })
      assert.strictEqual(failure.state, "Cooldown")
      assert.strictEqual(failure.remaining, rounds)
      for (let i = 1; i < rounds; i++) {
        assert.strictEqual(send({ type: "ROUND" }).remaining, rounds - i)
        assert.isFalse(send(threshold).handled)
      }
      assert.strictEqual(send({ type: "ROUND" }).state, "Idle")
      assert.strictEqual(send(threshold).state, "Compacting")
    }
    send({ type: "READY" })
    send({ type: "SWAP" })
    send(threshold)
    assert.strictEqual(send({ type: "FAILED" }).remaining, 4)
  })

  it("permits new inputs and preserves earlier cooldown on cancellation", () => {
    const send = history()
    send(threshold)
    send({ type: "FAILED" })
    assert.strictEqual(
      send({ ...threshold, sameInput: false }).state,
      "Compacting",
    )
    send({ type: "ROUND" })
    const cancelled = send({ type: "CANCEL" })
    assert.strictEqual(cancelled.state, "Cooldown")
    assert.strictEqual(cancelled.remaining, 3)
    assert.strictEqual(cancelled.delay, 8)
  })

  it("saturates backoff at the largest safe power of two", () => {
    const send = history()
    // Verify the whole growth sequence, then exercise saturation twice.
    for (let exponent = 2; exponent <= 54; exponent++) {
      send({ ...threshold, sameInput: false })
      const failed = send({ type: "FAILED" })
      assert.strictEqual(failed.remaining, 2 ** Math.min(exponent, 52))
      assert.strictEqual(failed.delay, 2 ** Math.min(exponent + 1, 52))
    }
    assert.strictEqual(send({ type: "ROUND" }).remaining, 2 ** 52 - 1)
  })

  it("isolates histories and lets only detached work survive a run", () => {
    const root = history()
    const child = history()
    root({ ...threshold, detached: true })
    root({ type: "OVERFLOW" })
    child(threshold)
    assert.strictEqual(child({ type: "END_RUN" }).state, "Idle")
    const pending = root({ type: "END_RUN" })
    assert.strictEqual(pending.state, "Compacting")
    assert.isFalse(pending.urgent)
    assert.isFalse(child({ type: "READY" }).handled)
    root({ type: "READY" })
    assert.strictEqual(root({ type: "STALE" }).state, "Idle")
  })
})
