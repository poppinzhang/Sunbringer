# Testing

## What to test

- Test behavior that can break, such as orchestration and event-sourcing, provider protocol translation, auth and permission guards, persistence and migrations, external-format parsing, race fixes, and the logic a bug fix changed. Leave out tests for what types already guarantee, trivial logic, copy text, smoke runs, mock-call mirrors, callback wiring, and props rendered to static markup.
- Extend before you add. When an existing test or table covers the behavior, add a row or an assertion there. Write a new `it` only when no case fits.
- Test at one layer: the lowest one that fails on `main`. Do not repeat the case in a wrapper test, at each call site, or in web and mobile copies of the same logic.
- Write a browser test only for behavior that needs a real browser: layout and scrolling, focus and pointer input, real workers, or a component wired to its hooks. Logic a component calls gets a unit test beside it (`*.logic.test.ts`). A browser test file spends seconds in CI loading its module graph before its first test runs; a unit test takes milliseconds.
- In review, ask for a missing test only when it would catch a real regression. Do not ask for one assertion per constant, label, or `switch` case. Flag a new test that breaks the rules above, and name the fix: fold it into the existing case or table, delete it, keep one layer, or move a browser test whose assertions would pass without rendering into a unit test.
- Backend behavior changes ship with focused tests for that behavior.
- Proof for a bug fix depends on the bug. Logic, data, state, and protocol bugs get a failing test first (the fewest that fail on `main` for that reason, in an existing case of the module's test file where one fits), then the fix. Purely visual bugs (spacing, colour, alignment, a layout shift) get before/after captures as their proof and no test: do not add UI tests for nitpicks, and do not ask for one in review when a capture already shows it. A server-only fix with no visible surface ships the test plus a short runtime transcript.

## Server test layout

Under [apps/server](../../apps/server), match the source filename and case for colocated unit and
boundary tests. Use PascalCase for shared fixtures and suites.

- Keep multi-step specs and `[#NNNN]` regressions together in `stories/<Domain>.story.ts`.
- Keep provider transcripts in `testkit/fixtures/` and suites in `replays/<Provider>.replay.test.ts`.
  [Testkit](../../apps/server/testkit) contains reusable infrastructure only. Never put tests there.
- [CI](../../.github/workflows/ci.yml) runs the [wire and SQL benchmarks](../../apps/server/benchmarks).
  [Thread Transfer Report](../../.github/workflows/thread-transfer-report.yml) posts results on PRs.
  Run `vp run report:wire run --out /tmp/wire.json` for local wire checks.

## Waiting for work

Commands commit before side effects finish. Drain [the effect worker](../../apps/server/src/orchestration-v2/EffectWorker.ts)
with `OrchestrationEffectWorkerV2.drain`, await the persisted event or `Deferred`, or take from a
`Queue`. Never poll or sleep to wait for completion.

Use `TestClock.adjust` for time in `it.effect`. Reserve `it.live` for subprocess or network fixtures.
Assert events and counts. Never use elapsed time, retries or per-test timeouts. Put
`// quarantine: #1234 <why>` immediately above a skipped test.

## Web browser tests

In `*.browser.test.ts` or `*.browser.test.tsx`, use `await using screen = await render(...)` from
[render.tsx](../../apps/web/test/render.tsx). For whole-app tests, call `installFakeEnvironment(threads)`
then [`await using app = await openApp(path)`](../../apps/web/test/openApp.tsx).

- Resources dispose in reverse order. Acquire what the first render reads before mounting and what
  the test drives afterwards, so timers and spies release before unmount.
- A helper that waits or clicks after mounting must own the screen in an `AsyncDisposableStack`.
  Transfer ownership with `move()` only on success so a failed wait still unmounts.
- Reset shared mock state in `setup()` at each test's start. Never use lifecycle hooks
  (such as `beforeEach` or `afterEach`) or mutable state at module scope.
- Explain `router: false` in a comment. Pass a fresh element to each `rerender`. Assert with
  `expect.element` or `vi.waitFor`, never animation frames or transition events.

```tsx
it("saves on Enter", async () => {
  const onSave = vi.fn();
  using _now = vi.spyOn(Date, "now").mockReturnValue(0);
  await using screen = await render(<TitleEditor onSave={onSave} />, { router: "/threads/1" });
  await userEvent.type(screen.getByRole("textbox"), "Title{Enter}");
  expect(onSave).toHaveBeenCalledWith("Title");
});
```

## Scenarios

Use a [scenario](../../scripts/scenarios) for real-app proof on web or pooled iOS with Replay (dev).
Desktop shell/IPC, Android and provider-specific protocols require other proof.
A passing scenario doesn't prove a speedup. [Measure performance](16_performance-regressions.md)
before and after the change.

```sh
vp run scenarios:prove scripts/scenarios/<name>.e2e.ts --base main --upload-command "ghdrop upload"
```

[The runner](../../scripts/prove-scenario.ts) compares commits (head defaults to `HEAD`). Run one
scenario job per checkout. If `ghdrop` fails, upload the local captures before posting the PR.
Exit codes are 0 for failure on base and success on head, 1 for inconclusive, 2 for setup
or app failure and 3 for failure before the assertion.

- One test per file. Use `WEB` from `./t3.ts` or `IOS` from `./t3-mobile.ts`. Seed with `t3.project`
  and `t3.thread` before opening to bypass first-run setup. On web open the thread or settings path
  directly unless testing navigation.
- Assert only the broken behavior with `expect`. Capture it with `app.screenshot("label")` for
  matching base/head images. No model runs, so never call `agent.act` or `agent.assert`.
- The app gets a minimal environment. Pass extras via `SUNBRINGER_SCENARIO_INHERIT_ENV='VAR,PREFIX_*'`.
  iOS needs a Simlock lease, `SIMLOCK_AGENT_DEVICE_URL` and `AGENT_DEVICE_DAEMON_AUTH_TOKEN`.
