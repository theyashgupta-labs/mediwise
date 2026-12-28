/** @vitest-environment jsdom */
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, test } from "vitest";
import { ReportNote } from "./report-note";

const idle = { saving: false, saved: false, failed: false, onSave: () => {} };

afterEach(cleanup);

test("the note field shows its label, the privacy line, the saved note and a 1,000 character limit", () => {
  const html = renderToStaticMarkup(<ReportNote {...idle} note="Started walking daily." />);
  expect(html).toContain("Notes for this visit");
  expect(html).toContain("MediWise does not read this note. Your doctor sees it on the export.");
  expect(html).toContain("Started walking daily.</textarea>");
  expect(html).toContain('maxLength="1000"');
  expect(html).toContain("22 of 1,000 characters");
});

test("a note saved in this visit to the page shows Saved", () => {
  expect(renderToStaticMarkup(<ReportNote {...idle} note="Hi" saved />)).toContain(">Saved</p>");
});

function renderNote(saving = false) {
  const user = userEvent.setup();
  const saves: string[] = [];
  const props = { ...idle, note: "Old", onSave: (note: string) => saves.push(note) };
  const view = render(<ReportNote {...props} saving={saving} />);
  const field = screen.getByRole("textbox", { name: "Notes for this visit" });

  async function editAndBlur(text: string) {
    await user.clear(field);
    await user.type(field, text);
    await user.tab();
  }

  function update(state: Partial<typeof idle> & { note?: string }) {
    view.rerender(<ReportNote {...props} {...state} />);
  }

  return { user, field, saves, editAndBlur, update, unmount: view.unmount };
}

async function startSave() {
  const note = renderNote();
  await note.editAndBlur("First");
  note.update({ saving: true });
  return note;
}

test("only the latest blurred edit is saved when the first save succeeds", async () => {
  const { saves, editAndBlur, update } = await startSave();
  await editAndBlur("Second");
  await editAndBlur("Latest");
  expect(saves).toEqual(["First"]);

  update({ note: "First", saved: true });
  expect(saves).toEqual(["First", "Latest"]);
  expect(screen.queryByText("Saved")).toBeNull();

  update({ note: "First", saving: true });
  update({ note: "Latest", saved: true });
  expect(saves).toEqual(["First", "Latest"]);
  expect(screen.getByText("Saved")).toBeTruthy();
});

test("a failed save waits for a manual blur before retrying unchanged text", async () => {
  const { user, field, saves, update } = await startSave();
  update({ failed: true });
  expect(saves).toEqual(["First"]);
  await user.click(field);
  await user.tab();
  expect(saves).toEqual(["First", "First"]);
});

test("a blurred edit is saved once even if both saves fail", async () => {
  const { saves, editAndBlur, update } = await startSave();
  await editAndBlur("Latest");
  update({ failed: true });
  expect(saves).toEqual(["First", "Latest"]);
  update({ saving: true });
  update({ failed: true });
  expect(saves).toEqual(["First", "Latest"]);
});

test("restoring the old note during a successful save saves it again", async () => {
  const { saves, editAndBlur, update } = await startSave();
  await editAndBlur("Old");
  update({ note: "First", saved: true });
  expect(saves).toEqual(["First", "Old"]);
  expect(screen.queryByText("Saved")).toBeNull();
});

test("returning focus before a save ends defers the edit until the next blur", async () => {
  const { user, field, saves, editAndBlur, update } = await startSave();
  await editAndBlur("Latest");
  await user.click(field);
  update({ note: "First", saved: true });
  expect(saves).toEqual(["First"]);
  await user.tab();
  expect(saves).toEqual(["First", "Latest"]);
});

test.each(["success", "failure"])("a blur without edits adds no save after %s", async (result) => {
  const { user, field, saves, update } = await startSave();
  await user.click(field);
  await user.tab();
  update(result === "success" ? { note: "First", saved: true } : { failed: true });
  expect(saves).toEqual(["First"]);
});

test("a blurred edit waits for another report's save to finish", async () => {
  const { saves, editAndBlur, update } = renderNote(true);
  await editAndBlur("Latest");
  expect(saves).toEqual([]);
  update({});
  expect(saves).toEqual(["Latest"]);
});

test("a blur without edits after returning to a report preserves the earlier save", async () => {
  const { user, field, saves, update, unmount } = renderNote(true);
  await user.click(field);
  await user.tab();
  update({ saving: false, saved: true, note: "First" });
  unmount();
  expect(saves).toEqual([]);
});

test("unmounting sends the pending edit once without surrounding spaces", async () => {
  const { saves, editAndBlur, unmount } = await startSave();
  await editAndBlur("  Latest  ");
  expect(saves).toEqual(["First"]);
  unmount();
  expect(saves).toEqual(["First", "Latest"]);
});

test("unmounting sends the old note if the user restored it during a save", async () => {
  const { saves, editAndBlur, unmount } = await startSave();
  await editAndBlur("Old");
  unmount();
  expect(saves).toEqual(["First", "Old"]);
});

test("unmounting after a blur without edits does not repeat the save", async () => {
  const { user, field, saves, unmount } = await startSave();
  await user.click(field);
  await user.tab();
  unmount();
  expect(saves).toEqual(["First"]);
});
