import { assert, describe, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import {
  defaultSnapshot,
  machinePolicy,
  type PolicyRequest,
  PolicyStore,
} from "./Policy.ts"
import {
  implementToolPolicy,
  rulesToolPolicy,
} from "./generated/tool-policy.machine.ts"
import { maxSourceLength, StateClauseRuntime } from "./StateClauseRuntime.ts"

const { source } = defaultSnapshot
const request: PolicyRequest = {
  type: "REQUEST",
  tool: "ls",
  origin: "builtin",
  risk: "low",
}

describe("StateClauseRuntime", () => {
  it.effect(
    "checks all request origins and the third failure before publication",
    () =>
      Effect.gen(function* () {
        const runtime = yield* StateClauseRuntime
        for (const candidate of [
          source.replace(">= 3", ">= 4"),
          ...["builtin", "custom", "mcp"].map((origin) =>
            source.replace(
              '| _ => "deny"',
              '| event.origin == "' +
                origin +
                '" => "approval"\n    | _ => "deny"',
            ),
          ),
        ]) {
          assert.strictEqual(
            (yield* Effect.flip(runtime.compile(candidate))).kind,
            "unsafe",
          )
        }
      }).pipe(Effect.provide(StateClauseRuntime.layer)),
    30_000,
  )

  it.effect(
    "reports a failed audit evaluation without disclosing its error",
    () =>
      Effect.gen(function* () {
        const policy = machinePolicy(implementToolPolicy({}), (event) => {
          if (event.tool === "fixture") throw new Error("private data")
          return rulesToolPolicy.evalRule_routeWithTrace({ context: {}, event })
        })
        const failed = yield* Effect.flip(
          policy.route({ ...request, tool: "fixture" }),
        )
        assert.strictEqual(failed.kind, "evaluation")
        assert.notInclude(failed.message, "private data")
        assert.throws(
          () =>
            machinePolicy(implementToolPolicy({}), () => ({
              value: "unknown",
              matchedArms: [],
            })),
          /ToolPolicy/,
        )
      }),
  )

  it.live(
    "uses the live state's verdict and breaker, including graph-only edits",
    () =>
      Effect.gen(function* () {
        const runtime = yield* StateClauseRuntime
        const edited = source
          .replace('"allow" => Allowed', '"allow" => Denied')
          .replace(" [ruleset trip(event)]", "")
        const policy = yield* runtime.compile(edited)
        const failure = { type: "FAILURE", consecutive: 1 }
        const report = yield* runtime.simulate({
          source: edited,
          traceRules: true,
          steps: [
            { event: { ...request } },
            { event: { type: "RESET" } },
            { event: failure },
          ],
        })
        assert.deepStrictEqual(
          report.trace.map((step) => step.state),
          ["Ready", "Denied", "Ready", "Cooling"],
        )
        assert.deepStrictEqual(report.trace[1]?.rules, [
          { ruleset: "route", value: "allow" },
        ])
        const decision = yield* policy.route(request)
        assert.strictEqual(decision.verdict, "deny")
        assert.deepStrictEqual(decision.ruleIds, [
          "ToolPolicy.Ready.REQUEST->Denied",
        ])
        assert.isTrue(yield* policy.trip(1))
        assert.isTrue(yield* policy.trip(1))
        assert.strictEqual((yield* policy.route(request)).verdict, "deny")
      }).pipe(Effect.provide(StateClauseRuntime.layer)),
    30_000,
  )

  it.live(
    "accepts equivalent host signatures and rejects invalid state protocols",
    () =>
      Effect.gen(function* () {
        const runtime = yield* StateClauseRuntime
        const equivalent = source.replace(
          '"allow" | "approval" | "deny"',
          '"deny" | "allow" | "approval"',
        )
        const policy = yield* runtime.compile(equivalent)
        assert.strictEqual((yield* policy.route(request)).verdict, "allow")
        for (const candidate of [
          source.replace("initial Ready", "initial Denied"),
          source.replace("events {", "events { EXTRA"),
          source.replace("events {", "context { n: number = 0 } events {"),
          source.replace("on RESET -> Ready", "on RESET -> Denied"),
          source.replaceAll("Allowed", "NotAVerdict"),
        ]) {
          assert.isTrue((yield* runtime.validate(candidate)).ok)
          assert.strictEqual(
            (yield* Effect.flip(runtime.compile(candidate))).kind,
            "contract",
          )
        }
      }).pipe(Effect.provide(StateClauseRuntime.layer)),
    30_000,
  )

  it.effect(
    "agrees with the AOT rules on verdict, evidence and the trip boundary",
    () =>
      Effect.gen(function* () {
        const runtime = yield* StateClauseRuntime
        const compiled = yield* runtime.compile(source)
        for (const [risk, verdict] of [
          ["low", "allow"],
          ["medium", "approval"],
          ["high", "deny"],
        ] as const) {
          const event = { ...request, risk }
          const actual = yield* compiled.route(event)
          assert.deepStrictEqual(
            actual,
            yield* defaultSnapshot.policy.route(event),
          )
          assert.strictEqual(actual.verdict, verdict)
          assert.isNotEmpty(actual.ruleIds)
          const report = yield* runtime.evaluate(
            source,
            { context: {}, event },
            "route",
          )
          assert.strictEqual(report.results.route?.value, verdict)
        }
        for (const count of [1, 2, 3, 4]) {
          assert.strictEqual(yield* compiled.trip(count), count >= 3)
          assert.strictEqual(
            yield* defaultSnapshot.policy.trip(count),
            count >= 3,
          )
        }
      }).pipe(Effect.provide(StateClauseRuntime.layer)),
    60_000,
  )

  it.effect(
    "distinguishes valid fragments from installable policy signatures",
    () =>
      Effect.gen(function* () {
        const runtime = yield* StateClauseRuntime
        assert.isFalse((yield* runtime.validate("machine {")).ok)
        for (const fragment of [
          "// no machines",
          source.replace("origin: string", "origin: number"),
          source.replaceAll("route", "reroute"),
          source.replaceAll("trip", "otherTrip"),
          source.replaceAll("RESET", "RETRY"),
          source + "\nmachine Extra { initial Ready state Ready {} }",
        ]) {
          assert.isTrue((yield* runtime.validate(fragment)).ok)
          assert.strictEqual(
            (yield* Effect.flip(runtime.compile(fragment))).kind,
            "contract",
          )
        }
        assert.strictEqual(
          (yield* Effect.flip(runtime.compile("machine {"))).kind,
          "invalid",
        )
        assert.strictEqual(
          (yield* Effect.flip(
            runtime.validate(" ".repeat(maxSourceLength + 1)),
          )).kind,
          "invalid",
        )
      }).pipe(Effect.provide(StateClauseRuntime.layer)),
    60_000,
  )

  it.effect(
    "keeps the built-in store immutable and bounds offline scenarios",
    () =>
      Effect.gen(function* () {
        const store = yield* PolicyStore
        const runtime = yield* StateClauseRuntime
        const before = yield* store.current
        const refused = yield* Effect.flip(
          store.replace({
            source,
            expectedVersion: before.version,
          }),
        )
        assert.strictEqual(refused.kind, "io")
        assert.strictEqual(yield* store.current, before)
        const long = yield* Effect.flip(
          runtime.test({
            source,
            steps: Array.from({ length: 257 }, () => ({
              event: { type: "RESET" },
            })),
          }),
        )
        assert.strictEqual(long.kind, "invalid")
      }).pipe(Effect.provide([PolicyStore.defaults, StateClauseRuntime.layer])),
  )

  it.live(
    "isolates concurrently validated, compiled and replayed documents",
    () =>
      Effect.gen(function* () {
        const runtime = yield* StateClauseRuntime
        const scenarios = Array.from({ length: 12 }, (_, i) => {
          const live = i % 2 === 0
          const draft = live
            ? source
            : source.replace('"allow" => Allowed', '"allow" => Denied')
          return Effect.gen(function* () {
            const initial = { state: "Ready", calls: [] }
            const expected = { state: live ? "Allowed" : "Denied", calls: [] }
            const [checked, compiled, simulated, tested] = yield* Effect.all(
              [
                runtime.validate(draft),
                runtime.compile(draft),
                runtime.simulate({
                  source: draft,
                  steps: [{ event: { ...request } }],
                }),
                runtime.test({
                  source: draft,
                  initial,
                  steps: [{ event: { ...request }, expected }],
                }),
              ],
              { concurrency: "unbounded" },
            )
            assert.isTrue(checked.ok)
            assert.strictEqual(
              (yield* compiled.route(request)).verdict,
              live ? "allow" : "deny",
            )
            assert.deepStrictEqual(simulated.trace, [initial, expected])
            assert.isTrue(tested.ok)
          })
        })
        yield* Effect.all(scenarios, { concurrency: "unbounded" })
      }).pipe(Effect.provide(StateClauseRuntime.layer)),
    30_000,
  )

  it.live(
    "replays in process and reports a mismatched expectation",
    () =>
      Effect.gen(function* () {
        const runtime = yield* StateClauseRuntime
        const event = { type: "FAILURE", consecutive: 3 }
        const initial = { state: "Ready", calls: [] }
        const cooling = { state: "Cooling", calls: [] }
        const replay = yield* runtime.simulate({ source, steps: [{ event }] })
        assert.deepStrictEqual(replay.trace, [initial, cooling])
        const failed = yield* runtime.test({
          source,
          initial,
          steps: [{ event, expected: initial }],
        })
        assert.isFalse(failed.ok)
        assert.strictEqual(failed.error?.code, "assertion-failed")
        assert.strictEqual(failed.error?.step, 1)
      }).pipe(Effect.provide(StateClauseRuntime.layer)),
    90_000,
  )
})
