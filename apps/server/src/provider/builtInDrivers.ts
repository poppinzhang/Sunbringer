import {
  AcpRegistryDriver,
  type AcpRegistryDriverEnv,
} from "@t3tools/provider-acp-registry/server/driver";
import { AntigravityDriver, type AntigravityDriverEnv } from "./Drivers/AntigravityDriver.ts";
import { ClaudeDriver, type ClaudeDriverEnv } from "./Drivers/ClaudeDriver.ts";
import { CodexDriver, type CodexDriverEnv } from "./Drivers/CodexDriver.ts";
import { CursorDriver, type CursorDriverEnv } from "@t3tools/provider-cursor/server";
import {
  DeepSeekHarnessDriver,
  type DeepSeekHarnessDriverEnv,
} from "@t3tools/provider-deepseek-harness/server";
import {
  MiniMaxCodeDriver,
  type MiniMaxCodeDriverEnv,
} from "@t3tools/provider-minimax-code/server";
import { FxDriver, type FxDriverEnv } from "@t3tools/provider-fx/server";
import { GlmZcodeDriver, type GlmZcodeDriverEnv } from "@t3tools/provider-glm-zcode/server";
import { OpenCodeDriver, type OpenCodeDriverEnv } from "@t3tools/provider-opencode/server/driver";
import { MuseDriver, type MuseDriverEnv } from "@t3tools/provider-muse/server/driver";
import { PiDriver, type PiDriverEnv } from "@t3tools/provider-pi/server/driver";
import type {
  AnyProviderDriver,
  ProviderUsageReaderEnv,
} from "@t3tools/provider-core/server/driver";
import { KimiCodeDriver, type KimiCodeDriverEnv } from "@t3tools/provider-kimi-code/server";
import { KiroDriver, type KiroDriverEnv } from "@t3tools/provider-kiro/server";

import { withHostCliInstallation } from "./hostCliDriver.ts";

export type BuiltInDriversEnv =
  | AcpRegistryDriverEnv
  | AntigravityDriverEnv
  | ClaudeDriverEnv
  | CodexDriverEnv
  | CursorDriverEnv
  | MiniMaxCodeDriverEnv
  | DeepSeekHarnessDriverEnv
  | FxDriverEnv
  | GlmZcodeDriverEnv
  | KimiCodeDriverEnv
  | KiroDriverEnv
  | OpenCodeDriverEnv
  | PiDriverEnv
  | MuseDriverEnv;

export const BUILT_IN_DRIVERS: ReadonlyArray<AnyProviderDriver<BuiltInDriversEnv>> = [
  withHostCliInstallation(CodexDriver),
  withHostCliInstallation(ClaudeDriver),
  CursorDriver,
  withHostCliInstallation(FxDriver),
  withHostCliInstallation(OpenCodeDriver),
  AntigravityDriver,
  withHostCliInstallation(KimiCodeDriver),
  withHostCliInstallation(KiroDriver),
  DeepSeekHarnessDriver,
  withHostCliInstallation(MiniMaxCodeDriver),
  withHostCliInstallation(PiDriver),
  withHostCliInstallation(MuseDriver),
  AcpRegistryDriver,
  GlmZcodeDriver,
];

export type BuiltInUsageReadersEnv =
  | ProviderUsageReaderEnv<typeof ClaudeDriver>
  | ProviderUsageReaderEnv<typeof CodexDriver>
  | ProviderUsageReaderEnv<typeof OpenCodeDriver>
  | ProviderUsageReaderEnv<typeof AntigravityDriver>
  | ProviderUsageReaderEnv<typeof CursorDriver>
  | ProviderUsageReaderEnv<typeof PiDriver>
  | ProviderUsageReaderEnv<typeof MuseDriver>;

/** Order matters: aggregation keeps the first duplicate record. */
export const BUILT_IN_USAGE_DRIVERS: ReadonlyArray<
  AnyProviderDriver<BuiltInDriversEnv, BuiltInUsageReadersEnv>
> = [
  ClaudeDriver,
  CodexDriver,
  PiDriver,
  OpenCodeDriver,
  MuseDriver,
  AntigravityDriver,
  CursorDriver,
];
