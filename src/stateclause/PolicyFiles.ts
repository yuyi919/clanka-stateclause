import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Predicate from "effect/Predicate"
import * as fs from "node:fs/promises"
import { homedir } from "node:os"
import { basename, dirname, join, resolve, sep } from "node:path"
import { parsePatch } from "../ApplyPatch.ts"
import type { PolicyPaths } from "./Policy.ts"

/** The same per-call working directory used by the executor and file tools. */
export class CurrentDirectory extends Context.Service<
  CurrentDirectory,
  string
>()("clanka/AgentTools/CurrentDirectory") {}

export const policyPaths = (
  directory = process.cwd(),
  home = homedir(),
): PolicyPaths =>
  Object.freeze({
    project: resolve(directory, ".clanka", "policy.sc"),
    user: resolve(home, ".config", "clanka", "policy.sc"),
  })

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
    return canonical(resolve(dirname(path), await fs.readlink(path)), links + 1)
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
    target.startsWith(reserved + ".lock") ||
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
  const matches = await Promise.all(
    targets.map(async (target) => {
      const path = await canonical(target)
      if (real.some((file) => overlaps(path, file))) return true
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
  return yield* Effect.tryPromise(async () => {
    const targets = destinations(tool, params)
      .filter(Predicate.isString)
      .map((path) => resolve(cwd, path))
    return targets.length > 0 && reserved(targets, paths ?? policyPaths(cwd))
  }).pipe(Effect.orElseSucceed(() => true))
})
