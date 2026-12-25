import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as Cause from "effect/Cause";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Terminal from "effect/Terminal";
import * as TestConsole from "effect/testing/TestConsole";
import * as Command from "effect/cli/Command";
import packageJson from "../../package.json" with { type: "json" };
import * as BootService from "../cloud/bootService.ts";
import { upsertServiceEnv } from "./service.ts";
import { statusCommand, upCommand, planLan } from "./up.ts";
import { vi } from "vite-plus/test";

it.each([
  {
    label: "no flag starts from the current setting and asks",
    lan: true,
    flag: Option.none<boolean>(),
    expected: { lan: true, ask: true },
  },
  {
    label: "a flag sets access and asks nothing",
    lan: true,
    flag: Option.some(false),
    expected: { lan: false, ask: false },
  },
])("$label", ({ lan, flag, expected }) => {
  expect(planLan({ lan }, flag)).toEqual(expected);
});

const SERVICE = {
  supported: true,
  installed: true,
  current: true,
  unitPath: "/home/me/.config/systemd/user/sunbringer.service",
  logPath: "/home/me/.sunbringer/userdata/logs/boot-service.log",
} as const;

// Prompts run only when both streams are terminals.
const asTerminal = Effect.acquireRelease(
  Effect.sync(() =>
    [process.stdin, process.stdout].map((stream) => {
      const descriptor = Object.getOwnPropertyDescriptor(stream, "isTTY");
      Object.defineProperty(stream, "isTTY", { configurable: true, value: true });
      return { stream, descriptor };
    }),
  ),
  (saved) =>
    Effect.sync(() => {
      for (const { stream, descriptor } of saved) {
        if (descriptor === undefined) Reflect.deleteProperty(stream, "isTTY");
        else Object.defineProperty(stream, "isTTY", descriptor);
      }
    }),
);

const answering = (text: string) =>
  Terminal.make({
    columns: Effect.succeed(80),
    rows: Effect.succeed(24),
    size: Queue.unbounded<Terminal.Size, Cause.Done>(),
    readInput: Effect.gen(function* () {
      const input = yield* Queue.unbounded<Terminal.UserInput, Cause.Done>();
      yield* Queue.offer(input, {
        input: Option.some(text),
        key: { name: text, ctrl: false, meta: false, shift: false },
      });
      return input;
    }),
    readLine: Effect.succeed(text),
    display: () => Effect.void,
  });

it.layer(
  Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer, FetchHttpClient.layer),
)("sunbringer up", (it) => {
  it.effect.each<{
    readonly label: string;
    readonly installed: boolean;
    readonly status?: Partial<BootService.BootServiceStatus>;
    readonly installFails?: boolean;
    readonly restartFails?: boolean;
    readonly fails?: boolean;
    readonly reportStatus?: boolean;
    /** Runs as if in a terminal, answering each question with this text. */
    readonly answer?: string;
    /** Lines the run prints, with `<baseDir>` standing for the test's home. */
    readonly prints?: ReadonlyArray<string>;
    readonly omits?: string;
    readonly json?: object;
    readonly env: string;
    readonly args: ReadonlyArray<string>;
    readonly installs: number;
    readonly restarts: number;
    readonly envAfter: string;
  }>([
    {
      label: "nothing changed",
      installed: true,
      env: "SUNBRINGER_LAN=false\n",
      args: ["--no-lan"],
      installs: 0,
      restarts: 0,
      envAfter: "SUNBRINGER_LAN=false\n",
    },
    {
      label: "the local network opens",
      prints: ["Run `sunbringer pair --base-dir <baseDir>`."],
      installed: true,
      env: "SUNBRINGER_LAN=false\n",
      args: ["--lan"],
      installs: 0,
      restarts: 1,
      envAfter: "SUNBRINGER_LAN=true\n",
    },
    {
      label: "a new service starts with its settings",
      installed: false,
      env: "",
      args: ["--lan"],
      installs: 1,
      restarts: 0,
      envAfter: "SUNBRINGER_LAN=true\n",
    },
    {
      label: "a route turns off with no service to run",
      prints: ["Run `sunbringer --base-dir <baseDir>` to use Sunbringer here."],
      installed: false,
      env: "SUNBRINGER_LAN=true\n",
      args: ["--no-lan"],
      installs: 0,
      restarts: 0,
      envAfter: "SUNBRINGER_LAN=false\n",
    },
    {
      label: "a stopped newer service starts as it is",
      installed: true,
      status: { current: false, installedVersion: "999.0.0", problems: ["service-stopped"] },
      env: "SUNBRINGER_LAN=false\n",
      args: ["--yes"],
      installs: 0,
      restarts: 1,
      envAfter: "SUNBRINGER_LAN=false\n",
    },
    {
      label: "preserves multiline values under keys with punctuation",
      installed: false,
      env: 'build.profile="local\nSUNBRINGER_LAN=false\n"\napp:mode="dev\nSUNBRINGER_LAN=false\n"\n',
      args: ["--lan"],
      installs: 1,
      restarts: 0,
      envAfter:
        'build.profile="local\nSUNBRINGER_LAN=false\n"\napp:mode="dev\nSUNBRINGER_LAN=false\n"\nSUNBRINGER_LAN=true\n',
    },
    {
      label: "a failed update keeps service.env matching the old service",
      // The old service still runs, so no foreground server is offered.
      prints: ["Fix that, then run `sunbringer up --base-dir <baseDir>` again."],
      installed: true,
      status: { current: false },
      installFails: true,
      env: "",
      args: ["--no-lan"],
      installs: 0,
      restarts: 0,
      envAfter: "",
    },
    {
      label: "a failed restart puts service.env back and restarts on it",
      installed: true,
      restartFails: true,
      env: "SUNBRINGER_LAN=false\n",
      args: ["--lan"],
      installs: 0,
      restarts: 2,
      envAfter: "SUNBRINGER_LAN=false\n",
    },
    {
      label: "declining an update changes nothing",
      installed: true,
      status: { current: false },
      answer: "n",
      env: "SUNBRINGER_LAN=false\n",
      args: ["--lan"],
      installs: 0,
      restarts: 0,
      envAfter: "SUNBRINGER_LAN=false\n",
    },
    {
      label: "a service for another home is refused without a restart",
      installed: true,
      status: { current: false, otherBaseDir: "/srv/sunbringer home" },
      fails: true,
      answer: "y",
      env: "SUNBRINGER_LAN=false\n",
      args: ["--lan"],
      installs: 0,
      restarts: 0,
      envAfter: "SUNBRINGER_LAN=false\n",
    },
    {
      label: "another home's service supplies no local network default",
      installed: true,
      status: { current: false, otherBaseDir: "/srv/sunbringer home" },
      reportStatus: true,
      json: {
        service: { otherBaseDir: "/srv/sunbringer home" },
        lan: { enabled: false, inheritedDefault: false },
      },
      env: "",
      args: ["--json"],
      installs: 0,
      restarts: 0,
      envAfter: "",
    },
    {
      label: "status hints keep the caller's --base-dir",
      installed: true,
      reportStatus: true,
      prints: [
        "Turn it off: `sunbringer up --base-dir <baseDir> --no-lan`.",
        "Change access: `sunbringer up --base-dir <baseDir>`.",
      ],
      env: "",
      args: [],
      installs: 0,
      restarts: 0,
      envAfter: "",
    },
    {
      label: "a host override gets no --no-lan hint it would ignore",
      installed: true,
      reportStatus: true,
      prints: ["overridden · SUNBRINGER_HOST=0.0.0.0"],
      omits: "--no-lan",
      env: "SUNBRINGER_HOST=0.0.0.0\n",
      args: [],
      installs: 0,
      restarts: 0,
      envAfter: "SUNBRINGER_HOST=0.0.0.0\n",
    },
    {
      label: "no service manager still records the choice",
      installed: false,
      status: { supported: false },
      env: "",
      args: ["--lan"],
      installs: 0,
      restarts: 0,
      envAfter: "SUNBRINGER_LAN=true\n",
    },
    {
      label: "built-in Tailscale starts a new service without opening the local network",
      prints: ["on · built-in node · tailscale.com", "Run `sunbringer pair --base-dir <baseDir>`."],
      installed: false,
      env: "",
      args: ["--tailnet"],
      installs: 1,
      restarts: 0,
      envAfter: "SUNBRINGER_LAN=false\nSUNBRINGER_TAILNET=true\n",
    },
    {
      label: "a Headscale server joins the tailnet and restarts the service",
      prints: ["on · built-in node · https://hs.example.com"],
      installed: true,
      env: "SUNBRINGER_LAN=false\n",
      args: ["--tailnet-control-url", "https://HS.example.com:443/"],
      installs: 0,
      restarts: 1,
      envAfter:
        "SUNBRINGER_LAN=false\nSUNBRINGER_TAILNET=true\nSUNBRINGER_TAILNET_CONTROL_URL=https://hs.example.com\n",
    },
    {
      label: "built-in Tailscale turns off and remembers its control server",
      installed: true,
      env: "SUNBRINGER_LAN=false\nSUNBRINGER_TAILNET=true\nSUNBRINGER_TAILNET_CONTROL_URL=https://hs.example.com\n",
      args: ["--no-tailnet"],
      installs: 0,
      restarts: 1,
      envAfter:
        "SUNBRINGER_LAN=false\nSUNBRINGER_TAILNET=false\nSUNBRINGER_TAILNET_CONTROL_URL=https://hs.example.com\n",
    },
    {
      label: "an invalid control server changes nothing",
      installed: true,
      fails: true,
      env: "SUNBRINGER_LAN=false\n",
      args: ["--tailnet-control-url", "http://hs.example.com"],
      installs: 0,
      restarts: 0,
      envAfter: "SUNBRINGER_LAN=false\n",
    },
    {
      label: "status reports built-in Tailscale from service.env",
      installed: true,
      reportStatus: true,
      json: { tailnet: { enabled: true, controlUrl: null } },
      env: "SUNBRINGER_LAN=false\nSUNBRINGER_TAILNET=true\n",
      args: ["--json"],
      installs: 0,
      restarts: 0,
      envAfter: "SUNBRINGER_LAN=false\nSUNBRINGER_TAILNET=true\n",
    },
    {
      label: "status leaves built-in Tailscale to the app when service.env does not set it",
      installed: true,
      reportStatus: true,
      prints: ["set in the app · Settings → Connections"],
      env: "SUNBRINGER_LAN=false\n",
      args: [],
      installs: 0,
      restarts: 0,
      envAfter: "SUNBRINGER_LAN=false\n",
    },
    {
      label: "the old default is kept",
      installed: true,
      env: "",
      args: ["--yes"],
      installs: 0,
      restarts: 0,
      envAfter: "SUNBRINGER_LAN=true\n",
    },
  ])("keeps service changes and access settings consistent: $label", (input) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "sunbringer-up-test-" });
      yield* fs.writeFileString(`${baseDir}/service.env`, input.env);
      let installs = 0;
      let restarts = 0;
      const status = {
        ...SERVICE,
        installed: input.installed,
        current: input.installed,
        ...input.status,
      };
      const bootService = BootService.BootService.of({
        status: Effect.succeed(status),
        withStopped: (operation) => operation,
        restart: Effect.sync(() => restarts++).pipe(
          Effect.andThen(
            input.restartFails === true
              ? Effect.fail(new BootService.BootServiceCommandError({ step: "restart" }))
              : Effect.succeed("restarted" as const),
          ),
        ),
        install: () =>
          status.otherBaseDir !== undefined
            ? Effect.fail(
                new BootService.BootServiceOtherBaseDirError({
                  installedBaseDir: status.otherBaseDir,
                  baseDir,
                }),
              )
            : input.installFails === true
              ? Effect.fail(
                  new BootService.BootServicePrerequisiteError({ problem: "linger-disabled" }),
                )
              : Effect.sync(() => {
                  installs++;
                  return {
                    program: ["sunbringer"],
                    baseDir,
                    unitPath: status.unitPath,
                    logPath: status.logPath,
                  };
                }),
        uninstall: Effect.succeed(false),
      });

      if (input.answer !== undefined) yield* asTerminal;
      const run = input.reportStatus
        ? Command.runWith(statusCommand, { version: packageJson.version })
        : Command.runWith(upCommand, { version: packageJson.version });
      const { exit, lines } = yield* run(["--base-dir", baseDir, ...input.args]).pipe(
        Effect.provideService(BootService.BootService, bootService),
        Effect.provideService(HostProcess.Environment, {}),
        input.answer === undefined
          ? (effect) => effect
          : Effect.provideService(Terminal.Terminal, answering(input.answer)),
        Effect.exit,
        Effect.zipWith(TestConsole.logLines, (exit, lines) => ({
          exit,
          lines: lines.map(String),
        })),
        Effect.provide(
          Layer.mergeAll(
            ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
            Layer.fresh(TestConsole.layer),
          ),
        ),
      );
      for (const line of input.prints ?? []) {
        expect(lines.join("\n")).toContain(line.replace("<baseDir>", baseDir));
      }
      if (input.omits !== undefined) {
        expect(lines.join("\n")).not.toContain(input.omits);
      }
      if (input.json !== undefined) {
        expect(JSON.parse(lines.join("\n"))).toMatchObject(input.json);
      }
      expect(exit._tag).toBe(
        input.restartFails === true || input.fails === true ? "Failure" : "Success",
      );
      expect({ installs, restarts }).toEqual({
        installs: input.installs,
        restarts: input.restarts,
      });
      expect(yield* fs.readFileString(`${baseDir}/service.env`)).toBe(input.envAfter);
    }),
  );

  it.effect(
    "refuses sunbringer up when tailnet violates managed policy even if already enabled",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "sunbringer-up-policy-" });
        const initialEnv = "SUNBRINGER_LAN=false\nSUNBRINGER_TAILNET=true\n";
        yield* fs.writeFileString(`${baseDir}/service.env`, initialEnv);
        vi.spyOn(BootService, "layer").mockReturnValue(
          Layer.succeed(
            BootService.BootService,
            BootService.BootService.of({
              status: Effect.succeed(SERVICE),
              withStopped: (operation) => operation,
              restart: Effect.succeed("restarted" as const),
              install: () =>
                Effect.succeed({
                  program: ["t3"],
                  baseDir,
                  unitPath: SERVICE.unitPath,
                  logPath: SERVICE.logPath,
                }),
              uninstall: Effect.succeed(false),
            }),
          ),
        );

        const noRemotePath = `${baseDir}/no-remote-policy.json`;
        yield* fs.writeFileString(
          noRemotePath,
          JSON.stringify({
            schemaVersion: 1,
            organization: "Acme",
            limits: { clients: ["desktop", "local-browser"] },
          }),
        );
        const noRemoteExit = yield* Command.runWith(upCommand, { version: packageJson.version })([
          "--base-dir",
          baseDir,
          "--tailnet-control-url",
          "https://hs.example.com",
        ]).pipe(
          Effect.provideService(HostProcess.Environment, {}),
          Effect.exit,
          Effect.provide(
            Layer.mergeAll(
              ConfigProvider.layer(
                ConfigProvider.fromEnv({
                  env: { SUNBRINGER_DEV_MANAGED_POLICY_PATH: noRemotePath },
                }),
              ),
              Layer.fresh(TestConsole.layer),
            ),
          ),
        );
        expect(noRemoteExit._tag).toBe("Failure");
        expect(yield* fs.readFileString(`${baseDir}/service.env`)).toBe(initialEnv);

        const lockedPath = `${baseDir}/locked-policy.json`;
        yield* fs.writeFileString(
          lockedPath,
          JSON.stringify({
            schemaVersion: 1,
            organization: "Acme",
            settings: { "embeddedTailnet.enabled": { value: false, locked: true } },
          }),
        );
        const lockedExit = yield* Command.runWith(upCommand, { version: packageJson.version })([
          "--base-dir",
          baseDir,
          "--tailnet",
        ]).pipe(
          Effect.provideService(HostProcess.Environment, {}),
          Effect.exit,
          Effect.provide(
            Layer.mergeAll(
              ConfigProvider.layer(
                ConfigProvider.fromEnv({ env: { SUNBRINGER_DEV_MANAGED_POLICY_PATH: lockedPath } }),
              ),
              Layer.fresh(TestConsole.layer),
            ),
          ),
        );
        expect(lockedExit._tag).toBe("Failure");
        expect(yield* fs.readFileString(`${baseDir}/service.env`)).toBe(initialEnv);
      }),
  );
});

it("rewrites only the named service.env keys and keeps the user's lines", () => {
  const before = [
    "# my settings",
    "SUNBRINGER_PORT=4000",
    "export SUNBRINGER_LAN=0",
    "SUNBRINGER_LAN=1",
    "",
  ];
  expect(
    upsertServiceEnv(before.join("\n"), { SUNBRINGER_LAN: "true", SUNBRINGER_HOST: undefined }),
  ).toBe(["# my settings", "SUNBRINGER_PORT=4000", "SUNBRINGER_LAN=true", ""].join("\n"));
  expect(upsertServiceEnv("", { SUNBRINGER_LAN: "false" })).toBe("SUNBRINGER_LAN=false\n");
  expect(
    upsertServiceEnv('SUNBRINGER_LAN="a\nb"\nCUSTOM="x\nSUNBRINGER_LAN=y"\nSUNBRINGER_LAN=true\n', {
      SUNBRINGER_LAN: "false",
    }),
  ).toBe('SUNBRINGER_LAN=false\nCUSTOM="x\nSUNBRINGER_LAN=y"\n');
  expect(
    upsertServiceEnv('SUNBRINGER_LAN=\u00a0"unused\nCUSTOM=keep\nEND="\nSUNBRINGER_LAN=true\n', {
      SUNBRINGER_LAN: "false",
    }),
  ).toBe('SUNBRINGER_LAN=false\nCUSTOM=keep\nEND="\n');
  const long = `CUSTOM="${"\n".repeat(130_000)}"\n`;
  expect(upsertServiceEnv(`${long}SUNBRINGER_LAN=true\n`, { SUNBRINGER_LAN: "false" })).toBe(
    `${long}SUNBRINGER_LAN=false\n`,
  );
});
