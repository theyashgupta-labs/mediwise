import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { beforeEach, expect, test, vi } from "vitest";
import { log } from "../middleware/logger.js";
import { keepPdfPages } from "./pdf-pages.js";
import { pdfPageTexts, renderPdfHeader, renderPdfPage, runPdfTool } from "./poppler.js";

const run = vi.hoisted(() => vi.fn());

vi.mock("../middleware/logger.js", () => ({ log: { warn: vi.fn() } }));

vi.mock("node:child_process", async () => {
  const { promisify } = await import("node:util");
  return { execFile: Object.assign(vi.fn(), { [promisify.custom]: run }) };
});

const pdf = Buffer.from("%PDF-1.7");
const limit = expect.objectContaining({ timeout: 60_000, killSignal: "SIGKILL" });

beforeEach(() => {
  vi.mocked(log.warn).mockClear();
  run.mockReset().mockImplementation(async (command: string, args: string[]) => {
    const out = args.at(-1)!;
    if (command === "pdftoppm") await writeFile(`${out}.jpg`, "image");
    if (command === "pdfunite") await writeFile(out, pdf);
    return { stdout: "scan\f", stderr: "" };
  });
});

const lines = Array.from({ length: 5 }, (_, i) => `Page ${i + 1} ${"1234567890".repeat(10)}`);

function makePdf(sharedImage: boolean, appearance = "", lineCount = 1) {
  const objects = [
    "<</Type/Catalog/Pages 2 0 R>>",
    `<</Type/Pages/Kids[${lines.map((_, i) => `${3 + i * 2} 0 R`).join(" ")}]/Count ${lines.length}>>`,
  ];
  const imageId = 3 + lines.length * 2;
  const image = sharedImage ? `/XObject<</Im ${imageId} 0 R>>` : "";
  const stampId = sharedImage ? imageId + 1 : imageId;
  for (const line of lines) {
    const annotation = appearance && line === lines[2] ? `/Annots[${stampId} 0 R]` : "";
    const draw = sharedImage ? "q 256 0 0 256 30 30 cm /Im Do Q" : "";
    const text =
      lineCount === 1
        ? `8 Tf 30 800 Td (${line}) Tj`
        : `10 Tf 30 800 Td 12 TL ${`(${line.slice(0, 80)}) Tj T* `.repeat(lineCount)}`;
    const stream = `${draw} BT /F1 ${text} ET`.padEnd(4096);
    objects.push(
      `<</Type/Page/Parent 2 0 R${annotation}/MediaBox[0 0 595 842]/Resources<</Font<</F1<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>>>${image}>>/Contents ${objects.length + 2} 0 R>>`,
      `<</Length ${stream.length}>>\nstream\n${stream}\nendstream`,
    );
  }
  if (sharedImage) {
    const pixels = randomBytes(256 * 256 * 3);
    objects.push(
      `<</Type/XObject/Subtype/Image/Width 256/Height 256/ColorSpace/DeviceRGB/BitsPerComponent 8/Length ${pixels.length}>>\nstream\n${pixels.toString("latin1")}\nendstream`,
    );
  }
  if (appearance) {
    objects.push(
      `<</Type/Annot/Subtype/Stamp/Rect[100 400 300 500]/AP<</N ${stampId + 1} 0 R>>>>`,
      `<</Type/XObject/Subtype/Form/BBox[0 0 200 100]/Resources<<>>/Length ${appearance.length}>>\nstream\n${appearance}\nendstream`,
    );
  }
  let data = "%PDF-1.4\n";
  const offsets = objects.map((object, i) => {
    const at = data.length;
    data += `${i + 1} 0 obj\n${object}\nendobj\n`;
    return at;
  });
  const xref = data.length;
  data += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  data += offsets.map((at) => `${String(at).padStart(10, "0")} 00000 n \n`).join("");
  data += `trailer\n<</Size ${objects.length + 1}/Root 1 0 R>>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(data, "latin1");
}

async function usePoppler() {
  const { execFile } =
    await vi.importActual<typeof import("node:child_process")>("node:child_process");
  run.mockImplementation(promisify(execFile));
}

test("dropping the first page keeps a shared image without increasing the PDF size", async () => {
  await usePoppler();
  const input = makePdf(true);
  const output = await keepPdfPages(input, [1, 2, 3, 4]);
  expect(output.length).toBeLessThanOrEqual(input.length);
  expect((await pdfPageTexts(output))?.map((page) => page?.trim())).toEqual(lines.slice(1));
});

test("dropping the first page of a text-heavy PDF keeps the shared image compact", async () => {
  await usePoppler();
  const input = makePdf(true, "", 40);
  const output = await keepPdfPages(input, [1, 2, 3, 4]);
  expect(output.length).toBeLessThanOrEqual(input.length);
});

test("two ranges take less space than separate pages and omit the middle page", async () => {
  await usePoppler();
  const input = makePdf(true);
  const kept = [0, 1, 3, 4];
  const output = await keepPdfPages(input, kept);
  expect(output.length).toBeLessThan(2.5 * input.length);
  expect((await pdfPageTexts(output))?.map((page) => page?.trim())).toEqual(
    kept.map((index) => lines[index]),
  );
});

test.each([
  ["thin signature", "0.6 G 0.5 w 10 25 m 55 95 45 10 90 40 c 130 65 105 20 190 45 c S"],
  [
    "thin circle",
    "0.6 G 0.75 w 140 50 m 140 72 122 90 100 90 c 78 90 60 72 60 50 c 60 28 78 10 100 10 c 122 10 140 28 140 50 c S",
  ],
  ["pale highlight", "1 1 0.93 rg 10 40 180 20 re f"],
  ["solid stamp", "1 0 0 rg 0 0 200 100 re f"],
])("a visible %s without the Print flag survives the trim", async (_, appearance) => {
  await usePoppler();
  const input = makePdf(true, appearance);
  const output = await keepPdfPages(input, [1, 2, 3, 4]);
  const dir = await mkdtemp(join(tmpdir(), "mediwise-stamp-"));
  try {
    const path = join(dir, "trim.pdf");
    await writeFile(path, output);
    const args = ["-r", "36", "-singlefile", "-f", "2", "-l", "2", path];
    await runPdfTool("pdftoppm", [...args, join(dir, "visible")]);
    await runPdfTool("pdftoppm", ["-hide-annotations", ...args, join(dir, "hidden")]);
    const visible = await readFile(join(dir, "visible.ppm"));
    expect(visible.equals(await readFile(join(dir, "hidden.ppm")))).toBe(false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a smaller trim without shared resources skips pdftocairo", async () => {
  await usePoppler();
  const input = makePdf(false);
  expect((await keepPdfPages(input, [0, 1])).length).toBeLessThan(input.length);
  expect(run).not.toHaveBeenCalledWith("pdftocairo", expect.any(Array), expect.anything());
  expect(log.warn).not.toHaveBeenCalled();
});

test("repeated indexes keep each copy of the page", async () => {
  await usePoppler();
  const output = await keepPdfPages(makePdf(true), [1, 1, 1]);
  expect((await pdfPageTexts(output))?.map((page) => page?.trim())).toEqual([
    lines[1],
    lines[1],
    lines[1],
  ]);
});

test.each([
  ["conversion failure", null, "first result", "error=Error"],
  ["conversion warning", "A\fB\f", "first result", "reason=warning"],
  ["equal file sizes", "A\fB\f", "first result", "reason=not_smaller"],
  ["a visible annotation", "A\fB\f", "first result", "reason=pages_differ"],
  ["one block just over 24", "A\fB\f", "first result", "reason=pages_differ"],
  ["one block just under 24", "A\fB\f", "small", null],
  ["scattered pixel noise", "A\fB\f", "small", null],
  ["changed dimensions", "A\fB\f", "first result", "reason=pages_differ"],
  ["missing page", "A\fB\f", "first result", "reason=pages_differ"],
  ["changed text", "A\fX\f", "first result", "reason=text_differs"],
  ["moved page break", "AB\f\f", "first result", "reason=text_differs"],
  ["spacing changes", " A\n\fB \f", "small", null],
])("trimming selects the correct PDF after %s", async (problem, text, expected, warning) => {
  let joinedPath = "";
  run.mockImplementation(async (command: string, args: string[]) => {
    const out = args.at(-1)!;
    if (command === "pdfunite") {
      joinedPath = out;
      await writeFile(out, "first result");
    }
    if (command === "pdftocairo") {
      if (text === null) throw new Error("killed");
      await writeFile(out, problem === "equal file sizes" ? "other result" : "small");
      if (problem === "conversion warning") return { stdout: "", stderr: "decode error" };
    }
    const first = args.includes(joinedPath);
    if (command === "pdftoppm") {
      const pixels = Buffer.alloc(3000);
      await writeFile(`${out}-1.ppm`, Buffer.concat([Buffer.from("P6\n50 20\n255\n"), pixels]));
      if (first || problem !== "missing page") {
        const size = !first && problem === "changed dimensions" ? "20 50" : "50 20";
        if (problem === "a visible annotation" && args.includes("-hide-annotations")) pixels[0] = 1;
        if (!first && problem?.startsWith("one block")) {
          for (let y = 16; y < 20; y++) {
            for (let x = 48; x < 50; x++) pixels[(y * 50 + x) * 3 + 2] = 24;
          }
          pixels[2999] = problem.includes("over") ? 25 : 23;
        }
        if (!first && problem === "scattered pixel noise") {
          for (let x = 0; x < 48; x += 8) pixels[x * 3] = 255;
        }
        await writeFile(`${out}-2.ppm`, Buffer.concat([Buffer.from(`P6\n${size}\n255\n`), pixels]));
      }
    }
    return { stdout: first ? "A\fB\f" : text, stderr: "" };
  });
  const output = await keepPdfPages(pdf, [0, 1]);
  expect(output.toString()).toBe(expected);
  expect(vi.mocked(log.warn).mock.calls).toEqual(
    warning ? [[`PDF trim optimization failed ${warning}`]] : [],
  );
  expect(run).toHaveBeenCalledWith("pdftocairo", expect.any(Array), limit);
});

test("text extraction kills pdftotext after 60 seconds", async () => {
  expect(await pdfPageTexts(pdf)).toEqual([null]);
  expect(run).toHaveBeenCalledWith("pdftotext", expect.any(Array), limit);
});

test.each(["page", "header"])("rendering a %s kills pdftoppm after 60 seconds", async (part) => {
  const image = part === "page" ? await renderPdfPage(pdf, 0) : await renderPdfHeader(pdf);
  expect(image.toString()).toBe("image");
  expect(run).toHaveBeenCalledWith("pdftoppm", expect.any(Array), limit);
});

test.each(["pdfseparate", "pdfunite"])("trimming a PDF kills %s after 60 seconds", async (tool) => {
  expect(await keepPdfPages(pdf, [0, 2])).toEqual(pdf);
  expect(run).toHaveBeenCalledWith(tool, expect.any(Array), limit);
});
