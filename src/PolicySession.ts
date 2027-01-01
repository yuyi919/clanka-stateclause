/** The trusted session boundary shared by the CLI and ACP. */
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as DynamicPolicy from "./PolicyStore.ts"
import { type Options as GuardOptions, ToolGuardrail } from "./ToolGuardrail.ts"
import { AuditSink, type PolicyMode } from "./stateclause/Policy.ts"
import { StateClauseRuntime } from "./stateclause/StateClauseRuntime.ts"

export const defaultMode: PolicyMode = "strict"

export interface Options extends Omit<GuardOptions, "mode"> {
  readonly mode?: PolicyMode
  readonly home?: string
  readonly audit?: AuditSink["Service"]
}

/** Never use the script console, ACP stdout or a logger with ambient annotations. */
const stderr = AuditSink.of({
  record: (event) =>
    Effect.sync(() => {
      process.stderr.write(
        JSON.stringify({ type: "clanka.tool", ...event }) + "\n",
      )
    }),
})

/** Build once at the host session root. All handlers, including MCP, must be
 * constructed in this context. The same store can back a separate reviewer. */
export const layer = (
  directory: string,
  { mode = defaultMode, audit = stderr, home, ...guard }: Options = {},
) => {
  const policies = DynamicPolicy.layer({
    directory,
    ...(home !== undefined && { home }),
  }).pipe(Layer.provideMerge(StateClauseRuntime.layer))
  return ToolGuardrail.layer({ ...guard, mode }).pipe(
    Layer.provideMerge([policies, Layer.succeed(AuditSink, audit)]),
  )
}
