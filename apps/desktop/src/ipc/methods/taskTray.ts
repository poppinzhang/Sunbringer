import { DesktopTrayTasks, type DesktopTrayTaskSelection } from "@t3tools/contracts/ipc";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Electron from "electron";
import { msg } from "gt-i18n";

import * as DesktopAssets from "../../app/DesktopAssets.ts";
import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import * as DesktopState from "../../app/DesktopState.ts";
import { m, onLocaleChange } from "../../i18n/messages.ts";
import * as DesktopWindow from "../../window/DesktopWindow.ts";
import * as DesktopIpc from "../DesktopIpc.ts";
import { SET_TRAY_TASKS_CHANNEL } from "../channels.ts";

function taskMenu(
  tasks: DesktopTrayTasks,
  headerType: "header" | "normal",
  select: (task: DesktopTrayTaskSelection) => void,
  open: Electron.MenuItemConstructorOptions | undefined,
): Electron.Menu {
  const sections = [
    [msg("Pinned"), tasks.pinned],
    [msg("Active"), tasks.active],
    [msg("Running"), tasks.running],
  ] as const;
  const items: Electron.MenuItemConstructorOptions[] = [];
  for (const [heading, entries] of sections) {
    if (entries.length === 0) continue;
    items.push({ type: headerType, label: m(heading), enabled: false });
    for (const { environmentId, threadId, title } of entries) {
      items.push({
        label: title.replaceAll("&", "&&"),
        click: () => select({ environmentId, threadId }),
      });
    }
    items.push({ type: "separator" });
  }
  if (items.length === 0) {
    items.push({ label: m(msg("No tasks")), enabled: false }, { type: "separator" });
  }
  if (open !== undefined) items.push(open);
  items.push({ role: "quit", label: m(msg("Quit")) });
  return Electron.Menu.buildFromTemplate(items);
}

const createTaskTray = Effect.fn("desktop.tray.create")(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const { platform } = environment;
  if (platform !== "darwin" && platform !== "win32") return;
  // Native menu section headers require macOS Sonoma (Darwin 23).
  const headerType =
    platform === "darwin" && Number.parseInt(yield* HostProcess.KernelRelease, 10) >= 23
      ? "header"
      : "normal";
  const assets = yield* DesktopAssets.DesktopAssets;
  const icon = yield* assets.resolveResourcePath(
    platform === "darwin" ? "tray/sunbringerTemplate.png" : "tray/sunbringer.ico",
  );
  if (Option.isNone(icon)) return yield* Effect.logWarning("Desktop task tray icon is missing");

  const desktopWindow = yield* DesktopWindow.DesktopWindow;
  const runFork = Effect.runForkWith(yield* Effect.context<never>());
  const select = (task: DesktopTrayTaskSelection) => {
    runFork(
      desktopWindow
        .dispatchTrayTask(task)
        .pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Could not open task from desktop tray", cause),
          ),
        ),
    );
  };
  const open = () => {
    runFork(
      desktopWindow.activate.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not open the window from desktop tray", cause),
        ),
      ),
    );
  };
  const tray = yield* Effect.acquireRelease(
    Effect.sync(() => new Electron.Tray(icon.value)),
    (tray) => Effect.sync(() => tray.destroy()),
  );
  let tasks: DesktopTrayTasks = { pinned: [], active: [], running: [] };
  // A hidden macOS window comes back from the Dock; on Windows only this menu can bring it back.
  const refresh = () =>
    tray.setContextMenu(
      taskMenu(
        tasks,
        headerType,
        select,
        platform === "win32"
          ? { label: m(msg`Open ${{ appName: environment.displayName }}`), click: open }
          : undefined,
      ),
    );
  tray.setToolTip(environment.displayName);
  refresh();
  if (platform === "win32") {
    tray.on("click", () => tray.popUpContextMenu());
  }
  const unsubscribe = onLocaleChange(refresh);
  yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
  const state = yield* DesktopState.DesktopState;
  yield* Effect.acquireRelease(Ref.set(state.taskTrayAvailable, true), () =>
    Ref.set(state.taskTrayAvailable, false),
  );
  return (next: DesktopTrayTasks) => {
    tasks = next;
    refresh();
  };
});

export const installTaskTray = Effect.fn("desktop.ipc.installTaskTray")(function* () {
  const ipc = yield* DesktopIpc.DesktopIpc;
  const update = yield* createTaskTray().pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("Could not initialize desktop task tray", cause),
    ),
  );
  yield* ipc.handle(
    DesktopIpc.makeIpcMethod({
      channel: SET_TRAY_TASKS_CHANNEL,
      payload: DesktopTrayTasks,
      result: Schema.Void,
      handler: (tasks) => Effect.sync(() => update?.(tasks)),
    }),
  );
});
