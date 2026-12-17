/**
 * DeepSeek Harness internals for server adapter tests.
 *
 * @module provider-deepseek-harness/testing
 */
export {
  DEEPSEEK_HARNESS_DRIVER_KIND,
  DeepSeekHarnessProviderCapabilities,
  makeDeepSeekHarnessAdapter,
} from "./server/adapter.ts";
export {
  DEEPSEEK_HARNESS_SIGN_IN_MESSAGE,
  DEEPSEEK_HARNESS_USAGE_LIMIT_MESSAGE,
} from "./server/acpSupport.ts";
