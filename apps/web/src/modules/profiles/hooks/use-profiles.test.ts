/** @vitest-environment jsdom */
import { QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, expect, test, vi } from "vitest";
import * as download from "@/common/utils/download";
import { queryClient } from "@/config/query-client";
import { fakeNetwork, resetApp, selfProfile } from "@/test/render-app";
import { ensureProfiles, useProfileCsv, useProfiles } from "./use-profiles";

afterEach(() => {
  resetApp();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

test("the hook shares the pending request for profiles", async () => {
  const requests = fakeNetwork({ "GET /profiles": () => [selfProfile] });
  const pending = ensureProfiles();
  const { result } = renderHook(() => useProfiles(), {
    wrapper: ({ children }) =>
      createElement(QueryClientProvider, { client: queryClient }, children),
  });
  await pending;
  await waitFor(() => expect(result.current.data).toEqual([selfProfile]));
  expect(requests).toHaveLength(1);
});

test("the profile CSV file name uses the local date after midnight in Kolkata", async () => {
  vi.stubEnv("TZ", "Asia/Kolkata");
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-03-04T20:00:00Z"));
  fakeNetwork({
    [`GET /profiles/${selfProfile.id}/export.csv`]: () => new Response("marker,value\n"),
  });
  const downloadFile = vi.spyOn(download, "downloadFile").mockImplementation(() => undefined);
  const { result } = renderHook(useProfileCsv, {
    wrapper: ({ children }) =>
      createElement(QueryClientProvider, { client: queryClient }, children),
  });

  await act(async () => {
    await result.current.mutateAsync(selfProfile);
  });

  expect(downloadFile).toHaveBeenCalledWith(
    expect.anything(),
    `mediwise-${selfProfile.name}-values-2026-03-05.csv`,
  );
});
