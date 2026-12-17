import { useState } from "react";
import { expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import EpubViewer from "./EpubViewer";
import type { OfficeWorkerResult } from "./officePreviewProtocol";
import "~/index.css";

const book = {
  type: "epub",
  first: 0,
  rtl: false,
  chapters: [
    { title: "First", linear: true },
    { title: "Last", linear: true },
  ],
  contents: [],
} as const;

function Reader(props: { readonly first: number }) {
  const [response, setResponse] = useState<Extract<
    OfficeWorkerResult,
    { type: "epub-page" }
  > | null>(null);
  const loadPage = (index: number) =>
    setResponse({ type: "epub-page", index, result: { html: `<p>Chapter ${index + 1}</p>` } });
  return (
    <div className="flex h-[300px] w-[320px]">
      <EpubViewer
        name="book.epub"
        book={{ ...book, first: props.first }}
        response={response}
        sizeBytes={undefined}
        loadPage={loadPage}
      />
    </div>
  );
}

it.each([
  { button: "Next chapter", from: 0, presses: 1 },
  { button: "Previous chapter", from: 1, presses: 1 },
  { button: "Decrease reading size", from: 0, presses: 2 },
])(
  "moves keyboard focus to the reader when $button reaches its limit",
  async ({ button, from, presses }) => {
    await using screen = await render(<Reader first={from} />);
    const action = screen.getByRole("button", { name: button, exact: true });
    (action.element() as HTMLElement).focus();
    for (let press = 1; press < presses; press++) {
      await userEvent.keyboard("{Enter}");
      await expect.element(action).toHaveFocus();
    }
    await userEvent.keyboard("{Enter}");
    await expect.element(action).toBeDisabled();
    await expect.element(screen.getByRole("region", { name: "book.epub" })).toHaveFocus();
  },
);

it("lays out right-to-left chapter titles right to left in the chapter list", async () => {
  await using _screen = await render(
    <EpubViewer
      name="book.epub"
      book={{
        type: "epub",
        first: 0,
        rtl: true,
        chapters: [
          { title: "פרק ראשון", linear: true },
          { title: "פרק שני", linear: true },
        ],
        contents: [
          { index: 0, title: "פרק ראשון" },
          { index: 1, title: "פרק שני" },
        ],
      }}
      response={null}
      sizeBytes={undefined}
      loadPage={() => {}}
    />,
  );
  await userEvent.click(page.getByRole("combobox", { name: "Chapter" }));
  const option = page.getByRole("option", { name: "פרק שני" });
  await expect.element(option.getByText("פרק שני")).toHaveAttribute("dir", "rtl");
});
