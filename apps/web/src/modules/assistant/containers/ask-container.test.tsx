/** @vitest-environment jsdom */
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, test, vi } from "vitest";
import { queryClient } from "@/config/query-client";
import { messages } from "@/test/messages";
import {
  fakeNetwork,
  me,
  never,
  problem,
  renderApp,
  resetApp,
  selfProfile,
  switchProfile,
} from "@/test/render-app";
import { askDraft } from "../config/ask-draft";
import type { Question } from "../types";

/** Each test renders the whole app, and the first one loads its route, which can pass 5 s on a loaded 8 GB Mac. */
vi.setConfig({ testTimeout: 15_000 });

const reportId = "00000000-0000-4000-8000-0000000000c1";
const studyId = "00000000-0000-4000-8000-0000000000d1";
const member = {
  ...selfProfile,
  id: "00000000-0000-4000-8000-0000000000b2",
  name: "Ravi Rao",
  relation: "parent" as const,
  isSelf: false,
};
const meOn = {
  ...me,
  questionsLeft: 12,
  assistant: { enabled: true, outOfQuestions: null, reviewRequired: false, consented: false },
};

const chip = {
  kind: "value" as const,
  reportId,
  target: "ldl_cholesterol",
  label: "LDL cholesterol",
  labName: "Sunrise Diagnostics",
  date: "2026-08-04",
  deleted: false,
};

function question(id: string, overrides: Partial<Question>): Question {
  return {
    id,
    question: `Question ${id}`,
    focusReportId: null,
    createdAt: "2026-10-13T10:00:00.000Z",
    refusalKind: null,
    sentences: [],
    copy: null,
    flagged: false,
    ...overrides,
  };
}

const answered = question("2", {
  question: "Is my LDL going up?",
  sentences: [{ text: "Your LDL was 128 mg/dL on 4 Aug 2026.", cites: [chip] }],
});
const worry = question("1", {
  question: "Should I worry about my LDL?",
  refusalKind: "worry",
  sentences: [{ text: "Your LDL was 128 mg/dL on 4 Aug 2026.", cites: [chip] }],
  copy: "MediWise cannot tell you how serious this is. Ask your doctor about this result.",
});

const markerDetail = {
  report: {
    id: reportId,
    title: "Blood panel",
    labName: "Sunrise Diagnostics",
    collectedAt: "2026-08-04",
    createdAt: "2026-08-05T00:00:00.000Z",
  },
  marker: {
    markerKey: "ldl_cholesterol",
    name: "LDL cholesterol",
    value: 128,
    valueText: null,
    unit: "mg/dL",
    precision: 0,
    status: "watch",
    labRange: { low: null, high: 130 },
    calibratedRange: { low: null, high: 100 },
    labName: "Sunrise Diagnostics",
  },
};

const questionsPath = (id: string) => `GET /profiles/${id}/questions`;

function network(list: Question[], extra: Parameters<typeof fakeNetwork>[0] = {}) {
  return fakeNetwork({
    "GET /me": () => meOn,
    "GET /profiles": () => [selfProfile],
    [questionsPath(selfProfile.id)]: () => list,
    [questionsPath(member.id)]: () => [],
    [`GET /reports/${reportId}/markers/ldl_cholesterol`]: () => markerDetail,
    ...extra,
  });
}

afterEach(() => {
  vi.unstubAllEnvs();
  resetApp();
});

describe.each(["en", "hi"] as const)("the ask page in %s", (locale) => {
  const t = messages[locale];

  test("the chat shows the oldest question first, each sentence with its chips, and a refusal as a plain block after its facts", async () => {
    network([answered, worry]);
    await renderApp("/ask", { locale });

    const items = await screen.findAllByRole("article");
    expect(items.map((item) => item.querySelector("p")?.textContent)).toEqual([
      `${t.assistant.you}: ${worry.question}`,
      `${t.assistant.you}: ${answered.question}`,
    ]);
    const [first] = items;
    const text = first!.textContent ?? "";
    expect(text.indexOf("128 mg/dL")).toBeLessThan(text.indexOf(worry.copy!));
    expect(
      within(first!).getAllByRole("button", { name: /LDL cholesterol · Sunrise Diagnostics/ }),
    ).toHaveLength(1);
    expect(
      screen.getByRole("heading", { name: t.assistant.titleFor(selfProfile.name) }),
    ).toBeTruthy();
  });

  test("an emergency refusal shows the emergency copy in the interface language", async () => {
    network([
      question("3", {
        question: "I have chest pain",
        refusalKind: "emergency",
        copy: "MediWise cannot help with symptoms.",
      }),
    ]);
    await renderApp("/ask", { locale });
    expect((await screen.findByTestId("assistant-refusal")).textContent).toBe(
      t.assistant.emergency,
    );
  });

  test("a value chip opens the fact card in a bottom sheet with the value, both ranges, the status and the report link", async () => {
    network([answered]);
    await renderApp("/ask", { locale });

    await userEvent.click(await screen.findByRole("button", { name: /LDL cholesterol/ }));
    const sheet = await screen.findByRole("dialog");
    expect(within(sheet).getByText(t.assistant.fact.title)).toBeTruthy();
    expect(await within(sheet).findByText("128")).toBeTruthy();
    expect(within(sheet).getByText(t.common.status.watch)).toBeTruthy();
    expect(within(sheet).getByText(t.common.range.lab)).toBeTruthy();
    expect(within(sheet).getByText(t.common.range.calibrated)).toBeTruthy();
    expect(
      within(sheet).getByRole("link", { name: t.assistant.fact.open }).getAttribute("href"),
    ).toBe(`/reports/${reportId}/markers/ldl_cholesterol`);
  });

  test("a chip of a deleted report says so and opens nothing", async () => {
    network([
      question("3", {
        sentences: [
          {
            text: "Your first report is in MediWise.",
            cites: [{ ...chip, label: null, labName: null, date: null, deleted: true }],
          },
        ],
      }),
    ]);
    await renderApp("/ask", { locale });

    const deleted = await screen.findByText(t.assistant.chip.deleted);
    expect(deleted.closest("a, button")).toBeNull();
  });

  test("while the assistant is off the page says so and asks for no question", async () => {
    const requests = fakeNetwork({
      "GET /me": () => me,
      "GET /profiles": () => [selfProfile],
    });
    await renderApp("/ask", { locale });

    expect(await screen.findByText(t.assistant.off)).toBeTruthy();
    expect(requests.some(({ path }) => path.includes("/questions"))).toBe(false);
    expect(screen.queryByRole("textbox")).toBeNull();
  });

  test("an empty chat shows the empty state and the input", async () => {
    network([]);
    await renderApp("/ask", { locale });

    expect(await screen.findByText(t.assistant.empty.title)).toBeTruthy();
    expect(screen.getByRole("textbox", { name: t.assistant.inputLabel })).toBeTruthy();
    expect(screen.getByText(t.assistant.onlyReports)).toBeTruthy();
  });
});

test("study and finding chips open the report page at that section", async () => {
  network([
    question("4", {
      sentences: [
        {
          text: "Your ultrasound of 4 Aug 2026 is in your reports.",
          cites: [
            { ...chip, kind: "study", target: studyId, label: "ultrasound, Abdomen" },
            { ...chip, kind: "finding", target: studyId, label: "HbA1c is in the watch range" },
          ],
        },
      ],
    }),
  ]);
  await renderApp("/ask");

  const study = await screen.findByRole(
    "link",
    { name: /ultrasound, Abdomen/ },
    { timeout: 10_000 },
  );
  expect(study.getAttribute("href")).toBe(`/reports/${reportId}#study-${studyId}`);
  expect(
    screen.getByRole("link", { name: /HbA1c is in the watch range/ }).getAttribute("href"),
  ).toBe(`/reports/${reportId}#findings`);
});

test("at 1280 px and wider the fact card fills the right column", async () => {
  vi.spyOn(window, "matchMedia").mockImplementation(
    (query: string) =>
      ({
        matches: query === "(width >= 80rem)",
        media: query,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
      }) as unknown as MediaQueryList,
  );
  network([answered]);
  await renderApp("/ask");

  const column = await screen.findByRole("complementary", {
    name: messages.en.assistant.fact.title,
  });
  expect(within(column).getByText(messages.en.assistant.fact.hint)).toBeTruthy();
  await userEvent.click(await screen.findByRole("button", { name: /LDL cholesterol/ }));
  expect(await within(column).findByText("128")).toBeTruthy();
  expect(screen.queryByRole("dialog")).toBeNull();
  vi.restoreAllMocks();
});

test("a question goes out with the open report, and its answer joins the end of the chat", async () => {
  const reply = question("9", {
    question: "What was my LDL?",
    sentences: [{ text: "Your LDL was 128 mg/dL on 4 Aug 2026.", cites: [chip] }],
  });
  const requests = network([answered], {
    [`POST /profiles/${selfProfile.id}/questions`]: () => reply,
  });
  await renderApp(`/ask?report=${reportId}`);

  const input = await screen.findByRole("textbox", { name: messages.en.assistant.inputLabel });
  await userEvent.type(input, "What was my LDL?{Enter}");

  expect(await screen.findByText("What was my LDL?", { selector: "article p" })).toBeTruthy();
  const posted = requests.find(({ method }) => method === "POST");
  expect(posted?.body).toEqual({
    question: "What was my LDL?",
    reportId,
    questionId: expect.stringMatching(/^[0-9a-f-]{36}$/),
  });
  const items = screen.getAllByRole("article");
  expect(within(items.at(-1)!).getByText("What was my LDL?")).toBeTruthy();
  expect((input as HTMLTextAreaElement).value).toBe("");
  expect(document.activeElement).toBe(input);
  await waitFor(() =>
    expect(requests.filter(({ path }) => path === "/me").length).toBeGreaterThan(1),
  );
});

test("a question pack retry reuses its request id until the purchase succeeds", async () => {
  const ids: unknown[] = [];
  const requests = network([answered], {
    "GET /me": () => ({
      ...meOn,
      questionsLeft: 0,
      assistant: { ...meOn.assistant, outOfQuestions: "use_credit" },
    }),
    "POST /me/question-packs": ({ body }) => {
      ids.push((body as { requestId?: unknown } | undefined)?.requestId);
      if (ids.length === 1) return problem(500);
      return { credits: 3 - ids.length, questionsLeft: 20 };
    },
  });
  await renderApp("/ask");
  const buy = await screen.findByTestId("assistant-use-credit");
  await userEvent.click(buy);
  await within(screen.getByTestId("assistant-out")).findByRole("alert");
  const meRequests = () => requests.filter(({ path }) => path === "/me").length;
  const before = meRequests();
  await userEvent.click(buy);
  await waitFor(() => expect(meRequests()).toBeGreaterThan(before));
  await waitFor(() => expect(buy.hasAttribute("disabled")).toBe(false));
  await userEvent.click(buy);
  await waitFor(() => expect(ids).toHaveLength(3));

  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  expect(ids[0]).toMatch(uuid);
  expect(ids[1]).toBe(ids[0]);
  expect(ids[2]).toMatch(uuid);
  expect(ids[2]).not.toBe(ids[0]);
});

test.each(["fails", "pauses offline"])(
  "a second tap reuses the purchase id when the account refresh %s",
  async (refresh) => {
    const ids: string[] = [];
    let failed = false;
    network([], {
      "GET /me": () => {
        if (ids.length === 1) {
          failed = true;
          return problem(500);
        }
        return {
          ...meOn,
          questionsLeft: ids.length ? 20 : 0,
          assistant: { ...meOn.assistant, outOfQuestions: ids.length ? null : "use_credit" },
        };
      },
      "POST /me/question-packs": ({ body }) => {
        ids.push((body as { requestId: string }).requestId);
        if (ids.length === 1 && refresh === "pauses offline") onlineManager.setOnline(false);
        return { credits: 1, questionsLeft: 20 };
      },
    });
    const { onlineManager } = await renderApp("/ask");
    const buy = await screen.findByTestId("assistant-use-credit");
    try {
      await userEvent.click(buy);
      await waitFor(() => expect(ids).toHaveLength(1));
      await waitFor(() => expect(buy.hasAttribute("disabled")).toBe(false));
      expect(failed).toBe(refresh === "fails");
      await userEvent.click(buy);
    } finally {
      onlineManager.setOnline(true);
    }
    await waitFor(() => expect(screen.queryByTestId("assistant-out")).toBeNull());
    expect(ids[0]).toEqual(expect.any(String));
    expect(ids).toEqual([ids[0], ids[0]]);
  },
);

test("a late account read after leaving Ask preserves the purchase id on return", async () => {
  const ids: string[] = [];
  let holdRead = false;
  let releaseRead!: () => void;
  let releasePurchase!: () => void;
  network([], {
    "GET /me": async () => {
      if (ids.length === 1) return never();
      if (holdRead) {
        holdRead = false;
        await new Promise<void>((resolve) => {
          releaseRead = resolve;
        });
      }
      return {
        ...meOn,
        questionsLeft: ids.length === 2 ? 20 : 0,
        assistant: { ...meOn.assistant, outOfQuestions: ids.length === 2 ? null : "use_credit" },
      };
    },
    "POST /me/question-packs": async ({ body }) => {
      ids.push((body as { requestId: string }).requestId);
      if (ids.length === 1) {
        await new Promise<void>((resolve) => {
          releasePurchase = resolve;
        });
      }
      return { credits: 1, questionsLeft: 20 };
    },
  });
  const { navigate } = await renderApp("/ask");
  const buy = await screen.findByTestId("assistant-use-credit");
  holdRead = true;
  const olderRead = queryClient.refetchQueries({ queryKey: ["me"] });
  await waitFor(() => expect(releaseRead).toBeDefined());
  await userEvent.click(buy);
  await waitFor(() => expect(ids).toHaveLength(1));
  await navigate("/privacy");
  await waitFor(() => expect(screen.queryByTestId("assistant-use-credit")).toBeNull());
  releasePurchase();
  await waitFor(() => expect(queryClient.isMutating()).toBe(0));
  releaseRead();
  await olderRead;
  await navigate("/ask");
  await userEvent.click(await screen.findByTestId("assistant-use-credit"));
  await waitFor(() => expect(ids).toHaveLength(2));
  expect(ids[0]).toEqual(expect.any(String));
  expect(ids[1]).toBe(ids[0]);
  await waitFor(() => expect(screen.queryByTestId("assistant-out")).toBeNull());
});

test("a new purchase gets a new id when reconnecting shows the pack was spent", async () => {
  const ids: string[] = [];
  const requests = network([], {
    "GET /me": () => ({
      ...meOn,
      credits: 2 - ids.length,
      questionsLeft: ids.length === 2 ? 20 : 0,
      assistant: { ...meOn.assistant, outOfQuestions: ids.length === 2 ? null : "use_credit" },
    }),
    "POST /me/question-packs": ({ body }) => {
      ids.push((body as { requestId: string }).requestId);
      if (ids.length === 1) onlineManager.setOnline(false);
      return { credits: 2 - ids.length, questionsLeft: 20 };
    },
  });
  const { onlineManager } = await renderApp("/ask");
  const buy = await screen.findByTestId("assistant-use-credit");
  const meReads = () => requests.filter(({ path }) => path === "/me").length;
  const before = meReads();
  try {
    await userEvent.click(buy);
    await waitFor(() => expect(ids).toHaveLength(1));
    await waitFor(() => expect(buy.hasAttribute("disabled")).toBe(false));
    expect(meReads()).toBe(before);
  } finally {
    onlineManager.setOnline(true);
  }
  await waitFor(() => expect(meReads()).toBeGreaterThan(before));
  await userEvent.click(buy);
  await waitFor(() => expect(screen.queryByTestId("assistant-out")).toBeNull());
  expect(ids[0]).toEqual(expect.any(String));
  expect(ids[1]).toEqual(expect.any(String));
  expect(ids[1]).not.toBe(ids[0]);
});

test("a pack confirmed by me after a lost response gets a new purchase id once spent", async () => {
  const ids: string[] = [];
  let questionsLeft = 0;
  network([], {
    "GET /me": () => ({
      ...meOn,
      credits: 2 - ids.length,
      questionsLeft,
      assistant: { ...meOn.assistant, outOfQuestions: questionsLeft ? null : "use_credit" },
    }),
    "POST /me/question-packs": ({ body }) => {
      ids.push((body as { requestId: string }).requestId);
      questionsLeft = 20;
      if (ids.length === 1) return problem(500);
      return { credits: 0, questionsLeft };
    },
    [`POST /profiles/${selfProfile.id}/questions`]: () => {
      questionsLeft = 0;
      return answered;
    },
  });
  await renderApp("/ask");
  await userEvent.click(await screen.findByTestId("assistant-use-credit"));
  await waitFor(() => expect(screen.queryByTestId("assistant-out")).toBeNull());
  await userEvent.type(screen.getByTestId("assistant-input"), `${answered.question}{Enter}`);
  await userEvent.click(await screen.findByTestId("assistant-use-credit"));
  await waitFor(() => expect(ids).toHaveLength(2));
  expect(ids[0]).toEqual(expect.any(String));
  expect(ids[1]).toEqual(expect.any(String));
  expect(ids[1]).not.toBe(ids[0]);
});

test("clearing chat offline sends no DELETE, even after reconnect", async () => {
  const t = messages.en.assistant;
  const requests = network([answered]);
  const { onlineManager } = await renderApp("/ask");
  await screen.findByText(answered.question);
  await userEvent.click(screen.getByRole("button", { name: t.menu.label }));
  await userEvent.click(await screen.findByRole("menuitem", { name: t.menu.clear }));
  const dialog = within(await screen.findByRole("dialog", { name: t.clearDialog.title }));

  const onLine = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  onlineManager.setOnline(false);
  try {
    await userEvent.click(dialog.getByRole("button", { name: t.clearDialog.confirm }));

    expect((await dialog.findByRole("alert")).textContent).toBe(messages.en.common.requestFailed);
    expect(requests.filter(({ method }) => method === "DELETE")).toHaveLength(0);
    const cancel = dialog.getByRole("button", { name: t.clearDialog.cancel });
    expect(cancel).toHaveProperty("disabled", false);
    await userEvent.click(cancel);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  } finally {
    onLine.mockRestore();
    await act(async () => onlineManager.setOnline(true));
  }
  expect(requests.filter(({ method }) => method === "DELETE")).toHaveLength(0);
});

test("an answer cleared while waiting leaves the thread empty and resets the draft", async () => {
  const t = messages.en.assistant;
  const ids: string[] = [];
  let release!: () => void;
  const waiting = new Promise<void>((resolve) => {
    release = resolve;
  });
  const requests = network([worry], {
    [`POST /profiles/${selfProfile.id}/questions`]: async ({ body }) => {
      ids.push((body as { questionId: string }).questionId);
      await waiting;
      return ids.length === 1 ? { ...answered, cleared: true } : answered;
    },
    [`DELETE /profiles/${selfProfile.id}/questions`]: () => new Response(null, { status: 204 }),
  });
  await renderApp("/ask");
  await screen.findByRole("article");
  const input = screen.getByTestId("assistant-input") as HTMLTextAreaElement;
  await userEvent.type(input, `${answered.question}{Enter}`);
  await waitFor(() => expect(ids).toHaveLength(1));
  await userEvent.click(screen.getByRole("button", { name: t.menu.label }));
  await userEvent.click(await screen.findByRole("menuitem", { name: t.menu.clear }));
  await userEvent.click(await screen.findByRole("button", { name: t.clearDialog.confirm }));
  await waitFor(() => expect(screen.queryByText(worry.question)).toBeNull());

  const meRequests = () => requests.filter(({ path }) => path === "/me").length;
  const before = meRequests();
  release();
  await waitFor(() => expect(input.value).toBe(""));
  await waitFor(() => expect(meRequests()).toBeGreaterThan(before));
  expect(await screen.findByText(t.empty.title)).toBeTruthy();
  expect(screen.queryByRole("article")).toBeNull();

  await userEvent.type(input, `${answered.question}{Enter}`);
  await waitFor(() => expect(input.value).toBe(""));
  expect(ids).toHaveLength(2);
  expect(ids[1]).not.toBe(ids[0]);
  expect((await screen.findByTestId("assistant-item")).textContent).toContain(answered.question);
});

test("a retry after reopening reuses its id and leaves a refetched answer in the chat once", async () => {
  const ids: string[] = [];
  const list: Question[] = [];
  const handlers = {
    [`POST /profiles/${selfProfile.id}/questions`]: ({ body }: { body: unknown }) => {
      const { questionId } = body as { questionId: string };
      ids.push(questionId);
      const item = { ...answered, id: questionId };
      if (ids.length === 1) {
        list.push(item);
        return problem(500);
      }
      return item;
    },
  };
  network([], handlers);
  await renderApp("/ask");
  const send = async () => {
    const input = await screen.findByTestId("assistant-input");
    await userEvent.type(input, `${answered.question}{Enter}`);
    return input as HTMLTextAreaElement;
  };
  await send();
  await screen.findByTestId("assistant-error");
  resetApp();
  network(list, handlers);
  await renderApp("/ask");
  await screen.findByRole("article");
  const input = await send();
  await waitFor(() => expect(input.value).toBe(""));
  expect(ids[0]).toEqual(expect.any(String));
  expect(ids[1]).toBe(ids[0]);
  expect(screen.getAllByRole("article")).toHaveLength(1);
  await send();
  await waitFor(() => expect(input.value).toBe(""));
  expect(screen.getAllByRole("article")).toHaveLength(2);
  expect(ids[2]).not.toBe(ids[0]);
});

test.each([
  { first: "before", retry: "none", same: false },
  { first: "after", retry: "none", same: true },
  { first: "during", retry: "none", same: true },
  { first: "before", retry: "after", same: true },
  { first: "before", retry: "during", same: true },
  { first: "after", retry: "remount", same: true },
])("clear chat handles failures ($first, $retry)", async ({ first, retry, same }) => {
  const t = messages.en.assistant;
  const ids: string[] = [];
  let finishAsk!: (response: Response | Question) => void;
  let finishClear!: () => void;
  const requests = network([answered], {
    [`POST /profiles/${selfProfile.id}/questions`]: ({ body }) => {
      ids.push((body as { questionId: string }).questionId);
      return new Promise<Response | Question>((resolve) => {
        finishAsk = resolve;
      });
    },
    [`DELETE /profiles/${selfProfile.id}/questions`]: () =>
      new Promise<Response>((resolve) => {
        finishClear = () => resolve(new Response(null, { status: 204 }));
      }),
  });
  const send = async () => {
    const count = ids.length;
    await userEvent.click(screen.getByTestId("assistant-send"));
    await waitFor(() => expect(ids).toHaveLength(count + 1));
  };
  const failAsk = async () => {
    finishAsk(problem(500));
    await screen.findByTestId("assistant-error");
  };

  const view = await renderApp("/ask");
  await screen.findByRole("article");
  await userEvent.type(screen.getByTestId("assistant-input"), "Which report?");
  await send();
  if (retry === "remount") {
    const finishFirst = finishAsk;
    view.unmount();
    await renderApp("/ask");
    await userEvent.type(await screen.findByTestId("assistant-input"), "Which report?");
    await send();
    expect(ids[1]).toBe(ids[0]);
    const meRequests = () => requests.filter(({ path }) => path === "/me").length;
    const before = meRequests();
    finishFirst(problem(500));
    await waitFor(() => expect(meRequests()).toBeGreaterThan(before));
  }
  if (first === "before") await failAsk();
  await userEvent.click(screen.getByRole("button", { name: t.menu.label }));
  await userEvent.click(await screen.findByRole("menuitem", { name: t.menu.clear }));
  await userEvent.click(await screen.findByRole("button", { name: t.clearDialog.confirm }));
  await waitFor(() => expect(finishClear).toBeDefined());
  if (retry === "during" || retry === "after") {
    fireEvent.click(screen.getByTestId("assistant-send"));
    await waitFor(() => expect(ids).toHaveLength(2));
    expect(ids[1]).toBe(ids[0]);
  }
  if (first === "during" || retry === "during") await failAsk();
  finishClear();
  await waitFor(() => expect(screen.queryByText(answered.question)).toBeNull());
  if (first === "after" || retry === "after") await failAsk();
  await send();
  expect(ids[0]).toEqual(expect.any(String));
  expect(ids.at(-1) === ids[0]).toBe(same);
  finishAsk(answered);
  await screen.findByText(answered.question);
});

test("a double click on Send and two Enter presses send one question", async () => {
  const requests = network([], { [`POST /profiles/${selfProfile.id}/questions`]: never });
  await renderApp("/ask");

  const input = await screen.findByRole("textbox", { name: messages.en.assistant.inputLabel });
  await userEvent.type(input, "How many mg?");
  const send = screen.getByTestId("assistant-send");
  fireEvent.click(send);
  fireEvent.click(send);
  fireEvent.keyDown(input, { key: "Enter" });
  fireEvent.keyDown(input, { key: "Enter" });

  await waitFor(() => expect((send as HTMLButtonElement).disabled).toBe(true));
  expect(requests.filter(({ method }) => method === "POST")).toHaveLength(1);
});

test("a refused question shows the problem title, stays out of the chat and keeps the typed text", async () => {
  network([], {
    [`POST /profiles/${selfProfile.id}/questions`]: () =>
      problem(429, "You can ask 30 questions in one day. Try again tomorrow."),
  });
  await renderApp("/ask");

  const input = await screen.findByRole("textbox", { name: messages.en.assistant.inputLabel });
  await userEvent.type(input, "One more?{Enter}");

  expect(
    await screen.findByText("You can ask 30 questions in one day. Try again tomorrow."),
  ).toBeTruthy();
  expect(screen.queryByRole("article")).toBeNull();
  expect((input as HTMLTextAreaElement).value).toBe("One more?");
});

test("a suggested question from the address fills the input and sends nothing", async () => {
  const requests = network([]);
  await renderApp(`/ask?report=${reportId}&q=${encodeURIComponent("How has my LDL changed?")}`);

  const input = await screen.findByRole("textbox", { name: messages.en.assistant.inputLabel });
  await waitFor(() => expect((input as HTMLTextAreaElement).value).toBe("How has my LDL changed?"));
  expect(requests.some(({ method }) => method === "POST")).toBe(false);
});

test.each([
  "meta click on full page",
  "a navigation elsewhere before /ask mounts",
  "sign-out before /ask mounts",
  "sign-out without a login navigation event",
])("a later visit to Ask has an empty input after %s", async (event) => {
  const t = messages.en;
  const draft = "Sample question";
  network([], {
    "GET /reports": () => ({ items: [], nextCursor: null }),
    "POST /auth/v1/logout": () => new Response(null, { status: 204 }),
  });
  const { navigate } = await renderApp("/reports");
  await screen.findByText(t.reports.list.emptyTitle);
  if (event === "meta click on full page") {
    await userEvent.click(await screen.findByTestId("ask-launcher"));
    await userEvent.type(await screen.findByRole("textbox"), draft);
    const link = screen.getByRole("link", { name: t.assistant.widget.fullPage });
    document.addEventListener("click", (click) => click.preventDefault(), { once: true });
    fireEvent.click(link, { metaKey: true });
    expect(location.pathname).toBe("/reports");
  } else {
    askDraft.set(draft, selfProfile.id);
    if (event === "sign-out without a login navigation event") {
      const router = window.__TSR_ROUTER__;
      if (!router) throw new Error("Missing app router");
      const login = vi.spyOn(router, "navigate").mockResolvedValue(undefined);
      try {
        const key = "sb-localhost-auth-token";
        fireEvent(window, new StorageEvent("storage", { key, newValue: null }));
        expect(login).toHaveBeenCalledWith({ to: "/login" });
        expect(askDraft.get()).toBeUndefined();
      } finally {
        login.mockRestore();
      }
    } else if (event === "sign-out before /ask mounts") {
      const key = "sb-localhost-auth-token";
      const session = localStorage.getItem(key);
      if (!session) throw new Error("Missing test session");
      await userEvent.click(await screen.findByTestId("profile-menu"));
      await userEvent.click(await screen.findByTestId("sign-out"));
      await screen.findByTestId("auth-password");
      localStorage.setItem(key, session);
    } else {
      await navigate("/profiles");
    }
  }

  await navigate("/ask");
  const input = await screen.findByRole("textbox", { name: t.assistant.inputLabel });
  expect((input as HTMLTextAreaElement).value).toBe("");
});

test.each(["address", "panel"])("Back forgets the question from the %s", async (source) => {
  const t = messages.en;
  const draft = "SampleQuestion";
  network([], { "GET /reports": () => ({ items: [], nextCursor: null }) });
  if (source === "address") {
    await renderApp(`/ask?report=${reportId}&q=${draft}`);
  } else {
    await renderApp("/reports");
    await screen.findByText(t.reports.list.emptyTitle);
    await userEvent.click(await screen.findByTestId("ask-launcher"));
    await userEvent.type(await screen.findByRole("textbox"), draft);
    const link = screen.getByRole("link", { name: t.assistant.widget.fullPage });
    expect(link.getAttribute("href")).toBe("/ask");
    const push = vi.spyOn(history, "pushState");
    const replace = vi.spyOn(history, "replaceState");
    try {
      await userEvent.click(link);
      expect(JSON.stringify(history.state)).not.toContain(draft);
      await waitFor(() => expect(push).toHaveBeenCalled());
      for (const [state] of [...push.mock.calls, ...replace.mock.calls]) {
        expect(JSON.stringify(state)).not.toContain(draft);
      }
    } finally {
      push.mockRestore();
      replace.mockRestore();
    }
  }

  const search = source === "address" ? `?report=${reportId}` : "";
  await waitFor(() => {
    expect(location.href).toBe(`${location.origin}/ask${search}`);
    expect(JSON.stringify(history.state)).not.toContain(draft);
  });
  expect(await screen.findByDisplayValue(draft)).toBeTruthy();

  const tabs = within(screen.getByTestId("mobile-tab-bar"));
  await userEvent.click(tabs.getByRole("link", { name: t.shell.tabs.reports }));
  await screen.findByText(t.reports.list.emptyTitle);
  history.back();
  const input = await screen.findByRole("textbox", { name: t.assistant.inputLabel });
  expect((input as HTMLTextAreaElement).value).toBe("");
});

test("switching profile drops the open report and the draft, and shows the other profile's chat", async () => {
  const requests = network([answered], { "GET /profiles": () => [selfProfile, member] });
  await renderApp(`/ask?report=${reportId}`);
  expect(await screen.findByText(answered.question)).toBeTruthy();
  await userEvent.type(screen.getByRole("textbox"), "Is my TSH fine?");

  const [trigger] = screen.getAllByRole("button", { name: /Asha Rao/ });
  await userEvent.click(trigger!);
  await userEvent.click(await screen.findByRole("menuitemradio", { name: /Ravi Rao/ }));

  expect(
    await screen.findByRole("heading", { name: messages.en.assistant.titleFor("Ravi Rao") }),
  ).toBeTruthy();
  await waitFor(() => expect(window.location.search).toBe(""));
  expect(screen.queryByText(answered.question)).toBeNull();
  expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("");
  expect(requests.some(({ path }) => path === `/profiles/${member.id}/questions`)).toBe(true);
});

describe.each(["en", "hi"] as const)("questions left and actions in %s", (locale) => {
  const t = messages[locale].assistant;

  test("the header counts the questions left at 5 or fewer and says nothing at 6", async () => {
    fakeNetwork({
      "GET /me": () => ({ ...meOn, questionsLeft: 5 }),
      "GET /profiles": () => [selfProfile],
      [questionsPath(selfProfile.id)]: () => [answered],
    });
    await renderApp("/ask", { locale });
    expect(await screen.findByText(t.left(5))).toBeTruthy();
    resetApp();

    fakeNetwork({
      "GET /me": () => ({ ...meOn, questionsLeft: 6 }),
      "GET /profiles": () => [selfProfile],
      [questionsPath(selfProfile.id)]: () => [answered],
    });
    await renderApp("/ask", { locale });
    expect(await screen.findByText(answered.question)).toBeTruthy();
    expect(screen.queryByText(t.left(6))).toBeNull();
  });

  test("at 0 questions with a free credit one tap on Use 1 credit buys 20 questions once", async () => {
    let bought = false;
    const requests = fakeNetwork({
      "GET /me": () =>
        bought
          ? { ...meOn, credits: 1, questionsLeft: 20 }
          : {
              ...meOn,
              questionsLeft: 0,
              assistant: { enabled: true, outOfQuestions: "use_credit" },
            },
      "GET /profiles": () => [selfProfile],
      [questionsPath(selfProfile.id)]: () => [answered],
      "POST /me/question-packs": async () => {
        bought = true;
        return { credits: 1, questionsLeft: 20 };
      },
    });
    await renderApp("/ask", { locale });

    expect(await screen.findByText(t.out.use_credit)).toBeTruthy();
    expect(
      (screen.getByRole("textbox", { name: t.inputLabel }) as HTMLTextAreaElement).disabled,
    ).toBe(true);
    await userEvent.click(screen.getByRole("button", { name: t.out.useCredit }));

    await waitFor(() => expect(screen.queryByText(t.out.use_credit)).toBeNull());
    expect(requests.filter(({ method }) => method === "POST")).toHaveLength(1);
    expect(
      (screen.getByRole("textbox", { name: t.inputLabel }) as HTMLTextAreaElement).disabled,
    ).toBe(false);
  });

  test("at 0 questions with no free credit the block links to buying credits or adding a report, never the button", async () => {
    fakeNetwork({
      "GET /me": () => ({
        ...meOn,
        questionsLeft: 0,
        assistant: { enabled: true, outOfQuestions: "buy" },
      }),
      "GET /profiles": () => [selfProfile],
      [questionsPath(selfProfile.id)]: () => [],
    });
    await renderApp("/ask", { locale });
    expect(await screen.findByText(t.out.buy)).toBeTruthy();
    expect(screen.getByRole("link", { name: t.out.buyCredits }).getAttribute("href")).toBe(
      "/credits",
    );
    expect(screen.queryByRole("button", { name: t.out.useCredit })).toBeNull();
    resetApp();

    fakeNetwork({
      "GET /me": () => ({
        ...meOn,
        questionsLeft: 0,
        assistant: { enabled: true, outOfQuestions: "add_report" },
      }),
      "GET /profiles": () => [selfProfile],
      [questionsPath(selfProfile.id)]: () => [],
    });
    await renderApp("/ask", { locale });
    expect(await screen.findByText(t.out.add_report)).toBeTruthy();
    expect(screen.getByRole("link", { name: t.out.addReport }).getAttribute("href")).toBe(
      "/reports/upload",
    );
  });

  test("This answer is wrong sends one flag and shows the marked state", async () => {
    const requests = network([answered], {
      [`POST /questions/${answered.id}/flag`]: () => ({ ...answered, flagged: true }),
    });
    await renderApp("/ask", { locale });

    await userEvent.click(await screen.findByRole("button", { name: t.wrong }));
    expect(await screen.findByText(t.markedWrong)).toBeTruthy();
    expect(screen.queryByRole("button", { name: t.wrong })).toBeNull();
    expect(requests.filter(({ path }) => path.endsWith("/flag"))).toHaveLength(1);
  });

  test("Clear chat asks first, cancel keeps the chat, and confirm empties it", async () => {
    const requests = network([answered], {
      [`DELETE /profiles/${selfProfile.id}/questions`]: () => new Response(null, { status: 204 }),
    });
    await renderApp("/ask", { locale });
    await screen.findByText(answered.question);

    await userEvent.click(screen.getByRole("button", { name: t.menu.label }));
    await userEvent.click(await screen.findByRole("menuitem", { name: t.menu.clear }));
    await userEvent.click(await screen.findByRole("button", { name: t.clearDialog.cancel }));
    expect(requests.some(({ method }) => method === "DELETE")).toBe(false);
    expect(screen.getByText(answered.question)).toBeTruthy();

    await userEvent.click(screen.getByRole("button", { name: t.menu.label }));
    await userEvent.click(await screen.findByRole("menuitem", { name: t.menu.clear }));
    await userEvent.click(await screen.findByRole("button", { name: t.clearDialog.confirm }));
    expect(await screen.findByText(t.empty.title)).toBeTruthy();
    expect(requests.filter(({ method }) => method === "DELETE")).toHaveLength(1);
  });
});

test("the Hindi interface says once that answers are in English, and the English one does not", async () => {
  network([answered]);
  await renderApp("/ask", { locale: "hi" });
  expect(await screen.findAllByText(messages.hi.assistant.englishOnly)).toHaveLength(1);
  resetApp();

  network([answered]);
  await renderApp("/ask");
  await screen.findByText(answered.question);
  expect(screen.queryByText(messages.en.assistant.englishOnly)).toBeNull();
  expect(screen.queryByText(messages.hi.assistant.englishOnly)).toBeNull();
});

test("Clear chat is off on an empty chat", async () => {
  network([]);
  await renderApp("/ask");
  await screen.findByText(messages.en.assistant.empty.title);
  await userEvent.click(screen.getByRole("button", { name: messages.en.assistant.menu.label }));
  const item = await screen.findByRole("menuitem", { name: messages.en.assistant.menu.clear });
  expect(item.getAttribute("aria-disabled")).toBe("true");
});

test("the out-of-questions copy is the API copy of docs/research/assistant.md, word for word", () => {
  expect(messages.en.assistant.out).toMatchObject({
    use_credit: "You have no questions left. Use 1 credit to get 20 more questions.",
    buy: "You have no questions left. Buy credits to ask more questions.",
    add_report: "You have no questions left. Add a report to get 5 more questions.",
  });
});

test("a 402 on a question refreshes questions left and shows the next step", async () => {
  let spent = false;
  network([answered], {
    "GET /me": () =>
      spent
        ? { ...meOn, questionsLeft: 0, assistant: { enabled: true, outOfQuestions: "use_credit" } }
        : meOn,
    [`POST /profiles/${selfProfile.id}/questions`]: () => {
      spent = true;
      return problem(402, messages.en.assistant.out.use_credit);
    },
  });
  await renderApp("/ask");

  const input = await screen.findByRole("textbox", { name: messages.en.assistant.inputLabel });
  await userEvent.type(input, "One more?{Enter}");

  expect(
    await screen.findByRole("button", { name: messages.en.assistant.out.useCredit }),
  ).toBeTruthy();
});

test("a chip of a deleted episode says the episode is deleted", async () => {
  network([
    question("5", {
      sentences: [
        {
          text: "Your workup has two reports.",
          cites: [
            {
              kind: "episode",
              reportId: null,
              target: studyId,
              label: null,
              labName: null,
              date: null,
              deleted: true,
            },
          ],
        },
      ],
    }),
  ]);
  await renderApp("/ask");
  expect(await screen.findByText(messages.en.assistant.chip.episodeDeleted)).toBeTruthy();
});

test("an open report that is not a uuid is dropped, and a question over 500 characters is cut to 500", async () => {
  const requests = network([], {
    [`POST /profiles/${selfProfile.id}/questions`]: () => answered,
  });
  await renderApp(`/ask?report=not-a-report&q=${"a".repeat(600)}`);

  const input = await screen.findByRole("textbox", { name: messages.en.assistant.inputLabel });
  await waitFor(() => expect((input as HTMLTextAreaElement).value).toHaveLength(500));
  await userEvent.click(screen.getByRole("button", { name: messages.en.assistant.send }));

  await waitFor(() =>
    expect(requests.find(({ method }) => method === "POST")?.body).toEqual({
      question: "a".repeat(500),
      questionId: expect.any(String),
    }),
  );
});

describe.each(["en", "hi"] as const)("the review month in %s", (locale) => {
  const t = messages[locale].assistant;
  const reviewMe = (consented: boolean) => ({
    ...meOn,
    assistant: { enabled: true, outOfQuestions: null, reviewRequired: true, consented },
  });

  test("the page asks for consent first, and one tick stores it and opens the input", async () => {
    let consented = false;
    const requests = network([], {
      "GET /me": () => reviewMe(consented),
      "POST /me/consents": () => {
        consented = true;
        return new Response(null, { status: 204 });
      },
    });
    await renderApp("/ask", { locale });

    const input = await screen.findByRole("textbox", { name: t.inputLabel });
    expect(screen.getByText(t.consent)).toBeTruthy();
    expect((input as HTMLTextAreaElement).disabled).toBe(true);

    await userEvent.dblClick(screen.getByRole("checkbox", { name: t.consent }));

    await waitFor(() => expect(screen.queryByText(t.consent)).toBeNull());
    expect((input as HTMLTextAreaElement).disabled).toBe(false);
    expect(requests.filter(({ path }) => path === "/me/consents")).toHaveLength(1);
  });

  test("a failed consent shows its title and leaves the box unticked and the input off", async () => {
    network([], {
      "GET /me": () => reviewMe(false),
      "POST /me/consents": () => problem(404, "Not Found"),
    });
    await renderApp("/ask", { locale });

    await userEvent.click(await screen.findByRole("checkbox", { name: t.consent }));

    expect(await screen.findByText("Not Found")).toBeTruthy();
    expect(screen.getByRole("checkbox", { name: t.consent }).getAttribute("aria-checked")).toBe(
      "false",
    );
    expect(
      (screen.getByRole("textbox", { name: t.inputLabel }) as HTMLTextAreaElement).disabled,
    ).toBe(true);
  });
});

test("no consent shows when the review month is off or the account already agreed", async () => {
  network([answered]);
  await renderApp("/ask");
  await screen.findByText(answered.question);
  expect(screen.queryByText(messages.en.assistant.consent)).toBeNull();
  resetApp();

  network([answered], {
    "GET /me": () => ({
      ...meOn,
      assistant: { enabled: true, outOfQuestions: null, reviewRequired: true, consented: true },
    }),
  });
  await renderApp("/ask");
  await screen.findByText(answered.question);
  expect(screen.queryByText(messages.en.assistant.consent)).toBeNull();
});

test("a question of only invisible characters shows the empty-question copy and sends nothing", async () => {
  const requests = network([]);
  await renderApp("/ask");

  const input = await screen.findByRole("textbox", { name: messages.en.assistant.inputLabel });
  await userEvent.type(input, "\u200B\u200B  {Enter}");

  expect(await screen.findByText(messages.en.assistant.emptyQuestion)).toBeTruthy();
  expect(requests.some(({ method }) => method === "POST")).toBe(false);
});

test.each(["en", "hi"] as const)(
  "native chat shows zero questions without a purchase offer in %s",
  async (locale) => {
    vi.stubEnv("MODE", "native");
    fakeNetwork({
      "GET /me": () => ({
        ...meOn,
        questionsLeft: 0,
        assistant: { enabled: true, outOfQuestions: "buy" },
      }),
      "GET /profiles": () => [selfProfile],
      [questionsPath(selfProfile.id)]: () => [],
    });
    await renderApp("/ask", { locale });
    const block = await screen.findByTestId("assistant-out");
    expect(block.textContent).toBe(messages[locale].assistant.left(0));
    expect(within(block).queryByRole("link")).toBeNull();
  },
);

test("a failed questions request stays inline on the assistant page", async () => {
  network([], { [questionsPath(selfProfile.id)]: () => problem(500) });
  await renderApp("/ask");
  expect((await screen.findByText(messages.en.assistant.loadError)).tagName).toBe("P");
});

test("the pack alert shows the paused purchase message", async () => {
  const title =
    "You cannot get more questions at the moment. We did not use your credit. Try again later.";
  network([], {
    "GET /me": () => ({
      ...meOn,
      questionsLeft: 0,
      assistant: { ...meOn.assistant, outOfQuestions: "use_credit" },
    }),
    "POST /me/question-packs": () => new Response(JSON.stringify({ title }), { status: 503 }),
  });
  await renderApp("/ask");
  await userEvent.click(await screen.findByTestId("assistant-use-credit"));
  expect(await screen.findByText(title)).toBeTruthy();
});

test.each([true, false])(
  "a panel draft waits for its profile and is forgotten after a switch (match=%s)",
  async (match) => {
    let resolve!: (profiles: (typeof selfProfile)[]) => void;
    const pending = new Promise<(typeof selfProfile)[]>((done) => {
      resolve = done;
    });
    network([], { "GET /profiles": () => pending });
    const { navigate } = await renderApp("/profiles");
    const draft = "Sample panel question";
    askDraft.set(draft, match ? selfProfile.id : member.id);
    await navigate("/ask");
    const input = await screen.findByTestId("assistant-input");
    expect(input).toHaveProperty("value", "");
    await act(async () => resolve([selfProfile, member]));
    await screen.findByRole("heading", { name: messages.en.assistant.titleFor(selfProfile.name) });
    expect(screen.getByTestId("assistant-input")).toHaveProperty("value", match ? draft : "");
    await switchProfile(/Ravi Rao/);
    expect(screen.getByTestId("assistant-input")).toHaveProperty("value", "");
    await switchProfile(/Asha Rao/);
    expect(screen.getByTestId("assistant-input")).toHaveProperty("value", "");
  },
);
