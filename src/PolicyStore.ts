/**
 * File-backed implementation of the StateClause PolicyStore service.
 *
 * @since 1.0.0
 */
import * as Cause from "effect/Cause"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Queue from "effect/Queue"
import * as Semaphore from "effect/Semaphore"
import { hash, randomUUID } from "node:crypto"
import { constants, type BigIntStats, watchFile, unwatchFile } from "node:fs"
import * as fs from "node:fs/promises"
import { dirname } from "node:path"
import {
  sameFile,
  type VerifyLock,
  withPolicyLock,
} from "./stateclause/PolicyLock.ts"
import { sessionPolicyPaths } from "./stateclause/PolicyFiles.ts"
import {
  defaultSnapshot,
  PolicyError,
  type PolicySnapshot,
  PolicyStore,
  type PolicyUpdate,
} from "./stateclause/Policy.ts"
import {
  maxSourceLength,
  StateClauseRuntime,
} from "./stateclause/StateClauseRuntime.ts"

type Origin = Exclude<PolicySnapshot["origin"], "builtin">
type Verified = Omit<PolicySnapshot, "revision" | "issues">

interface Location {
  readonly origin: Origin
  readonly file: string
}

const failure = (kind: PolicyError["kind"], message: string) =>
  new PolicyError({ kind, message })

const conflict = () =>
  failure(
    "conflict",
    "Policy changed or is invalid. Check policy status and retry.",
  )

const io = <A>(run: () => Promise<A>) =>
  Effect.tryPromise({
    try: run,
    catch: (error) =>
      error instanceof PolicyError
        ? error
        : failure("io", "Could not access policy file"),
  })

// Include the contents even when editors preserve the timestamp and file size.
// The inode changes on each of our atomic replacements, including A → B → A.
const versionOf = (origin: Origin, info: BigIntStats, source: string) =>
  origin +
  ":" +
  hash("sha256", [info.dev, info.ino, info.mtimeNs, source].join(":"))

async function readFile(file: string) {
  const entry = await fs.lstat(file, { bigint: true })
  if (!entry.isFile()) {
    throw failure("unsafe", "Expected a regular policy file, without symlinks")
  }
  const handle = await fs.open(
    file,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  )
  try {
    const info = await handle.stat({ bigint: true })
    if (!info.isFile() || !sameFile(entry, info))
      throw failure("unsafe", "Expected a regular policy file")
    // A UTF-16 code unit encodes to at most three bytes. Bound even a file
    // growing after stat, and reject malformed UTF-8 instead of repairing it.
    if (info.size > maxSourceLength * 3) {
      throw failure("invalid", "Policy file exceeds the StateClause size limit")
    }
    const buffer = Buffer.alloc(Number(info.size) + 1)
    const { bytesRead: length } = await handle.read(buffer)
    if (
      length !== Number(info.size) ||
      info.ctimeNs !== (await handle.stat({ bigint: true })).ctimeNs
    ) {
      throw conflict()
    }
    try {
      const source = new TextDecoder("utf-8", {
        fatal: true,
        ignoreBOM: true,
      }).decode(buffer.subarray(0, length))
      return { source, info }
    } catch {
      throw failure("invalid", "Policy file must contain valid UTF-8")
    }
  } finally {
    await handle.close()
  }
}

async function checkDirectory(directory: string, create: boolean) {
  if (create) {
    try {
      await fs.mkdir(directory, { mode: 0o700 })
    } catch (error) {
      if (!(
        error instanceof Error &&
        "code" in error &&
        error.code === "EEXIST"
      )) {
        throw error
      }
    }
  }
  if (!(await fs.lstat(directory)).isDirectory()) {
    throw failure("unsafe", "Policy directories must not be symlinks")
  }
}

async function checkDirectories({ file, origin }: Location, create: boolean) {
  const directory = dirname(file)
  if (origin === "user") {
    const config = dirname(directory)
    await checkDirectory(dirname(config), create)
    await checkDirectory(config, create)
  }
  await checkDirectory(directory, create)
}

async function read(location: Location) {
  try {
    await checkDirectories(location, false)
    const { source, info } = await readFile(location.file)
    const { origin } = location
    return { origin, source, version: versionOf(origin, info, source) }
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT")
      return undefined
    throw error
  }
}

/** Validate an explicit candidate without installing it. */
export const validateFile = Effect.fn("PolicyStore.validateFile")(function* (
  file: string,
) {
  const { source } = yield* io(() => readFile(file))
  const runtime = yield* StateClauseRuntime
  yield* runtime.compile(source)
})

async function locked<A>(
  location: Location,
  run: (verify: VerifyLock) => Promise<A>,
) {
  await checkDirectories(location, true)
  return withPolicyLock(location.file, run)
}

async function write(
  project: Location,
  user: Location,
  origin: PolicySnapshot["origin"],
  { source, expectedVersion, target = "project" }: PolicyUpdate,
) {
  const location = target === "user" ? user : project
  const commit = async (verifyProject: VerifyLock, verifyUser?: VerifyLock) => {
    const temporary = location.file + "." + randomUUID() + ".tmp"
    const handle = await fs.open(
      temporary,
      constants.O_CREAT |
        constants.O_EXCL |
        constants.O_WRONLY |
        constants.O_NOFOLLOW,
      0o600,
    )
    let created: BigIntStats | undefined
    try {
      try {
        created = await handle.stat({ bigint: true })
        if (!created.isFile() || created.nlink !== 1n) throw conflict()
        await handle.writeFile(source)
        await handle.sync()
      } finally {
        await handle.close()
      }
      // Check the bytes and identity after close, when Windows has also
      // published the final write time. This is only on the commit path.
      const { info, source: stagedSource } = await readFile(temporary)
      if (
        !sameFile(created, info) ||
        info.nlink !== 1n ||
        stagedSource !== source
      )
        throw conflict()
      await verifyProject()
      await verifyUser?.()
      // Compare the highest-priority disk file, including invalid edits
      // obscured by a previously verified in-memory snapshot.
      const disk =
        (await read(project)) ?? (await read(user)) ?? defaultSnapshot
      if (
        disk.version !== expectedVersion ||
        (target === "user" && disk.origin === "project")
      )
        throw conflict()
      const staged = await fs.lstat(temporary, { bigint: true })
      if (
        !staged.isFile() ||
        staged.nlink !== 1n ||
        !sameFile(staged, info) ||
        staged.ctimeNs !== info.ctimeNs ||
        staged.size !== info.size
      )
        throw conflict()
      await fs.rename(temporary, location.file)
      return versionOf(location.origin, info, source)
    } catch (error) {
      // Never unlink another writer's replacement of the staging entry.
      const staged = await fs
        .lstat(temporary, { bigint: true })
        .catch(() => undefined)
      if (created && staged && sameFile(created, staged)) {
        await fs.unlink(temporary).catch(() => undefined)
      }
      throw error
    }
  }
  // Always acquire in project, user order. A project override depending on
  // a user or builtin snapshot must protect even an absent user file.
  return locked(project, (verifyProject) =>
    origin === "project"
      ? commit(verifyProject)
      : locked(user, (verifyUser) => commit(verifyProject, verifyUser)),
  )
}

/** Watch file names, including absent parents and atomic replacements. Node
 * shares each stat watcher across sessions. Only detach our own listener. */
const observe = Effect.fnUntraced(function* (
  paths: ReadonlyArray<string>,
  refresh: Effect.Effect<PolicySnapshot>,
) {
  const changes = yield* Queue.dropping<void>(1)
  const changed = () => {
    Queue.offerUnsafe(changes, undefined)
  }
  for (const path of paths) {
    yield* Effect.acquireRelease(
      Effect.sync(() =>
        watchFile(path, { persistent: false, interval: 500 }, changed),
      ),
      () => Effect.sync(() => unwatchFile(path, changed)),
    )
  }
  // Coalesce editor saves. A slow reconciliation also catches missed events
  // and filesystems that do not advance timestamps reliably.
  yield* Effect.forkScoped(
    Effect.forever(
      Effect.gen(function* () {
        yield* Queue.take(changes).pipe(Effect.timeoutOption("30 seconds"))
        yield* Effect.sleep(40)
        yield* Queue.clear(changes)
        yield* refresh.pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.interrupt
              : Effect.sync(() =>
                  process.emitWarning(
                    "Policy refresh failed. Keeping the previous snapshot and watching for changes.",
                  ),
                ),
          ),
        )
      }),
    ),
  )
})

/** Build once per project/session. Only refresh and write operations share
 * the publication queue. A reader never waits for file I/O or compilation. */
export const layer = (
  options: {
    readonly directory?: string
    readonly home?: string
    readonly watch?: boolean
  } = {},
) =>
  Layer.effect(
    PolicyStore,
    Effect.gen(function* () {
      const runtime = yield* StateClauseRuntime
      const publications = yield* Semaphore.make(1)
      const paths = yield* sessionPolicyPaths(
        options.directory,
        options.home,
      ).pipe(Effect.orDie)
      const project: Location = { origin: "project", file: paths.project }
      const user: Location = { origin: "user", file: paths.user }
      const verified = new Map<Origin, Verified>()
      let active = defaultSnapshot

      const select = (
        candidate: Verified,
        issues: Array<string>,
        unavailable?: Origin,
      ) => {
        const changed =
          candidate.version !== active.version ||
          active.unavailable !== unavailable
        if (changed || issues.length || active.issues.length) {
          active = Object.freeze({
            ...candidate,
            ...(unavailable && { unavailable }),
            revision: active.revision + Number(changed),
            issues: Object.freeze(issues),
          })
        }
        return active
      }

      const load = Effect.fnUntraced(function* (location: Location) {
        const file = yield* io(() => read(location))
        if (!file) {
          verified.delete(location.origin)
          return undefined
        }
        const previous = verified.get(file.origin)
        if (previous?.version === file.version) return previous
        const policy =
          previous?.source === file.source
            ? previous.policy
            : Object.freeze(yield* runtime.compile(file.source))
        const candidate = { ...file, policy }
        verified.set(file.origin, candidate)
        return candidate
      })

      const discover = Effect.gen(function* () {
        const issues: Array<string> = []
        let unavailable: Origin | undefined
        for (const location of [project, user]) {
          const candidate = yield* load(location).pipe(
            Effect.catch((error) => {
              issues.push(`${location.origin} [${error.kind}] ${error.message}`)
              const previous = verified.get(location.origin)
              if (!previous) unavailable ??= location.origin
              return Effect.succeed(previous)
            }),
          )
          if (candidate) return select(candidate, issues, unavailable)
        }
        return select(defaultSnapshot, issues, unavailable)
      })

      const replace = Effect.fn("PolicyStore.replace")(function* ({
        source,
        expectedVersion,
        target = "project",
      }: PolicyUpdate) {
        if (target !== "user" && target !== "project") {
          return yield* failure(
            "unsafe",
            "Expected a project or user policy target",
          )
        }
        if (!source.isWellFormed())
          return yield* failure("invalid", "Expected valid Unicode")
        const policy = Object.freeze(yield* runtime.compile(source))
        const before = yield* discover
        if (
          before.version !== expectedVersion ||
          before.issues.length ||
          (target === "user" && before.origin === "project")
        ) {
          return yield* conflict()
        }
        return yield* io(() =>
          write(project, user, before.origin, {
            source,
            expectedVersion,
            target,
          }),
        ).pipe(
          Effect.map((version) => {
            const candidate = { origin: target, source, version, policy }
            verified.set(target, candidate)
            return select(candidate, [])
          }),
          Effect.uninterruptible,
        )
      }, publications.withPermit)
      const refresh = publications.withPermit(discover)
      if (options.watch !== false)
        yield* observe([project.file, user.file], refresh)
      yield* refresh
      return PolicyStore.of({
        current: Effect.sync(() => active),
        paths,
        refresh,
        replace,
      })
    }),
  )
