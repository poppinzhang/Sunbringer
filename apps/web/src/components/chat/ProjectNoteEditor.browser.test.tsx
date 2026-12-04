import { useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";

import { ProjectNoteEditor, type ProjectNoteEditorProps } from "./ProjectNoteEditor";

function ControlledNote({
  initial,
  onChange,
  ...props
}: Omit<ProjectNoteEditorProps, "value"> & { initial: string }) {
  const [value, setValue] = useState(initial);
  return (
    <ProjectNoteEditor
      {...props}
      value={value}
      onChange={(next) => {
        setValue(next);
        onChange(next);
      }}
    />
  );
}

it("turns typed Markdown into blocks and reports the note as Markdown", async () => {
  const onChange = vi.fn();
  await using screen = await render(<ControlledNote initial="" onChange={onChange} />);

  await userEvent.click(screen.getByRole("textbox", { name: "Project note" }));
  await userEvent.keyboard("# Plan{Enter}- [[ ] ship{Enter}review{Enter}{Enter}after");

  expect(onChange).toHaveBeenLastCalledWith("# Plan\n- [ ] ship\n- [ ] review\nafter");
  await expect.element(screen.getByRole("heading", { name: "Plan" })).toBeVisible();
  await expect.element(screen.getByRole("checkbox", { name: "review" })).not.toBeChecked();
});

it("keeps the typed characters as text when Backspace undoes an automatic list", async () => {
  const onChange = vi.fn();
  await using screen = await render(<ControlledNote initial="" onChange={onChange} />);

  await userEvent.click(screen.getByRole("textbox"));
  await userEvent.keyboard("- ");
  expect(onChange).toHaveBeenLastCalledWith("- ");
  await userEvent.keyboard("{Backspace}minus");

  expect(onChange).toHaveBeenLastCalledWith("\\- minus");
});

it("checks a task from its checkbox without taking the caret", async () => {
  const onChange = vi.fn();
  await using screen = await render(
    <ControlledNote initial={"- [ ] first\n- [x] second"} onChange={onChange} />,
  );
  const note = screen.getByRole("textbox");
  await userEvent.click(note);

  await userEvent.click(screen.getByRole("checkbox", { name: "first" }));

  expect(onChange).toHaveBeenLastCalledWith("- [x] first\n- [x] second");
  await expect.element(screen.getByRole("checkbox", { name: "first" })).toBeChecked();
  await expect.element(note).toHaveFocus();
});

it("styles the current line from the toolbar and returns focus to the note", async () => {
  const onChange = vi.fn();
  await using screen = await render(<ControlledNote initial="" onChange={onChange} />);
  const checklist = screen.getByRole("button", { name: "Checklist" });

  await userEvent.click(checklist);
  await expect.element(screen.getByRole("textbox")).toHaveFocus();
  await userEvent.keyboard("milk");

  expect(onChange).toHaveBeenLastCalledWith("- [ ] milk");
  await expect.element(checklist).toHaveAttribute("aria-pressed", "true");

  await userEvent.click(checklist);
  expect(onChange).toHaveBeenLastCalledWith("milk");
  await expect.element(checklist).toHaveAttribute("aria-pressed", "false");
});

it("pastes the clipboard's plain text as Markdown blocks", async () => {
  const onChange = vi.fn();
  await using screen = await render(<ControlledNote initial="" onChange={onChange} />);
  const clipboardData = new DataTransfer();
  clipboardData.setData("text/html", "<ul><li><b>rich</b></li></ul>");
  clipboardData.setData("text/plain", "- [ ] pasted\nplain");

  screen
    .getByRole("textbox")
    .element()
    .dispatchEvent(new ClipboardEvent("paste", { clipboardData, cancelable: true }));

  expect(onChange).toHaveBeenLastCalledWith("- [ ] pasted\nplain");
  await expect.element(screen.getByRole("checkbox", { name: "pasted" })).toBeVisible();
});

it("lets Tab leave the note unless it can nest a list line", async () => {
  const onChange = vi.fn();
  await using screen = await render(
    <>
      <ControlledNote initial={"- a\n- b"} onChange={onChange} />
      <button type="button">after</button>
    </>,
  );
  await userEvent.click(screen.getByText("b", { exact: true }));

  await userEvent.keyboard("{Tab}");
  expect(onChange).toHaveBeenLastCalledWith("- a\n  - b");

  await userEvent.keyboard("{Tab}");
  await expect.element(screen.getByRole("button", { name: "after" })).toHaveFocus();
});

it("shows a value that changed outside the editor, and locks a read-only note", async () => {
  const onChange = vi.fn();
  await using screen = await render(
    <ProjectNoteEditor value="- [ ] draft" onChange={onChange} readOnly />,
  );
  await expect.element(screen.getByRole("checkbox")).toBeDisabled();
  await expect.element(screen.getByRole("textbox")).toHaveAttribute("contenteditable", "false");
  expect(screen.getByRole("button", { name: "Checklist" }).query()).toBeNull();

  await screen.rerender(
    <ProjectNoteEditor value={"## Saved\n- [x] elsewhere"} onChange={onChange} />,
  );

  await expect.element(screen.getByRole("heading", { name: "Saved" })).toBeVisible();
  await expect.element(screen.getByRole("checkbox", { name: "elsewhere" })).toBeChecked();
  await expect.element(screen.getByRole("checkbox")).toBeEnabled();
  await expect.element(screen.getByRole("button", { name: "Checklist" })).toBeVisible();
  expect(onChange).not.toHaveBeenCalled();
});
