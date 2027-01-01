#!/usr/bin/env -S node --optimize-for-size
import * as Effect from "effect/Effect"
import * as Prompt from "effect/cli/Prompt"
import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient"
import * as Argument from "effect/cli/Argument"
import * as Command from "effect/cli/Command"
import * as Flag from "effect/cli/Flag"
import * as GlobalFlag from "effect/cli/GlobalFlag"
import * as NodeServices from "@effect/platform-node/NodeServices"
import * as NodeRuntime from "@effect/platform-node/NodeRuntime"
import * as GlobalWebSocket from "./GlobalWebSocket.ts"
import * as Acp from "./Acp.ts"
import * as AcpSessionStore from "./AcpSessionStore.ts"
import * as AgentExecutor from "./AgentExecutor.ts"
import * as Agent from "./Agent.ts"
import * as Antigravity from "./Antigravity.ts"
import { AntigravityAuth } from "./AntigravityAuth.ts"
import * as Compaction from "./Compaction.ts"
import * as McpConfig from "./McpConfig.ts"
import * as McpServers from "./McpServers.ts"
import * as ModelLayer from "./ModelLayer.ts"
import * as ModelsRepo from "./ModelsRepo.ts"
import * as OpenAiCompat from "./OpenAiCompat.ts"
import * as DynamicPolicy from "./PolicyStore.ts"
import * as PolicySession from "./PolicySession.ts"
import * as PolicyTerminal from "./PolicyTerminal.ts"
import { PolicyMode, PolicyStore } from "./stateclause/Policy.ts"
import { StateClauseRuntime } from "./stateclause/StateClauseRuntime.ts"
import * as Stream from "effect/Stream"
import * as Stdio from "effect/Stdio"
import { pipe } from "effect/Function"
import * as Layer from "effect/Layer"
import * as Logger from "effect/Logger"
import * as Path from "effect/Path"
import * as Schema from "effect/Schema"
import * as Config from "effect/Config"
import * as KeyValueStore from "effect/persistence/KeyValueStore"
import * as Option from "effect/Option"
import type * as Redacted from "effect/Redacted"
import * as AuthCodeHandler from "./AuthCodeHandler.ts"
import * as DeviceCodeHandler from "./DeviceCodeHandler.ts"
import packageJson from "../package.json" with { type: "json" }

// `--reported-version` replaces the version clanka reports, for `--version`
// and to ACP clients, so it can pass the version gates of kiro launchers such
// as Multica. The built-in `--version` prints the version given to
// `Command.run`, so the value is read from argv before the CLI parses it.
const ReportedVersion = GlobalFlag.Setting("reported-version")({
  flag: Flag.String("reported-version").pipe(
    Flag.withDescription(
      "Report this version instead of clanka's own, for --version and to ACP clients",
    ),
    Flag.optional,
  ),
})

const reportedVersion = (args: ReadonlyArray<string>) => {
  for (const [index, arg] of args.entries()) {
    if (arg === "--") return undefined
    if (arg === "--reported-version") return args[index + 1]
    if (arg.startsWith("--reported-version=")) {
      return arg.slice("--reported-version=".length)
    }
  }
  return undefined
}

const version = reportedVersion(process.argv.slice(2)) ?? packageJson.version

// node:http instead of undici: the undici package adds ~15 MB of RSS on top of
// the HTTP stack Node loads anyway, and unlike fetch it imposes no request
// timeouts on long model calls.
const HttpClientLive = NodeHttpClient.layerNodeHttpNoAgent.pipe(
  Layer.provide(NodeHttpClient.layerAgentOptions({ keepAlive: true })),
)

type Provider = ModelsRepo.Provider

const providers = ModelsRepo.Provider.literals

// The models of the Antigravity account. Signs in first, however long that
// takes, and fails when the sign-in does. A failed listing serves no models.
const antigravityModels = Effect.gen(function* () {
  yield* AntigravityAuth.use((auth) => auth.get)
  const client = yield* Antigravity.AntigravityClient
  return yield* client.models.pipe(
    Effect.timeout("15 seconds"),
    Effect.catch((error) =>
      Effect.logWarning("Failed to list the Antigravity models", error).pipe(
        Effect.as([]),
      ),
    ),
  )
}).pipe(Effect.provide([AntigravityAuth.layer, Antigravity.layerClient]))

const catalogModels = Effect.fnUntraced(function* (provider: Provider) {
  const repo = yield* ModelsRepo.ModelsRepo
  const catalog = (yield* repo.models).filter(
    (model) => model.provider === provider,
  )
  return catalog.length > 0
    ? catalog
    : ModelsRepo.fallback.filter((model) => model.provider === provider)
})

// Pick one of the provider's models, filtering by name as the user types,
// then one of its reasoning efforts. A model whose efforts are unknown runs
// at the provider's default effort. A provider with no models takes a typed
// <model>[/<effort>].
const selectModel = Effect.fnUntraced(function* (provider: Provider) {
  const models =
    provider === "antigravity"
      ? yield* antigravityModels
      : yield* catalogModels(provider)
  if (models.length === 0) {
    return ModelLayer.parseModel(
      yield* Prompt.String({ message: "Enter a model id" }),
    )
  }
  const defaultId = ModelsRepo.fallback.find(
    (model) => model.provider === provider,
  )?.id
  const model = yield* Prompt.AutoComplete({
    message: "Select a model",
    choices: models.map((model) => ({
      title: model.name,
      description: model.id,
      value: model,
      selected: model.id === defaultId,
    })),
  })
  if (model.efforts === undefined) {
    return { model: model.id, effort: undefined }
  }
  if (model.efforts.length === 0) {
    return { model: model.id, effort: null }
  }
  const effort = yield* Prompt.Select({
    message: "Select a reasoning effort",
    choices: model.efforts.map((effort) => ({
      title: effort,
      value: effort,
      selected: effort === "medium",
    })),
  })
  return { model: model.id, effort }
})

const ModelId = Schema.String.pipe(
  Schema.check(
    Schema.makeFilter(
      (modelId: string) =>
        Option.isSome(ModelLayer.parseModelSpec(modelId)) ||
        `Invalid model "${modelId}", expected <provider>/<model>[/<effort>] with provider one of ${providers.join(", ")}`,
    ),
  ),
)

// An `--subagent-model` or `--summarizer-model` value. Without an effort, the
// provider's default effort is used.
const auxiliaryModel = (options: {
  readonly name: string
  readonly env: string
  readonly description: string
}) =>
  Flag.String(options.name).pipe(
    Flag.withDescription(
      `${options.description} As <provider>/<model>[/<effort>], e.g. openai/gpt-6-astra/low; also ${options.env}.`,
    ),
    Flag.withFallbackConfig(Config.String(options.env)),
    Flag.withSchema(ModelId),
    Flag.map((modelId) =>
      Option.getOrThrow(ModelLayer.parseModelSpec(modelId)),
    ),
    Flag.optional,
  )

const subagentModel = auxiliaryModel({
  name: "subagent-model",
  env: "CLANKA_SUBAGENT_MODEL",
  description: "Run sub-agents on this model instead of the agent's model.",
})

const summarizerModel = auxiliaryModel({
  name: "summarizer-model",
  env: "CLANKA_SUMMARIZER_MODEL",
  description:
    "Summarize the history for compaction with this model instead of the agent's model.",
})

const auxiliaryModels = (flags: {
  readonly subagentModel: Option.Option<ModelLayer.ModelSpec>
  readonly summarizerModel: Option.Option<ModelLayer.ModelSpec>
}): ModelLayer.AuxiliaryModels => ({
  subagent: Option.getOrUndefined(flags.subagentModel),
  summarizer: Option.getOrUndefined(flags.summarizerModel),
})

const provider = Flag.Literals("provider", providers).pipe(
  Flag.withAlias("p"),
  Flag.withFallbackPrompt(
    Prompt.Select({
      message: "Select a provider",
      choices: providers.map((value) => ({
        title: value,
        value,
        selected: value === "openai",
      })),
    }),
  ),
)

const model = Flag.String("model").pipe(Flag.withAlias("m"), Flag.optional)

const apiKey = Flag.Redacted("api-key").pipe(
  Flag.withDescription(
    "API key for the openai API-key mode and the openai-compat provider (defaults to CLANKA_OPENAI_API_KEY)",
  ),
  Flag.withFallbackConfig(Config.Redacted("CLANKA_OPENAI_API_KEY")),
  Flag.optional,
)

const apiUrl = Flag.String("api-url").pipe(
  Flag.withDescription(
    "API base URL for the openai API-key mode and the openai-compat provider (defaults to CLANKA_OPENAI_API_URL or https://api.openai.com/v1). When set, the models it lists at /models are offered as openai-compat models.",
  ),
  Flag.withFallbackConfig(Config.String("CLANKA_OPENAI_API_URL")),
  Flag.optional,
)

// Adds the models an --api-url endpoint lists to the catalog, as openai-compat
// models. Without --api-url the endpoint is OpenAI's, which is not listed.
const openAiCompatModels = (flags: {
  readonly apiKey: Option.Option<Redacted.Redacted>
  readonly apiUrl: Option.Option<string>
}) =>
  Option.match(flags.apiUrl, {
    onNone: () => Layer.empty,
    onSome: (apiUrl) =>
      OpenAiCompat.layerModelsRepo({
        apiUrl,
        apiKey: Option.getOrUndefined(flags.apiKey),
      }),
  })

// OpenAI's `priority` service tier.
const fast = Flag.Boolean("fast").pipe(
  Flag.withDescription(
    "Use OpenAI fast mode (the priority service tier) for faster responses at a higher cost. Applies to the openai provider only; also CLANKA_FAST=true.",
  ),
  Flag.withFallbackConfig(
    Config.Boolean("CLANKA_FAST").pipe(Config.withDefault(false)),
  ),
)

const prompt = Flag.String("prompt").pipe(
  Flag.withDescription("Pass a prompt in non-interactive mode"),
  Flag.optional,
)

// Kill switch: `--no-compaction` or CLANKA_COMPACTION=false.
const compaction = Flag.Boolean("compaction").pipe(
  Flag.withDescription(
    "Auto-compact the conversation history when it nears the context window. Disable with --no-compaction or CLANKA_COMPACTION=false; the execute output cap stays on.",
  ),
  Flag.withFallbackConfig(
    Config.Boolean("CLANKA_COMPACTION").pipe(Config.withDefault(true)),
  ),
)

const NonNegativeInt = Schema.Int.pipe(
  Schema.check(Schema.isGreaterThanOrEqualTo(0)),
)

// A compaction token setting, defaulting to `Compaction.defaultConfig`.
const tokens = (options: {
  readonly name: string
  readonly env: string
  readonly description: string
  readonly defaultValue: number
}) =>
  Flag.Int(options.name).pipe(
    Flag.withDescription(
      `${options.description} Defaults to ${options.env} or ${options.defaultValue}.`,
    ),
    Flag.withFallbackConfig(
      Config.Int(options.env).pipe(Config.withDefault(options.defaultValue)),
    ),
    Flag.withSchema(NonNegativeInt),
  )

const compactionThreshold = tokens({
  name: "compaction-threshold",
  env: "CLANKA_COMPACTION_THRESHOLD",
  description:
    "Compact once the context exceeds this many tokens, or the context window minus its reserve when that is lower.",
  defaultValue: Compaction.defaultConfig.thresholdTokens,
})

const compactionConfig = (flags: {
  readonly compaction: boolean
  readonly compactionThreshold: number
}) =>
  Compaction.CompactionConfig.layer({
    enabled: flags.compaction,
    thresholdTokens: flags.compactionThreshold,
  })

const fetch = Flag.Boolean("fetch").pipe(
  Flag.withDescription(
    "Expose the global Fetch API to scripts. Disable with --no-fetch or CLANKA_FETCH=false.",
  ),
  Flag.withFallbackConfig(
    Config.Boolean("CLANKA_FETCH").pipe(Config.withDefault(true)),
  ),
)

// Kill switch: `--no-mcp` or CLANKA_MCP=false.
const mcp = Flag.Boolean("mcp").pipe(
  Flag.withDescription(
    "Start the MCP servers from ~/.config/clanka/mcp.json, ./.mcp.json and --mcp-config. Disable with --no-mcp or CLANKA_MCP=false.",
  ),
  Flag.withFallbackConfig(
    Config.Boolean("CLANKA_MCP").pipe(Config.withDefault(true)),
  ),
)

const mcpConfig = Flag.String("mcp-config").pipe(
  Flag.withDescription(
    'An MCP config file in the { "mcpServers": { ... } } format. Repeatable; a later file wins.',
  ),
  Flag.atLeast(0),
)

// One line after connecting, such as `MCP: github (26 tools), linear failed: ...`.
const mcpSummary = (
  status: Readonly<Record<string, McpServers.ServerStatus>>,
) =>
  `MCP: ${Object.entries(status)
    .map(([name, server]) =>
      server._tag === "Connected"
        ? `${name} (${server.tools.length} tools)`
        : `${name} failed: ${server.error.split("\n")[0]}`,
    )
    .join(", ")}`

const configDirectory = Effect.gen(function* () {
  const path = yield* Path.Path
  const configHome = yield* Config.NonEmptyString("XDG_CONFIG_HOME").pipe(
    Config.orElse(() =>
      Config.NonEmptyString("HOME").pipe(
        Config.map((home) => path.join(home, ".config")),
      ),
    ),
  )
  return path.join(configHome, "clanka")
})

const Kvs = Layer.unwrap(
  Effect.map(configDirectory, KeyValueStore.layerFileSystem),
).pipe(Layer.provide(NodeServices.layer))

const AcpSessions = Layer.unwrap(
  Effect.gen(function* () {
    const path = yield* Path.Path
    const directory = yield* configDirectory
    return AcpSessionStore.layerFileSystem(path.join(directory, "sessions"))
  }),
).pipe(Layer.provide(NodeServices.layer))

const acpModel = Flag.String("model").pipe(
  Flag.withAlias("m"),
  Flag.withDescription(
    "Default model as <provider>/<model>[/<effort>], e.g. openai/gpt-6-astra/medium. Without an effort, uses CLANKA_REASONING, or medium.",
  ),
  Flag.withSchema(ModelId),
  Flag.withDefault("openai/gpt-6-astra"),
  Flag.map((modelId) => {
    const spec = Option.getOrThrow(ModelLayer.parseModelSpec(modelId))
    return {
      model: `${spec.provider}:${spec.model}`,
      thoughtLevel: Option.fromUndefinedOr(spec.effort),
    }
  }),
)

const policyMode = Flag.Literals("policy-mode", PolicyMode.literals).pipe(
  Flag.withDescription(
    "Tool policy (strict by default, or CLANKA_POLICY_MODE). Policy files remain reserved in all modes.",
  ),
  Flag.withFallbackConfig(
    Config.schema(PolicyMode, "CLANKA_POLICY_MODE").pipe(
      Config.withDefault(PolicySession.defaultMode),
    ),
  ),
)

const trustAllTools = Flag.Boolean("trust-all-tools").pipe(
  Flag.withDescription(
    "Accepted for kiro-cli compatibility. Does not grant approval or override --policy-mode.",
  ),
  Flag.withDefault(false),
)

// The effort for an `acp` --model without one. Read even when --model has an
// effort, so an invalid value always fails startup.
const reasoning = Config.schema(Acp.ThoughtLevel, "CLANKA_REASONING").pipe(
  Config.withDefault("medium"),
)

// Keep the model cache and interactive provider setup out of offline commands.
const AgentServices = Layer.mergeAll(
  ModelsRepo.ModelsRepo.layerModelsDev().pipe(
    Layer.provideMerge([Kvs, HttpClientLive]),
  ),
  GlobalWebSocket.layerWebSocketConstructor,
  DeviceCodeHandler.layerConsole,
  AuthCodeHandler.layerPrompt.pipe(Layer.provide(NodeServices.layer)),
)

const agentFlags = {
  provider,
  model,
  fast,
  prompt,
  compaction,
  compactionThreshold,
  summarizerModel,
  apiKey,
  apiUrl,
}
type AgentFlags = Command.Command.Config.Infer<typeof agentFlags>

const agentConfig = (flags: AgentFlags) =>
  Layer.mergeAll(
    Agent.ConversationMode.layer(Option.isNone(flags.prompt)),
    compactionConfig(flags),
    openAiCompatModels(flags),
  )

const runAgent = Effect.fnUntraced(function* (
  flags: AgentFlags,
  subagentModel?: Option.Option<ModelLayer.ModelSpec>,
) {
  const stdio = yield* Stdio.Stdio
  const OutputFormatter = yield* Effect.promise(
    () => import("./OutputFormatter.ts"),
  )
  const { model, effort } = yield* Option.match(flags.model, {
    onSome: (selected) => Effect.succeed(ModelLayer.parseModel(selected)),
    onNone: () => selectModel(flags.provider),
  })
  const Model = ModelLayer.make(
    flags.provider,
    model,
    effort,
    {
      apiKey: Option.getOrUndefined(flags.apiKey),
      apiUrl: Option.getOrUndefined(flags.apiUrl),
    },
    flags.fast,
    auxiliaryModels({
      subagentModel: subagentModel ?? Option.none(),
      summarizerModel: flags.summarizerModel,
    }),
  )
  const agent = yield* Agent.Agent
  const send = (input: string, interactive: boolean) =>
    pipe(
      agent.send({ prompt: input }),
      Stream.unwrap,
      OutputFormatter.pretty(interactive ? { outputTruncation: 20 } : {}),
      Stream.run(stdio.stdout()),
    )
  return yield* Effect.gen(function* () {
    if (Option.isSome(flags.prompt))
      return yield* send(flags.prompt.value, false)
    const servers = yield* Effect.serviceOption(McpServers.McpServers)
    if (Option.isSome(servers)) {
      const status = yield* servers.value.status
      if (Object.keys(status).length > 0) console.log(mcpSummary(status))
    }
    while (true) {
      const input = yield* Prompt.String({ message: ">" })
      yield* send(input, true)
      console.log("")
    }
  }).pipe(Effect.provide(Model))
})

const evolve = Command.make("evolve", agentFlags).pipe(
  Command.withDescription(
    "Review policy changes in a separate Agent with five policy tools. Applying requires a human at the terminal.",
  ),
  Command.withHandler(
    Effect.fnUntraced(function* (flags) {
      const PolicyAgent = yield* Effect.promise(
        () => import("./PolicyAgent.ts"),
      )
      const terminal = yield* PolicyTerminal.make
      return yield* runAgent(flags).pipe(
        Effect.provide(
          PolicyAgent.layer({
            directory: process.cwd(),
            ...(terminal && { confirm: terminal.confirm }),
          }),
        ),
      )
    }),
  ),
  Command.provide((flags) => agentConfig(flags)),
  Command.provide(AgentServices),
)

const currentPolicy = PolicyStore.use((store) => store.current)

const policy = Command.make("policy").pipe(
  Command.withDescription(
    "Inspect or validate StateClause policies offline, or start a restricted review Agent",
  ),
  Command.withSubcommands([
    evolve,
    Command.make("status", {}, () =>
      Effect.gen(function* () {
        const { origin, version, revision, issues } = yield* currentPolicy
        console.log(JSON.stringify({ origin, version, revision, issues }))
      }),
    ).pipe(
      Command.withDescription(
        "Print the effective origin, version, revision and diagnostics as JSON",
      ),
    ),
    Command.make("show", {}, () =>
      Effect.gen(function* () {
        const { source, issues } = yield* currentPolicy
        if (issues.length) console.error(JSON.stringify({ issues }))
        process.stdout.write(source)
      }),
    ).pipe(
      Command.withDescription(
        "Write the effective StateClause source to stdout",
      ),
    ),
    Command.make(
      "validate",
      {
        file: Argument.String("file").pipe(
          Argument.withDescription(
            "Check a candidate file instead of the discovered policy",
          ),
          Argument.optional,
        ),
      },
      ({ file }) =>
        Effect.gen(function* () {
          const issues = Option.isSome(file)
            ? yield* DynamicPolicy.validateFile(file.value).pipe(
                Effect.match({
                  onFailure: (error) => [`[${error.kind}] ${error.message}`],
                  onSuccess: () => [],
                }),
              )
            : (yield* currentPolicy).issues
          if (issues.length) {
            console.error(JSON.stringify({ valid: false, issues }))
            process.exitCode = 1
          } else {
            console.log(JSON.stringify({ valid: true }))
          }
        }),
    ).pipe(
      Command.withDescription(
        "Check StateClause validation and Clanka event and rule signatures",
      ),
    ),
  ]),
  Command.provide(
    DynamicPolicy.layer({ watch: false }).pipe(
      Layer.provideMerge(StateClauseRuntime.layer),
    ),
  ),
)

const acp = Command.make("acp", {
  model: acpModel,
  fetch,
  trustAllTools,
  policyMode,
  fast,
  compaction,
  compactionThreshold,
  subagentModel,
  summarizerModel,
  apiKey,
  apiUrl,
}).pipe(
  Command.withDescription(
    "Run as an Agent Client Protocol (ACP) server over stdio",
  ),
  Command.withHandler(({ model, fast, apiKey, apiUrl, ...flags }) =>
    Effect.gen(function* () {
      const repo = yield* ModelsRepo.ModelsRepo
      const defaultThoughtLevel = yield* reasoning
      return yield* Acp.runStdio({
        version,
        policy: { mode: flags.policyMode },
        defaultModel: model.model,
        defaultThoughtLevel: Option.getOrElse(
          model.thoughtLevel,
          () => defaultThoughtLevel,
        ),
        defaultFastMode: fast,
        supportsFastMode: ModelLayer.acpSupportsFastMode,
        availableModels: Effect.map(repo.models, ModelLayer.acpModels),
        // Built in the session scope: the executor runs commands in its own
        // scope, which `Effect.provide` would close once the agent is made.
        makeAgent: (cwd) =>
          Layer.build(
            AgentExecutor.layerLocal({
              directory: cwd,
              excludeTools: flags.fetch ? [] : ["fetch"],
            }),
          ).pipe(
            Effect.flatMap((context) =>
              Agent.make.pipe(Effect.provideContext(context)),
            ),
          ),
        makeModel: ModelLayer.makeAcp({
          models: repo.models,
          openai: {
            apiKey: Option.getOrUndefined(apiKey),
            apiUrl: Option.getOrUndefined(apiUrl),
          },
          auxiliary: auxiliaryModels(flags),
        }),
      })
    }),
  ),
  Command.provide((flags) =>
    Layer.mergeAll(
      AcpSessions,
      Agent.ConversationMode.layer(false),
      Layer.succeed(Logger.LogToStderr, true),
      DeviceCodeHandler.layerLog,
      AuthCodeHandler.layerUnavailable(
        "Sign in to Antigravity by running `clanka --provider antigravity` in an interactive terminal.",
      ),
      Antigravity.layerModelsRepo.pipe(
        Layer.provide(openAiCompatModels(flags)),
      ),
      compactionConfig(flags),
    ),
  ),
  Command.provide(AgentServices),
)

Command.make("clanka", {
  ...agentFlags,
  policyMode,
  fetch,
  subagentModel,
  mcp,
  mcpConfig,
}).pipe(
  Command.withHandler(
    Effect.fnUntraced(function* (flags) {
      const directory = process.cwd()
      const terminal = Option.isNone(flags.prompt)
        ? yield* PolicyTerminal.make
        : undefined
      const session = PolicySession.layer(directory, {
        mode: flags.policyMode,
        ...(terminal && { approve: terminal.approve }),
      })
      const servers = yield* McpConfig.load({
        cwd: directory,
        files: flags.mcpConfig,
        enabled: flags.mcp,
      })
      return yield* runAgent(flags, flags.subagentModel).pipe(
        Effect.provide(
          Agent.layerLocal({
            directory,
            excludeTools: flags.fetch ? [] : ["fetch"],
          }).pipe(
            Layer.provideMerge(McpServers.layer(servers)),
            Layer.provide(session),
          ),
        ),
      )
    }),
  ),
  Command.provide((flags) => agentConfig(flags)),
  Command.provide(AgentServices),
  Command.withSubcommands([acp, policy]),
  Command.withGlobalFlags([ReportedVersion]),
  Command.run({
    version,
  }),
  Effect.provide(NodeServices.layer),
  NodeRuntime.runMain,
)
