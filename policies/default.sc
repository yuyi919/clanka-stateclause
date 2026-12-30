// REQUEST is classified by the host. A policy may demand stronger controls.
machine ToolPolicy {
  events {
    REQUEST(tool: string, origin: string, risk: string)
    FAILURE(consecutive: number)
    RESET
  }

  ruleset route(event: REQUEST) -> "allow" | "approval" | "deny" {
    | event.risk == "low" => "allow"
    | event.risk == "medium" => "approval"
    | _ => "deny"
  }

  ruleset trip(event: FAILURE) -> boolean {
    | event.consecutive >= 3 => true
    | _ => false
  }

  initial Ready
  state Ready {
    on REQUEST -> match route(event) {
      | "allow" => Allowed
      | "approval" => Pending
      | "deny" => Denied
    }
    on FAILURE [ruleset trip(event)] -> Cooling
  }
  state Allowed { on RESET -> Ready }
  state Pending { on RESET -> Ready }
  state Denied { on RESET -> Ready }
  state Cooling { on RESET -> Ready }
}
