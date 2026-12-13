import type { TestContext } from "vite-plus/test";

// Playwright gives headless Chromium a mouse through --blink-settings, but on Linux an input
// device update can take it away for the whole run (microsoft/playwright#33740). Hover then
// never matches `any-hover`, so a test of what hover reveals has nothing to check.
export function skipWithoutHoveringPointer(context: TestContext) {
  context.skip(!matchMedia("(any-hover: hover)").matches, "Chromium reports no hovering pointer");
}
