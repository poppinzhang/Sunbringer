import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

export const devAppPattern = (desktopDir: string) =>
  `(^| )--sunbringer-dev-root=${desktopDir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}( |$)`;

// Every Electron main process for this checkout, including copies no child handle points at,
// such as one left running by an earlier supervisor.
export const findDevApps = Effect.fn("DevAppCleanup.findDevApps")(function* (desktopDir: string) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const lines = yield* spawner
    .lines(ChildProcess.make("pgrep", ["-f", "--", devAppPattern(desktopDir)]))
    .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
  return lines
    .map((line) => Number(line.trim()))
    .filter((pid) => Number.isInteger(pid) && pid > 0 && pid !== process.pid);
});

// dev-electron.mjs is an imperative supervisor; this is its one way into these effects.
export const runDevAppCleanup = <A>(
  effect: Effect.Effect<A, never, ChildProcessSpawner.ChildProcessSpawner>,
) => Effect.runPromise(effect.pipe(Effect.provide(NodeServices.layer)));
