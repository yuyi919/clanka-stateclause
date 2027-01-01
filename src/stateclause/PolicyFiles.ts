import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Predicate from "effect/Predicate"
import * as fs from "node:fs/promises"
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path"
import { parsePatch } from "../ApplyPatch.ts"
import * as Environment from "../Environment.ts"
import type { PolicyPaths } from "./Policy.ts"

/** The same per-call working directory used by the executor and file tools. */
export class CurrentDirectory extends Context.Service<
  CurrentDirectory,
  string
>()("clanka/AgentTools/CurrentDirectory") {}

export const policyPaths = (
  directory = process.cwd(),
  home = Environment.systemHome(),
): PolicyPaths =>
  Object.freeze({
    project: resolve(directory, ".clanka", "policy.sc"),
    user: resolve(home, ".config", "clanka", "policy.sc"),
  })

export const sessionPolicyPaths = (directory?: string, home?: string) =>
  home === undefined
    ? Effect.map(Environment.localHome, (profile) =>
        policyPaths(directory, profile),
      )
    : Effect.succeed(policyPaths(directory, home))

export const mutatesFiles = (tool: string) =>
  tool === "writeFile" ||
  tool === "applyPatch" ||
  tool === "renameFile" ||
  tool === "removeFile"

// Use the tool's parser, including the move destination of every diff format.
// Check the entire patch before any of its writes are attempted.
function destinations(tool: string, input: unknown) {
  switch (tool) {
    case "writeFile":
      return Predicate.hasProperty(input, "path") ? [input.path] : []
    case "removeFile":
      return [input]
    case "renameFile":
      return Predicate.hasProperty(input, "from") &&
        Predicate.hasProperty(input, "to")
        ? [input.from, input.to]
        : []
    case "applyPatch":
      return typeof input === "string"
        ? parsePatch(input).flatMap((patch) =>
            patch.type === "update" && patch.movePath !== undefined
              ? [patch.path, patch.movePath]
              : [patch.path],
          )
        : []
    default:
      return []
  }
}

const absent = (error: unknown) =>
  Predicate.isObject(error) && "code" in error && error.code === "ENOENT"

// realpath alone fails when the file or any parent does not exist. Resolve
// the longest existing prefix and follow dangling links as well, so an
// alias cannot create the first override. Unresolvable paths fail closed.
async function canonical(path: string, links = 0): Promise<string> {
  try {
    return await fs.realpath(path)
  } catch (error) {
    if (!absent(error) || dirname(path) === path || links >= 40) throw error
  }
  const info = await fs.lstat(path).catch((error) => {
    if (!absent(error)) throw error
    return undefined
  })
  if (info?.isSymbolicLink()) {
    // A raw link can contain "directory-link/../file". Resolve the linked
    // directory before interpreting "..", even when file is still absent.
    const link = await fs.readlink(path)
    return canonical(
      isAbsolute(link) ? link : dirname(path) + sep + link,
      links + 1,
    )
  }
  return join(await canonical(dirname(path), links), basename(path))
}

function key(path: string) {
  if (process.platform === "win32") {
    return path
      .toLowerCase()
      .replace(/^\\\\\?\\/, "")
      .replace(/[. ]+(?=\\|$)/g, "")
  }
  return process.platform === "darwin" ? path.normalize().toLowerCase() : path
}

function overlaps(path: string, file: string) {
  const target = key(path)
  const reserved = key(file)
  return (
    target === reserved ||
    reserved.startsWith(target + sep) ||
    target.startsWith(reserved + sep) ||
    target === reserved + ".lock" ||
    target.startsWith(reserved + ".lock" + sep) ||
    (target.startsWith(reserved + ".") && target.endsWith(".tmp")) ||
    (process.platform === "win32" && target.startsWith(reserved + ":"))
  )
}

async function identity(path: string) {
  try {
    return await fs.stat(path, { bigint: true })
  } catch (error) {
    if (!absent(error)) throw error
    return undefined
  }
}

async function reserved(targets: ReadonlyArray<string>, paths: PolicyPaths) {
  const files = [paths.project, paths.user]
  if (targets.some((path) => files.some((file) => overlaps(path, file))))
    return true
  const real = await Promise.all(files.map((file) => canonical(file)))
  // Keep both directory entries and their referents. A rename can displace
  // a policy link or its parent without ever touching the linked contents.
  const entries = await Promise.all(
    files.map(async (file, i) =>
      file === real[i]
        ? file
        : join(await canonical(dirname(file)), basename(file)),
    ),
  )
  const protectedPaths = [...files, ...entries, ...real]
  const matches = await Promise.all(
    targets.map(async (target) => {
      const path = await canonical(target)
      if (protectedPaths.some((file) => overlaps(path, file))) return true
      // A second hard link has a different realpath but shares file contents.
      const info = await identity(path)
      if (!info?.isFile() || info.nlink < 2n) return false
      const others = await Promise.all(real.map(identity))
      return others.some(
        (other) => other && info.dev === other.dev && info.ino === other.ino,
      )
    }),
  )
  return matches.some(Boolean)
}

export const targetsPolicy = Effect.fnUntraced(function* (
  paths: PolicyPaths | undefined,
  tool: string,
  params: unknown,
) {
  const cwd = Option.getOrElse(
    yield* Effect.serviceOption(CurrentDirectory),
    () => (paths ? dirname(dirname(paths.project)) : process.cwd()),
  )
  const protectedPaths =
    paths ??
    (yield* sessionPolicyPaths(cwd).pipe(Effect.orElseSucceed(() => undefined)))
  if (!protectedPaths) return true
  return yield* Effect.tryPromise(async () => {
    const targets = destinations(tool, params)
      .filter(Predicate.isString)
      .map((path) => resolve(cwd, path))
    return targets.length > 0 && reserved(targets, protectedPaths)
  }).pipe(Effect.orElseSucceed(() => true))
})
