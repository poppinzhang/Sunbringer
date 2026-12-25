import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as GlobalFlag from "effect/cli/GlobalFlag";
import * as Prompt from "effect/cli/Prompt";
import * as CliError from "effect/cli/CliError";
import packageJson from "../../package.json" with { type: "json" };
import * as BootService from "../cloud/bootService.ts";
import { compareExactServiceVersions } from "../cloud/serviceProtocol.ts";
import * as ServerConfig from "../config.ts";
import * as ManagedLimits from "../policy/managedLimits.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { projectLocationFlags, resolveCliAuthConfig } from "./config.ts";
import { resolveHostCliCommand } from "./invocation.ts";
import * as CliService from "./service.ts";
import { createUpdateProgress } from "./updateProgress.ts";
import * as References from "effect/References";
import * as Result from "effect/Result";
import {
  normalizeEmbeddedTailnetControlUrl,
  publicEmbeddedTailnetControlUrl,
} from "../tailnet/controlUrl.ts";

/** How other devices reach this machine now. */
interface Setup {
  readonly service: BootService.BootServiceStatus;
  readonly lan: boolean;
  /** An installed service with no SUNBRINGER_LAN or SUNBRINGER_HOST keeps the old default: on. */
  readonly lanFromOldDefault: boolean;
  readonly host: string | undefined;
  /** SUNBRINGER_TAILNET in service.env; unset leaves built-in Tailscale to the app's settings. */
  readonly tailnet: boolean | undefined;
  readonly tailnetControlUrl: string | undefined;
}

const readSetup = Effect.fn("cli.up.read_setup")(function* () {
  const { baseDir } = yield* ServerConfig.ServerConfig;
  const service = yield* (yield* BootService.BootService).status;
  const { entries } = yield* CliService.readServiceEnv(baseDir);
  // Parsed as the server parses it.
  const provider = ConfigProvider.fromEnv({ env: entries });
  const lan = yield* Config.Boolean("SUNBRINGER_LAN").pipe(Config.option).parse(provider);
  const tailnet = yield* Config.Boolean("SUNBRINGER_TAILNET").pipe(Config.option).parse(provider);
  // Another home's service doesn't read this home's service.env.
  const servesThisHome = service.installed && service.otherBaseDir === undefined;
  return {
    service,
    lan: Option.getOrElse(lan, () => servesThisHome),
    lanFromOldDefault:
      Option.isNone(lan) && servesThisHome && entries.SUNBRINGER_HOST === undefined,
    host: entries.SUNBRINGER_HOST,
    tailnet: Option.getOrUndefined(tailnet),
    tailnetControlUrl: entries.SUNBRINGER_TAILNET_CONTROL_URL?.trim() || undefined,
  } satisfies Setup;
});

/** LAN access `sunbringer up` starts from. With no flag it asks; with one it asks nothing. */
export const planLan = (setup: { readonly lan: boolean }, flag: Option.Option<boolean>) => ({
  lan: Option.getOrElse(flag, () => setup.lan),
  ask: Option.isNone(flag),
});

/** The commands hints name, run with the caller's --base-dir and launcher. */
const resolveHints = Effect.fn("cli.up.resolve_hints")(function* (baseDir: Option.Option<string>) {
  const baseDirArgs = Option.match(baseDir, {
    onNone: () => [],
    onSome: (dir) => ["--base-dir", dir],
  });
  const command = (subcommand: string, args: ReadonlyArray<string> = []) =>
    Effect.map(resolveHostCliCommand(subcommand, [...baseDirArgs, ...args]), (r) => r.command);
  return {
    run: yield* command(""),
    pair: yield* command("pair"),
    up: yield* command("up"),
    upNoLan: yield* command("up", ["--no-lan"]),
    tailnetStatus: yield* command("tailnet", ["status"]),
  };
});
type Hints = Effect.Success<ReturnType<typeof resolveHints>>;

const formatSetup = (setup: Setup, hints: Hints) => {
  const { service } = setup;
  // This home's access settings reach no service, so only the service is shown.
  if (service.otherBaseDir !== undefined) {
    return [
      `  ${"Service".padEnd(15)}installed for another Sunbringer home · ${service.otherBaseDir}`,
      "",
      `Pass \`${BootService.formatBootServiceBaseDirOption(service.otherBaseDir)}\` to manage it.`,
    ].join("\n");
  }
  const rows: ReadonlyArray<readonly [string, string]> = [
    [
      "Service",
      !service.supported
        ? "unavailable"
        : service.installed
          ? `installed · sunbringer@${service.installedVersion ?? packageJson.version}`
          : "not installed",
    ],
    [
      "Local network",
      setup.host !== undefined
        ? `overridden · SUNBRINGER_HOST=${setup.host}`
        : setup.lanFromOldDefault
          ? "on · kept from an older install"
          : setup.lan
            ? "on · pairing code only"
            : "off",
    ],
    [
      "Tailscale",
      setup.tailnet === undefined
        ? "set in the app · Settings → Connections"
        : setup.tailnet
          ? `on · built-in node · ${setup.tailnetControlUrl ?? "tailscale.com"}`
          : "off",
    ],
  ];
  const notes = [
    ...(setup.host === undefined && setup.lan
      ? ["Anyone on your LAN or tailnet can reach the port. A pairing code is the only lock."]
      : []),
    ...(setup.lanFromOldDefault
      ? [`Older installs keep LAN access on. Turn it off: \`${hints.upNoLan}\`.`]
      : []),
    ...(setup.tailnet === true
      ? [`Sign in to the tailnet and check its address: \`${hints.tailnetStatus}\`.`]
      : []),
  ];
  return [
    ...rows.map(([label, value]) => `  ${label.padEnd(15)}${value}`),
    ...(notes.length === 0 ? [] : ["", ...notes]),
  ].join("\n");
};

const formatNextSteps = (remote: boolean, serviceInstalled: boolean, hints: Hints) =>
  remote
    ? `Run \`${hints.pair}\`. Use the code on your other device.`
    : serviceInstalled
      ? "Remote access is off. Sunbringer still runs here in the background."
      : `Remote access is off. Run \`${hints.run}\` to use Sunbringer here.`;

const interactiveTerminal = () => Boolean(process.stdin.isTTY && process.stdout.isTTY);

const setUp = Effect.fn("cli.up")(function* (flags: {
  readonly baseDir: Option.Option<string>;
  readonly lan: Option.Option<boolean>;
  readonly tailnet: Option.Option<boolean>;
  readonly tailnetControlUrl: Option.Option<string>;
  readonly yes: boolean;
}) {
  const { baseDir } = yield* ServerConfig.ServerConfig;
  const service = yield* BootService.BootService;
  const baseDirArgs = Option.match(flags.baseDir, {
    onNone: () => [],
    onSome: (dir) => ["--base-dir", dir],
  });
  const hints = yield* resolveHints(flags.baseDir);
  const before = yield* readSetup();
  // Before any question or write: install would refuse only after both.
  if (before.service.otherBaseDir !== undefined) {
    return yield* new BootService.BootServiceOtherBaseDirError({
      installedBaseDir: before.service.otherBaseDir,
      baseDir,
    });
  }

  // A tailnet flag is a choice too, so LAN access stays as it is without a question.
  const tailnetGiven = Option.isSome(flags.tailnet) || Option.isSome(flags.tailnetControlUrl);
  let tailnetControlUrl = before.tailnetControlUrl;
  if (Option.isSome(flags.tailnetControlUrl)) {
    const normalized = normalizeEmbeddedTailnetControlUrl(flags.tailnetControlUrl.value);
    if (Result.isFailure(normalized)) {
      return yield* new CliError.UserError({
        cause: "tailnet-control-url",
        userMessage: `--tailnet-control-url is invalid. ${normalized.failure}`,
      });
    }
    // Tailscale's own control server is the default, so it needs no entry.
    tailnetControlUrl = publicEmbeddedTailnetControlUrl(normalized.success) || undefined;
  }
  // Naming a control server asks to join it.
  const tailnet = Option.getOrElse(
    flags.tailnet,
    () => Option.isSome(flags.tailnetControlUrl) || before.tailnet === true,
  );
  const tailnetChanged =
    tailnetGiven && (tailnet !== before.tailnet || tailnetControlUrl !== before.tailnetControlUrl);
  const tailnetEntries = tailnetGiven
    ? {
        SUNBRINGER_TAILNET: String(tailnet),
        SUNBRINGER_TAILNET_CONTROL_URL: tailnetControlUrl,
      }
    : {};

  const plan = planLan(before, flags.lan);
  const ask = plan.ask && !tailnetGiven;
  const interactive = !flags.yes && interactiveTerminal();
  let lan = plan.lan;
  if (ask && interactive) {
    if (before.service.installed)
      yield* Console.log(`Current setup\n${formatSetup(before, hints)}\n`);
    const picked = yield* Prompt.run(
      Prompt.Confirm({
        message: "Allow LAN and tailnet connections? A pairing code is the only lock.",
        initial: plan.lan,
      }),
    ).pipe(Effect.catchTags({ QuitError: () => Effect.succeed(null) }));
    if (picked === null) return yield* Console.log("Nothing changed.");
    lan = picked;
  } else if (ask && !flags.yes && !before.service.installed) {
    return yield* new CliError.UserError({
      cause: "routes",
      userMessage:
        "No terminal. Choose access with --lan or --no-lan, or use --yes for the default. See `sunbringer up --help`.",
    });
  }
  const policy = yield* ManagedPolicy.ManagedPolicy;
  if (lan || tailnet) {
    if (!ManagedLimits.allowsRemoteClients(policy)) {
      return yield* lan
        ? ManagedLimits.refuseRemoteClients(policy)
        : ManagedLimits.refuseRemoteClients(policy, "so built-in Tailscale cannot be turned on");
    }
  }
  if (tailnetGiven || tailnet) {
    yield* ManagedLimits.checkEmbeddedTailnetPolicyLocks(policy, {
      enabled: tailnet,
      ...(Option.isSome(flags.tailnetControlUrl) ? { controlUrl: tailnetControlUrl ?? "" } : {}),
    });
  }
  // Nothing to run in the background, but access left on still gets turned off.
  if (!before.service.installed && !lan && !tailnet) {
    yield* CliService.writeServiceEnv(baseDir, {
      ...(before.lan ? { SUNBRINGER_LAN: "false" } : {}),
      ...tailnetEntries,
    });
    return yield* Console.log(formatNextSteps(false, false, hints));
  }
  const { installedVersion } = before.service;
  const newer =
    installedVersion !== undefined &&
    compareExactServiceVersions(installedVersion, packageJson.version) > 0;
  // Asked before anything changes, so a declined restart leaves service.env
  // matching what the running service read when it started.
  // A stopped service of this version is not current, so reconcile starts it;
  // a newer one is left alone and needs this restart to start.
  const stopped = before.service.problems?.includes("service-stopped") === true;
  // A running service reads service.env only when it starts.
  const restart =
    before.service.installed &&
    (before.service.current || newer) &&
    (lan !== before.lan || tailnetChanged || stopped);
  // An older or broken service is reinstalled, which restarts it too.
  const update = before.service.installed && !before.service.current && !newer && !stopped;
  if ((restart || update) && interactive && !stopped) {
    const confirmed = yield* Prompt.run(
      Prompt.Confirm({
        message: update
          ? "Update and restart Sunbringer? Running agent turns will stop."
          : "Apply changes and restart? Running agent turns will stop.",
        initial: true,
      }),
    ).pipe(Effect.catchTags({ QuitError: () => Effect.succeed(false) }));
    if (!confirmed) return yield* Console.log("Nothing changed.");
  }

  const previous = (yield* CliService.readServiceEnv(baseDir)).entries;
  const nextEntries = { SUNBRINGER_LAN: String(lan), ...tailnetEntries };
  // Also with no service manager: the file records the choice that `sunbringer status` shows.
  yield* CliService.writeServiceEnv(baseDir, nextEntries);
  // When the service step fails, an installed service still runs with the old
  // values, so the file goes back to match it.
  const restoreServiceEnv = before.service.installed
    ? CliService.writeServiceEnv(
        baseDir,
        Object.fromEntries(Object.keys(nextEntries).map((key) => [key, previous[key]])),
      )
    : Effect.void;
  // A failed update or restart may still have started the service with the new
  // settings, so restart it once more on the old ones.
  const rollBack = before.service.installed
    ? restoreServiceEnv.pipe(Effect.andThen(service.restart.pipe(Effect.ignore)))
    : Effect.void;
  if (before.host !== undefined) {
    yield* Console.warn(
      `SUNBRINGER_HOST=${before.host} in service.env overrides the network choice. Remove it to apply it.`,
    );
  }

  const printServeCommand = Effect.fn(function* (reason: string) {
    const { command } = yield* resolveHostCliCommand("serve", [
      ...baseDirArgs,
      // Explicit either way, so a SUNBRINGER_LAN in the shell cannot override the choice.
      lan ? "--lan" : "--no-lan",
      // Only a choice made here; otherwise the server follows the app's setting.
      ...(tailnetGiven || before.tailnet !== undefined
        ? tailnet
          ? [
              "--tailnet",
              ...(tailnetControlUrl ? ["--tailnet-control-url", tailnetControlUrl] : []),
            ]
          : ["--no-tailnet"]
        : []),
    ]);
    yield* Console.log(`${reason} Keep this command running:\n  ${command}`);
    // A host wins over --lan and --no-lan, as it does in service.env.
    const shellHost = (yield* HostProcess.Environment).SUNBRINGER_HOST;
    if (shellHost !== undefined) {
      yield* Console.warn(
        `SUNBRINGER_HOST=${shellHost} in this shell overrides that choice. Unset it before you run the command.`,
      );
    }
  });
  if (!before.service.supported) {
    yield* printServeCommand("Background service unavailable.");
  } else {
    if (newer) {
      yield* Console.log(`Keeping installed service version sunbringer@${installedVersion}.`);
    }
    if (update && !interactive) {
      yield* Console.log("Updating Sunbringer. Running agent turns will stop.");
    }
    const progress = createUpdateProgress();
    const result = newer
      ? ({ changed: false } as const)
      : yield* CliService.reconcileService({ onProgress: progress.report }).pipe(
          Effect.ensuring(Effect.sync(progress.finish)),
          Effect.catchTags({
            BootServicePrerequisiteError: (error) => Effect.succeed({ failed: error.message }),
            BootServiceUnsupportedError: (error) => Effect.succeed({ failed: error.message }),
          }),
          Effect.tapError(() => rollBack),
        );
    if ("failed" in result && before.service.installed) {
      // The old service still runs, so a foreground server would clash with it.
      yield* restoreServiceEnv;
      yield* Console.log(
        `Service setup failed: ${result.failed} Fix that, then run \`${hints.up}\` again.`,
      );
    } else if ("failed" in result) {
      yield* printServeCommand(`Service setup failed: ${result.failed}`);
    } else if (result.changed) {
      yield* Console.log(CliService.formatServiceChange(result));
    } else if (restart) {
      if (!interactive && !stopped) {
        yield* Console.log("Restarting Sunbringer. Running agent turns will stop.");
      }
      const outcome = yield* service.restart.pipe(Effect.tapError(() => rollBack));
      if (outcome === "queued") {
        yield* Console.log("Restart queued. This session will disconnect.");
      }
      if (outcome === "skipped") {
        yield* Console.log(
          "The installed service was not restarted. Run `sunbringer service status` to see why.",
        );
      }
    }
  }

  const after = yield* readSetup();
  yield* Console.log(
    // From what took effect: a failed service step can undo a choice.
    `\nThis machine\n${formatSetup(after, hints)}\n\n${formatNextSteps(
      after.lan || after.tailnet === true,
      after.service.installed,
      hints,
    )}`,
  );
});

export const upCommand = Command.make("up", {
  ...projectLocationFlags,
  lan: Flag.Boolean("lan").pipe(
    Flag.withDescription(
      "Allow LAN and tailnet connections. Anyone there can reach the port; a pairing code is the only lock. Turn off with --no-lan.",
    ),
    Flag.optional,
  ),
  tailnet: Flag.Boolean("tailnet").pipe(
    Flag.withDescription(
      "Join a Tailscale or Headscale tailnet with the built-in node, without opening the local network. Turn off with --no-tailnet.",
    ),
    Flag.optional,
  ),
  tailnetControlUrl: Flag.String("tailnet-control-url").pipe(
    Flag.withDescription(
      "HTTPS origin of a Headscale control server for the built-in node. Implies --tailnet. Defaults to Tailscale.",
    ),
    Flag.optional,
  ),
  yes: Flag.Boolean("yes").pipe(
    Flag.withDescription(
      "Ask nothing. Keep the access settings. A restart stops running agent turns.",
    ),
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withShortDescription("Set up remote access and the Sunbringer background service."),
  Command.withDescription(
    "Set up remote access and the Sunbringer background service. An access flag skips the question. Without a terminal, a needed restart runs without asking and stops running agent turns.",
  ),
  Command.withExamples([
    { command: "sunbringer up", description: "Choose remote access." },
    { command: "sunbringer up --lan", description: "Allow LAN access with pairing codes." },
    { command: "sunbringer up --no-lan", description: "Stop LAN access." },
    {
      command: "sunbringer up --tailnet",
      description: "Join your tailnet with the built-in Tailscale node.",
    },
    {
      command: "sunbringer up --tailnet-control-url https://headscale.example.com",
      description: "Join a Headscale tailnet instead.",
    },
    { command: "sunbringer up --yes", description: "Take the defaults with no questions." },
    { command: "sunbringer status --json", description: "Read the settings from a script." },
  ]),
  Command.withHandler(
    Effect.fn("cli.up.run")(function* (flags) {
      const config = yield* resolveCliAuthConfig(flags, yield* GlobalFlag.LogLevel, {
        quietLogs: true,
      });
      return yield* setUp(flags).pipe(
        Effect.provide(
          Layer.merge(CliService.layer(config), ManagedPolicy.layer).pipe(
            Layer.provideMerge(ServerConfig.layer(config)),
            Layer.provide(Layer.succeed(References.MinimumLogLevel, "Error")),
          ),
        ),
      );
    }),
  ),
);

/** `sunbringer status --json`, for scripts and agents. */
const setupJson = (setup: Setup) =>
  JSON.stringify(
    {
      service: {
        supported: setup.service.supported,
        installed: setup.service.installed,
        installedVersion: setup.service.installedVersion ?? null,
        otherBaseDir: setup.service.otherBaseDir ?? null,
      },
      lan: {
        enabled: setup.lan,
        inheritedDefault: setup.lanFromOldDefault,
        hostOverride: setup.host ?? null,
      },
      // `enabled: null` leaves built-in Tailscale to the app's settings.
      tailnet: {
        enabled: setup.tailnet ?? null,
        controlUrl: setup.tailnetControlUrl ?? null,
      },
    },
    null,
    2,
  );

export const statusCommand = Command.make("status", {
  ...projectLocationFlags,
  json: Flag.Boolean("json").pipe(
    Flag.withDescription("Print the settings as JSON. Does not test connections."),
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withDescription("Show service setup and remote access settings."),
  Command.withExamples([
    { command: "sunbringer status", description: "Show the settings." },
    { command: "sunbringer status --json", description: "Print them for scripts and agents." },
  ]),
  Command.withHandler(
    Effect.fn("cli.status")(function* (flags) {
      const config = yield* resolveCliAuthConfig(flags, yield* GlobalFlag.LogLevel, {
        quietLogs: flags.json,
      });
      // Only what readSetup reads: no database.
      const setup = yield* readSetup().pipe(
        Effect.provide(
          CliService.layer(config).pipe(Layer.provideMerge(ServerConfig.layer(config))),
        ),
      );
      if (flags.json) return yield* Console.log(setupJson(setup));
      const hints = yield* resolveHints(flags.baseDir);
      yield* Console.log(
        setup.service.otherBaseDir !== undefined
          ? `This machine\n${formatSetup(setup, hints)}`
          : `This machine\n${formatSetup(setup, hints)}\n\nChange access: \`${hints.up}\`.`,
      );
    }),
  ),
);
