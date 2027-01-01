import { execFileSync } from "node:child_process"
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { gzipSync, gunzipSync } from "node:zlib"
import { assert, it } from "vitest"
import {
  sameArchive,
  stagedRevision,
  windowsLauncher,
} from "./stateclause-package.mjs"

const temp = (test) => {
  const directory = mkdtempSync(join(tmpdir(), "clanka sync "))
  try {
    test(directory)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

it("reads the staged submodule revision even before a parent commit", () =>
  temp((cwd) => {
    const git = (...args) => execFileSync("git", args, { cwd })
    git("init", "-q")
    const oid = "1".repeat(40)
    git(
      "update-index",
      "--add",
      "--cacheinfo",
      "160000," + oid + ",vendor/stateclause",
    )
    assert.strictEqual(stagedRevision(cwd), oid)
  }))

it("runs npm and the isolated pnpm via Node without interpreting shim arguments", () =>
  temp((directory) => {
    const root = join(directory, "node_modules")
    for (const [name, script, bin] of [
      ["npm", "npm-cli.js", directory],
      ["pnpm", "pnpm.mjs", join(root, ".bin")],
    ]) {
      const entry = join(root, name, "bin", script)
      mkdirSync(dirname(entry), { recursive: true })
      mkdirSync(bin, { recursive: true })
      writeFileSync(join(bin, name + ".cmd"), "")
      writeFileSync(entry, "process.stdout.write(process.argv[2])")
      const [file, ...args] = windowsLauncher(name, [bin])
      const path = "directory with spaces & punctuation"
      assert.strictEqual(
        execFileSync(file, [...args, path], { encoding: "utf8" }),
        path,
      )
      if (name === "pnpm") {
        const native = join(root, "pnpm", "pnpm.exe")
        writeFileSync(native, "")
        assert.deepStrictEqual(windowsLauncher(name, [bin]), [native])
      }
    }
  }))

it("ignores gzip and tar timestamps while detecting changes in contents, mode and names", () => {
  const original = readFileSync(
    new URL("../vendor/stateclause-compiler.tgz", import.meta.url),
  )
  const rewrite = (offset) => {
    const tar = gunzipSync(original)
    tar[offset] ^= 1
    tar.fill(32, 148, 156)
    const sum = tar.subarray(0, 512).reduce((a, b) => a + b, 0)
    tar.write(sum.toString(8).padStart(7, "0") + "\0", 148)
    return gzipSync(tar)
  }
  assert.isTrue(sameArchive(original, rewrite(146)))
  for (const offset of [10, 106, 512])
    assert.isFalse(sameArchive(original, rewrite(offset)))
  assert.isFalse(
    sameArchive(original, gzipSync(gunzipSync(original).subarray(0, 1024))),
  )
})
