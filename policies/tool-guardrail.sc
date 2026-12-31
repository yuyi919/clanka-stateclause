// An admission belongs to one call, including a possible wait for human
// approval. Only host-owned tool registrations determine origin and risk.
machine ToolGuardrail {
  events {
    CLASSIFY(tool: string, origin: string)
    REQUEST(risk: string, verdict: string, readOnly: boolean)
    APPROVE
    REJECT
  }

  ruleset classify(event: CLASSIFY) -> "low" | "medium" | "high" {
    | event.origin != "builtin" => "medium"
    | event.tool == "bash" or event.tool == "run" or event.tool == "gh" => "high"
    | event.tool == "subagent" or event.tool == "messageAgent" => "high"
    | event.tool == "removeFile" or event.tool == "fetch" => "high"
    | event.tool == "readFile" or event.tool == "ls" or event.tool == "rg" => "low"
    | event.tool == "changeDirectory" or event.tool == "sleep" => "low"
    | event.tool == "listTasks" or event.tool == "taskOutput" or event.tool == "waitTasks" => "low"
    | event.tool == "taskComplete" => "low"
    | _ => "medium"
  }

  // A dynamic rule can tighten the built-in decision. It cannot lower it.
  ruleset gate(event: REQUEST) -> "allow" | "approval" | "deny" {
    | event.risk == "high" or event.verdict == "deny" => "deny"
    | event.readOnly and event.risk != "low" => "deny"
    | event.verdict == "approval" or event.risk == "medium" => "approval"
    | event.risk == "low" and event.verdict == "allow" => "allow"
    | _ => "deny"
  }

  initial Ready
  state Ready {
    on REQUEST -> match gate(event) {
      | "allow" => Running
      | "approval" => Pending
      | "deny" => Blocked
    }
  }
  state Pending {
    on APPROVE -> Running
    on REJECT -> Blocked
  }
  final Running
  final Blocked
}

// A circuit outlives an individual call. The host sends completions in
// finish order, keyed by canonical tool and origin, and ticks on admission.
// Older in-flight calls cannot clear a newer generation's failure streak.
machine ToolCircuit {
  context {
    failures: number = 0
    generation: number = 0
    untilMs: number = 0
  }
  events {
    SUCCESS(generation: number)
    FAILURE(generation: number, trip: boolean, untilMs: number)
    TICK(nowMs: number)
  }

  predicate current(n: number, now: number) { n == now }
  predicate exhausted(trip: boolean, count: number) { trip or count >= 2 }
  predicate expired(now: number, until: number) { now >= until }

  initial Ready
  state Ready {
    on SUCCESS [current(event.generation, ctx.generation)] assign { failures = 0 }
    on FAILURE [current(event.generation, ctx.generation) and exhausted(event.trip, ctx.failures)]
      -> Cooling assign { failures = ctx.failures + 1, untilMs = event.untilMs }
    on FAILURE [current(event.generation, ctx.generation)] assign { failures = ctx.failures + 1 }
  }
  state Cooling {
    on TICK [expired(event.nowMs, ctx.untilMs)]
      -> Ready assign { failures = 0, generation = ctx.generation + 1, untilMs = 0 }
  }
}
