import { Hono } from "hono";
import { testClient } from "hono/testing";
import { expect, test } from "vitest";
import { z } from "zod";
import { linkParamsSchema } from "../modules/links/links.schemas.js";
import { markerParamsSchema } from "../modules/reports/reports.schemas.js";
import { shareParamsSchema } from "../modules/shares/shares.schemas.js";
import { validate } from "./validate.js";

const id = "abcdef01-2345-4678-9abc-def012345678";
const otherId = "abcdef02-2345-4678-9abc-def012345678";
const upper = id.toUpperCase();
const otherUpper = otherId.toUpperCase();

test.each([
  ["link", linkParamsSchema, { id: upper, linkId: otherUpper }, { id, linkId: otherId }],
  ["share", shareParamsSchema, { id: upper, shareId: otherUpper }, { id, shareId: otherId }],
  ["marker", markerParamsSchema, { id: upper, markerKey: "hdl" }, { id, markerKey: "hdl" }],
] as const)("%s path params return lowercase UUIDs", (_, schema, input, expected) => {
  expect(schema.parse(input)).toEqual(expected);
});

const app = new Hono().post("/", validate("json", z.object({ name: z.string() })), (c) =>
  c.json(c.req.valid("json")),
);

test("validate passes the parsed body to the handler", async () => {
  const res = await testClient(app).index.$post({ json: { name: "Asha" } });
  expect(await res.json()).toEqual({ name: "Asha" });
});

test("validate answers an invalid body with a 400 problem", async () => {
  const res = await app.request("/", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: 1 }),
  });
  expect(res.status).toBe(400);
  expect(res.headers.get("Content-Type")).toBe("application/problem+json");
  expect(await res.json()).toMatchObject({
    status: 400,
    title: "Invalid request",
    detail: expect.stringContaining("name"),
  });
});

test("Hindi validation problems omit the English field errors", async () => {
  const res = await app.request("/", {
    method: "POST",
    headers: { "Content-Type": "application/json", "Accept-Language": "hi" },
    body: JSON.stringify({ name: 1 }),
  });
  expect(res.status).toBe(400);
  expect(await res.json()).toEqual({
    type: "about:blank",
    status: 400,
    title: "अनुरोध सही नहीं है।",
  });
});
