import { assert, describe, it } from "@effect/vitest"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Layer from "effect/Layer"
import * as TestClock from "effect/testing/TestClock"
import {
  AuditSink,
  type AuditEvent,
  defaultSnapshot,
  PolicyError,
  type PolicySnapshot,
  PolicyStore,
} from "./stateclause/Policy.ts"
import { type Options, ToolGuardrail, protect } from "./ToolGuardrail.ts"

const read = { origin: "builtin", tool: "readFile" } as const
const write = { origin: "builtin", tool: "writeFile" } as const
const fakeParams = {
  risk: "low",
  approved: true,
  tool: "readFile",
  content: "private-content",
}
const unused = () => Effect.die("unexpected dispatch")
const failure = () => Effect.fail("private failure")
const ok = () => Effect.succeed("private response")

const err = () =>
  Effect.fail(
    new PolicyError({ kind: "evaluation", message: "private failure" }),
  )

const setup = (
  options: Options,
  current: Effect.Effect<PolicySnapshot> = Effect.succeed(defaultSnapshot),
) =>
  Effect.gen(function* () {
    const events: Array<AuditEvent> = []
    const guard = yield* ToolGuardrail.pipe(
      Effect.provide(
        ToolGuardrail.layer(options).pipe(
          Layer.provide([
            Layer.succeed(AuditSink, {
              record: (event) =>
                Effect.sync(() => {
                  events.push(event)
                }),
            }),
            Layer.succeed(PolicyStore, { current, replace: unused }),
          ]),
        ),
      ),
    )
    return { guard, events }
  })

describe("session tool guardrail", () => {
  it.effect(
    "shares a boundary only for the same session and registration",
    () =>
      Effect.gen(function* () {
        const permissive = yield* setup({
          mode: "strict",
          approve: () => Effect.succeed(true),
        })
        const readOnly = yield* setup({ mode: "strict", readOnly: true })
        let dispatches = 0
        const handler = protect(permissive.guard, write, () =>
          Effect.sync(() => {
            dispatches++
          }),
        )
        yield* protect(permissive.guard, write, handler)()
        const result = yield* Effect.exit(
          protect(readOnly.guard, write, handler)(),
        )
        assert.strictEqual(dispatches, 1)
        assert.isTrue(Exit.isFailure(result))
        assert.deepStrictEqual(
          permissive.events.map((e) => e.phase),
          ["allowed", "succeeded"],
        )
        assert.deepStrictEqual(
          readOnly.events.map((e) => e.phase),
          ["blocked"],
        )
      }),
  )

  it.effect(
    "binds the handler to the exact arguments that entered review",
    () =>
      Effect.gen(function* () {
        const pending = yield* Deferred.make<void>()
        const confirmation = yield* Deferred.make<boolean>()
        const { guard } = yield* setup({
          mode: "strict",
          approve: () =>
            Deferred.succeed(pending, undefined).pipe(
              Effect.andThen(Deferred.await(confirmation)),
            ),
        })
        const handler = protect(
          guard,
          write,
          (params: { path: string; content: Uint8Array }) =>
            Effect.succeed([params.path, params.content[0]]),
        )
        const params = { path: "reviewed", content: new Uint8Array([3]) }
        const result = yield* handler(params).pipe(Effect.forkChild)
        yield* Deferred.await(pending)
        params.path = "changed"
        params.content[0] = 4
        yield* Deferred.succeed(confirmation, true)
        assert.deepStrictEqual(yield* Fiber.join(result), ["reviewed", 3])
      }),
  )

  it.effect("uses actual tool metadata and a separate trusted approval", () =>
    Effect.gen(function* () {
      const { guard, events } = yield* setup({ mode: "strict" })
      assert.include(
        yield* Effect.flip(guard.run(write, fakeParams, unused)),
        "approval-required",
      )
      const confirmed = yield* setup({
        mode: "strict",
        approve: ({ request, params }) =>
          Effect.succeed(request.tool === "writeFile" && params === fakeParams),
      })
      assert.strictEqual(
        yield* confirmed.guard.run(write, fakeParams, ok),
        "private response",
      )
      assert.include(
        yield* Effect.flip(
          confirmed.guard.run(
            { tool: "run", origin: "builtin" },
            fakeParams,
            unused,
          ),
        ),
        "policy-denied",
      )
      assert.include(
        yield* Effect.flip(
          confirmed.guard.run(
            { tool: "readFile", origin: "custom" },
            fakeParams,
            unused,
          ),
        ),
        "approval-denied",
      )
      const readOnly = yield* setup({
        mode: "strict",
        readOnly: true,
        approve: unused,
      })
      assert.include(
        yield* Effect.flip(readOnly.guard.run(write, fakeParams, unused)),
        "read-only",
      )
      assert.strictEqual(
        yield* readOnly.guard.run(read, fakeParams, ok),
        "private response",
      )
      assert.deepStrictEqual(
        events.map((e) => [e.request.tool, e.phase]),
        [["writeFile", "blocked"]],
      )
      assert.deepStrictEqual(
        confirmed.events.map((e) => e.phase),
        ["allowed", "succeeded", "blocked", "blocked"],
      )
      assert.notInclude(
        JSON.stringify([...events, ...confirmed.events]),
        "private",
      )
    }),
  )

  it.effect(
    "counts only completed attempts and trips before a fourth dispatch",
    () =>
      Effect.gen(function* () {
        const { guard, events } = yield* setup({
          mode: "strict",
          cooldownMs: 800,
        })
        for (let i = 0; i < 3; i++)
          assert.strictEqual(
            yield* Effect.flip(guard.run(read, {}, failure)),
            "private failure",
          )
        assert.deepStrictEqual(
          events
            .filter((e) => e.phase === "failed")
            .map((e) => [e.state, e.failures]),
          [
            ["Ready", 1],
            ["Ready", 2],
            ["Cooling", 3],
          ],
        )
        yield* TestClock.adjust(799)
        assert.include(
          yield* Effect.flip(guard.run(read, {}, unused)),
          "cooling",
        )
        assert.strictEqual(
          yield* guard.run({ origin: "builtin", tool: "ls" }, {}, ok),
          "private response",
        )
        yield* TestClock.adjust(1)
        assert.strictEqual(yield* guard.run(read, {}, ok), "private response")
        assert.strictEqual(events.at(-1)?.failures, 0)
        assert.notInclude(JSON.stringify(events), "private")
      }),
  )

  it.effect(
    "does not hold a lock during approval or let delayed consent through an open circuit",
    () =>
      Effect.gen(function* () {
        const waiting = yield* Deferred.make<void>()
        const approve = yield* Deferred.make<boolean>()
        const { guard, events } = yield* setup({
          mode: "strict",
          approve: ({ params }) =>
            params === fakeParams
              ? Deferred.succeed(waiting, undefined).pipe(
                  Effect.andThen(Deferred.await(approve)),
                )
              : Effect.succeed(true),
        })
        const pending = yield* guard
          .run(write, fakeParams, unused)
          .pipe(Effect.flip, Effect.forkChild)
        yield* Deferred.await(waiting)
        yield* Effect.all(
          Array.from({ length: 3 }, () =>
            Effect.flip(guard.run(write, {}, failure)),
          ),
          { concurrency: "unbounded" },
        )
        yield* Deferred.succeed(approve, true)
        assert.include(yield* Fiber.join(pending), "cooling")
        assert.strictEqual(events.at(-1)?.phase, "blocked")
      }),
  )

  it.effect("preserves an interrupted call and refuses stale approval", () =>
    Effect.gen(function* () {
      let snapshot = defaultSnapshot
      const { guard, events } = yield* setup(
        {
          mode: "strict",
          approve: () =>
            Effect.sync(() => {
              snapshot = { ...defaultSnapshot, version: "new" }
              return true
            }),
        },
        Effect.sync(() => snapshot),
      )
      yield* Effect.flip(guard.run(read, {}, failure))
      const started = yield* Deferred.make<void>()
      const fiber = yield* guard
        .run(read, {}, () =>
          Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Effect.never),
          ),
        )
        .pipe(Effect.forkChild)
      yield* Deferred.await(started)
      yield* Fiber.interrupt(fiber)
      assert.strictEqual(events.at(-1)?.phase, "interrupted")
      assert.strictEqual(events.at(-1)?.failures, 1)
      assert.include(
        yield* Effect.flip(guard.run(write, fakeParams, unused)),
        "policy-changed",
      )
      assert.strictEqual(events.at(-1)?.version, defaultSnapshot.version)
    }),
  )

  it.effect("audits without prompting, while off never consults a policy", () =>
    Effect.gen(function* () {
      const { guard, events } = yield* setup({ mode: "audit", approve: unused })
      assert.strictEqual(
        yield* guard.run(write, fakeParams, ok),
        "private response",
      )
      assert.strictEqual(
        yield* guard.run({ origin: "builtin", tool: "bash" }, {}, ok),
        "private response",
      )
      assert.deepStrictEqual(
        events
          .filter((e) => e.phase === "allowed")
          .map((e) => e.decision.verdict),
        ["approval", "deny"],
      )
      assert.deepStrictEqual(
        events.map((e) => e.sequence),
        [1, 1, 2, 2],
      )
      const off = yield* setup(
        { mode: "off", approve: unused },
        Effect.die("unexpected policy read"),
      )
      assert.strictEqual(
        yield* off.guard.run(write, fakeParams, ok),
        "private response",
      )
      assert.isEmpty(off.events)
    }),
  )

  it.effect("keeps a strict floor and fails closed on evaluation errors", () =>
    Effect.gen(function* () {
      const { guard, events } = yield* setup(
        { mode: "strict" },
        Effect.succeed({
          ...defaultSnapshot,
          policy: {
            route: (req) =>
              req.tool === "ls"
                ? err()
                : Effect.succeed({ verdict: "allow", ruleIds: ["dynamic#0"] }),
            trip: err,
          },
        }),
      )
      for (const tool of ["ls", "bash", "run", "gh"]) {
        assert.include(
          yield* Effect.flip(
            guard.run({ origin: "builtin", tool }, fakeParams, unused),
          ),
          "policy-denied",
        )
      }
      yield* Effect.flip(guard.run(read, {}, failure))
      assert.include(yield* Effect.flip(guard.run(read, {}, unused)), "cooling")
      assert.notInclude(JSON.stringify(events), "private")
    }),
  )
})
