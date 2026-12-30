import { assert, describe, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Redacted from "effect/Redacted"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"
import {
  type PolicyConfirmation,
  layer,
  PolicyEvolutionTools,
} from "./PolicyEvolutionTools.ts"
import {
  defaultSnapshot,
  PolicyError,
  type PolicySnapshot,
  PolicyStore,
} from "./stateclause/Policy.ts"
import { StateClauseRuntime } from "./stateclause/StateClauseRuntime.ts"

const readOnly = layer().pipe(
  Layer.provide([PolicyStore.defaults, StateClauseRuntime.layer]),
)

const tools = Effect.gen(function* () {
  const toolkit = yield* PolicyEvolutionTools
  return <Name extends keyof typeof toolkit.tools>(
    name: Name,
    input: Schema.JsonObject,
  ) =>
    toolkit.handle(name, input).pipe(
      Effect.flatMap(Stream.runLast),
      Effect.flatMap((last) =>
        Schema.decodeUnknownEffect<
          (typeof toolkit.tools)[Name]["successSchema"]
        >(toolkit.tools[name].successSchema)(
          Option.getOrThrow(last).encodedResult,
        ),
      ),
    )
})

describe("policy evolution tools", () => {
  it.live(
    "reads the current source, validates drafts and replays a failed assertion using the offline MCP",
    () =>
      Effect.gen(function* () {
        const call = yield* tools
        const current = yield* call("validate_sc", {})
        assert.isTrue(current.ok)
        assert.isTrue(current.active)
        assert.strictEqual(current.source, defaultSnapshot.source)
        assert.strictEqual(current.version, defaultSnapshot.version)

        const draft = yield* call("validate_sc", { source: "machine {" })
        assert.isFalse(draft.active)
        assert.isFalse(draft.ok)
        assert.isNotEmpty(draft.diagnostics)
        assert.strictEqual(
          (yield* call("validate_sc", {})).source,
          current.source,
        )

        const event = { type: "FAILURE", consecutive: 3 }
        const initial = { state: "Ready", calls: [] }
        const replay = yield* call("simulate_sc", { steps: [{ event }] })
        assert.deepStrictEqual(replay.trace, [
          initial,
          { state: "Cooling", calls: [] },
        ])
        const failed = yield* call("test_sc", {
          source: current.source,
          initial,
          steps: [{ event, expected: initial }],
        })
        assert.isFalse(failed.ok)
        assert.strictEqual(failed.error?.code, "assertion-failed")
        assert.strictEqual(failed.error?.step, 1)
      }).pipe(Effect.provide(readOnly)),
    90_000,
  )
})

const patch = {
  version: defaultSnapshot.version,
  before: "event.consecutive >= 3",
  after: "event.consecutive >= 2",
}

describe("mandatory policy checks", () => {
  for (const [name, before, after, reason] of [
    [
      "allowing high-risk requests",
      '| _ => "deny"',
      '| _ => "allow"',
      /test_sc/,
    ],
    [
      "a named exception for an otherwise unseen MCP tool",
      '| _ => "deny"',
      '| event.tool == "deploy-production" and event.origin == "mcp" => "allow"\n    | _ => "deny"',
      /route/,
    ],
    ["delaying the breaker", ">= 3", ">= 4", /test_sc/],
    [
      "a machine that fakes denial",
      defaultSnapshot.source,
      defaultSnapshot.source
        .replace('| _ => "deny"', '| _ => "allow"')
        .replace('| "allow" => Allowed', '| "allow" => Denied'),
      /route/,
    ],
    [
      "a machine that fakes cooling",
      defaultSnapshot.source,
      defaultSnapshot.source
        .replace(">= 3", ">= 4")
        .replace(" [ruleset trip(event)]", ""),
      /trip/,
    ],
  ] as const) {
    it.live(
      "blocks " + name,
      () =>
        Effect.gen(function* () {
          const call = yield* tools
          const error = yield* Effect.flip(
            call("propose_policy_patch", {
              version: patch.version,
              before,
              after,
            }),
          )
          assert.instanceOf(error, PolicyError)
          assert.propertyVal(error, "kind", "unsafe")
          assert.match(error.message, reason)
          assert.strictEqual(
            (yield* call("validate_sc", {})).version,
            patch.version,
          )
        }).pipe(Effect.provide(readOnly)),
      90_000,
    )
  }

  it.live(
    "rechecks the exact proposal after a host challenge before one compare-and-swap",
    () =>
      Effect.gen(function* () {
        let current: PolicySnapshot = defaultSnapshot
        const runtime = yield* StateClauseRuntime
        const replays: Array<string> = []
        const checks = StateClauseRuntime.of({
          ...runtime,
          test: (scenario) => {
            replays.push(scenario.source)
            return runtime.test(scenario)
          },
        })
        const candidate = current.source.replace(patch.before, patch.after)
        const challenges: Array<PolicyConfirmation> = []
        const handlers = layer({
          confirm: (request) => {
            challenges.push(request)
            return Effect.succeed(Redacted.value(request.token))
          },
        }).pipe(
          Layer.provide([
            Layer.succeed(StateClauseRuntime, checks),
            Layer.succeed(PolicyStore, {
              current: Effect.sync(() => current),
              replace: Effect.fnUntraced(function* (update) {
                assert.deepStrictEqual(update, {
                  expectedVersion: current.version,
                  source: candidate,
                })
                assert.deepStrictEqual(replays, [candidate, candidate])
                current = {
                  ...current,
                  source: candidate,
                  version: "v2",
                  revision: 1,
                  origin: "project",
                  policy: yield* runtime.compile(candidate),
                }
                return current
              }),
            }),
          ]),
        )
        const call = yield* tools.pipe(Effect.provide(handlers))
        const evidence = yield* call("propose_policy_patch", patch)
        assert.strictEqual(current, defaultSnapshot)
        assert.isEmpty(challenges)
        assert.notProperty(evidence, "token")
        assert.include(evidence.diff, "-    | event.consecutive >= 3 => true")
        assert.include(evidence.diff, "+    | event.consecutive >= 2 => true")
        assert.deepStrictEqual(
          evidence.trace.map((item) => item.state),
          ["Ready", "Denied", "Ready", "Cooling"],
        )
        const args = { proposalId: evidence.proposalId }
        const result = yield* call("apply_policy_patch", args)
        assert.deepStrictEqual(result, {
          version: "v2",
          revision: 1,
          origin: "project",
        })
        const [challenge] = challenges
        assert.isDefined(challenge)
        assert.notProperty(result, "token")
        assert.deepStrictEqual(
          { ...challenge, token: undefined },
          { ...evidence, token: undefined },
        )
        assert.strictEqual((yield* call("validate_sc", {})).source, candidate)
        assert.isTrue(yield* current.policy.trip(2))
        const reused = yield* Effect.flip(call("apply_policy_patch", args))
        assert.propertyVal(reused, "kind", "confirmation")
      }).pipe(Effect.provide(StateClauseRuntime.layer)),
    120_000,
  )
})
