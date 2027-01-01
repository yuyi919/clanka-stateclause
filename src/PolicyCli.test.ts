import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import { execFile } from "node:child_process"
import { dirname, join } from "node:path"
import { defaultSnapshot } from "./stateclause/Policy.ts"

const cli = join(import.meta.dirname, "cli.ts")

describe("clanka policy", () => {
  it.live(
    "prints source offline, reports fallback and rejects bad candidates without installing them",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const home = yield* fs.makeTempDirectoryScoped()
        const cwd = yield* fs.makeTempDirectoryScoped()
        const project = join(cwd, ".clanka", "policy.sc")
        const user = join(home, ".config", "clanka", "policy.sc")
        const { source } = defaultSnapshot
        yield* fs.makeDirectory(dirname(user), { recursive: true })
        yield* fs.makeDirectory(dirname(project))
        yield* fs.writeFileString(user, source)
        const strict = source.replace(">= 3", ">= 1")
        yield* fs.writeFileString(project, strict)
        const run = (...args: Array<string>) =>
          Effect.promise(
            (signal) =>
              new Promise<{
                code: number | string
                stdout: string
                stderr: string
              }>((resolve, reject) => {
                execFile(
                  process.execPath,
                  [cli, "policy", ...args],
                  {
                    cwd,
                    signal,
                    // The model cache can't be created under an ordinary file.
                    env: {
                      USERPROFILE: home,
                      XDG_CONFIG_HOME: project,
                      NODE_COMPILE_CACHE: process.env.NODE_COMPILE_CACHE,
                    },
                  },
                  (error, stdout, stderr) => {
                    if (error && error.code === undefined) reject(error)
                    else resolve({ code: error?.code ?? 0, stdout, stderr })
                  },
                )
              }),
          )
        const show = yield* run("show")
        assert.strictEqual(show.code, 0, show.stderr)
        assert.strictEqual(show.stdout, strict)
        yield* fs.writeFileString(project, "machine {")
        const status = yield* run("status")
        assert.strictEqual(status.code, 0, status.stderr)
        assert.include(status.stdout, '"origin":"user"')
        assert.include(status.stdout, '"unavailable":"project"')
        assert.include(status.stdout, "project [invalid]")
        const validate = yield* run("validate")
        assert.strictEqual(validate.code, 1)
        assert.include(validate.stderr, "project [invalid]")
        const candidate = join(cwd, "candidate.sc")
        yield* fs.writeFileString(candidate, source.replaceAll("trip", "retry"))
        const incompatible = yield* run("validate", "candidate.sc")
        assert.strictEqual(incompatible.code, 1)
        assert.include(incompatible.stderr, "[contract]")
        assert.strictEqual(yield* fs.readFileString(project), "machine {")
        assert.strictEqual(yield* fs.readFileString(user), source)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    180_000,
  )
})
