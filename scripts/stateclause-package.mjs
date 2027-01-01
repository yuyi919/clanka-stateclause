// This bootstrap code must work before installing any host dependencies.
import { execFileSync } from "node:child_process"
import { existsSync } from "node:fs"
import { basename, join } from "node:path"
import { isDeepStrictEqual } from "node:util"
import { gunzipSync } from "node:zlib"

export function stagedRevision(root) {
  const entry = execFileSync(
    "git",
    ["ls-files", "--stage", "--", "vendor/stateclause"],
    {
      cwd: root,
      encoding: "utf8",
    },
  ).trim()
  const match = /^160000 ([0-9a-f]+) 0\tvendor\/stateclause$/.exec(entry)
  if (!match)
    throw new Error("Expected a single staged vendor/stateclause gitlink")
  return match[1]
}

// execFile cannot run a Windows .cmd shim. Use the native program or the
// Node entry next to the shim, including npm exec's isolated node_modules.
export function windowsLauncher(name, directories) {
  const entry = name === "npm" ? "npm-cli.js" : "pnpm.mjs"
  for (const directory of directories) {
    if (!directory) continue
    const exe = join(directory, name + ".exe")
    if (existsSync(exe)) return [exe]
    const root =
      basename(directory) === ".bin"
        ? join(directory, "..")
        : join(directory, "node_modules")
    const native = join(root, name, name + ".exe")
    if (existsSync(native)) return [native]
    const cli = join(root, name, "bin", entry)
    if (existsSync(cli)) return [process.execPath, cli]
  }
  throw new Error(
    "Cannot locate the Windows executable or Node entry for " + name,
  )
}

function octal(block, start, end) {
  const field = block.toString("latin1", start, end).replace(/[\0 ]+$/, "")
  if (!/^[0-7]+$/.test(field))
    throw new Error("Invalid compiler archive header")
  return Number.parseInt(field, 8)
}

// The pinned packer emits regular USTAR files only. Compare their records
// in memory without extracting anything. Reject unsupported layouts, duplicate
// paths, broken checksums and truncated archives.
function files(data) {
  const tar = gunzipSync(data, { maxOutputLength: 64 * 1024 * 1024 })
  const entries = new Map()
  for (let offset = 0; offset + 512 <= tar.length;) {
    const header = tar.subarray(offset, offset + 512)
    if (header.every((byte) => byte === 0)) {
      if (
        !entries.size ||
        tar.length - offset < 1024 ||
        tar.length % 512 ||
        !tar.subarray(offset).every((byte) => byte === 0)
      )
        break
      return entries
    }
    if (header[156] !== 48 || header.toString("latin1", 257, 262) !== "ustar")
      break
    const sum = octal(header, 148, 156)
    header.fill(32, 148, 156)
    if (header.reduce((a, b) => a + b, 0) !== sum) break
    const size = octal(header, 124, 136)
    const name =
      header.toString("latin1", 345, 500) + header.toString("latin1", 0, 100)
    if (entries.has(name)) break
    // Normalize ownership, modification time and umask differences. Keep
    // executable and special bits, paths, lengths and all payload bytes.
    const mode = octal(header, 100, 108)
    header.fill(0, 100, 124)
    header.writeUInt32BE(mode & 0o7711, 100)
    header.fill(0, 136, 148)
    header.fill(0, 265, 329)
    entries.set(name, tar.subarray(offset, offset + 512 + size))
    offset += 512 + Math.ceil(size / 512) * 512
  }
  throw new Error("Unsupported compiler archive")
}

export function sameArchive(left, right) {
  if (left.equals(right)) return true
  try {
    return isDeepStrictEqual(files(left), files(right))
  } catch {
    return false
  }
}
