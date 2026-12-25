import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { expect, it } from "vite-plus/test";

import { findAppBarMenuItem } from "../../components/ui/menuActionItems";
import type { WorkspaceEnvironment } from "../../state/workspaceModel";
import { buildHomeListFilterMenuItems, homeListFilterEnvironments } from "./home-list-filter-menu";

function environment(
  environmentId: string,
  environmentLabel: string,
  isEnabled: boolean,
): WorkspaceEnvironment {
  return {
    environmentId: environmentId as EnvironmentId,
    environmentLabel,
    displayUrl: "",
    isPinned: false,
    isEnabled,
    connectionState: isEnabled ? "connected" : "available",
    connectionError: null,
    connectionErrorTraceId: null,
  };
}

it("offers only switched-on environments, sorted by label", () => {
  expect(
    homeListFilterEnvironments(
      [
        environment("env-studio", "Studio", true),
        environment("env-laptop", "Laptop", false),
        environment("env-desk", "Desk", true),
      ],
      new Map([["env-desk" as EnvironmentId, "desktop"]]),
    ),
  ).toEqual([
    {
      environmentId: "env-desk",
      label: "Desk",
      icon: "desktopcomputer",
      connectionState: "connected",
      isPinned: false,
    },
    {
      environmentId: "env-studio",
      label: "Studio",
      icon: "server.rack",
      connectionState: "connected",
      isPinned: false,
    },
  ]);
});

it("filters to an environment whose ID is all instead of resetting on Android", () => {
  const changes: (EnvironmentId | null)[] = [];
  const items = buildHomeListFilterMenuItems({
    environments: [{ environmentId: "all" as EnvironmentId, label: "Alpha", icon: "server.rack" }],
    projects: [],
    selectedEnvironmentId: null,
    selectedProjectKey: null,
    onEnvironmentChange: (environmentId) => changes.push(environmentId),
    onProjectChange: () => {},
  });
  findAppBarMenuItem(items, "environment:all")?.onPress();
  expect(changes).toEqual(["all"]);
});
