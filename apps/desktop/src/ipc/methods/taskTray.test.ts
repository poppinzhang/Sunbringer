import { it } from "@effect/vitest";
import type { DesktopTrayTasks, DesktopTrayTaskSelection } from "@t3tools/contracts/ipc";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type { MenuItemConstructorOptions } from "electron";
import { expect, vi } from "vite-plus/test";

import * as DesktopAssets from "../../app/DesktopAssets.ts";
import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import * as DesktopState from "../../app/DesktopState.ts";
import * as DesktopWindow from "../../window/DesktopWindow.ts";
import * as DesktopIpc from "../DesktopIpc.ts";
import { SET_TRAY_TASKS_CHANNEL } from "../channels.ts";
import { installTaskTray } from "./taskTray.ts";

const native = vi.hoisted(() => ({
  setContextMenu: vi.fn<(menu: MenuItemConstructorOptions[]) => void>(),
  setToolTip: vi.fn(),
  popUpContextMenu: vi.fn(),
  destroy: vi.fn(),
  on: vi.fn<(event: string, listener: () => void) => void>(),
}));
vi.mock("electron", () => ({
  Menu: { buildFromTemplate: (items: MenuItemConstructorOptions[]) => items },
  Tray: function () {
    return native;
  },
}));

it.effect(
  "opens the Windows tray by left click and routes identically named tasks by environment",
  () =>
    Effect.gen(function* () {
      const handlers = new Map<string, DesktopIpc.DesktopIpcHandleListener>();
      const selected = yield* Deferred.make<DesktopTrayTaskSelection>();
      const opened = yield* Deferred.make<void>();
      const primary = { environmentId: "local", threadId: "work", title: "A & B" };
      const remote = { ...primary, environmentId: "remote" };
      const menu = () => native.setContextMenu.mock.lastCall![0];
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* installTaskTray();
          native.on.mock.calls.find(([name]) => name === "click")![1]();
          expect(native.popUpContextMenu).toHaveBeenCalledOnce();
          const invoke = handlers.get(SET_TRAY_TASKS_CHANNEL)!;
          const publish = (tasks: DesktopTrayTasks) =>
            Effect.promise(() => Promise.resolve(invoke({ sender: { id: 1 } }, tasks)));
          yield* publish({ pinned: [primary], active: [], running: [remote] });
          expect(menu().map((row) => row.label ?? row.type)).toEqual([
            "Pinned",
            "A && B",
            "separator",
            "Running",
            "A && B",
            "separator",
            "Open Sunbringer",
            "Quit",
          ]);
          const remoteRow = menu()[4]!;
          // Native Electron supplies the click callback's unused menu, window and event arguments.
          Reflect.apply(remoteRow.click!, undefined, []);
          expect(yield* Deferred.await(selected)).toEqual({
            environmentId: "remote",
            threadId: "work",
          });
          yield* publish({ pinned: [], active: [], running: [] });
          const [open, ...others] = menu().filter((row) => row.click);
          expect(others).toEqual([]);
          Reflect.apply(open!.click!, undefined, []);
          yield* Deferred.await(opened);
          expect(menu().at(-1)?.role).toBe("quit");
        }),
      ).pipe(
        Effect.provide([
          DesktopIpc.layerTest({
            handle: (channel, handler) => handlers.set(channel, handler),
            removeHandler: (channel) => handlers.delete(channel),
            on: vi.fn(),
            removeAllListeners: vi.fn(),
          }),
          Layer.mock(DesktopAssets.DesktopAssets, { resolveResourcePath: Effect.succeedSome }),
          DesktopState.layer,
          Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
            platform: "win32",
            displayName: "Sunbringer",
          } as DesktopEnvironment.DesktopEnvironment["Service"]),
          Layer.mock(DesktopWindow.DesktopWindow, {
            dispatchTrayTask: (task) => Deferred.succeed(selected, task).pipe(Effect.asVoid),
            activate: Deferred.succeed(opened, undefined).pipe(Effect.asVoid),
          }),
        ]),
      );
      expect(handlers.size).toBe(0);
      expect(native.destroy).toHaveBeenCalledOnce();
    }),
);
