import * as Effect from "effect/Effect"
import * as Prompt from "effect/cli/Prompt"
import * as Redacted from "effect/Redacted"
import * as Semaphore from "effect/Semaphore"
import { constants } from "node:fs"
import { open } from "node:fs/promises"
import { isatty } from "node:tty"
import type { PolicyConfirmation } from "./PolicyEvolutionTools.ts"
import type { Approval } from "./ToolGuardrail.ts"

// No fallback to stdout/stderr, the script console or a log collector. The
// challenge exists only while the host is asking a person at its terminal.
const display = (text: string) =>
  Effect.tryPromise(async () => {
    const tty = await open(
      process.platform === "win32" ? "CONOUT$" : "/dev/tty",
      constants.O_WRONLY,
    )
    try {
      if (!isatty(tty.fd)) throw new Error("No controlling terminal")
      await tty.writeFile("\n" + text + "\n")
    } finally {
      await tty.close()
    }
  })

const printable = (value: unknown) =>
  JSON.stringify(value).replace(
    /[^\x20-\x7e]/g,
    (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"),
  )

export const make = Effect.gen(function* () {
  if (!process.stdin.isTTY || !process.stdout.isTTY) return undefined
  const terminal = yield* Effect.context<Prompt.Environment>()
  const questions = yield* Semaphore.make(1)
  const approve = Effect.fnUntraced(
    function* (approval: Approval) {
      yield* display("Clanka tool review\n" + printable(approval))
      return yield* Prompt.Confirm({
        message: "Allow this call once?",
        initial: false,
      })
    },
    Effect.provideContext(terminal),
    questions.withPermit,
  )
  const confirm = Effect.fnUntraced(
    function* (review: PolicyConfirmation) {
      yield* display(
        [
          "Clanka policy review. This writes a project override to .clanka/policy.sc.",
          `Base ${review.origin} ${review.version}`,
          review.diff,
          "Checked states " +
            review.trace.map((entry) => entry.state).join(" -> "),
          "One-time confirmation " + Redacted.value(review.token),
        ].join("\n"),
      )
      return Redacted.value(
        yield* Prompt.Password({
          message: "Type the code to apply or leave blank to reject",
        }),
      )
    },
    Effect.provideContext(terminal),
    questions.withPermit,
  )
  return { approve, confirm }
})
