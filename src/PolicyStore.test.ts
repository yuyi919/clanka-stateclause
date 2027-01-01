import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import * as Context from "effect/Context"
import * as Deferred from "effect/Deferred"
import * as Fiber from "effect/Fiber"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as Layer from "effect/Layer"
import { rejects } from "node:assert/strict"
import { execFile } from "node:child_process"
import nodeFs, { lstat, open, rename } from "node:fs/promises"
import { dirname, join } from "node:path"
import { promisify } from "node:util"
import { vi } from "vitest"
import * as DynamicPolicy from "./PolicyStore.ts"
import { withPolicyLock } from "./stateclause/PolicyLock.ts"
import {
  defaultSnapshot,
  PolicyError,
  PolicyStore,
} from "./stateclause/Policy.ts"
import { ToolGuardrail } from "./ToolGuardrail.ts"
import * as PolicySession from "./PolicySession.ts"
import {
  maxSourceLength,
  StateClauseRuntime,
} from "./stateclause/StateClauseRuntime.ts"

const { source } = defaultSnapshot
const strict = source.replace(">= 3", ">= 1")

vi.mock(import("node:fs/promises"), async (load) => {
  const fs = await load()
  return {
    ...fs,
    rename: vi.fn(fs.rename),
    open: vi.fn(fs.open),
    lstat: vi.fn(fs.lstat) as typeof fs.lstat,
  }
})

const openStore = (directory: string, home: string) =>
  Layer.build(DynamicPolicy.layer({ directory, home, watch: false })).pipe(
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
  it.live(
    "keeps watching after a refresh defect",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const directory = yield* fs.makeTempDirectoryScoped()
        const home = yield* fs.makeTempDirectoryScoped()
        const file = join(directory, ".clanka", "policy.sc")
        yield* fs.makeDirectory(dirname(file))
        const failed = yield* Deferred.make<void>()
        const runtime = yield* StateClauseRuntime
        let fault = true
        const store = Context.get(
          yield* Layer.build(DynamicPolicy.layer({ directory, home })).pipe(
            Effect.provideService(StateClauseRuntime, {
              ...runtime,
              compile: (value) => {
                if (!fault) return runtime.compile(value)
                fault = false
                return Deferred.succeed(failed, undefined).pipe(
                  Effect.andThen(Effect.die("fixture defect")),
                )
              },
            }),
          ),
          PolicyStore,
        )
        yield* fs.writeFileString(file, source)
        yield* Deferred.await(failed).pipe(Effect.timeout(5000))
        yield* fs.writeFileString(file, strict + "\n")
        yield* Effect.gen(function* () {
          while ((yield* store.current).origin !== "project")
            yield* Effect.sleep(20)
        }).pipe(Effect.timeout(4000))
        assert.isTrue(yield* (yield* store.current).policy.trip(1))
      }).pipe(Effect.scoped, provide),
    15_000,
  )

  it.effect(
    "blocks a cold invalid override in strict mode and resumes on repair",
    () =>
      Effect.gen(function* () {
        const { fs, project, user, home } = yield* setup
        yield* fs.writeFileString(user, source)
        yield* fs.writeFileString(project, "incomplete")
        const directory = dirname(dirname(project))
        const reasons: Array<string> = []
        const session = yield* Layer.build(
          PolicySession.layer(directory, {
            home,
            audit: {
              record: (event) =>
                Effect.sync(() => {
                  reasons.push(event.reason)
                }),
            },
          }),
        )
        const store = Context.get(session, PolicyStore)
        const guard = Context.get(session, ToolGuardrail)
        const read = guard.run(
          { origin: "builtin", tool: "readFile" },
          {},
          () => Effect.succeed("permitted"),
        )
        assert.strictEqual((yield* store.current).origin, "user")
        const blocked = yield* Effect.result(read)
        assert.strictEqual(blocked._tag, "Failure")
        assert.deepStrictEqual(reasons, ["policy-unavailable"])
        yield* fs.writeFileString(project, source)
        yield* PolicyStore.refresh(store)
        assert.strictEqual(yield* read, "permitted")
        yield* fs.writeFileString(project, "incomplete")
        yield* PolicyStore.refresh(store)
        assert.strictEqual(yield* read, "permitted")
      }).pipe(Effect.scoped, provide),
    15_000,
  )

  it.effect(
    "invalidates approval when a new project policy cannot be loaded",
    () =>
      Effect.gen(function* () {
        const { fs, project, user, home } = yield* setup
        yield* fs.writeFileString(user, source)
        const directory = dirname(dirname(project))
        const session = yield* Layer.build(
          PolicySession.layer(directory, {
            home,
            approve: () =>
              fs.writeFileString(project, "incomplete").pipe(Effect.as(true)),
            audit: { record: () => Effect.undefined },
          }),
        )
        const guard = Context.get(session, ToolGuardrail)
        const store = Context.get(session, PolicyStore)
        const before = yield* store.current
        const refusal = yield* Effect.flip(
          guard.run(
            { origin: "builtin", tool: "writeFile" },
            { path: join(directory, "notes"), content: "test" },
            () => Effect.die("stale approval"),
          ),
        )
        assert.include(refusal, "policy-changed")
        const after = yield* store.current
        assert.strictEqual(after.unavailable, "project")
        assert.strictEqual(after.version, before.version)
        assert.isAbove(after.revision, before.revision)
      }).pipe(Effect.scoped, provide),
    15_000,
  )

  it.effect(
    "recovers an abandoned empty lock once while keeping one compare-and-swap winner",
    () =>
      Effect.gen(function* () {
        const { fs, store, project, open: reopen } = yield* setup
        const peer = yield* reopen
        const lock = project + ".lock"
        yield* fs.makeDirectory(lock)
        yield* fs.utimes(lock, 1, 1)
        const expectedVersion = (yield* store.current).version
        const results = yield* Effect.forEach(
          [store, peer],
          (s) => Effect.result(s.replace({ source, expectedVersion })),
          { concurrency: 2 },
        )
        assert.lengthOf(
          results.filter((result) => result._tag === "Success"),
          1,
        )
        assert.isFalse(yield* fs.exists(lock))
        assert.strictEqual(yield* fs.readFileString(project), source)
      }).pipe(Effect.scoped, provide),
    15_000,
  )

  it.effect("requires exclusive ownership throughout a write", () =>
    Effect.gen(function* () {
      const { project } = yield* setup
      yield* Effect.promise(() =>
        withPolicyLock(project, async (verify) => {
          const second = join(project + ".lock", "another-owner")
          await nodeFs.mkdir(second)
          try {
            await rejects(verify(), { kind: "conflict" })
          } finally {
            await nodeFs.rmdir(second)
          }
          await verify()
        }),
      )
    }).pipe(Effect.scoped, provide),
  )

  it.live(
    "reclaims a local writer lock after the owning process exits without cleanup",
    () =>
      Effect.gen(function* () {
        const { fs, store, project } = yield* setup
        const module = new URL("./stateclause/PolicyLock.ts", import.meta.url)
        const child = `
        import { withPolicyLock } from ${JSON.stringify(module.href)}
        await withPolicyLock(process.argv[1], async () => process.exit(0))
      `
        yield* Effect.promise((signal) =>
          promisify(execFile)(
            process.execPath,
            ["--input-type=module", "-e", child, project],
            { signal, timeout: 10_000 },
          ),
        )
        const lock = project + ".lock"
        assert.lengthOf(yield* fs.readDirectory(lock), 1)
        const expectedVersion = (yield* store.current).version
        const saved = yield* store.replace({ source, expectedVersion })
        assert.strictEqual(saved.origin, "project")
        assert.isFalse(yield* fs.exists(lock))
      }).pipe(Effect.scoped, provide),
    20_000,
  )

  it.effect(
    "preserves the result and original failure if the lock disappears during rename",
    () =>
      Effect.gen(function* () {
        const { fs, store, project } = yield* setup
        const lock = project + ".lock"
        const expectedVersion = (yield* store.current).version
        const attempt = store.replace({ source, expectedVersion })
        vi.mocked(rename).mockImplementationOnce(async () => {
          await nodeFs.rm(lock, { recursive: true })
          throw new PolicyError({
            kind: "conflict",
            message: "original failure",
          })
        })
        assert.strictEqual(
          (yield* Effect.flip(attempt)).message,
          "original failure",
        )
        vi.mocked(rename).mockImplementationOnce(async (from, to) => {
          await nodeFs.rename(from, to)
          await nodeFs.rm(lock, { recursive: true })
        })
        const saved = yield* attempt
        assert.strictEqual((yield* store.current).version, saved.version)
        assert.strictEqual(yield* fs.readFileString(project), source)
      }).pipe(Effect.scoped, provide),
    15_000,
  )

  it.effect(
    "only publishes the file that was written and synced",
    () =>
      Effect.gen(function* () {
        const { fs, store, project } = yield* setup
        const expectedVersion = (yield* store.current).version
        const displaced = project + ".staged"
        vi.mocked(open).mockImplementationOnce(async (path, flags, mode) => {
          const handle = await nodeFs.open(path, flags, mode)
          if (String(path).endsWith(".tmp")) {
            await nodeFs.rename(path, displaced)
            await nodeFs.writeFile(path, "replacement")
          }
          return handle
        })
        const result = yield* Effect.result(
          store.replace({ source, expectedVersion }),
        )
        assert.strictEqual(result._tag, "Failure")
        assert.isFalse(yield* fs.exists(project))
        assert.strictEqual((yield* store.current).version, expectedVersion)
        assert.strictEqual(yield* fs.readFileString(displaced), source)
      }).pipe(Effect.scoped, provide),
    15_000,
  )

  it.effect(
    "serves concurrent immutable snapshots without filesystem access",
    () =>
      Effect.gen(function* () {
        const { fs, project, open: openLayer } = yield* setup
        yield* fs.writeFileString(project, strict)
        const store = yield* openLayer
        const initial = yield* store.current
        assert.strictEqual(initial.origin, "project")
        vi.mocked(lstat).mockClear()
        vi.mocked(open).mockClear()
        const snapshots = yield* Effect.all(
          Array.from({ length: 64 }, () => store.current),
          { concurrency: "unbounded" },
        )
        assert.isTrue(snapshots.every((snapshot) => snapshot === initial))
        assert.strictEqual(vi.mocked(lstat).mock.calls.length, 0)
        assert.strictEqual(vi.mocked(open).mock.calls.length, 0)
        assert.isTrue(Object.isFrozen(initial))
        assert.isTrue(Object.isFrozen(initial.policy))
      }).pipe(Effect.scoped, provide),
    30_000,
  )

  it.effect(
    "does not block readers during an in-flight compilation or publish stale work after a write",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const directory = yield* fs.makeTempDirectoryScoped()
        const home = yield* fs.makeTempDirectoryScoped()
        const began = yield* Deferred.make<void>()
        const resume = yield* Deferred.make<void>()
        const runtime = yield* StateClauseRuntime
        const store = yield* openStore(directory, home).pipe(
          Effect.provideService(StateClauseRuntime, {
            ...runtime,
            compile: (value) =>
              runtime.compile(value).pipe(
                Effect.tap(() => Deferred.succeed(began, undefined)),
                Effect.tap(() => Deferred.await(resume)),
              ),
          }),
        )
        const before = yield* store.current
        const writer = yield* store
          .replace({ source, expectedVersion: before.version })
          .pipe(Effect.forkScoped)
        yield* Deferred.await(began)
        assert.strictEqual(yield* store.current, before)
        yield* Deferred.succeed(resume, undefined)
        const published = yield* Fiber.join(writer)
        assert.strictEqual(yield* store.current, published)
        assert.strictEqual(yield* PolicyStore.refresh(store), published)
      }).pipe(Effect.scoped, provide),
    20_000,
  )

  it.live(
    "tracks creation, edits, atomic replacement and fallback through the scoped watcher",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const directory = yield* fs.makeTempDirectoryScoped()
        const home = yield* fs.makeTempDirectoryScoped()
        const project = join(directory, ".clanka", "policy.sc")
        const user = join(home, ".config", "clanka", "policy.sc")
        const store = Context.get(
          yield* Layer.build(DynamicPolicy.layer({ directory, home })),
          PolicyStore,
        )
        const until = (predicate: (value: typeof defaultSnapshot) => boolean) =>
          Effect.gen(function* () {
            while (true) {
              const snapshot = yield* store.current
              if (predicate(snapshot)) return snapshot
              yield* Effect.sleep(20)
            }
          }).pipe(Effect.timeout(5000))
        assert.strictEqual((yield* store.current).origin, "builtin")
        yield* fs.makeDirectory(dirname(user), { recursive: true })
        yield* fs.writeFileString(user, source)
        const lower = yield* until((value) => value.origin === "user")
        yield* fs.makeDirectory(dirname(project))
        yield* fs.writeFileString(project, strict)
        const higher = yield* until((value) => value.origin === "project")
        assert.isTrue(yield* higher.policy.trip(1))
        yield* fs.writeFileString(project, "incomplete")
        const rejected = yield* until((value) => value.issues.length > 0)
        assert.strictEqual(rejected.version, higher.version)
        yield* fs.writeFileString(project + ".new", source)
        yield* fs.rename(project + ".new", project)
        const repaired = yield* until(
          (value) => value.version !== higher.version,
        )
        assert.isEmpty(repaired.issues)
        assert.isFalse(yield* repaired.policy.trip(1))
        yield* fs.remove(project)
        yield* until((value) => value.version === lower.version)
      }).pipe(Effect.scoped, provide),
    30_000,
  )

  it.effect(
    "discovers files in precedence order, re-reads identical timestamps and handles deletion",
    () =>
      Effect.gen(function* () {
        const { fs, store, user, project } = yield* setup
        assert.strictEqual(yield* PolicyStore.refresh(store), defaultSnapshot)
        yield* fs.writeFileString(user, source)
        const lower = yield* PolicyStore.refresh(store)
        assert.strictEqual(lower.origin, "user")
        assert.strictEqual(lower.revision, 1)
        yield* fs.writeFileString(project, source)
        yield* fs.utimes(project, 1, 1)
        const before = yield* PolicyStore.refresh(store)
        assert.strictEqual(before.origin, "project")
        assert.notStrictEqual(before.version, lower.version)
        yield* fs.writeFileString(project, strict)
        yield* fs.utimes(project, 1, 1)
        const after = yield* PolicyStore.refresh(store)
        assert.notStrictEqual(after.version, before.version)
        assert.strictEqual(after.revision, before.revision + 1)
        assert.isTrue(yield* after.policy.trip(1))
        assert.isFalse(yield* before.policy.trip(1))
        assert.strictEqual(yield* store.current, after)
        yield* fs.remove(project)
        assert.strictEqual(
          (yield* PolicyStore.refresh(store)).version,
          lower.version,
        )
        yield* fs.remove(user)
        const builtin = yield* PolicyStore.refresh(store)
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
        const before = yield* PolicyStore.refresh(store)
        for (const [candidate, kind] of [
          ["machine {", "invalid"],
          [source.replaceAll("RESET", "RETRY"), "contract"],
          [source.replace("origin: string", "origin: number"), "contract"],
          [source.replaceAll("route", "reroute"), "contract"],
          [source.replaceAll("trip", "retry"), "contract"],
          [
            source.replace("on RESET -> Ready", "on RESET -> Denied"),
            "contract",
          ],
          [" ".repeat(3 * maxSourceLength + 1), "invalid"],
        ] as const) {
          yield* fs.writeFileString(project, candidate)
          const rejected = yield* PolicyStore.refresh(store)
          assert.strictEqual(rejected.version, before.version)
          assert.strictEqual(rejected.revision, before.revision)
          assert.strictEqual(rejected.source, strict)
          assert.strictEqual(rejected.policy, before.policy)
          assert.isTrue(yield* rejected.policy.trip(1))
          assert.include(rejected.issues.join(" "), kind)
        }
        yield* fs.writeFile(project, new Uint8Array([0xff, 0xfe]))
        assert.strictEqual(
          (yield* PolicyStore.refresh(store)).version,
          before.version,
        )
        const cold = yield* (yield* open).current
        assert.strictEqual(cold.origin, "user")
        assert.isNotEmpty(cold.issues)
        yield* fs.writeFileString(project, source)
        const fixed = yield* PolicyStore.refresh(store)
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
        const expectedVersion = (yield* PolicyStore.refresh(store)).version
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
        const known = yield* PolicyStore.refresh(store)
        yield* fs.writeFileString(project, "incomplete")
        const attempt = store.replace({
          source,
          expectedVersion: known.version,
        })
        assert.strictEqual((yield* Effect.flip(attempt)).kind, "conflict")
        assert.strictEqual(yield* fs.readFileString(project), "incomplete")
        yield* fs.writeFileString(project, source)
        assert.strictEqual((yield* Effect.flip(attempt)).kind, "conflict")
        const projectVersion = (yield* PolicyStore.refresh(store)).version
        yield* fs.writeFileString(project, source.replaceAll("trip", "retry"))
        assert.strictEqual(
          (yield* PolicyStore.refresh(store)).version,
          projectVersion,
        )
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
        const initial = yield* PolicyStore.refresh(store)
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
        assert.strictEqual(
          (yield* PolicyStore.refresh(store)).version,
          winner.version,
        )
        assert.strictEqual(
          (yield* PolicyStore.refresh(peer)).version,
          winner.version,
        )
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
          const initial = yield* PolicyStore.refresh(store)
          assert.strictEqual(initial.origin, origin)
          const expectedVersion = initial.version
          const competing = peer.replace({
            source: strict,
            expectedVersion,
            target: "user",
          })
          const runWithServices = Effect.runPromiseWith(
            yield* Effect.context<never>(),
          )
          let outcome: string | undefined
          // Run the competing store after the final version check, before the real rename.
          vi.mocked(rename).mockImplementationOnce(async (from, to) => {
            // Even a very old lock belongs to its live owner.
            await nodeFs.utimes(user + ".lock", 1, 1)
            const result = await runWithServices(Effect.result(competing))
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
          assert.strictEqual(
            (yield* PolicyStore.refresh(peer)).version,
            expectedVersion,
          )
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
        const expectedVersion = (yield* PolicyStore.refresh(store)).version
        const attempt = store.replace({ source: strict, expectedVersion })
        const lock = project + ".lock"
        yield* fs.makeDirectory(lock)
        assert.strictEqual((yield* Effect.flip(attempt)).kind, "conflict")
        assert.isTrue(yield* fs.exists(lock))
        const unknown = join(lock, "unrecognized-owner")
        yield* fs.makeDirectory(unknown)
        yield* fs.utimes(lock, 1, 1)
        assert.strictEqual((yield* Effect.flip(attempt)).kind, "conflict")
        assert.isTrue(yield* fs.exists(unknown))
        yield* fs.remove(lock, { recursive: true })
        yield* fs.symlink(user, project)
        assert.include(
          (yield* PolicyStore.refresh(store)).issues.join(" "),
          "unsafe",
        )
        assert.strictEqual((yield* Effect.flip(attempt)).kind, "conflict")
        yield* fs.remove(dirname(project), { recursive: true })
        yield* fs.symlink(dirname(user), dirname(project))
        assert.include(
          (yield* PolicyStore.refresh(store)).issues.join(" "),
          "unsafe",
        )
        assert.strictEqual((yield* Effect.flip(attempt)).kind, "conflict")
        assert.strictEqual(yield* fs.readFileString(user), source)
        assert.deepStrictEqual(yield* fs.readDirectory(dirname(user)), [
          "policy.sc",
        ])
      }).pipe(Effect.scoped, provide),
    60_000,
  )
})
