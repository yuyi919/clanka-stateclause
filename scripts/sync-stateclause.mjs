// Run before pnpm install when refreshing the vendored compiler. No host
// dependencies are required. The checked-in tarball serves clean worktrees.
import { execFileSync } from "node:child_process"
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
} from "node:fs"
import { join, resolve } from "node:path"

const root = resolve(import.meta.dirname, "..")
const vendor = join(root, "vendor/stateclause")
const compiler = join(vendor, "packages/statechart-compiler")
const archive = join(root, "vendor/stateclause-compiler.tgz")
const check = process.argv.includes("--check")
// Require the pinned npm toolchain and pnpm store to be populated already.
// Pass the flag through both package managers, including the isolated run.
const offline = process.argv.includes("--offline") ? ["--offline"] : []

function run(cwd, file, args, capture = false) {
  const output = execFileSync(file, args, {
    cwd,
    stdio: capture ? "pipe" : "inherit",
    encoding: "utf8",
  })
  return output?.trim()
}

const pin = run(root, "git", ["rev-parse", "HEAD:vendor/stateclause"], true)
function checkSource() {
  if (!existsSync(join(vendor, ".git"))) {
    throw new Error("Run git submodule update --init vendor/stateclause first")
  }
  const head = run(vendor, "git", ["rev-parse", "HEAD"], true)
  const dirty = run(vendor, "git", ["status", "--porcelain"], true)
  if (head !== pin || dirty) {
    throw new Error(
      `Expected a clean vendor/stateclause at ${pin}. Found ${head}\n${dirty}`,
    )
  }
}

checkSource()
const node = readFileSync(join(vendor, ".node-version"), "utf8").trim()
const { packageManager } = JSON.parse(
  readFileSync(join(vendor, "package.json"), "utf8"),
)

if (!process.argv.includes("--toolchain")) {
  // npm exec isolates these pinned binaries from Clanka's pnpm 10 workspace.
  run(vendor, "npm", [
    "exec",
    "--yes",
    ...offline,
    `--package=node@${node}`,
    `--package=${packageManager}`,
    "--",
    "node",
    import.meta.filename,
    "--toolchain",
    ...offline,
    ...(check ? ["--check"] : []),
  ])
} else {
  const version = run(vendor, "pnpm", ["--version"], true)
  if (process.versions.node !== node || `pnpm@${version}` !== packageManager) {
    throw new Error(`Expected Node ${node} and ${packageManager}`)
  }
  run(vendor, "pnpm", [
    "--filter",
    "@stateclause/compiler",
    "--filter",
    "@stateclause/workspace",
    "install",
    "--frozen-lockfile",
    ...offline,
  ])
  run(vendor, "pnpm", ["exec", "vp", "run", "@stateclause/compiler#build:unit"])
  checkSource()
  const stage = mkdtempSync(join(root, "vendor/.pack-"))
  try {
    const packed = join(stage, "compiler.tgz")
    run(compiler, "pnpm", ["pack", "--out", packed], true)
    if (check) {
      if (
        !existsSync(archive) ||
        !readFileSync(archive).equals(readFileSync(packed))
      ) {
        throw new Error(
          "Compiler archive differs. Run pnpm sync:stateclause and update the lockfile.",
        )
      }
    } else {
      renameSync(packed, archive)
    }
    console.log(
      `${check ? "Verified" : "Packed"} @stateclause/compiler from ${pin}`,
    )
  } finally {
    rmSync(stage, { recursive: true, force: true })
  }
}
