import { assert, describe, it } from "@effect/vitest"
import { initialTransition, transition } from "xstate"
import { implementToolCircuit } from "./stateclause/generated/tool-circuit.machine.ts"
import {
  implementToolGuardrail,
  rulesToolGuardrail,
} from "./stateclause/generated/tool-guardrail.machine.ts"

const risk = (tool: string, origin: string) =>
  rulesToolGuardrail.evalRule_classify({
    event: { type: "CLASSIFY", tool, origin },
    context: {},
  })

describe("generated tool policy", () => {
  it("distinguishes host registrations from tools with the same public name", () => {
    assert.strictEqual(risk("readFile", "builtin"), "low")
    assert.strictEqual(risk("readFile", "custom"), "medium")
    assert.strictEqual(risk("readFile", "mcp"), "medium")
    assert.strictEqual(risk("unknown", "builtin"), "medium")
    for (const name of [
      "bash",
      "run",
      "gh",
      "subagent",
      "messageAgent",
      "removeFile",
      "fetch",
    ]) {
      assert.strictEqual(risk(name, "builtin"), "high")
    }
  })

  it("cannot approve high risk or escape read-only via a permissive rule", () => {
    const machine = implementToolGuardrail({})
    const [start] = initialTransition(machine)
    const request = (risk: string, readOnly = false, verdict = "allow") =>
      transition(machine, start, {
        type: "REQUEST",
        risk,
        readOnly,
        verdict,
      })[0]
    const pending = request("medium")
    assert.strictEqual(start.value, "Ready")
    assert.strictEqual(pending.value, "Pending")
    assert.strictEqual(
      transition(machine, pending, { type: "APPROVE" })[0].value,
      "Running",
    )
    assert.strictEqual(
      transition(machine, pending, { type: "REJECT" })[0].value,
      "Blocked",
    )
    assert.strictEqual(request("medium", true).value, "Blocked")
    assert.strictEqual(request("high").value, "Blocked")
    assert.strictEqual(request("low", true).value, "Running")
    assert.strictEqual(request("low", false, "deny").value, "Blocked")
    assert.strictEqual(request("low", false, "approval").value, "Pending")
  })

  it("trips after three consecutive failures and ignores pre-cooldown outcomes", () => {
    const circuit = implementToolCircuit({})
    let [state] = initialTransition(circuit)
    const fail = (generation = 0, trip = false) => {
      ;[state] = transition(circuit, state, {
        type: "FAILURE",
        generation,
        trip,
        untilMs: 500,
      })
      return [state.value, state.context.failures] as const
    }
    const success = () => {
      ;[state] = transition(circuit, state, { type: "SUCCESS", generation: 0 })
    }
    const tick = (nowMs: number) => {
      ;[state] = transition(circuit, state, { type: "TICK", nowMs })
      return state.value
    }
    fail()
    success()
    assert.deepStrictEqual(
      [fail(), fail(), fail()],
      [
        ["Ready", 1],
        ["Ready", 2],
        ["Cooling", 3],
      ],
    )
    success()
    assert.strictEqual(tick(499), "Cooling")
    assert.strictEqual(tick(500), "Ready")
    assert.deepStrictEqual(fail(1), ["Ready", 1])
    success()
    assert.deepStrictEqual(fail(), ["Ready", 1])
    assert.deepStrictEqual(fail(1, true), ["Cooling", 2])
  })
})
