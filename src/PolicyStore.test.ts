import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as Layer from "effect/Layer"
import { dirname, join } from "node:path"
import * as DynamicPolicy from "./PolicyStore.ts"
import { defaultSnapshot, PolicyStore } from "./stateclause/Policy.ts"
import {
  maxSourceLength,
  StateClauseRuntime,
} from "./stateclause/StateClauseRuntime.ts"

const { source } = defaultSnapshot
const strict = source.replace(">= 3", ">= 1")

const setup = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const directory = yield* fs.makeTempDirectoryScoped()
  const home = yield* fs.makeTempDirectoryScoped()
  const open = Layer.build(DynamicPolicy.layer({ directory, home })).pipe(
    Effect.map((context) => Context.get(context, PolicyStore)),
  )
  const store = yield* open
  const project = join(directory, ".clanka", "policy.sc")
  const user = join(home, ".config", "clanka", "policy.sc")
  yield* fs.makeDirectory(join(directory, ".clanka"))
  yield* fs.makeDirectory(join(home, ".config", "clanka"), { recursive: true })
  return { fs, store, project, user, open }
})

const provide = Effect.provide([NodeServices.layer, StateClauseRuntime.layer])

describe("dynamic PolicyStore", () => {
  it.effect(
    "discovers files in precedence order, re-reads identical timestamps and handles deletion",
    () =>
      Effect.gen(function* () {
        const { fs, store, user, project } = yield* setup
        assert.strictEqual(yield* store.current, defaultSnapshot)
        yield* fs.writeFileString(user, source)
        const lower = yield* store.current
        assert.strictEqual(lower.origin, "user")
        assert.strictEqual(lower.revision, 1)
        yield* fs.writeFileString(project, source)
        yield* fs.utimes(project, 1, 1)
        const before = yield* store.current
        assert.strictEqual(before.origin, "project")
        assert.notStrictEqual(before.version, lower.version)
        yield* fs.writeFileString(project, strict)
        yield* fs.utimes(project, 1, 1)
        const after = yield* store.current
        assert.notStrictEqual(after.version, before.version)
        assert.strictEqual(after.revision, before.revision + 1)
        assert.isTrue(yield* after.policy.trip(1))
        assert.isFalse(yield* before.policy.trip(1))
        assert.strictEqual(yield* store.current, after)
        yield* fs.remove(project)
        assert.strictEqual((yield* store.current).version, lower.version)
        yield* fs.remove(user)
        const builtin = yield* store.current
        assert.strictEqual(builtin.origin, "builtin")
        assert.strictEqual(builtin.revision, after.revision + 2)
      }).pipe(Effect.scoped, provide),
    60_000,
  )

  it.effect(
    "rejects damaged files and StateClause-valid signature drift without dropping the last good policy",
    () =>
      Effect.gen(function* () {
        const { fs, store, user, project, open } = yield* setup
        yield* fs.writeFileString(user, source)
        yield* fs.writeFileString(project, strict)
        const before = yield* store.current
        for (const [candidate, kind] of [
          ["machine {", "invalid"],
          [source.replaceAll("RESET", "RETRY"), "contract"],
          [source.replace("origin: string", "origin: number"), "contract"],
          [source.replaceAll("route", "reroute"), "contract"],
          [source.replaceAll("trip", "retry"), "contract"],
          [" ".repeat(3 * maxSourceLength + 1), "invalid"],
        ] as const) {
          yield* fs.writeFileString(project, candidate)
          const rejected = yield* store.current
          assert.strictEqual(rejected.version, before.version)
          assert.strictEqual(rejected.revision, before.revision)
          assert.strictEqual(rejected.source, strict)
          assert.strictEqual(rejected.policy, before.policy)
          assert.isTrue(yield* rejected.policy.trip(1))
          assert.include(rejected.issues.join(" "), kind)
        }
        yield* fs.writeFile(project, new Uint8Array([0xff, 0xfe]))
        assert.strictEqual((yield* store.current).version, before.version)
        const cold = yield* (yield* open).current
        assert.strictEqual(cold.origin, "user")
        assert.isNotEmpty(cold.issues)
        yield* fs.writeFileString(project, source)
        const fixed = yield* store.current
        assert.strictEqual(fixed.revision, before.revision + 1)
        assert.isEmpty(fixed.issues)
        assert.isFalse(yield* fixed.policy.trip(1))
      }).pipe(Effect.scoped, provide),
    60_000,
  )
  it.effect(
    "validates before writing and keeps project overrides separate from user preferences",
    () =>
      Effect.gen(function* () {
        const { fs, store, user, project, open } = yield* setup
        const expectedVersion = (yield* store.current).version
        for (const [candidate, kind] of [
          ["machine {", "invalid"],
          [source.replaceAll("RESET", "RETRY"), "contract"],
          [source.replaceAll("route", "reroute"), "contract"],
        ] as const) {
          const error = yield* Effect.flip(
            store.replace({ source: candidate, expectedVersion }),
          )
          assert.strictEqual(error.kind, kind)
        }
        assert.isFalse(yield* fs.exists(project))
        const lower = yield* store.replace({
          source,
          expectedVersion,
          target: "user",
        })
        assert.strictEqual(lower.origin, "user")
        assert.strictEqual(yield* fs.readFileString(user), source)
        const override = yield* store.replace({
          source: strict,
          expectedVersion: lower.version,
        })
        assert.strictEqual(override.origin, "project")
        assert.strictEqual(override.revision, 2)
        assert.strictEqual(
          (yield* (yield* open).current).version,
          override.version,
        )
        assert.strictEqual(yield* fs.readFileString(project), strict)
        assert.strictEqual((yield* fs.stat(project)).mode & 0o777, 0o600)
        assert.deepStrictEqual(yield* fs.readDirectory(dirname(project)), [
          "policy.sc",
        ])
        const refused = yield* Effect.flip(
          store.replace({
            source: strict,
            expectedVersion: override.version,
            target: "user",
          }),
        )
        assert.strictEqual(refused.kind, "conflict")
        assert.strictEqual(yield* fs.readFileString(user), source)
      }).pipe(Effect.scoped, provide),
    60_000,
  )
})
