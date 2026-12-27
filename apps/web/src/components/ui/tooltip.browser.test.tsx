import type { RuntimeSubagent } from "@t3tools/client-runtime/state/subagentRuntime";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { commands, page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { act, fakeTimers, render } from "../../../test/render";
import {
  Combobox,
  ComboboxItem,
  ComboboxList,
  ComboboxPopup,
  ComboboxSearchInput,
  ComboboxTrigger,
} from "./combobox";
import { WorkflowOpeningBlock } from "../chat/WorkflowOpeningBlock";
import { DeviceControlsRail } from "../device/DeviceControlsRail";
import { SharedTooltipProvider, SharedTooltipTrigger } from "./shared-tooltip";
import { Tooltip, TooltipPopup, TooltipScrollDismissArea, TooltipTrigger } from "./tooltip";

function TimelineAction({ shared }: { shared: boolean }) {
  if (shared) {
    return (
      <SharedTooltipProvider>
        <SharedTooltipTrigger label="Description" render={<button type="button" />}>
          Timeline action
        </SharedTooltipTrigger>
      </SharedTooltipProvider>
    );
  }
  return (
    <Tooltip>
      <TooltipTrigger>Timeline action</TooltipTrigger>
      <TooltipPopup>Description</TooltipPopup>
    </Tooltip>
  );
}

it("allows pointer selection in a path tooltip opened by a direct trigger", async () => {
  const path = "/tmp/reports/quarterly-summary.png";
  await using screen = await render(
    <div className="p-20">
      <Tooltip>
        <TooltipTrigger>Quarterly summary</TooltipTrigger>
        <TooltipPopup variant="path">{path}</TooltipPopup>
      </Tooltip>
    </div>,
  );

  await userEvent.hover(screen.getByRole("button", { name: "Quarterly summary" }));
  const filename = page.getByText("quarterly-summary.png", { exact: true });
  await expect.element(filename).toBeVisible();
  const popup = filename.element().closest<HTMLElement>('[data-slot="tooltip-popup"]')!;
  await userEvent.tripleClick(popup);
  expect(window.getSelection()?.toString()).toBe(path);
  await expect.element(filename).toBeVisible();

  await commands.resetPointer();
  await expect.element(filename).not.toBeInTheDocument();
});

it.each([
  { shared: false, focus: "mouse", keptOpen: false },
  { shared: false, focus: "keyboard", keptOpen: true },
  { shared: true, focus: "mouse", keptOpen: false },
  { shared: true, focus: "keyboard", keptOpen: true },
])(
  "scrolling with a $focus-focused hovered trigger (shared: $shared) keeps it open: $keptOpen",
  async (c) => {
    const onScroll = vi.fn();
    await using screen = await render(
      <TooltipScrollDismissArea
        data-testid="timeline"
        onScrollCapture={onScroll}
        className="h-32 overflow-y-auto"
      >
        <TimelineAction shared={c.shared} />
        <div className="h-96" />
      </TooltipScrollDismissArea>,
    );
    const trigger = screen.getByRole("button", { name: "Timeline action" });
    if (c.focus === "mouse") {
      // A press closes the tooltip; hovering again reopens it with mouse focus kept.
      await userEvent.click(trigger);
      await userEvent.unhover(trigger);
    } else {
      await userEvent.keyboard("{Tab}");
    }
    await userEvent.hover(trigger);
    await expect.element(trigger).toHaveFocus();
    await expect.element(page.getByText("Description")).toBeVisible();

    // One pixel keeps the pointer over the trigger, so only the scroll can close it.
    screen.getByTestId("timeline").element().scrollTop = 1;
    await vi.waitFor(() => expect(onScroll).toHaveBeenCalledOnce());

    if (c.keptOpen) await expect.element(page.getByText("Description")).toBeVisible();
    else await expect.element(page.getByText("Description")).not.toBeInTheDocument();
  },
);

it("closes a hovered tooltip when the combobox list scrolls under a stationary pointer", async () => {
  await using screen = await render(
    <Combobox>
      <ComboboxTrigger>Projects</ComboboxTrigger>
      <ComboboxPopup render={<TooltipScrollDismissArea holdPositionOnExit />}>
        <ComboboxSearchInput aria-label="Search projects" />
        <ComboboxList>
          <ComboboxItem value="project">
            <Tooltip>
              <TooltipTrigger render={<span />}>Remote project</TooltipTrigger>
              <TooltipPopup>Remote machine</TooltipPopup>
            </Tooltip>
          </ComboboxItem>
          <div className="h-160" />
        </ComboboxList>
      </ComboboxPopup>
    </Combobox>,
  );
  await userEvent.click(screen.getByText("Projects"));
  const trigger = page.getByText("Remote project");
  await userEvent.hover(trigger);
  const tooltip = page.getByText("Remote machine");
  await expect.element(tooltip).toBeVisible();

  trigger.element().closest<HTMLElement>('[data-slot="scroll-area-viewport"]')!.scrollTop = 1;
  await expect.element(tooltip).not.toBeInTheDocument();

  await userEvent.unhover(trigger);
  await userEvent.hover(trigger);
  await expect.element(tooltip).toBeVisible();
});

it("keeps a fading shared tooltip in place when the combobox list scrolls", async () => {
  await using screen = await render(
    <SharedTooltipProvider>
      <Combobox>
        <ComboboxTrigger>Projects</ComboboxTrigger>
        <ComboboxPopup render={<TooltipScrollDismissArea holdPositionOnExit />}>
          <ComboboxList>
            <div className="h-20" />
            <ComboboxItem value="project">
              <SharedTooltipTrigger render={<span />} label="Project path">
                Project
              </SharedTooltipTrigger>
            </ComboboxItem>
            <div className="h-160" />
          </ComboboxList>
        </ComboboxPopup>
      </Combobox>
    </SharedTooltipProvider>,
  );
  await userEvent.click(screen.getByText("Projects"));
  const trigger = page.getByText("Project", { exact: true });
  await userEvent.hover(trigger);
  const tooltip = page.getByText("Project path");
  await expect.element(tooltip).toBeVisible();
  const popup = tooltip.element().closest<HTMLElement>('[data-slot="tooltip-popup"]')!;
  // toBeVisible passes during the fade-in; a scroll then would fade out from near zero opacity.
  await vi.waitFor(() => expect(getComputedStyle(popup).opacity).toBe("1"));
  const opened = popup.getBoundingClientRect().top;

  // A few pixels keep the pointer over the trigger, so only the scroll closes the tooltip.
  const viewport = trigger.element().closest<HTMLElement>('[data-slot="scroll-area-viewport"]')!;
  viewport.scrollTop = 4;
  expect(viewport.scrollTop).toBe(4);
  let fadingSamples = 0;
  let movement = 0;
  await vi.waitFor(
    () => {
      if (popup.isConnected && Number(getComputedStyle(popup).opacity) > 0.05) {
        if (popup.hasAttribute("data-ending-style")) fadingSamples++;
        movement = Math.max(movement, Math.abs(popup.getBoundingClientRect().top - opened));
      }
      expect(popup.isConnected).toBe(false);
    },
    { interval: 5 },
  );

  expect(fadingSamples, "The tooltip faded out visibly").toBeGreaterThan(0);
  expect(movement, "The fading tooltip stays where it opened").toBeLessThan(1);
});

it("refreshes an open shared tooltip's label and links aria-describedby on focus", async () => {
  await using screen = await render(
    <SharedTooltipProvider>
      <SharedTooltipTrigger label="Copy code" render={<button type="button" />}>
        Copy
      </SharedTooltipTrigger>
    </SharedTooltipProvider>,
  );
  const trigger = screen.getByRole("button", { name: "Copy" });
  await userEvent.keyboard("{Tab}");
  await expect.element(trigger).toHaveFocus();
  const popup = page.getByText("Copy code");
  await expect.element(popup).toBeVisible();
  const popupId = trigger.element().getAttribute("aria-describedby");
  expect(popupId).toBeTruthy();
  expect(document.getElementById(popupId!)?.textContent).toBe("Copy code");

  await screen.rerender(
    <SharedTooltipProvider>
      <SharedTooltipTrigger label="Copied" render={<button type="button" />}>
        Copy
      </SharedTooltipTrigger>
    </SharedTooltipProvider>,
  );
  await expect.element(page.getByText("Copied")).toBeVisible();

  await userEvent.keyboard("{Tab}");
  await vi.waitFor(() => expect(trigger.element().getAttribute("aria-describedby")).toBeNull());
});

it("refreshes a pending shared tooltip if its label changes during the open delay", async () => {
  await using screen = await render(
    <SharedTooltipProvider>
      <SharedTooltipTrigger label="Copied" render={<button type="button" />}>
        Copy
      </SharedTooltipTrigger>
    </SharedTooltipProvider>,
  );
  const trigger = screen.getByRole("button", { name: "Copy" });
  await userEvent.hover(trigger);
  await screen.rerender(
    <SharedTooltipProvider>
      <SharedTooltipTrigger label="Copy code" render={<button type="button" />}>
        Copy
      </SharedTooltipTrigger>
    </SharedTooltipProvider>,
  );
  await expect.element(page.getByText("Copy code")).toBeVisible();
  expect(page.getByText("Copied").query()).toBeNull();
});

it("opens a shared tooltip in place the first time", async () => {
  await using _screen = await render(
    // Away from the corner the unpositioned popup sits in, so a slide from there is a real move.
    <div className="p-40">
      <SharedTooltipProvider>
        <SharedTooltipTrigger label="Description" render={<button type="button" />}>
          Target
        </SharedTooltipTrigger>
      </SharedTooltipProvider>
    </div>,
  );
  // Focus opens it at once, while a position transition would still be running.
  await userEvent.keyboard("{Tab}");
  await expect.element(page.getByText("Description")).toBeVisible();
  expect(positionTransitions()).toEqual([]);
});

function positionTransitions() {
  return document
    .getAnimations()
    .filter((animation) => animation instanceof CSSTransition)
    .map((transition) => transition.transitionProperty)
    .filter((property) => ["top", "left", "right", "bottom", "transform"].includes(property));
}

it("jumps between a row's side card and its button's tooltip instead of sliding across the row", async () => {
  await using screen = await render(
    <div className="p-40">
      <SharedTooltipProvider>
        <SharedTooltipTrigger
          label="Thread details"
          side="right"
          align="start"
          variant="glass"
          render={<div className="flex w-60 items-center justify-between p-2" />}
        >
          <span>Thread title</span>
          <SharedTooltipTrigger label="Snooze thread" render={<button type="button" />}>
            Snooze
          </SharedTooltipTrigger>
        </SharedTooltipTrigger>
      </SharedTooltipProvider>
    </div>,
  );
  // The popup switches anchors while open, so a sliding positioner would cross the row.
  const slides = () =>
    getComputedStyle(document.querySelector("[data-slot=tooltip-positioner]")!)
      .transitionProperty.split(", ")
      .some((property) => ["top", "left", "transform"].includes(property));

  await userEvent.hover(screen.getByText("Thread title"));
  await expect.element(page.getByText("Thread details")).toBeVisible();

  await userEvent.hover(screen.getByRole("button", { name: "Snooze" }));
  await expect.element(page.getByText("Snooze thread")).toBeVisible();
  expect(slides()).toBe(false);

  await userEvent.hover(screen.getByText("Thread title"));
  await expect.element(page.getByText("Thread details")).toBeVisible();
  expect(slides()).toBe(false);
});

it("closes the shared tooltip when its open trigger is removed", async () => {
  const tree = (showReaction: boolean) => (
    <SharedTooltipProvider>
      {showReaction ? (
        <SharedTooltipTrigger label="Ada reacted" render={<button type="button" />}>
          Reaction
        </SharedTooltipTrigger>
      ) : null}
      <SharedTooltipTrigger label="Add reaction" render={<button type="button" />}>
        Add
      </SharedTooltipTrigger>
    </SharedTooltipProvider>
  );
  await using screen = await render(tree(true));
  await userEvent.keyboard("{Tab}");
  await expect.element(screen.getByRole("button", { name: "Reaction" })).toHaveFocus();
  await expect.element(page.getByText("Ada reacted")).toBeVisible();

  // A refresh drops the reaction under the pointer; a removed trigger fires no pointerleave.
  await screen.rerender(tree(false));
  await expect.element(page.getByText("Ada reacted")).not.toBeInTheDocument();
});

it("closes the shared tooltip when its control becomes disabled", async () => {
  const tree = (disabled: boolean) => (
    <SharedTooltipProvider>
      <SharedTooltipTrigger
        label="Refresh status"
        render={<button type="button" disabled={disabled} />}
      >
        Refresh
      </SharedTooltipTrigger>
    </SharedTooltipProvider>
  );
  await using screen = await render(tree(false));
  // Hover, not focus: disabling a focused button blurs it, which would close the tooltip anyway.
  await userEvent.hover(screen.getByRole("button", { name: "Refresh" }));
  await expect.element(page.getByText("Refresh status")).toBeVisible();

  await screen.rerender(tree(true));
  await expect.element(page.getByText("Refresh status")).not.toBeInTheDocument();
});

it("keeps another trigger's pending open when a trigger is disabled", async () => {
  const tree = (firstDisabled: boolean) => (
    <SharedTooltipProvider>
      <SharedTooltipTrigger
        label="First tip"
        disabled={firstDisabled}
        render={<button type="button" />}
      >
        First
      </SharedTooltipTrigger>
      <SharedTooltipTrigger label="Second tip" render={<button type="button" />}>
        Second
      </SharedTooltipTrigger>
    </SharedTooltipProvider>
  );
  await using screen = await render(tree(false));
  await userEvent.hover(screen.getByRole("button", { name: "First" }));
  await userEvent.hover(screen.getByRole("button", { name: "Second" }));
  // The second tooltip is now waiting out its open delay when the first trigger is disabled.
  await screen.rerender(tree(true));
  await expect.element(page.getByText("Second tip")).toBeVisible();
});

it("shows the shared tooltip when keyboard focus lands on a control inside a wrapper", async () => {
  await using screen = await render(
    <SharedTooltipProvider>
      <SharedTooltipTrigger label="Maximize panel" render={<span />}>
        <button type="button">Maximize</button>
      </SharedTooltipTrigger>
    </SharedTooltipProvider>,
  );
  await userEvent.keyboard("{Tab}");
  await expect.element(screen.getByRole("button", { name: "Maximize" })).toHaveFocus();
  await expect.element(page.getByText("Maximize panel")).toBeVisible();
});

it("restores an enclosing shared tooltip when moving off a nested trigger back onto it", async () => {
  await using screen = await render(
    <SharedTooltipProvider>
      <SharedTooltipTrigger
        label="Thread details"
        side="right"
        render={<div className="flex w-60 items-center justify-between p-2" />}
      >
        <span>Thread title</span>
        <SharedTooltipTrigger label="Settle thread" render={<button type="button" />}>
          Settle
        </SharedTooltipTrigger>
      </SharedTooltipTrigger>
    </SharedTooltipProvider>,
  );

  await userEvent.hover(screen.getByText("Thread title"));
  await expect.element(page.getByText("Thread details")).toBeVisible();

  await userEvent.hover(screen.getByRole("button", { name: "Settle" }));
  await expect.element(page.getByText("Settle thread")).toBeVisible();

  const title = screen.getByText("Thread title");
  await userEvent.hover(title);
  const details = page.getByText("Thread details");
  await expect.element(details).toBeVisible();

  // The moving popup can cross the pointer and uncover the title after the row has regained hover.
  using _timers = fakeTimers();
  details
    .element()
    .dispatchEvent(new MouseEvent("mouseout", { bubbles: true, relatedTarget: title.element() }));
  await act(() => vi.runOnlyPendingTimersAsync());
  expect(title.element().parentElement!.hasAttribute("aria-describedby")).toBe(true);
});

it("keeps a pending parent restore when leaving a disabled nested sibling", async () => {
  await using screen = await render(
    <SharedTooltipProvider>
      <SharedTooltipTrigger
        label="Thread details"
        side="right"
        render={<div className="flex w-60 items-center justify-between gap-2 p-2" />}
      >
        <span>Thread title</span>
        <SharedTooltipTrigger label="Disabled action" disabled render={<span />}>
          Inactive
        </SharedTooltipTrigger>
        <SharedTooltipTrigger label="Settle thread" render={<button type="button" />}>
          Settle
        </SharedTooltipTrigger>
      </SharedTooltipTrigger>
    </SharedTooltipProvider>,
  );

  await userEvent.hover(screen.getByRole("button", { name: "Settle" }));
  await userEvent.hover(screen.getByText("Inactive"));
  await userEvent.hover(screen.getByText("Thread title"));
  await expect.element(page.getByText("Thread details")).toBeVisible();
});

it("closes a nested tooltip when exiting both nested and enclosing triggers directly", async () => {
  await using screen = await render(
    <SharedTooltipProvider>
      <div className="flex flex-col gap-8 p-4">
        <SharedTooltipTrigger
          label="Thread details"
          side="right"
          render={<div className="flex w-60 items-center justify-between p-2" />}
        >
          <span>Thread title</span>
          <SharedTooltipTrigger label="Settle thread" render={<button type="button" />}>
            Settle
          </SharedTooltipTrigger>
        </SharedTooltipTrigger>
        <button type="button">Outside</button>
      </div>
    </SharedTooltipProvider>,
  );

  await userEvent.hover(screen.getByRole("button", { name: "Settle" }));
  await expect.element(page.getByText("Settle thread")).toBeVisible();

  await userEvent.hover(screen.getByRole("button", { name: "Outside" }));
  await expect.element(page.getByText("Settle thread")).not.toBeInTheDocument();
});

it("keeps a shared hover card open during diagonal travel across a lower sibling row", async () => {
  const onSelectBottom = vi.fn();
  await using screen = await render(
    <div className="p-2">
      <SharedTooltipProvider>
        <div className="flex w-36 flex-col gap-1">
          <SharedTooltipTrigger
            side="right"
            align="start"
            sideOffset={4}
            variant="glass"
            label={<div>Top row details</div>}
            render={<div className="flex h-12 items-center justify-between px-2" />}
          >
            <span>Top row</span>
            <SharedTooltipTrigger
              side="right"
              align="start"
              sideOffset={0}
              variant="glass"
              label={
                <div className="flex w-44 flex-col gap-2 py-2">
                  <div>PR #7583</div>
                  <div className="h-32" />
                  <button type="button" onClick={onSelectBottom}>
                    PR #7580
                  </button>
                </div>
              }
              render={<button type="button">+5</button>}
            />
          </SharedTooltipTrigger>
          <SharedTooltipTrigger
            side="right"
            align="start"
            sideOffset={4}
            variant="glass"
            label={<div>Second row details</div>}
            render={<div className="flex h-12 items-center px-2" />}
          >
            Second row
          </SharedTooltipTrigger>
        </div>
      </SharedTooltipProvider>
    </div>,
  );

  const badge = screen.getByRole("button", { name: "+5" });
  await userEvent.hover(badge);
  const bottomLink = page.getByRole("button", { name: "PR #7580", includeHidden: true });
  await expect.element(bottomLink).toBeVisible();

  const popup = bottomLink.element().closest<HTMLElement>('[data-slot="tooltip-popup"]')!;
  const badgeRect = badge.element().getBoundingClientRect();
  const secondRow = screen.getByText("Second row").element();
  const secondRect = secondRow.getBoundingClientRect();
  const bottomRect = bottomLink.element().getBoundingClientRect();

  const startX = badgeRect.left + badgeRect.width / 2;
  const startY = badgeRect.bottom + 2;
  const midX = (startX + bottomRect.left) / 2;
  const midY = secondRect.top + secondRect.height / 2;

  {
    using _timers = fakeTimers();
    badge.element().dispatchEvent(
      new PointerEvent("pointerout", {
        bubbles: true,
        clientX: startX,
        clientY: startY,
        relatedTarget: secondRow,
      }),
    );
    await act(() => vi.advanceTimersByTimeAsync(15));
    secondRow.dispatchEvent(
      new PointerEvent("pointerover", {
        bubbles: true,
        pointerType: "mouse",
        clientX: midX,
        clientY: midY,
        relatedTarget: badge.element(),
      }),
    );
    document.dispatchEvent(
      new PointerEvent("pointermove", {
        bubbles: true,
        pointerType: "mouse",
        clientX: midX,
        clientY: midY,
      }),
    );

    expect(page.getByText("Second row details").query()).toBeNull();
    expect(bottomLink.element().isConnected).toBe(true);

    await act(() => vi.advanceTimersByTimeAsync(15));
    popup.dispatchEvent(
      new MouseEvent("mouseover", {
        bubbles: true,
        clientX: bottomRect.left + 8,
        clientY: bottomRect.top + 4,
        relatedTarget: secondRow,
      }),
    );
  }

  await userEvent.click(bottomLink);
  expect(onSelectBottom).toHaveBeenCalledOnce();
});

it("opens the next menu item's tooltip when the menu moves focus to it", async () => {
  await using screen = await render(
    <SharedTooltipProvider>
      <button type="button">Open menu</button>
      <div role="menu" className="flex flex-col items-start p-4">
        {[
          { item: "Rename", width: "w-32" },
          { item: "Archive", width: "w-48" },
        ].map(({ item, width }) => (
          // A menu focuses the item under the pointer as it moves, blurring the one it left.
          <SharedTooltipTrigger
            key={item}
            label={`${item} hint`}
            side="right"
            sideOffset={40}
            className="h-24"
            render={
              <button
                type="button"
                role="menuitem"
                className={`h-6 ${width}`}
                onPointerMove={(event) => event.currentTarget.focus()}
              />
            }
          >
            {item}
          </SharedTooltipTrigger>
        ))}
      </div>
    </SharedTooltipProvider>,
  );

  // Opened by a click, so focus that follows the pointer is not keyboard focus.
  await userEvent.click(screen.getByRole("button", { name: "Open menu" }));
  await userEvent.hover(screen.getByRole("menuitem", { name: "Rename" }));
  await expect.element(page.getByText("Rename hint")).toBeVisible();
  // Archive's wider end lies on the way to Rename's popup, so Archive waits behind the safe polygon.
  const archive = screen.getByRole("menuitem", { name: "Archive" });
  await userEvent.hover(archive, { position: { x: 150, y: 2 } });
  await expect.element(page.getByText("Archive hint")).toBeVisible();
});

it("keeps a held side popup in place when its trigger moves as the pointer enters the popup", async () => {
  await using screen = await render(
    <SharedTooltipProvider>
      <div className="group flex w-64 justify-end p-2">
        {/* Like a sidebar row whose hover actions push its badge aside, then hide when the row loses hover.
            The badge moves less than half its width, so the pointer stays on it and off the popup. */}
        <SharedTooltipTrigger
          label="Linked pull request"
          side="right"
          align="start"
          sideOffset={0}
          holdPositionOnExit
          render={<button type="button" className="w-24 group-hover:mr-8" />}
        >
          Badge
        </SharedTooltipTrigger>
      </div>
    </SharedTooltipProvider>,
  );

  const trigger = screen.getByRole("button", { name: "Badge" });
  await userEvent.hover(trigger);
  const label = page.getByText("Linked pull request");
  await expect.element(label).toBeVisible();
  const popup = label.element().closest<HTMLElement>('[data-slot="tooltip-popup"]')!;
  const triggerLeft = trigger.element().getBoundingClientRect().left;
  await vi.waitFor(() =>
    expect(popup.getBoundingClientRect().left).toBeCloseTo(
      trigger.element().getBoundingClientRect().right,
      0,
    ),
  );
  const popupLeft = popup.getBoundingClientRect().left;

  await userEvent.hover(popup);
  await vi.waitFor(() =>
    expect(trigger.element().getBoundingClientRect().left).toBeGreaterThan(triggerLeft),
  );
  await expect.element(label).toBeVisible();
  await vi.waitFor(() => expect(document.getAnimations()).toEqual([]));
  expect(popup.getBoundingClientRect().left).toBeCloseTo(popupLeft, 0);
});

it("shows a disabled-reason tooltip on a disabled trigger that opts in", async () => {
  await using screen = await render(
    <SharedTooltipProvider>
      <SharedTooltipTrigger
        label="Unavailable on another environment"
        disabled={false}
        render={<div role="option" aria-disabled="true" {...({ disabled: true } as object)} />}
      >
        Disabled item
      </SharedTooltipTrigger>
    </SharedTooltipProvider>,
  );

  await userEvent.hover(screen.getByRole("option", { name: "Disabled item" }));
  await expect.element(page.getByText("Unavailable on another environment")).toBeVisible();
});

function OpensSaveUnderPointer() {
  const [open, setOpen] = useState(false);
  return (
    <SharedTooltipProvider>
      {open ? (
        <SharedTooltipTrigger
          label="Save to composer"
          render={<button type="button" className="h-10 w-40" />}
        >
          Save
        </SharedTooltipTrigger>
      ) : (
        <button type="button" className="h-10 w-40" onClick={() => setOpen(true)}>
          Cite
        </button>
      )}
    </SharedTooltipProvider>
  );
}

it("waits for the pointer to move before opening on a trigger that appears under it", async () => {
  await using screen = await render(<OpensSaveUnderPointer />);
  {
    using _timers = fakeTimers();
    await userEvent.click(screen.getByRole("button", { name: "Cite" }));
    const save = screen.getByRole("button", { name: "Save" }).element();
    expect(save.matches(":hover")).toBe(true);
    await act(() => vi.advanceTimersByTime(1_000));
    expect(document.querySelector('[data-slot="tooltip-popup"]')).toBeNull();
  }

  await userEvent.hover(screen.getByRole("button", { name: "Save" }), {
    position: { x: 10, y: 10 },
  });
  await expect.element(page.getByText("Save to composer")).toBeVisible();
});

it("does not leave a focused trigger's tooltip as loose text after the page for screen readers", async () => {
  await using screen = await render(
    <main>
      <Tooltip>
        <TooltipTrigger>Context</TooltipTrigger>
        <TooltipPopup>91,325 of 1,000,000 tokens</TooltipPopup>
      </Tooltip>
      <p>End of page</p>
    </main>,
  );

  await userEvent.keyboard("{Tab}");
  await expect.element(screen.getByRole("button", { name: "Context" })).toHaveFocus();
  const details = page.getByText("91,325 of 1,000,000 tokens");
  await expect.element(details).toBeVisible();

  const popup = details.element();
  const end = screen.getByText("End of page").element();
  const followsPage = Boolean(
    end.compareDocumentPosition(popup) & Node.DOCUMENT_POSITION_FOLLOWING,
  );
  const exposed = popup.closest('[aria-hidden="true"]') === null;
  expect(followsPage && exposed).toBe(false);
});

it("describes a focused trigger with its tooltip, next to the trigger's own description", async () => {
  await using screen = await render(
    <>
      <p id="own">Own hint.</p>
      <Tooltip>
        <TooltipTrigger render={<button type="button" aria-describedby="own" />}>
          Context
        </TooltipTrigger>
        <TooltipPopup>
          <div className="flex flex-col">
            <span>14,102 cached</span>
            <span>Output: 4</span>
          </div>
        </TooltipPopup>
      </Tooltip>
      <button type="button">Next</button>
    </>,
  );

  const trigger = screen.getByRole("button", { name: "Context" });
  await userEvent.keyboard("{Tab}");
  await expect
    .element(trigger)
    .toHaveAccessibleDescription(/^Own hint\. 14,102 cached ?Output: 4$/);

  await userEvent.keyboard("{Tab}");
  await expect.element(trigger).toHaveAccessibleDescription("Own hint.");
});

function DeviceRail({ phoneUnavailableReason }: { phoneUnavailableReason: string | null }) {
  const noop = () => undefined;
  return (
    <div className="relative h-150 w-96">
      <DeviceControlsRail
        platform="ios"
        hostKind="simlock"
        handle={null}
        view={{
          phone: false,
          streaming: true,
          phoneUnavailableReason,
          showPhone: noop,
          showFlat: noop,
          resetView: noop,
          keyboard: null,
          handle: null,
        }}
        controls={{
          detail: null,
          error: null,
          pending: false,
          disabled: true,
          act: async () => false,
          foregroundApp: null,
        }}
        screenshotPending={false}
        onScreenshot={noop}
        toolsOpen={false}
        onTools={noop}
        onFloat={noop}
        onClose={noop}
        onPowerOff={noop}
      />
    </div>
  );
}

it("opens a device rail button's tooltip on hover after its disabled reason clears", async () => {
  await using screen = await render(<DeviceRail phoneUnavailableReason="3D is unavailable" />);
  await screen.rerender(<DeviceRail phoneUnavailableReason={null} />);

  await userEvent.hover(screen.getByRole("button", { name: "3D view" }));
  await expect.element(page.getByText("3D view", { exact: true })).toBeVisible();
});

const workflowMember: RuntimeSubagent = {
  id: "member",
  kind: "workflow_agent",
  title: "Check the links",
  role: null,
  model: null,
  effort: null,
  status: "running",
  activationCount: 1,
  usage: null,
  progress: null,
  lastToolName: null,
  result: null,
  error: null,
  outputFile: null,
  parentAgentId: "workflow",
  agentIndex: 0,
  phaseIndex: null,
  phaseTitle: null,
  attempt: null,
  workflowName: null,
  phases: [],
  runHandles: null,
  childThreadId: null,
  recentActivity: [],
  firstSeenAt: "2026-01-01T00:00:00.000Z",
  startedAt: null,
  completedAt: null,
  updatedAt: "2026-01-01T00:00:00.000Z",
};

function WorkflowMember({ childThreadId }: { childThreadId: string | null }) {
  return (
    <div className="w-96 p-20">
      <WorkflowOpeningBlock
        opening={{
          messageId: "message",
          script: "agent()",
          name: "links",
          description: null,
          driver: ProviderDriverKind.make("claudeAgent"),
          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
          group: {
            workflow: { ...workflowMember, id: "workflow", kind: "workflow", parentAgentId: null },
            phases: [],
            unphasedMembers: [{ ...workflowMember, childThreadId }],
          },
        }}
        environmentId={EnvironmentId.make("environment")}
        onOpenThread={() => undefined}
      />
    </div>
  );
}

it("opens a workflow member's tooltip on hover after the member gets a thread", async () => {
  await using screen = await render(<WorkflowMember childThreadId={null} />);
  await screen.rerender(<WorkflowMember childThreadId="thread" />);

  await userEvent.hover(screen.getByRole("button", { name: "Open Check the links" }));
  // The row shows the title too; the tooltip repeats it.
  await expect.element(page.getByText("Check the links").nth(1)).toBeVisible();
});
