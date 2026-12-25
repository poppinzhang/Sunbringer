import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { expect, it, describe } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import "~/index.css";
import { render } from "../../../test/render";
import {
  deriveProviderInstanceEntries,
  resolveProviderInstanceInitials,
} from "~/providerInstances";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { UsageLimitsPooled } from "./UsageLimitsPooled";
import type {
  ServerProviderUsageCredits,
  ServerProviderUsageWindow,
} from "@t3tools/contracts/providerUsageLimits";
import { CHATGPT_USAGE_URL } from "@t3tools/shared/usageLimits";

const checkedAt = "2026-10-25T16:00:00.000Z";

function managedChatGpt(instanceId: string, displayName: string): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(instanceId),
    driver: ProviderDriverKind.make("codex"),
    displayName,
    enabled: true,
    installed: true,
    version: "0.164.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt,
    models: [],
    slashCommands: [],
    skills: [],
    usageLimits: {
      checkedAt,
      windows: [],
      unavailable: { reason: "unsupported", message: "Track usage in ChatGPT." },
      externalUsage: { label: "ChatGPT usage", url: CHATGPT_USAGE_URL },
    },
  };
}

describe("UsageLimitsPooled ChatGPT usage card", () => {
  it("names the managed connections it covers", async () => {
    const presentations = new Map([
      [
        EnvironmentId.make("desk"),
        {
          entry: { target: { label: "Desk" } },
          serverConfig: {
            providers: [
              managedChatGpt("chatgpt_work", "ChatGPT Work"),
              managedChatGpt("chatgpt_personal", "ChatGPT Personal"),
            ],
          },
        },
      ],
    ]);
    await using screen = await render(
      <UsageLimitsPooled presentations={presentations} now={Date.parse(checkedAt)} />,
    );

    await expect
      .element(screen.getByText("ChatGPT Work on Desk, ChatGPT Personal on Desk"))
      .toBeVisible();
    await expect
      .element(screen.getByText(/^Sunbringer cannot show limits for ChatGPT connections\./))
      .toBeVisible();
  });
});

describe("UsageLimitsPooled next refill", () => {
  it("skips elapsed resets while waiting for refreshed account data", async () => {
    function account(instanceId: string, usedPercent: number, resetsAt: string): ServerProvider {
      return {
        ...managedChatGpt(instanceId, instanceId),
        usageLimits: {
          checkedAt,
          windows: [{ id: "weekly", label: "Weekly", kind: "weekly", usedPercent, resetsAt }],
        },
      };
    }
    const presentations = new Map([
      [
        EnvironmentId.make("desk"),
        {
          entry: { target: { label: "Desk" } },
          serverConfig: {
            providers: [
              account("Work", 20, "2026-10-25T17:00:00.000Z"),
              account("Personal", 60, "2026-10-25T18:00:00.000Z"),
            ],
          },
        },
      ],
    ]);
    await using screen = await render(
      <UsageLimitsPooled presentations={presentations} now={Date.parse("2026-10-25T17:30:00Z")} />,
    );
    await expect.element(screen.getByText("↻ +30%", { exact: true })).toBeVisible();
    await expect.element(screen.getByText("↻ +30% in 30m")).toBeVisible();

    await screen.rerender(
      <UsageLimitsPooled presentations={presentations} now={Date.parse("2026-10-25T18:00:00Z")} />,
    );
    await expect.element(screen.getByText(/^↻ \+\d+%$/)).not.toBeInTheDocument();
  });
});

const now = Date.parse("2026-01-01T00:00:00.000Z");

function claude(instanceId: string, usedPercent: number, resetsAt: string): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(instanceId),
    driver: ProviderDriverKind.make("claudeAgent"),
    displayName: "Claude",
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated", email: `${instanceId}@example.com` },
    checkedAt: "2026-01-01T00:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
    usageLimits: {
      checkedAt: "2026-01-01T00:00:00.000Z",
      windows: [
        {
          id: "seven_day",
          kind: "weekly",
          label: "Weekly",
          usedPercent,
          resetsAt,
          windowDurationMins: 7 * 24 * 60,
        },
      ],
    },
  };
}

it.each([
  ["default account resets first", "2026-01-03T00:00:00.000Z", "2026-01-07T00:00:00.000Z"],
  ["second account resets first", "2026-01-07T00:00:00.000Z", "2026-01-03T00:00:00.000Z"],
])("popover badges match the model picker when the %s", async (_, defaultReset, secondReset) => {
  const providers = [
    claude("claudeAgent", 88, defaultReset),
    claude("claudeAgent_2", 0, secondReset),
  ];
  const entries = deriveProviderInstanceEntries(providers);
  const [defaultBadge, secondBadge] = entries.map((entry) =>
    resolveProviderInstanceInitials(entry, entries),
  );
  expect(defaultBadge).not.toBe(secondBadge);

  await using screen = await render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <UsageLimitsPooled
        now={now}
        presentations={
          new Map([
            [
              EnvironmentId.make("primary"),
              { entry: { target: { label: "Local" } }, serverConfig: { providers } },
            ],
          ])
        }
      />
    </RegistryContext.Provider>,
  );

  const popoverBadge = async (segment: RegExp, left: string) => {
    await screen.getByRole("button", { name: segment }).first().hover();
    // The outgoing segment's panel stays mounted while the shared popover moves.
    const panel = () => page.getByRole("dialog").query()?.querySelector("[data-current]");
    await expect.poll(() => panel()?.textContent).toContain(left);
    return panel()?.querySelector("[aria-hidden]:not(svg)")?.textContent;
  };
  expect({
    default: await popoverBadge(/12% left/, "12%"),
    second: await popoverBadge(/100% left/, "100%"),
  }).toEqual({ default: defaultBadge, second: secondBadge });
});

describe("UsageLimitsPooled credits", () => {
  const session = { id: "session", label: "Session", kind: "session", usedPercent: 40 } as const;

  function codex(
    displayName: string,
    credits: ServerProviderUsageCredits,
    windows: readonly ServerProviderUsageWindow[] = [],
  ): ServerProvider {
    return {
      ...managedChatGpt(displayName, displayName),
      usageLimits: { checkedAt, windows, credits },
    };
  }

  const pooled = (...providers: readonly ServerProvider[]) => (
    <RegistryContext.Provider value={appAtomRegistry}>
      <UsageLimitsPooled
        now={Date.parse(checkedAt)}
        presentations={
          new Map([
            [
              EnvironmentId.make("desk"),
              { entry: { target: { label: "Desk" } }, serverConfig: { providers } },
            ],
          ])
        }
      />
    </RegistryContext.Provider>
  );

  it.each([
    {
      name: "a balance beside the plan windows",
      provider: codex("Work", { hasCredits: true, balance: 1234.5, currency: "USD" }, [session]),
      card: "Credits$1,234.50left",
    },
    {
      name: "a balance with no plan windows",
      provider: codex("Work", { hasCredits: true, balance: 1250 }),
      card: "Credits1,250left",
    },
    {
      name: "a balance that cannot be spent",
      provider: codex("Work", { hasCredits: false, balance: 25 }),
      card: "Credits25leftCan't be spent right now",
    },
    {
      name: "unlimited credits",
      provider: codex("Work", { hasCredits: true, unlimited: true }),
      card: "CreditsUnlimited",
    },
  ])("shows one account $name, without a bar", async ({ provider, card }) => {
    await using screen = await render(pooled(provider));
    await expect.element(screen.getByRole("heading", { name: "Codex" })).toBeVisible();
    const shown = screen.getByText("Credits", { exact: true }).element()
      .parentElement?.parentElement;
    expect(shown?.textContent).toBe(card);
    expect(shown?.querySelector("button, [style]")).toBeNull();
  });

  it("totals what a pool can spend and explains each account's balance", async () => {
    await using screen = await render(
      pooled(
        codex("Work", { hasCredits: true, balance: 1250 }, [session]),
        codex("Side", { hasCredits: true, balance: 50 }),
        codex("Personal", { hasCredits: false, balance: 40 }),
      ),
    );
    await expect.element(screen.getByText("1,300", { exact: true })).toBeVisible();
    const balances = screen.getByRole("list", { name: "Credits" }).getByRole("listitem");
    expect(balances.elements().map((balance) => balance.textContent)).toEqual([
      "Personal40Can't be spent right now",
      "Side50",
      "Work1,250",
    ]);
    // Accounts without a session window leave no empty slot in its bar.
    expect(screen.getByRole("button", { name: /^Work: 60% left/ }).elements()).toHaveLength(1);

    await balances.getByRole("button", { name: /^Work/ }).hover();
    // The whole text: credits belong to the account, so no window facts follow them.
    await expect
      .element(page.getByRole("dialog"))
      .toHaveTextContent("WOWorkCredits1,250 leftSigned inDesk");
  });
});
