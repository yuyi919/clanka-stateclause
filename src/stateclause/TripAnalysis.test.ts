import { assert, describe, it } from "@effect/vitest"
import { defaultSnapshot } from "./Policy.ts"
import { tripIntervalSamples } from "./TripAnalysis.ts"

const { source } = defaultSnapshot
const trip = (condition: string, declarations = "") =>
  source
    .replace("initial Ready", declarations + "\n  initial Ready")
    .replace("event.consecutive >= 3", condition)

describe("failure interval analysis", () => {
  it("rejects imprecise intermediate results and extra machines", () => {
    for (const draft of [
      trip("event.consecutive >= 9007199254740992"),
      trip("event.consecutive >= (9007199254740991 + 1)"),
      trip("event.consecutive >= (1 / 3)"),
      trip("event.consecutive >= " + "9".repeat(309)),
      source + "\nmachine Extra { initial Ready state Ready {} }",
    ]) {
      assert.isUndefined(tripIntervalSamples(draft))
    }
  })

  it("retains boundaries for shared facts and each distinct predicate argument", () => {
    const declarations = [
      "facts(event: FAILURE) { n = event.consecutive previous = facts.n - 1 }",
      "predicate large(n: number) { n >= 7 }",
    ].join("\n")
    const counts = tripIntervalSamples(
      trip(
        "large(facts.n) or large(facts.previous) or large(facts.n - 10)",
        declarations,
      ),
    )
    assert.includeMembers([...(counts ?? [])], [3, 6, 7, 8, 9, 16, 17, 18])
  })

  it("shares repeated references and fails closed beyond the analysis budget", () => {
    const facts = ["base = 1"]
    for (let i = 1; i <= 16; i++) {
      const previous = i === 1 ? "base" : "level" + (i - 1)
      facts.push("level" + i + " = facts." + previous + " + facts." + previous)
    }
    const shared = trip(
      "event.consecutive >= facts.level16",
      "facts { " + facts.join("\n") + " }",
    )
    assert.include(tripIntervalSamples(shared)!, 65536)
    const wide = source.replace(
      "| _ => false",
      "| event.consecutive >= 5 => true\n".repeat(1200) + "| _ => false",
    )
    assert.isUndefined(tripIntervalSamples(wide))
  })
})
