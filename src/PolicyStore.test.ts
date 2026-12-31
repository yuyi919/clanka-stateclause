import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as Layer from "effect/Layer"
import nodeFs, { rename } from "node:fs/promises"
import { dirname, join } from "node:path"
import { vi } from "vitest"
import * as DynamicPolicy from "./PolicyStore.ts"
import { defaultSnapshot, PolicyStore } from "./stateclause/Policy.ts"
import {
  maxSourceLength,
  StateClauseRuntime,
} from "./stateclause/StateClauseRuntime.ts"

const { source } = defaultSnapshot
const strict = source.replace(">= 3", ">= 1")

vi.mock(import("node:fs/promises"), async (load) => {
  const fs = await load()
  return { ...fs, rename: vi.fn(fs.rename) }
})

const openStore = (directory: string, home: string) =>
  Layer.build(DynamicPolicy.layer({ directory, home })).pipe(
    Effect.map((context) => Context.get(context, PolicyStore)),
  )

const setup = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const directory = yield* fs.makeTempDirectoryScoped()
  const home = yield* fs.makeTempDirectoryScoped()
  const open = openStore(directory, home)
  const store = yield* open
  const project = join(directory, ".clanka", "policy.sc")
  const user = join(home, ".config", "clanka", "policy.sc")
  yield* fs.makeDirectory(join(directory, ".clanka"))
  yield* fs.makeDirectory(join(home, ".config", "clanka"), { recursive: true })
  return { fs, store, project, user, home, open }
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
  it.effect(
    "rejects stale and changed-invalid writes without touching either file",
    () =>
      Effect.gen(function* () {
        const { fs, store, user, project } = yield* setup
        yield* fs.writeFileString(user, strict)
        const known = yield* store.current
        yield* fs.writeFileString(project, "incomplete")
        const attempt = store.replace({
          source,
          expectedVersion: known.version,
        })
        assert.strictEqual((yield* Effect.flip(attempt)).kind, "conflict")
        assert.strictEqual(yield* fs.readFileString(project), "incomplete")
        yield* fs.writeFileString(project, source)
        assert.strictEqual((yield* Effect.flip(attempt)).kind, "conflict")
        const projectVersion = (yield* store.current).version
        yield* fs.writeFileString(project, source.replaceAll("trip", "retry"))
        assert.strictEqual((yield* store.current).version, projectVersion)
        const changed = yield* Effect.flip(
          store.replace({ source: strict, expectedVersion: projectVersion }),
        )
        assert.strictEqual(changed.kind, "conflict")
        assert.strictEqual(
          yield* fs.readFileString(project),
          source.replaceAll("trip", "retry"),
        )
        assert.strictEqual(yield* fs.readFileString(user), strict)
        assert.deepStrictEqual(yield* fs.readDirectory(dirname(project)), [
          "policy.sc",
        ])
      }).pipe(Effect.scoped, provide),
    60_000,
  )

  it.effect(
    "allows one writer per snapshot across independent layers and refuses reused versions",
    () =>
      Effect.gen(function* () {
        const { fs, store, open, project } = yield* setup
        const peer = yield* open
        const initial = yield* store.current
        const expectedVersion = initial.version
        const results = yield* Effect.all(
          [
            Effect.result(store.replace({ source, expectedVersion })),
            Effect.result(peer.replace({ source: strict, expectedVersion })),
          ],
          { concurrency: "unbounded" },
        )
        const winners = results.filter((result) => result._tag === "Success")
        assert.lengthOf(winners, 1)
        for (const result of results) {
          if (result._tag === "Failure")
            assert.strictEqual(result.failure.kind, "conflict")
        }
        const [success] = winners
        assert.isDefined(success)
        const winner = success.success
        assert.strictEqual(yield* fs.readFileString(project), winner.source)
        assert.strictEqual((yield* store.current).version, winner.version)
        assert.strictEqual((yield* peer.current).version, winner.version)
        const update = {
          source: winner.source,
          expectedVersion: winner.version,
        }
        const next = yield* peer.replace(update)
        assert.notStrictEqual(next.version, winner.version)
        assert.strictEqual(
          (yield* Effect.flip(store.replace(update))).kind,
          "conflict",
        )
        assert.deepStrictEqual(yield* fs.readDirectory(dirname(project)), [
          "policy.sc",
        ])
      }).pipe(Effect.scoped, provide),
    60_000,
  )

  for (const origin of ["builtin", "user"]) {
    it.effect(
      `excludes another project's user write until the ${origin} override is published`,
      () =>
        Effect.gen(function* () {
          const { fs, store, home, project, user } = yield* setup
          const peer = yield* openStore(
            yield* fs.makeTempDirectoryScoped(),
            home,
          )
          if (origin === "user") yield* fs.writeFileString(user, source)
          const initial = yield* store.current
          assert.strictEqual(initial.origin, origin)
          const expectedVersion = initial.version
          const competing = peer.replace({
            source: strict,
            expectedVersion,
            target: "user",
          })
          let outcome: string | undefined
          // Run the competing store after the final version check, before the real rename.
          vi.mocked(rename).mockImplementationOnce(async (from, to) => {
            const result = await Effect.runPromise(Effect.result(competing))
            outcome =
              result._tag === "Failure"
                ? result.failure.kind
                : result.success.origin
            await nodeFs.rename(from, to)
          })
          const saved = yield* store.replace({ source, expectedVersion })
          assert.strictEqual(outcome, "conflict")
          assert.strictEqual(saved.origin, "project")
          assert.strictEqual(yield* fs.readFileString(project), source)
          assert.strictEqual((yield* peer.current).version, expectedVersion)
          assert.strictEqual((yield* competing).origin, "user")
        }).pipe(Effect.scoped, provide),
      60_000,
    )
  }

  it.effect(
    "keeps other writers' locks intact and refuses symlink files and directories",
    () =>
      Effect.gen(function* () {
        const { fs, store, project, user } = yield* setup
        yield* fs.writeFileString(user, source)
        const expectedVersion = (yield* store.current).version
        const attempt = store.replace({ source: strict, expectedVersion })
        const lock = project + ".lock"
        yield* fs.makeDirectory(lock)
        assert.strictEqual((yield* Effect.flip(attempt)).kind, "conflict")
        assert.isTrue(yield* fs.exists(lock))
        yield* fs.remove(lock, { recursive: true })
        yield* fs.symlink(user, project)
        assert.include((yield* store.current).issues.join(" "), "unsafe")
        assert.strictEqual((yield* Effect.flip(attempt)).kind, "conflict")
        yield* fs.remove(dirname(project), { recursive: true })
        yield* fs.symlink(dirname(user), dirname(project))
        assert.include((yield* store.current).issues.join(" "), "unsafe")
        assert.strictEqual((yield* Effect.flip(attempt)).kind, "conflict")
        assert.strictEqual(yield* fs.readFileString(user), source)
        assert.deepStrictEqual(yield* fs.readDirectory(dirname(user)), [
          "policy.sc",
        ])
      }).pipe(Effect.scoped, provide),
    60_000,
  )
})
