/**
 * Host settings are lazy so each session can supply its own ConfigProvider.
 *
 * @since 1.0.0
 */
import * as Config from "effect/Config"
import * as Effect from "effect/Effect"
import * as Path from "effect/Path"
import { homedir } from "node:os"

// The CLI owns flag validation and defaults. Keep its help and config lookups
// on the same keys without importing any CLI or provider modules here.
export const cli = {
  subagentModel: "CLANKA_SUBAGENT_MODEL",
  summarizerModel: "CLANKA_SUMMARIZER_MODEL",
  apiKey: "CLANKA_OPENAI_API_KEY",
  apiUrl: "CLANKA_OPENAI_API_URL",
  fast: "CLANKA_FAST",
  compaction: "CLANKA_COMPACTION",
  compactionThreshold: "CLANKA_COMPACTION_THRESHOLD",
  fetch: "CLANKA_FETCH",
  mcp: "CLANKA_MCP",
  policyMode: "CLANKA_POLICY_MODE",
  reasoning: "CLANKA_REASONING",
} as const

// Git Bash and other shells can set HOME explicitly on Windows. Preserve it
// before trying the profile or a complete Windows drive and home path pair.
export const home = Config.NonEmptyString("HOME").pipe(
  Config.orElse(() => Config.NonEmptyString("USERPROFILE")),
  Config.orElse(() =>
    Config.all([
      Config.NonEmptyString("HOMEDRIVE"),
      Config.NonEmptyString("HOMEPATH"),
    ]).pipe(Config.map(([drive, path]) => drive + path)),
  ),
)

// Local skill discovery and policy files also support the OS account's
// home when a launcher supplies no profile variables. Never resolve an
// empty home against the project directory.
export const systemHome = () => {
  const value = homedir()
  if (!value) throw new Error("Cannot resolve the OS home directory")
  return value
}

export const localHome = home.pipe(
  Effect.catch((error) => Effect.try({ try: systemHome, catch: () => error })),
)

export const hermesHome = Effect.option(Config.NonEmptyString("HERMES_HOME"))

// XDG selects the cache, ACP session and MCP config root. User policies and
// skills stay under the profile independently of any cache override.
export const configDirectory = Effect.gen(function* () {
  const path = yield* Path.Path
  const directory = yield* Config.NonEmptyString("XDG_CONFIG_HOME").pipe(
    Config.orElse(() =>
      home.pipe(Config.map((value) => path.join(value, ".config"))),
    ),
  )
  return path.join(directory, "clanka")
})

/** Resolve MCP substitutions from the same provider used for discovery. */
export const variable = (name: string) =>
  Effect.option(name === "HOME" ? home : Config.String(name))

// Windows launchers often expose Path instead of PATH.
export const executablePath = Config.NonEmptyString("PATH").pipe(
  Config.orElse(() => Config.NonEmptyString("Path")),
  Effect.orElseSucceed(() => ""),
)
export const claudePath = Effect.option(
  Config.NonEmptyString("CLANKA_CLAUDE_PATH"),
)

export const antigravityClient = Config.all({
  id: Config.NonEmptyString("CLANKA_ANTIGRAVITY_CLIENT_ID"),
  secret: Config.Redacted("CLANKA_ANTIGRAVITY_CLIENT_SECRET"),
})

/** A child process inherits a copy of the actual environment. Keep arbitrary
 * inherited values separate from typed application configuration. */
export const childEnvironment = (): Record<string, string> => {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value
  }
  return env
}
