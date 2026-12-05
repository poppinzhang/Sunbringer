import { makePackageManagedProviderMaintenanceResolver } from "@t3tools/provider-core/server/maintenanceResolver";

import { DEEPSEEK_HARNESS_DRIVER_KIND } from "./acpSupport.ts";

export const DEEPSEEK_HARNESS_NPM_PACKAGE = "@deepseek-ai/dsh";

export const deepSeekHarnessMaintenance = makePackageManagedProviderMaintenanceResolver({
  provider: DEEPSEEK_HARNESS_DRIVER_KIND,
  npmPackageName: DEEPSEEK_HARNESS_NPM_PACKAGE,
  nativeUpdate: null,
});
