/** Cooperative writer exclusion for a single policy file. */
import { hash, randomUUID } from "node:crypto"
import type { BigIntStats } from "node:fs"
import * as fs from "node:fs/promises"
import { hostname } from "node:os"
import { dirname, join } from "node:path"
import { PolicyError } from "./Policy.ts"

export const sameFile = (a: BigIntStats, b: BigIntStats) =>
  a.dev === b.dev && a.ino === b.ino

const conflict = () =>
  new PolicyError({
    kind: "conflict",
    message: "Could not acquire or retain policy.sc.lock",
  })

const codeIs = (error: unknown, code: string) =>
  error instanceof Error && "code" in error && error.code === code

const localHost = hash("sha256", hostname()).slice(0, 16)
const marker =
  /^owner-([a-f0-9]{16})-([1-9][0-9]{0,9})-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/
const emptyGraceMs = 5 * 60_000

// A live, foreign or inaccessible process is never presumed dead based on
// elapsed time. A directory name encodes the owner in one filesystem step.
function exited(name: string) {
  const match = marker.exec(name)
  if (!match || match[1] !== localHost) return false
  const pid = Number(match[2])
  if (pid === process.pid || pid > 0x7fffffff) return false
  try {
    process.kill(pid, 0)
    return false
  } catch (error) {
    return codeIs(error, "ESRCH")
  }
}

const stat = (path: string) => fs.lstat(path, { bigint: true })

async function directory(path: string) {
  const info = await stat(path)
  if (!info.isDirectory()) throw conflict()
  return info
}

async function acquire(lock: string) {
  try {
    await fs.mkdir(lock, { mode: 0o700 })
    return
  } catch (error) {
    if (!codeIs(error, "EEXIST")) throw error
  }
  // Reclaim at most once. Never recursively delete or move a lock that
  // another contender may have replaced after our inspection.
  try {
    const before = await directory(lock)
    const entries = await fs.readdir(lock)
    const [owner] = entries
    if (owner === undefined) {
      // Older clients and crashes between mkdir and owner creation.
      if (Date.now() - Number(before.mtimeMs) < emptyGraceMs) throw conflict()
    } else if (entries.length !== 1 || !exited(owner)) throw conflict()
    if (!sameFile(before, await directory(lock))) throw conflict()
    if (owner !== undefined) await fs.rmdir(join(lock, owner))
    await fs.rmdir(lock)
    await fs.mkdir(lock, { mode: 0o700 })
  } catch {
    throw conflict()
  }
}

export type VerifyLock = () => Promise<void>

export async function withPolicyLock<A>(
  file: string,
  run: (verify: VerifyLock) => Promise<A>,
) {
  const parent = dirname(file)
  const folder = await directory(parent)
  const lock = file + ".lock"
  const name = "owner-" + localHost + "-" + process.pid + "-" + randomUUID()
  const owner = join(lock, name)
  await acquire(lock)
  const identity = await directory(lock)
  let marked = false
  try {
    await fs.mkdir(owner, { mode: 0o700 })
    marked = true
    const token = await directory(owner)
    const verify = async () => {
      try {
        // Even contenders recovering the same empty directory must never
        // share a lock between mkdir and publishing their owner markers.
        const entries = await fs.readdir(lock)
        if (
          entries.length !== 1 ||
          entries[0] !== name ||
          !sameFile(folder, await directory(parent)) ||
          !sameFile(identity, await directory(lock)) ||
          !sameFile(token, await directory(owner))
        )
          throw conflict()
      } catch {
        throw conflict()
      }
    }
    await verify()
    return await run(verify)
  } finally {
    try {
      if (sameFile(identity, await directory(lock))) {
        if (marked) await fs.rmdir(owner)
        await fs.rmdir(lock)
      }
    } catch (error) {
      // Cleanup must not change a successful rename or mask a failed write.
      if (!codeIs(error, "ENOENT"))
        process.emitWarning("Policy lock cleanup failed. Check policy.sc.lock.")
    }
  }
}
