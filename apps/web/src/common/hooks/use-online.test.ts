import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import { useOnline } from "./use-online";

function ConnectionStatus() {
  return useOnline() ? "online" : "offline";
}

test("static rendering assumes an online connection", () => {
  expect(renderToStaticMarkup(createElement(ConnectionStatus))).toBe("online");
});
