import * as NodePath from "@effect/platform-node/NodePath"
import { assert, describe, it } from "@effect/vitest"
import * as ConfigProvider from "effect/ConfigProvider"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Environment from "./Environment.ts"

const withEnv = (env: Record<string, string>) =>
  Effect.provideService(
    ConfigProvider.ConfigProvider,
    ConfigProvider.fromEnv({ env, preserveEmptyStrings: true }),
  )

describe("host environment", () => {
  const windows = { HOMEDRIVE: "D:", HOMEPATH: "\\Users\\Fallback" }

  it.effect("uses a non-empty HOME before the Windows profile", () =>
    Effect.gen(function* () {
      assert.strictEqual(yield* Environment.home, "/home/explicit")
      assert.strictEqual(
        yield* Environment.configDirectory,
        "/home/explicit/.config/clanka",
      )
    }).pipe(
      withEnv({
        HOME: "/home/explicit",
        USERPROFILE: "C:\\Users\\Other",
        ...windows,
      }),
      Effect.provide(NodePath.layerPosix),
    ),
  )

  it.effect(
    "uses USERPROFILE with missing or empty HOME and XDG_CONFIG_HOME",
    () =>
      Effect.gen(function* () {
        const profile = "C:\\Users\\名字 With Spaces"
        for (const env of [{}, { HOME: "", XDG_CONFIG_HOME: "" }]) {
          const directory = yield* Environment.configDirectory.pipe(
            withEnv({ ...windows, USERPROFILE: profile, ...env }),
          )
          assert.strictEqual(directory, profile + "\\.config\\clanka")
        }
      }).pipe(Effect.provide(NodePath.layerWin32)),
  )

  it.effect("requires both HOMEDRIVE and HOMEPATH for a Windows home", () =>
    Effect.gen(function* () {
      const config = yield* Environment.configDirectory.pipe(
        withEnv({ HOME: "", USERPROFILE: "", ...windows }),
      )
      assert.strictEqual(config, "D:\\Users\\Fallback\\.config\\clanka")
      for (const env of [
        {},
        { HOMEPATH: windows.HOMEPATH },
        { HOMEDRIVE: "C:" },
      ]) {
        const directory = yield* Effect.option(
          Environment.configDirectory,
        ).pipe(withEnv(env))
        assert.isTrue(Option.isNone(directory))
      }
    }).pipe(Effect.provide(NodePath.layerWin32)),
  )

  it.effect(
    "honors XDG_CONFIG_HOME with or without a profile and leaves the profile alone",
    () =>
      Effect.gen(function* () {
        const env = { XDG_CONFIG_HOME: "\\\\server\\share\\settings" }
        const profile = { ...env, USERPROFILE: "C:\\Users\\Owner" }
        for (const settings of [env, profile]) {
          const directory = yield* Environment.configDirectory.pipe(
            withEnv(settings),
          )
          assert.strictEqual(directory, "\\\\server\\share\\settings\\clanka")
        }
        assert.strictEqual(
          yield* Environment.localHome.pipe(withEnv(profile)),
          profile.USERPROFILE,
        )
      }).pipe(Effect.provide(NodePath.layerWin32)),
  )

  it.effect(
    "reads the executable path and Claude override from each session",
    () =>
      Effect.gen(function* () {
        const env = { Path: "C:\\tools", CLANKA_CLAUDE_PATH: "D:\\claude.exe" }
        assert.strictEqual(
          yield* Environment.executablePath.pipe(withEnv(env)),
          env.Path,
        )
        assert.strictEqual(
          yield* Environment.executablePath.pipe(
            withEnv({ ...env, PATH: "/bin" }),
          ),
          "/bin",
        )
        assert.deepStrictEqual(
          yield* Environment.claudePath.pipe(withEnv(env)),
          Option.some(env.CLANKA_CLAUDE_PATH),
        )
        assert.deepStrictEqual(
          yield* Environment.claudePath.pipe(withEnv({})),
          Option.none(),
        )
      }),
  )
})
