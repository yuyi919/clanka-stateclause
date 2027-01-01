import { assert, describe, it } from "@effect/vitest"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Redacted from "effect/Redacted"
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"
import * as Tool from "effect/ai/Tool"
import * as TestClock from "effect/testing/TestClock"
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
import {
  Simulation,
  StateClauseRuntime,
} from "./stateclause/StateClauseRuntime.ts"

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
    "reads the current source, validates drafts and replays a failed assertion in process",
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
        const incompatible = yield* call("validate_sc", {
          source: current.source.replace("origin: string", "origin: number"),
        })
        assert.isFalse(incompatible.ok)
        assert.isNotEmpty(incompatible.diagnostics)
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
        const detailed = yield* call("simulate_sc", {
          steps: [{ event }],
          traceRules: true,
        })
        assert.deepStrictEqual(detailed.trace[1]?.rules, [
          { ruleset: "trip", value: true },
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
  it.live(
    "uses only reachable request literals and refuses excess coverage before replay",
    () =>
      Effect.gen(function* () {
        const runtime = yield* StateClauseRuntime
        let replays = 0
        const names = new Set<string>()
        const checked = StateClauseRuntime.of({
          ...runtime,
          test: (scenario) => {
            replays++
            for (const { event } of scenario.steps) {
              if (
                typeof event === "object" &&
                event !== null &&
                "tool" in event &&
                typeof event.tool === "string"
              )
                names.add(event.tool)
            }
            return runtime.test(scenario)
          },
        })
        const call = yield* tools.pipe(
          Effect.provide(
            layer().pipe(
              Layer.provide([
                PolicyStore.defaults,
                Layer.succeed(StateClauseRuntime, checked),
              ]),
            ),
          ),
        )
        const source = defaultSnapshot.source
          .replace(
            "ruleset route",
            'facts { label = "queue" }\n  predicate known(name: string) { name == "sc\\u0061n" }\n  ruleset route',
          )
          .replace(
            '| _ => "deny"',
            '| known(event.tool) or event.tool == facts.label => "deny"\n    | _ => "deny"',
          )
          .replace("state Ready {", 'state Ready { tags "display-only"')
        assert.isTrue((yield* call("test_sc", { source })).ok)
        assert.isTrue(names.has("queue"))
        // Use the actual Langium value at this compiler pin.
        assert.isTrue(names.has("scu0061n"))
        assert.isFalse(names.has("display-only"))
        assert.strictEqual(replays, 1)
        const extra = Array.from(
          { length: 90 },
          (_, i) => '| event.tool == "tool' + i + '" => "deny"',
        ).join("\n")
        const oversized = defaultSnapshot.source.replace(
          '| _ => "deny"',
          extra + '\n    | _ => "deny"',
        )
        const error = yield* Effect.flip(call("test_sc", { source: oversized }))
        assert.propertyVal(error, "kind", "unsafe")
        assert.strictEqual(replays, 1)
      }).pipe(Effect.provide(StateClauseRuntime.layer)),
    30_000,
  )

  it.live(
    "bounds source replays and keeps completed decision pairs on a work limit",
    () =>
      Effect.gen(function* () {
        const runtime = yield* StateClauseRuntime
        const checked: Array<string> = []
        const limited = StateClauseRuntime.of({
          ...runtime,
          test: ({ initial, steps }) => {
            const pairs = steps.slice(0, 4)
            for (const step of pairs.filter((_, index) => index % 2 === 0))
              checked.push(JSON.stringify(step.event))
            const trace = observations([
              initial,
              ...pairs.map((step) => step.expected),
            ])
            return Effect.succeed({
              machineName: "ToolPolicy",
              ok: false,
              error: {
                code: "step-limit",
                message: "work limit",
                step: trace.length,
              },
              diagnostics: [],
              trace,
            })
          },
        })
        const call = yield* tools.pipe(
          Effect.provide(
            layer().pipe(
              Layer.provide([
                PolicyStore.defaults,
                Layer.succeed(StateClauseRuntime, limited),
              ]),
            ),
          ),
        )
        const failure = yield* Effect.flip(call("test_sc", {}))
        assert.propertyVal(failure, "kind", "unsafe")
        assert.match(failure.message, /budget/)
        assert.lengthOf(checked, 12)
        assert.strictEqual(new Set(checked).size, checked.length)
      }).pipe(Effect.provide(StateClauseRuntime.layer)),
    30_000,
  )

  it.live(
    "rejects invalid and incompatible sources before issuing an ID",
    () =>
      Effect.gen(function* () {
        const call = yield* tools
        for (const [after, kind] of [
          ["machine {", "invalid"],
          ["// no machine", "contract"],
        ] as const) {
          const failed = yield* Effect.flip(
            call("propose_policy_patch", {
              version: patch.version,
              before: defaultSnapshot.source,
              after,
            }),
          )
          assert.propertyVal(failed, "kind", kind)
        }
      }).pipe(Effect.provide(readOnly)),
    60_000,
  )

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
      "unverifiable numeric intermediates",
      ">= 3",
      ">= 3 and (9007199254740991 + 1) > 0",
      /trip/,
    ],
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
    [
      "an origin-specific allow arm hidden behind a Denied state",
      defaultSnapshot.source,
      defaultSnapshot.source
        .replace(
          '| _ => "deny"',
          '| event.tool == "deploy" and event.origin == "mcp" => "allow"\n    | _ => "deny"',
        )
        .replace('| "allow" => Allowed', '| "allow" => Denied'),
      /route/,
    ],
    [
      "a predicate that skips cooling only at a boundary outside the trip ruleset",
      defaultSnapshot.source,
      defaultSnapshot.source
        .replace(
          "initial Ready",
          "predicate skip(n: number) { n == 47 }\n  initial Ready",
        )
        .replace(
          "[ruleset trip(event)]",
          "[ruleset trip(event) and not skip(event.consecutive)]",
        ),
      /trip/,
    ],
    [
      "skipping the sixth consecutive failure",
      "| event.consecutive >= 3 => true",
      "| event.consecutive == 6 => false\n    | event.consecutive >= 3 => true",
      /trip/,
    ],
    [
      "an upper-bounded breaker rule",
      "| event.consecutive >= 3 => true",
      "| event.consecutive >= 3 and event.consecutive < 100 => true",
      /trip/,
    ],
    [
      "an arithmetic exception in trip",
      "| event.consecutive >= 3 => true",
      "| event.consecutive * 2 == 12 => false\n    | event.consecutive >= 3 => true",
      /trip/,
    ],
    [
      "non-linear arithmetic in trip (fail closed)",
      "| event.consecutive >= 3 => true",
      "| event.consecutive * event.consecutive == 36 => false\n    | event.consecutive >= 3 => true",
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
    "checks every batch of rule observations and returns a short review trace",
    () =>
      Effect.gen(function* () {
        const call = yield* tools
        const extras = Array.from(
          { length: 40 },
          (_, i) => '| event.tool == "tool' + i + '" => "deny"',
        ).join("\n    ")
        const source = defaultSnapshot.source.replace(
          '| _ => "deny"',
          extras + '\n    | _ => "deny"',
        )
        const report = yield* call("test_sc", { source })
        assert.isTrue(report.ok)
        assert.deepStrictEqual(
          report.trace.map((item) => item.state),
          ["Ready", "Denied", "Ready", "Cooling"],
        )
        const masked = source
          .replace(
            '"tool39" => "deny"',
            '"tool39" and event.origin == "mcp" => "allow"',
          )
          .replace('| "allow" => Allowed', '| "allow" => Denied')
        const error = yield* Effect.flip(call("test_sc", { source: masked }))
        assert.propertyVal(error, "kind", "unsafe")
      }).pipe(Effect.provide(readOnly)),
    30_000,
  )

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

const observations = Schema.decodeUnknownSync(Simulation.fields.trace)

// Isolate timing, failure and concurrency cases from the real compiler and
// in-process replays above. The toolkit still decodes and encodes every call.
const fixture = Effect.fnUntraced(function* (
  options: {
    readonly confirm?: (
      challenge: PolicyConfirmation,
    ) => Effect.Effect<string | undefined, unknown>
    readonly rejectSecondCheck?: boolean
    readonly rejectWrite?: boolean
    readonly onFirstTest?: Effect.Effect<void>
  } = {},
) {
  let current: PolicySnapshot = { ...defaultSnapshot }
  let writes = 0
  let tests = 0
  const runtime = StateClauseRuntime.of({
    validate: () =>
      Effect.succeed({
        ok: true,
        machineName: "ToolPolicy",
        diagnostics: [],
        warningCount: 0,
        errorCount: 0,
      }),
    compile: () => Effect.succeed(defaultSnapshot.policy),
    test: ({ initial, steps }) =>
      Effect.sync(() => ({
        ok: !(++tests === 2 && options.rejectSecondCheck),
        machineName: "ToolPolicy",
        trace: observations([initial, ...steps.map((step) => step.expected)]),
        diagnostics: [],
      })).pipe(
        Effect.tap(() =>
          tests === 1 && options.onFirstTest
            ? options.onFirstTest
            : Effect.void,
        ),
      ),
    simulate: () => Effect.die("unexpected simulation"),
    evaluate: () => Effect.die("unexpected evaluation"),
  })
  const store = PolicyStore.of({
    current: Effect.sync(() => current),
    replace: Effect.fnUntraced(function* (update) {
      if (options.rejectWrite || update.expectedVersion !== current.version)
        return yield* new PolicyError({ kind: "conflict", message: "conflict" })
      writes++
      current = { ...current, source: update.source, version: "v2" }
      return current
    }),
  })
  const call = yield* tools.pipe(
    Effect.provide(
      layer(options).pipe(
        Layer.provide([
          Layer.succeed(PolicyStore, store),
          Layer.succeed(StateClauseRuntime, runtime),
        ]),
      ),
    ),
  )
  const propose = call("propose_policy_patch", patch)
  const apply = (proposalId: string) =>
    call("apply_policy_patch", { proposalId })
  return {
    call,
    propose,
    apply,
    writes: () => writes,
    tests: () => tests,
    change: (next: Partial<PolicySnapshot>) => {
      Object.assign(current, next)
    },
  }
})

const approved = (request: PolicyConfirmation) =>
  Effect.succeed(Redacted.value(request.token))

describe("host confirmation", () => {
  it.effect(
    "makes an invalid override visible and refuses to review or commit the fallback",
    () =>
      Effect.gen(function* () {
        const f = yield* fixture({
          confirm: () => Effect.die("unexpected prompt"),
        })
        const pending = yield* f.propose
        f.change({ issues: ["bad override"], unavailable: "project" })
        const checked = yield* f.call("validate_sc", {})
        assert.isFalse(checked.active)
        assert.propertyVal(checked, "unavailable", "project")
        for (const error of [
          yield* Effect.flip(f.propose),
          yield* Effect.flip(f.apply(pending.proposalId)),
        ]) {
          assert.propertyVal(error, "kind", "conflict")
          assert.match(error.message, /repair/i)
        }
        assert.strictEqual(f.writes(), 0)
        assert.strictEqual(f.tests(), 1)
      }),
  )

  it.effect(
    "declines stale or timed out prompts and burns interrupted challenges",
    () =>
      Effect.gen(function* () {
        for (const outcome of ["stale", "expired", "interrupted"]) {
          const started = yield* Deferred.make<void>()
          const reply = yield* Deferred.make<void>()
          const f = yield* fixture({
            confirm: (challenge) =>
              Effect.gen(function* () {
                yield* Deferred.succeed(started, undefined)
                yield* Deferred.await(reply)
                return Redacted.value(challenge.token)
              }),
          })
          const { proposalId } = yield* f.propose
          const attempt = yield* Effect.forkChild(f.apply(proposalId))
          yield* Deferred.await(started)
          if (outcome === "interrupted") {
            yield* Fiber.interrupt(attempt)
          } else {
            if (outcome === "stale") {
              f.change({ version: "changed" })
              yield* Deferred.succeed(reply, undefined)
            } else {
              yield* TestClock.adjust("5 minutes")
            }
            const failed = yield* Effect.flip(Fiber.join(attempt))
            assert.propertyVal(
              failed,
              "kind",
              outcome === "stale" ? "conflict" : "confirmation",
            )
          }
          yield* Effect.flip(f.apply(proposalId))
          assert.strictEqual(f.writes(), 0)
        }
      }),
  )

  it.effect(
    "rejects stale, ambiguous, unchanged, malformed and caller-controlled patches",
    () =>
      Effect.gen(function* () {
        const f = yield* fixture({ confirm: approved })
        for (const input of [
          { ...patch, version: "old" },
          { ...patch, before: "" },
          { ...patch, before: "event" },
          { ...patch, before: "missing" },
          { ...patch, after: patch.before },
          { ...patch, after: "bad \ud800" },
          { ...patch, steps: [] },
          { ...patch, target: "user" },
          { source: "anything" },
        ]) {
          yield* Effect.flip(f.call("propose_policy_patch", input))
        }
        assert.strictEqual(f.tests(), 0)
        const proposal = yield* f.propose
        for (const extra of [
          { token: "yes" },
          { source: "unreviewed" },
          { confirmed: true },
        ]) {
          yield* Effect.flip(
            f.call("apply_policy_patch", {
              proposalId: proposal.proposalId,
              ...extra,
            }),
          )
        }
        assert.strictEqual(f.writes(), 0)
      }),
  )

  it.effect(
    "requires a trusted host, masks callback failures and consumes each attempted challenge",
    () =>
      Effect.gen(function* () {
        for (const options of [
          {},
          { confirm: () => Effect.undefined },
          { confirm: () => Effect.succeed("yes") },
          {
            confirm: () => {
              throw new Error("private")
            },
          },
          {
            confirm: (challenge: PolicyConfirmation) =>
              Effect.fail("private " + Redacted.value(challenge.token)),
          },
          { confirm: () => Effect.die("private") },
        ]) {
          const f = yield* fixture(options)
          const { proposalId } = yield* f.propose
          const error = yield* Effect.flip(f.apply(proposalId))
          assert.propertyVal(error, "kind", "confirmation")
          assert.notInclude(error.message, "private")
          yield* Effect.flip(f.apply(proposalId))
          assert.strictEqual(f.writes(), 0)
        }
      }),
  )

  it.effect(
    "expires proposals, rejects a previous token and isolates each host session",
    () =>
      Effect.gen(function* () {
        let previous: string | undefined
        const f = yield* fixture({
          confirm: (challenge) => {
            const answer = previous
            previous = Redacted.value(challenge.token)
            return Effect.succeed(answer)
          },
        })
        const old = yield* f.propose
        yield* TestClock.adjust("5 minutes")
        yield* Effect.flip(f.apply(old.proposalId))
        assert.isUndefined(previous)
        const first = yield* f.propose
        yield* Effect.flip(f.apply(first.proposalId))
        const token = previous
        assert.isDefined(token)
        const next = yield* f.propose
        const other = yield* fixture({ confirm: approved })
        yield* Effect.flip(other.apply(next.proposalId))
        yield* Effect.flip(f.apply(next.proposalId))
        assert.notEqual(previous, token)
        assert.strictEqual(f.writes(), 0)
        assert.strictEqual(other.writes(), 0)
      }),
  )

  it.effect(
    "refuses a changed snapshot, a failed recheck and a lost final compare-and-swap",
    () =>
      Effect.gen(function* () {
        for (const change of [
          { version: "v2" },
          { revision: 1 },
          { source: "changed" },
          { origin: "user" },
        ] as const) {
          const f = yield* fixture({ confirm: approved })
          const { proposalId } = yield* f.propose
          f.change(change)
          assert.propertyVal(
            yield* Effect.flip(f.apply(proposalId)),
            "kind",
            "conflict",
          )
          assert.strictEqual(f.writes(), 0)
        }
        for (const [options, kind] of [
          [{ rejectSecondCheck: true }, "unsafe"],
          [{ rejectWrite: true }, "conflict"],
        ] as const) {
          const f = yield* fixture({ ...options, confirm: approved })
          const { proposalId } = yield* f.propose
          assert.propertyVal(
            yield* Effect.flip(f.apply(proposalId)),
            "kind",
            kind,
          )
          assert.strictEqual(f.tests(), 2)
          assert.strictEqual(f.writes(), 0)
        }
      }),
  )

  it.effect(
    "escapes the diff, replaces literally and permits only one concurrent apply",
    () =>
      Effect.gen(function* () {
        let confirmations = 0
        const f = yield* fixture({
          confirm: (challenge) => {
            confirmations++
            assert.include(challenge.diff, "\\u001b[2J")
            assert.include(challenge.diff, "\\u202e")
            assert.notInclude(challenge.diff, "\u001b")
            return approved(challenge)
          },
        })
        const replaced = yield* f.propose
        const after = "event.consecutive >= 2 => true // $& \u001b[2J\u202e"
        const proposal = yield* f.call("propose_policy_patch", {
          version: patch.version,
          before: "event.consecutive >= 3 => true",
          after,
        })
        yield* Effect.flip(f.apply(replaced.proposalId))
        const apply = Effect.result(f.apply(proposal.proposalId))
        const results = yield* Effect.all([apply, apply], { concurrency: 2 })
        assert.strictEqual(results.filter(Result.isSuccess).length, 1)
        assert.strictEqual(confirmations, 1)
        assert.strictEqual(f.writes(), 1)
        assert.include((yield* f.call("validate_sc", {})).source, after)
      }),
  )
})

describe("patch tool schema and in-flight confirmation isolation", () => {
  it.effect(
    "refuses an overlapping proposal without replacing the one being checked",
    () =>
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const f = yield* fixture({
          confirm: approved,
          onFirstTest: Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
          ),
        })
        const first = yield* Effect.forkChild(f.propose)
        yield* Deferred.await(started)
        const second = yield* Effect.result(f.propose)
        yield* Deferred.succeed(release, undefined)
        const proposal = yield* Fiber.join(first)
        assert.isTrue(Result.isFailure(second))
        if (Result.isFailure(second))
          assert.propertyVal(second.failure, "kind", "conflict")
        yield* f.apply(proposal.proposalId)
        assert.strictEqual(f.writes(), 1)
      }),
  )

  it("exposes required fields and additionalProperties: false via Tool.getJsonSchema", () => {
    const proposeSchema = Tool.getJsonSchema(
      PolicyEvolutionTools.tools.propose_policy_patch,
    ) as Record<string, unknown>
    assert.strictEqual(proposeSchema.type, "object")
    assert.strictEqual(proposeSchema.additionalProperties, false)
    assert.deepStrictEqual(proposeSchema.required, [
      "version",
      "before",
      "after",
    ])
    assert.hasAllKeys(proposeSchema.properties as Record<string, unknown>, [
      "version",
      "before",
      "after",
    ])

    const applySchema = Tool.getJsonSchema(
      PolicyEvolutionTools.tools.apply_policy_patch,
    ) as Record<string, unknown>
    assert.strictEqual(applySchema.type, "object")
    assert.strictEqual(applySchema.additionalProperties, false)
    assert.deepStrictEqual(applySchema.required, ["proposalId"])
    assert.hasAllKeys(applySchema.properties as Record<string, unknown>, [
      "proposalId",
    ])
  })

  it.effect(
    "keeps an in-flight confirmation isolated when a newer proposal is created",
    () =>
      Effect.gen(function* () {
        const firstInFlight = yield* Deferred.make<void>()
        const releaseFirst = yield* Deferred.make<void>()
        let confirmCalls = 0
        const f = yield* fixture({
          confirm: (challenge) =>
            Effect.gen(function* () {
              confirmCalls++
              if (confirmCalls === 1) {
                yield* Deferred.succeed(firstInFlight, undefined)
                yield* Deferred.await(releaseFirst)
              }
              return Redacted.value(challenge.token)
            }),
        })

        const first = yield* f.propose
        const applyFirst = yield* Effect.forkChild(f.apply(first.proposalId))
        yield* Deferred.await(firstInFlight)

        // Creating a second proposal while the first is awaiting host
        // confirmation does not cancel or replace the in-flight confirmation.
        const second = yield* f.call("propose_policy_patch", {
          ...patch,
          after: "event.consecutive >= 1",
        })
        yield* Deferred.succeed(releaseFirst, undefined)
        const applied = yield* Fiber.join(applyFirst)
        assert.strictEqual(applied.version, "v2")
        assert.strictEqual(f.writes(), 1)

        // Once the first proposal commits a new version, applying the second
        // fails with conflict rather than overwriting the newer snapshot.
        const staleSecond = yield* Effect.flip(f.apply(second.proposalId))
        assert.propertyVal(staleSecond, "kind", "conflict")
        assert.strictEqual(f.writes(), 1)
      }),
  )
})
