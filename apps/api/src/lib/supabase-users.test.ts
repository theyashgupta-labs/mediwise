import { expect, onTestFinished, test, vi } from "vitest";
import { findSignInEmail, findUserIdByEmail } from "./supabase-users.js";

test.each(["listUsers", "getUserById"])(
  "Supabase admin %s aborts at the network after 60 seconds",
  async (operation) => {
    const deadline = new AbortController();
    const reason = new DOMException("Timed out", "TimeoutError");
    const limit = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
    onTestFinished(() => limit.mockRestore());
    const network = vi.spyOn(globalThis, "fetch").mockImplementation(async (_, init) => {
      deadline.abort(reason);
      init?.signal?.throwIfAborted();
      return Response.json({ email: "owner@example.com", users: [] });
    });
    onTestFinished(() => network.mockRestore());

    if (operation === "listUsers") {
      await expect(findUserIdByEmail("owner@example.com")).rejects.toMatchObject({
        name: "AuthRetryableFetchError",
        status: 0,
      });
    } else {
      const email = await findSignInEmail("00000000-0000-4000-8000-000000000001");
      expect(email).toBeUndefined();
    }
    expect(limit).toHaveBeenCalledWith(60_000);
    expect(network).toHaveBeenCalledOnce();
    expect(network.mock.calls[0]?.[1]?.signal?.reason).toBe(reason);
  },
);
