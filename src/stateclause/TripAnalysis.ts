import { createStatechartServices } from "@stateclause/compiler"

interface AstNode {
  readonly $type?: string
  readonly [key: string]: unknown
}

interface Affine {
  readonly kind: "affine"
  readonly a: number
  readonly b: number
}

interface NonNumeric {
  readonly kind: "non-numeric"
}

type ValueShape = Affine | NonNumeric

const memoryFileSystem = {
  fileSystemProvider: () => ({
    exists: async () => false,
    existsSync: () => false,
    readFile: async () => {
      throw new Error("Read-only in-memory StateClause parser")
    },
    readFileSync: () => {
      throw new Error("Read-only in-memory StateClause parser")
    },
    readDirectory: async () => [],
    readDirectorySync: () => [],
    stat: async () => {
      throw new Error("Read-only in-memory StateClause parser")
    },
    statSync: () => {
      throw new Error("Read-only in-memory StateClause parser")
    },
  }),
}

let cachedParser:
  | ReturnType<
      typeof createStatechartServices
    >["Statechart"]["parser"]["LangiumParser"]
  | undefined

function getParser() {
  if (!cachedParser) {
    cachedParser = createStatechartServices(memoryFileSystem as never)
      .Statechart.parser.LangiumParser
  }
  return cachedParser
}

const isNode = (value: unknown): value is AstNode =>
  typeof value === "object" && value !== null

function unwrapRule(expr: AstNode): AstNode {
  let current = expr
  while (
    current.$type === "RuleCompareOrMatch" &&
    !current.compOp &&
    !current.isMatch &&
    isNode(current.subject) &&
    current.subject.$type === "Group" &&
    isNode(current.subject.nested)
  ) {
    current = current.subject.nested
  }
  return current
}

function groupValue(group: AstNode): AstNode | undefined {
  if (!isNode(group.nested)) return undefined
  const expr = unwrapRule(group.nested)
  if (
    expr.$type === "RuleCompareOrMatch" &&
    !expr.compOp &&
    !expr.isMatch &&
    isNode(expr.subject)
  ) {
    return expr.subject
  }
  return undefined
}

function numberLiteral(node: unknown): number | undefined {
  if (!isNode(node) || node.$type !== "NumberLiteral") return undefined
  if (typeof node.value !== "number" || !Number.isFinite(node.value))
    return undefined
  return node.negative ? -node.value : node.value
}

interface Env {
  readonly facts: ReadonlyMap<string, AstNode>
  readonly predicates: ReadonlyMap<string, AstNode>
  readonly boundaries: Array<number>
  readonly visiting: Set<string>
}

function recordBoundary(env: Env, value: number): boolean {
  if (!Number.isFinite(value)) return false
  env.boundaries.push(value)
  return true
}

function analyzeValue(
  node: unknown,
  locals: ReadonlyMap<string, ValueShape>,
  env: Env,
): ValueShape | undefined {
  if (!isNode(node)) return undefined
  switch (node.$type) {
    case "LiteralValue": {
      const lit = node.value
      if (isNode(lit) && lit.$type === "NumberLiteral") {
        const value = numberLiteral(lit)
        return value === undefined
          ? undefined
          : { kind: "affine", a: 0, b: value }
      }
      return { kind: "non-numeric" }
    }
    case "NullValue":
      return { kind: "non-numeric" }
    case "Negated": {
      const inner = analyzeValue(node.operand, locals, env)
      if (!inner || inner.kind !== "affine") return undefined
      return { kind: "affine", a: -inner.a, b: -inner.b }
    }
    case "Group": {
      const inner = groupValue(node)
      if (inner) return analyzeValue(inner, locals, env)
      return isNode(node.nested) && analyzeRule(node.nested, locals, env)
        ? { kind: "non-numeric" }
        : undefined
    }
    case "Arithmetic": {
      const left = analyzeValue(node.left, locals, env)
      const right = analyzeValue(node.right, locals, env)
      if (!left || !right || left.kind !== "affine" || right.kind !== "affine")
        return undefined
      switch (node.op) {
        case "+":
          return { kind: "affine", a: left.a + right.a, b: left.b + right.b }
        case "-":
          return { kind: "affine", a: left.a - right.a, b: left.b - right.b }
        case "*":
          if (left.a === 0)
            return {
              kind: "affine",
              a: right.a * left.b,
              b: right.b * left.b,
            }
          if (right.a === 0)
            return {
              kind: "affine",
              a: left.a * right.b,
              b: left.b * right.b,
            }
          // Non-linear in event.consecutive: fail closed.
          return undefined
        case "/":
          if (right.a === 0 && right.b !== 0)
            return {
              kind: "affine",
              a: left.a / right.b,
              b: left.b / right.b,
            }
          // Variable divisor or division by zero: fail closed.
          return undefined
        default:
          return undefined
      }
    }
    case "PureGuardCall":
    case "CallOrPathValue": {
      const path = typeof node.path === "string" ? node.path : ""
      if (node.isCall || node.$type === "PureGuardCall") {
        const pred = env.predicates.get(path)
        if (!pred || !isNode(pred.body)) return undefined
        const key = `pred:${path}`
        if (env.visiting.has(key)) return undefined
        const rawArgs = Array.isArray(node.args) ? node.args : []
        const rawParams = Array.isArray(pred.params) ? pred.params : []
        if (rawArgs.length !== rawParams.length) return undefined
        const nextLocals = new Map<string, ValueShape>()
        for (let i = 0; i < rawParams.length; i++) {
          const param = rawParams[i]
          if (!isNode(param) || typeof param.name !== "string") return undefined
          const arg = analyzeValue(rawArgs[i], locals, env)
          if (!arg) return undefined
          nextLocals.set(param.name, arg)
        }
        env.visiting.add(key)
        const ok = analyzeRule(pred.body, nextLocals, env)
        env.visiting.delete(key)
        return ok ? { kind: "non-numeric" } : undefined
      }
      if (locals.has(path)) return locals.get(path)
      if (path === "event.consecutive") return { kind: "affine", a: 1, b: 0 }
      if (path === "event.type") return { kind: "non-numeric" }
      if (path.startsWith("facts.")) {
        const factName = path.slice("facts.".length)
        const fact = env.facts.get(factName)
        if (!fact || !isNode(fact.expr)) return undefined
        const key = `fact:${factName}`
        if (env.visiting.has(key)) return undefined
        env.visiting.add(key)
        const expr = unwrapRule(fact.expr)
        let result: ValueShape | undefined
        if (
          expr.$type === "RuleCompareOrMatch" &&
          !expr.compOp &&
          !expr.isMatch &&
          isNode(expr.subject)
        ) {
          result = analyzeValue(expr.subject, new Map(), env)
        } else if (analyzeRule(expr, new Map(), env)) {
          result = { kind: "non-numeric" }
        }
        env.visiting.delete(key)
        return result
      }
      return undefined
    }
    default:
      return undefined
  }
}

function analyzePattern(
  pattern: unknown,
  subject: ValueShape | "event",
  locals: Map<string, ValueShape>,
  env: Env,
): boolean {
  if (!isNode(pattern)) return false
  switch (pattern.$type) {
    case "WildcardPattern":
      return true
    case "LiteralPattern": {
      if (pattern.isNull) return true
      const value = numberLiteral(pattern.value)
      if (value === undefined) return true
      if (subject !== "event" && subject.kind === "affine") {
        if (subject.a !== 0) {
          return recordBoundary(env, (value - subject.b) / subject.a)
        }
      }
      return true
    }
    case "RecordPattern": {
      if (subject !== "event") return false
      const fields = Array.isArray(pattern.fields) ? pattern.fields : []
      for (const field of fields) {
        if (!isNode(field) || typeof field.name !== "string") return false
        const fieldSubject: ValueShape =
          field.name === "consecutive"
            ? { kind: "affine", a: 1, b: 0 }
            : { kind: "non-numeric" }
        if (field.pattern) {
          if (!analyzePattern(field.pattern, fieldSubject, locals, env))
            return false
        } else {
          locals.set(field.name, fieldSubject)
        }
      }
      return true
    }
    case "ConstructorPattern": {
      const path = typeof pattern.path === "string" ? pattern.path : ""
      const args = Array.isArray(pattern.args) ? pattern.args : []
      // Bare identifier in pattern position binds the subject value.
      if (
        path &&
        !path.includes(".") &&
        args.length === 0 &&
        subject !== "event"
      ) {
        locals.set(path, subject)
        return true
      }
      return args.length === 0
    }
    default:
      return false
  }
}

function analyzeRule(
  node: unknown,
  locals: ReadonlyMap<string, ValueShape>,
  env: Env,
): boolean {
  if (!isNode(node)) return false
  const expr = unwrapRule(node)
  switch (expr.$type) {
    case "RulesetGuard":
      // The public contract admits only trip on FAILURE. Its arms are
      // partitioned separately, including all their facts and predicates.
      return isNode(expr.ruleset) && expr.ruleset.$refText === "trip"
    case "GuardBinaryExpr":
    case "RuleBinaryExpr":
      return (
        analyzeRule(expr.left, locals, env) &&
        analyzeRule(expr.right, locals, env)
      )
    case "GuardGroup":
    case "GuardUnaryNot":
    case "RuleUnaryNot":
      return analyzeRule(expr.operand, locals, env)
    case "RuleCompareOrMatch": {
      if (expr.isMatch) {
        const subject: ValueShape | "event" | undefined =
          isNode(expr.subject) &&
          expr.subject.$type === "CallOrPathValue" &&
          !expr.subject.isCall &&
          expr.subject.path === "event"
            ? "event"
            : analyzeValue(expr.subject, locals, env)
        if (!subject) return false
        const nextLocals = new Map(locals)
        if (!analyzePattern(expr.pattern, subject, nextLocals, env))
          return false
        if (expr.whereClause) {
          return analyzeRule(expr.whereClause, nextLocals, env)
        }
        return true
      }
      if (expr.compOp && expr.right) {
        const left = analyzeValue(expr.subject, locals, env)
        const right = analyzeValue(expr.right, locals, env)
        if (!left || !right) return false
        if (left.kind === "affine" && right.kind === "affine") {
          const da = left.a - right.a
          const db = right.b - left.b
          if (da !== 0) {
            return recordBoundary(env, db / da)
          }
        }
        return true
      }
      return analyzeValue(expr.subject, locals, env) !== undefined
    }
    default:
      return analyzeValue(expr, locals, env) !== undefined
  }
}

/**
 * Partition integer failure counts on `[minCount, +∞)` using the parsed
 * StateClause AST for `ToolPolicy.trip` and Ready's FAILURE transitions.
 *
 * Returns a complete set of integer sample points covering every comparison
 * boundary and every open interval on `[minCount, +∞)`, or `undefined` when
 * the policy cannot be statically partitioned (e.g. non-linear arithmetic or
 * parse failure), so callers fail closed.
 */
export function tripIntervalSamples(
  source: string,
  minCount = 3,
): ReadonlyArray<number> | undefined {
  const parsed = getParser().parse(source)
  if (parsed.lexerErrors.length > 0 || parsed.parserErrors.length > 0) {
    return undefined
  }
  const model = parsed.value as AstNode
  const machines = Array.isArray(model.machines) ? model.machines : []
  const machine = machines.find(
    (m): m is AstNode => isNode(m) && m.name === "ToolPolicy",
  )
  if (!machine) return undefined
  const rulesets = Array.isArray(machine.rulesets) ? machine.rulesets : []
  const trip = rulesets.find(
    (r): r is AstNode => isNode(r) && r.name === "trip",
  )
  if (!trip || !Array.isArray(trip.arms)) return undefined

  const facts = new Map<string, AstNode>()
  const factsSections = Array.isArray(machine.factsSections)
    ? machine.factsSections
    : []
  for (const section of factsSections) {
    if (!isNode(section) || !Array.isArray(section.facts)) continue
    for (const fact of section.facts) {
      if (isNode(fact) && typeof fact.name === "string") {
        facts.set(fact.name, fact)
      }
    }
  }

  const predicates = new Map<string, AstNode>()
  const rawPredicates = Array.isArray(machine.predicates)
    ? machine.predicates
    : []
  for (const pred of rawPredicates) {
    if (isNode(pred) && typeof pred.name === "string") {
      predicates.set(pred.name, pred)
    }
  }

  const env: Env = {
    facts,
    predicates,
    boundaries: [],
    visiting: new Set(),
  }

  // A transition can qualify trip with a predicate whose numeric boundaries
  // never occur inside the ruleset. Include each such guard in the partition.
  const ready = Array.isArray(machine.states)
    ? machine.states.find((state) => isNode(state) && state.name === "Ready")
    : undefined
  if (!isNode(ready) || !Array.isArray(ready.transitions)) return undefined
  for (const edge of ready.transitions) {
    if (!isNode(edge) || edge.$type !== "EventTransition") continue
    const events = [
      edge.event,
      ...(Array.isArray(edge.additionalEvents) ? edge.additionalEvents : []),
    ]
    if (!events.some((event) => isNode(event) && event.$refText === "FAILURE"))
      continue
    const body = edge.body
    if (
      !isNode(body) ||
      (body.guard && !analyzeRule(body.guard, new Map(), env))
    )
      return undefined
  }

  for (const arm of trip.arms) {
    if (!isNode(arm)) return undefined
    const locals = new Map<string, ValueShape>()
    if (arm.eventPattern) {
      if (!analyzePattern(arm.eventPattern, "event", locals, env)) {
        return undefined
      }
      if (arm.whereClause && !analyzeRule(arm.whereClause, locals, env)) {
        return undefined
      }
    } else if (!arm.wildcard) {
      if (!arm.condition || !analyzeRule(arm.condition, locals, env)) {
        return undefined
      }
    }
    if (arm.result && !analyzeRule(arm.result, locals, env)) {
      return undefined
    }
  }

  const samples = new Set<number>([minCount])
  for (const boundary of env.boundaries) {
    for (const candidate of [
      Math.floor(boundary) - 1,
      Math.floor(boundary),
      Math.ceil(boundary),
      Math.ceil(boundary) + 1,
    ]) {
      if (Number.isSafeInteger(candidate) && candidate >= minCount) {
        samples.add(candidate)
      }
    }
  }
  let maxSample = minCount
  for (const value of samples) {
    if (value > maxSample) maxSample = value
  }
  if (Number.isSafeInteger(maxSample + 1)) {
    samples.add(maxSample + 1)
  }
  return [...samples].toSorted((a, b) => a - b)
}
