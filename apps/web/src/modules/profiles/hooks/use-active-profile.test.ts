/** @vitest-environment jsdom */
import { QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, expect, test } from "vitest";
import { queryClient } from "@/config/query-client";
import { familyNetwork, memberProfile, resetApp, selfProfile } from "@/test/render-app";
import { loadActiveProfile } from "./use-profile-selection";
import { useActiveProfile } from "./use-active-profile";

afterEach(resetApp);

test.each([
  [memberProfile.id, memberProfile],
  ["removed", selfProfile],
] as const)("the loader and hook agree on the profile for %s", async (stored, expected) => {
  localStorage.setItem("activeProfileId", stored);
  const requests = familyNetwork();
  const pending = loadActiveProfile();
  const { result } = renderHook(useActiveProfile, {
    wrapper: ({ children }) =>
      createElement(QueryClientProvider, { client: queryClient }, children),
  });
  expect(await pending).toEqual(expected);
  await waitFor(() => expect(result.current.profile).toEqual(expected));
  expect(requests).toHaveLength(1);
});
