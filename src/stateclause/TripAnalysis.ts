import {
  createStatechartServices,
  type FactDecl,
  type Guard,
  type Literal,
  type Machine,
  type Model,
  type Pattern,
  type PredicateDecl,
  type RuleExpr,
  type ValueExpr,
} from "@stateclause/compiler"
import * as Predicate from "effect/Predicate"
import { maxSourceLength } from "./StateClauseRuntime.ts"

const unavailable = (): never => {
  throw new Error("Read-only in-memory StateClause parser")
}

const memoryFileSystem = {
  fileSystemProvider: () => ({
    exists: async () => false,
    existsSync: () => false,
    readFile: unavailable,
    readFileSync: unavailable,
    readBinary: unavailable,
    readBinarySync: unavailable,
    readDirectory: async () => [],
    readDirectorySync: () => [],
    stat: unavailable,
    statSync: unavailable,
  }),
}

let parser:
  | ReturnType<
      typeof createStatechartServices
    >["Statechart"]["parser"]["LangiumParser"]
  | undefined

type Affine = { readonly a: number; readonly b: number }
type Shape = Affine | "other" | "event"
type Locals = ReadonlyMap<string, Shape>
const empty: Locals = new Map()
const count: Affine = { a: 1, b: 0 }

const unprovable = Symbol("unprovable")

// Keep each intermediate exact, including terms that later cancel out.
// A linear function takes its extrema at the two endpoints. Checking zero
// and MAX_SAFE_INTEGER covers the host's entire nonnegative count domain.
function affine(a: number, b: number): Affine {
  if (
    !Number.isSafeInteger(a) ||
    !Number.isSafeInteger(b) ||
    !Number.isSafeInteger(a * Number.MAX_SAFE_INTEGER + b)
  )
    throw unprovable
  return { a, b }
}

function arithmetic(op: string, left: Shape, right: Shape): Affine {
  if (typeof left !== "object" || typeof right !== "object") throw unprovable
  switch (op) {
    case "+":
      return affine(left.a + right.a, left.b + right.b)
    case "-":
      return affine(left.a - right.a, left.b - right.b)
    case "*":
      if (left.a === 0) return affine(right.a * left.b, right.b * left.b)
      if (right.a === 0) return affine(left.a * right.b, left.b * right.b)
      break
    case "/":
      if (
        right.a === 0 &&
        right.b !== 0 &&
        left.a % right.b === 0 &&
        left.b % right.b === 0
      )
        return affine(left.a / right.b, left.b / right.b)
  }
  throw unprovable
}

const literal = (value: Literal | undefined): Shape =>
  value?.$type === "NumberLiteral"
    ? affine(0, value.negative ? -value.value : value.value)
    : "other"

class Analysis {
  readonly facts = new Map<string, FactDecl>()
  readonly predicates = new Map<string, PredicateDecl>()
  readonly boundaries = new Set<number>()
  readonly memo = new Map<string, Shape>()
  readonly visiting = new Set<string>()
  remaining = 4096

  constructor(machine: Machine) {
    for (const section of machine.factsSections) {
      for (const fact of section.facts) this.facts.set(fact.name, fact)
    }
    for (const pred of machine.predicates) this.predicates.set(pred.name, pred)
  }

  visit(depth = 0) {
    if (--this.remaining < 0 || depth > 128) throw unprovable
  }

  compare(left: Shape, right: Shape) {
    if (typeof left !== "object" || typeof right !== "object") return
    const a = left.a - right.a
    const b = right.b - left.b
    if (!Number.isSafeInteger(a) || !Number.isSafeInteger(b)) throw unprovable
    if (a !== 0) this.boundaries.add(b / a)
  }

  // A fact has no parameters. A predicate can be shared only when all its
  // argument shapes match, as different offsets imply different boundaries.
  resolve(
    name: string,
    args: ReadonlyArray<Shape>,
    inspect: () => Shape,
  ): Shape {
    const key = name + JSON.stringify(args)
    const cached = this.memo.get(key)
    if (cached !== undefined) return cached
    if (this.visiting.has(name)) throw unprovable
    this.visiting.add(name)
    const value = inspect()
    this.visiting.delete(name)
    this.memo.set(key, value)
    return value
  }

  pattern(
    node: Pattern,
    subject: Shape,
    locals: Map<string, Shape>,
    depth: number,
  ) {
    this.visit(depth)
    switch (node.$type) {
      case "WildcardPattern":
        return
      case "LiteralPattern":
        this.compare(subject, literal(node.value))
        return
      case "RecordPattern":
        if (subject !== "event") throw unprovable
        for (const field of node.fields) {
          const value = field.name === "consecutive" ? count : "other"
          if (field.pattern)
            this.pattern(field.pattern, value, locals, depth + 1)
          else locals.set(field.name, value)
        }
        return
      case "ConstructorPattern":
        if (node.called || node.name.includes(".")) throw unprovable
        locals.set(node.name, subject)
        return
    }
  }

  inspect(
    node: RuleExpr | Guard | ValueExpr,
    locals: Locals = empty,
    depth = 0,
  ): Shape {
    this.visit(depth)
    const next = (expr: RuleExpr | Guard | ValueExpr) =>
      this.inspect(expr, locals, depth + 1)
    switch (node.$type) {
      case "LiteralValue":
        return literal(node.value)
      case "NullValue":
        return "other"
      case "Group":
        return next(node.nested)
      case "Negated": {
        const value = next(node.operand)
        if (typeof value !== "object") throw unprovable
        return affine(-value.a, -value.b)
      }
      case "Arithmetic":
        return arithmetic(node.op, next(node.left), next(node.right))
      case "PureGuardCall":
      case "CallOrPathValue": {
        const path = node.path
        if (node.$type === "PureGuardCall" || node.isCall) {
          const pred = this.predicates.get(path)
          if (!pred || pred.params.length !== node.args.length) throw unprovable
          const args = node.args.map(next)
          return this.resolve("predicate:" + path, args, () => {
            const bindings = new Map(
              pred.params.map((param, i) => [param.name, args[i]!]),
            )
            this.inspect(pred.body, bindings, depth + 1)
            return "other"
          })
        }
        const local = locals.get(path)
        if (local !== undefined) return local
        if (path === "event") return "event"
        if (path === "event.consecutive") return count
        if (path === "event.type") return "other"
        if (path.startsWith("facts.")) {
          const fact = this.facts.get(path.slice(6))
          if (fact)
            return this.resolve(path, [], () =>
              this.inspect(fact.expr, empty, depth + 1),
            )
        }
        throw unprovable
      }
      case "RulesetGuard":
        if (node.ruleset.$refText !== "trip") throw unprovable
        return "other"
      case "GuardBinaryExpr":
      case "RuleBinaryExpr":
        next(node.left)
        next(node.right)
        return "other"
      case "GuardGroup":
      case "GuardUnaryNot":
      case "RuleUnaryNot":
        next(node.operand)
        return "other"
      case "RuleCompareOrMatch": {
        const subject = next(node.subject)
        if (node.isMatch) {
          if (!node.pattern) throw unprovable
          const bindings = new Map(locals)
          this.pattern(node.pattern, subject, bindings, depth + 1)
          if (node.whereClause)
            this.inspect(node.whereClause, bindings, depth + 1)
          return "other"
        }
        if (!node.compOp) return subject
        if (!node.right) throw unprovable
        this.compare(subject, next(node.right))
        return "other"
      }
      default:
        throw unprovable
    }
  }

  // Only walk containment edges and named dependencies of route and Ready's
  // REQUEST transitions. Langium has already decoded each string for the VM.
  routeLiterals(roots: Array<unknown>) {
    const seen = new Set<object>()
    const names = new Set<string>()
    while (roots.length) {
      const node = roots.pop()
      if (Array.isArray(node)) {
        for (const child of node) roots.push(child)
        continue
      }
      if (!Predicate.hasProperty(node, "$type") || seen.has(node)) continue
      this.visit()
      seen.add(node)
      if (
        node.$type === "StringLiteral" &&
        Predicate.hasProperty(node, "value") &&
        typeof node.value === "string"
      ) {
        names.add(node.value)
      }
      if (
        (node.$type === "CallOrPathValue" || node.$type === "PureGuardCall") &&
        Predicate.hasProperty(node, "path") &&
        typeof node.path === "string"
      ) {
        if (node.path.startsWith("facts."))
          roots.push(this.facts.get(node.path.slice(6))?.expr)
        else if (
          node.$type === "PureGuardCall" ||
          (Predicate.hasProperty(node, "isCall") && node.isCall)
        ) {
          roots.push(this.predicates.get(node.path)?.body)
        }
      }
      for (const [key, child] of Object.entries(node)) {
        if (!key.startsWith("$")) roots.push(child)
      }
    }
    return names
  }

  samples(minCount: number) {
    const samples = new Set<number>([minCount])
    for (const boundary of this.boundaries) {
      const lo = Math.floor(boundary)
      const hi = Math.ceil(boundary)
      for (const n of [lo - 1, lo, hi, hi + 1]) {
        if (Number.isSafeInteger(n) && n >= minCount) samples.add(n)
      }
    }
    const sorted = [...samples].toSorted((a, b) => a - b)
    const last = sorted.at(-1)!
    if (last < Number.MAX_SAFE_INTEGER) sorted.push(last + 1)
    return sorted
  }
}

/** Parse once per review. Never truncate an unprovable partition or a
 * dependency graph that exceeds the shared analysis budget. */
export function policyProbes(source: string, minCount = 3) {
  if (
    source.length > maxSourceLength ||
    !Number.isSafeInteger(minCount) ||
    minCount < 0
  )
    return undefined
  try {
    parser ??=
      createStatechartServices(memoryFileSystem).Statechart.parser.LangiumParser
    const parsed = parser.parse<Model>(source, { buildCst: false })
    if (parsed.lexerErrors.length || parsed.parserErrors.length)
      return undefined
    const machines = parsed.value.machines
    const [machine] = machines
    if (machines.length !== 1 || machine?.name !== "ToolPolicy")
      return undefined
    const trip = machine.rulesets.find((rule) => rule.name === "trip")
    const route = machine.rulesets.find((rule) => rule.name === "route")
    const ready = machine.states.find((state) => state.name === "Ready")
    if (!trip || !route || ready?.$type !== "CompoundState") return undefined
    const analysis = new Analysis(machine)
    const requests: Array<unknown> = [...route.arms]
    for (const edge of ready.transitions) {
      if (edge.$type !== "EventTransition") continue
      const events = new Set(
        [edge.event, ...edge.additionalEvents].map((event) => event.$refText),
      )
      if (events.has("REQUEST")) requests.push(edge.body)
      if (!events.has("FAILURE")) continue
      const body = edge.body
      if (body.$type === "DirectTransitionBody") {
        if (body.guard) analysis.inspect(body.guard)
      } else {
        if (body.ruleset.$refText !== "trip") return undefined
        for (const arm of body.arms) {
          const locals = new Map<string, Shape>()
          analysis.pattern(arm.pattern, "other", locals, 0)
          if (arm.whereClause) analysis.inspect(arm.whereClause, locals)
        }
      }
    }
    for (const arm of trip.arms) {
      const locals = new Map<string, Shape>()
      if (arm.eventPattern)
        analysis.pattern(arm.eventPattern, "event", locals, 0)
      else if (arm.condition) analysis.inspect(arm.condition)
      else if (!arm.wildcard) return undefined
      if (arm.whereClause) analysis.inspect(arm.whereClause, locals)
      if (arm.result) analysis.inspect(arm.result, locals)
    }
    return {
      tripCounts: analysis.samples(minCount),
      routeLiterals: analysis.routeLiterals(requests),
    }
  } catch (error) {
    if (error === unprovable || error instanceof RangeError) return undefined
    throw error
  }
}

export function tripIntervalSamples(
  source: string,
  minCount = 3,
): ReadonlyArray<number> | undefined {
  return policyProbes(source, minCount)?.tripCounts
}
