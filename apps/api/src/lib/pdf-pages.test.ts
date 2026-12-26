import { randomBytes } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { promisify } from "node:util";
import { deflateSync, inflateSync } from "node:zlib";
import { maxFileBytes } from "@mediwise/shared";
import sharp from "sharp";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { pdfTrimFailureMessage } from "../common/problem-copy.js";
import { log } from "../middleware/logger.js";
import { keepPdfPages } from "./pdf-pages.js";
import { pdfPageTexts, renderPdfHeader, renderPdfPage } from "./poppler.js";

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
  return assemblePdf(objects);
}

function assemblePdf(objects: string[]) {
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

const markers = ["IMAGE_SAMPLE", "FORM_SAMPLE", "FIELD_ONE", "FIELD_TWO"];

function stream(body: string, dict = "") {
  return `<<${dict}/Length ${body.length}>>\nstream\n${body}\nendstream`;
}

function sharedResourcesPdf(stamped: boolean) {
  const font = "/Font<</F1<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>>>";
  const page = (content: number, annotations = "") =>
    `<</Type/Page/Parent 2 0 R/MediaBox[0 0 595 842]/Resources 6 0 R/Contents ${content} 0 R${annotations}>>`;
  const form = deflateSync("BT /F1 12 Tf 5 5 Td (FORM_SAMPLE) Tj ET").toString("latin1");
  return assemblePdf([
    `<</Type/Catalog/Pages 2 0 R/AcroForm<</Fields[12 0 R 13 0 R]/DR<<${font}>>/DA(/F1 10 Tf 0 g)>>>>`,
    "<</Type/Pages/Kids[3 0 R 4 0 R 5 0 R]/Count 3>>",
    page(7, stamped ? "/Annots[14 0 R]" : ""),
    page(8, "/Annots[12 0 R 13 0 R]"),
    page(9),
    `<<${font}/XObject<</Im 10 0 R/Fm 11 0 R>>>>`,
    stream(`BT /F1 8 Tf 30 800 Td (${lines[0]}) Tj ET`),
    stream("q 100 0 0 100 20 20 cm /Im Do Q /Fm Do".padEnd(8192)),
    stream(`BT /F1 8 Tf 30 800 Td (${lines[2]}) Tj ET`),
    stream(
      "IMAGE_SAMPLE",
      "/Type/XObject/Subtype/Image/Width 2/Height 2/ColorSpace/DeviceRGB/BitsPerComponent 8",
    ),
    stream(
      form,
      `/Type/XObject/Subtype/Form/BBox[0 0 150 30]/Resources<<${font}>>/Filter/FlateDecode`,
    ),
    "<</Type/Annot/Subtype/Widget/FT/Tx/T(A)/V(FIELD_ONE)/Rect[10 200 150 220]/P 4 0 R>>",
    "<</Type/Annot/Subtype/Widget/FT/Tx/T(B)/V(FIELD_TWO)/Rect[10 230 150 250]/P 4 0 R>>",
    "<</Type/Annot/Subtype/Stamp/Rect[100 400 300 500]/AP<</N 15 0 R>>>>",
    stream(
      "1 0 0 rg 0 0 200 100 re f",
      "/Type/XObject/Subtype/Form/BBox[0 0 200 100]/Resources<<>>",
    ),
  ]);
}

function foundMarkers(data: Buffer) {
  const raw = data.toString("latin1");
  const contents = [raw];
  for (const match of raw.matchAll(/\bstream\r?\n([\s\S]*?)endstream/g)) {
    const dict = raw.slice(raw.lastIndexOf(" obj", match.index), match.index);
    if (dict.includes("/FlateDecode")) {
      contents.push(inflateSync(Buffer.from(match[1]!, "latin1")).toString("latin1"));
    }
  }
  return markers.filter((marker) => contents.some((part) => part.includes(marker)));
}

afterEach(() => {
  for (const call of run.mock.calls) expect(call[2]).toEqual(limit);
});

async function usePoppler() {
  const { execFile } =
    await vi.importActual<typeof import("node:child_process")>("node:child_process");
  run.mockImplementation(promisify(execFile));
}

function jbig2Pdf(includeGlobals: boolean) {
  const globals = Buffer.from(
    "000000000000000000005600010000000200000002f09e17f000" +
      "ffff8001".repeat(8) +
      "785fc053594d424f4c2d555345442d4f4e4c592d4f4e2d52454d4f5645442d5041474521210080",
    "hex",
  );
  const page = (image: number) =>
    `<</Type/Page/Parent 2 0 R/MediaBox[0 0 595 842]/Resources<</XObject<</Im ${image} 0 R>>>>/Contents 5 0 R>>`;
  const image = (symbol: string) => {
    const data = Buffer.from(
      "00000001300001000000130000001000000011000000000000000000000000000002062000010000002d" +
        "0000001000000011000000000000000000001100000000000101" +
        "00".repeat(18) +
        symbol,
      "hex",
    );
    return stream(
      data.toString("latin1"),
      "/Type/XObject/Subtype/Image/Width 16/Height 17/ColorSpace/DeviceGray/BitsPerComponent 1/Filter/JBIG2Decode/DecodeParms<</JBIG2Globals 8 0 R>>",
    );
  };
  const input = assemblePdf([
    "<</Type/Catalog/Pages 2 0 R>>",
    "<</Type/Pages/Kids[3 0 R 4 0 R]/Count 2>>",
    page(6),
    page(7),
    stream("q 320 0 0 340 50 100 cm /Im Do Q"),
    image("04"),
    image("14"),
    ...(includeGlobals ? [stream(globals.toString("latin1"))] : []),
  ]);
  return { input, globals };
}

test("a trim drops the shared JBIG2 symbol dictionary", async () => {
  await usePoppler();
  const { input, globals } = jbig2Pdf(true);
  const output = await keepPdfPages(input, [0]);
  expect(output.includes(globals)).toBe(false);
  expect(log.warn).toHaveBeenCalledWith("PDF trim optimization failed reason=shared_image_data");
});

test("a missing JBIG2 symbol dictionary rejects the trim", async () => {
  await usePoppler();
  await expect(keepPdfPages(jbig2Pdf(false).input, [0])).rejects.toMatchObject({ status: 422 });
});

test.each([
  { source: "a header-only JPEG", filter: "DCTDecode", damaged: true },
  { source: "a JPEG cut after SOS", filter: "DCTDecode", damaged: true, sos: true },
  { source: "an empty Flate image", filter: "FlateDecode", damaged: true },
  { source: "a blank page", filter: "", damaged: false },
  { source: "an intact black Flate image", filter: "FlateDecode", damaged: false, black: true },
  { source: "a white Flate image", filter: "FlateDecode", damaged: false },
  { source: "a white JPEG", filter: "DCTDecode", damaged: false },
  { source: "a white 1-bit image", filter: "FlateDecode", damaged: false, mono: true },
  { source: "a white scan with invisible text", filter: "FlateDecode", damaged: false, ocr: true },
])("the raster trim handles $source on a kept page", async (sample) => {
  await usePoppler();
  const { filter, damaged, mono, ocr } = sample;
  const page = "/Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]";
  const font = ocr ? "/Font<</F1<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>>>" : "";
  const text = ocr ? " BT /F1 10 Tf 3 Tr 10 50 Td (Sample) Tj ET" : "";
  const color = mono ? "/DeviceGray/BitsPerComponent 1" : "/DeviceRGB/BitsPerComponent 8";
  let pixels: Buffer = Buffer.alloc(0);
  if (filter === "DCTDecode") {
    const background = damaged ? "red" : "white";
    const jpeg = await sharp({ create: { width: 16, height: 16, channels: 3, background } })
      .jpeg()
      .toBuffer();
    const sos = jpeg.indexOf(Buffer.from([0xff, 0xda]));
    pixels = damaged ? jpeg.subarray(0, sample.sos ? sos + 2 : 20) : jpeg;
  } else if (!damaged) {
    pixels = deflateSync(Buffer.alloc(mono ? 32 : 16 * 16 * 3, sample.black ? 0 : 255));
  }
  const input = assemblePdf([
    "<</Type/Catalog/Pages 2 0 R>>",
    "<</Type/Pages/Kids[3 0 R 4 0 R 5 0 R]/Count 3>>",
    `<<${page}/Annots[6 0 R]>>`,
    filter ? `<<${page}/Resources<<${font}/XObject<</Im 9 0 R>>>>/Contents 8 0 R>>` : `<<${page}>>`,
    `<<${page}>>`,
    "<</Type/Annot/Subtype/Stamp/Rect[0 0 100 100]/AP<</N 7 0 R>>>>",
    stream("0 0 100 100 re f", "/Type/XObject/Subtype/Form/BBox[0 0 100 100]/Resources<<>>"),
    stream(`q 100 0 0 100 0 0 cm /Im Do Q${text}`),
    stream(
      pixels.toString("latin1"),
      `/Type/XObject/Subtype/Image/Width 16/Height 16/ColorSpace${color}/Filter/${filter || "FlateDecode"}`,
    ),
  ]);
  const result = keepPdfPages(input, [0, 1]);
  if (damaged) {
    await expect(result).rejects.toMatchObject({ status: 422, message: pdfTrimFailureMessage });
  } else {
    expect(await pdfPageTexts(await result)).toEqual([null, null]);
  }
  if (ocr) {
    expect(log.warn).toHaveBeenCalledWith(
      expect.stringMatching(
        /^PDF trim optimization failed reason=(text_differs|visible_annotation)$/,
      ),
    );
  } else {
    expect(log.warn).toHaveBeenCalledWith("PDF trim optimization failed reason=visible_annotation");
  }
});

test("a cropped page keeps only its half of a shared image", async () => {
  await usePoppler();
  const page = (box: string) =>
    `<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 100]/CropBox[${box}]/Resources<</XObject<</Im 6 0 R>>>>/Contents 5 0 R>>`;
  const input = assemblePdf([
    "<</Type/Catalog/Pages 2 0 R>>",
    "<</Type/Pages/Kids[3 0 R 4 0 R]/Count 2>>",
    page("0 0 100 100"),
    page("100 0 200 100"),
    stream("q 200 0 0 100 0 0 cm /Im Do Q"),
    stream(
      "\x00\x00\xff".repeat(100) + "\xff\x00\x00".repeat(100),
      "/Type/XObject/Subtype/Image/Width 200/Height 1/ColorSpace/DeviceRGB/BitsPerComponent 8",
    ),
  ]);
  const output = await keepPdfPages(input, [0]);
  const pixels = await sharp(await renderPdfPage(output, 0))
    .raw()
    .toBuffer();
  expect(pixels[2]).toBeGreaterThan(200);
  expect(pixels.some((value, i) => i % 3 === 0 && value > pixels[i + 2]!)).toBe(false);
});

test("all three previews bound the long side and use the full page", async () => {
  await usePoppler();
  await keepPdfPages(makePdf(false), [0, 1]);
  const previews = run.mock.calls.filter(([tool]) => tool === "pdftoppm");
  expect(previews).toHaveLength(3);
  for (const [, args] of previews) {
    expect(args.slice(0, 2)).toEqual(["-scale-to", "421"]);
    expect(args).not.toContain("-cropbox");
  }
});

test.each([false, true])(
  "trims drop unused objects after page removal (stamp %s)",
  async (stamp) => {
    await usePoppler();
    const input = sharedResourcesPdf(stamp);
    expect(foundMarkers(input)).toEqual(markers);
    const output = await keepPdfPages(input, [2, 0]);
    expect(foundMarkers(output)).toEqual([]);
    const pages = await pdfPageTexts(output);
    if (stamp) {
      expect(pages).toEqual([null, null]);
      const pixel = async (index: number) =>
        sharp(await renderPdfPage(output, index))
          .extract({ left: 350, top: 700, width: 1, height: 1 })
          .raw()
          .toBuffer();
      expect((await pixel(0))[1]).toBeGreaterThan(240);
      expect((await pixel(1))[1]).toBeLessThan(20);
      expect(log.warn).toHaveBeenCalledWith(
        "PDF trim optimization failed reason=visible_annotation",
      );
    } else {
      expect(pages?.map((page) => page?.trim())).toEqual([lines[2], lines[0]]);
      expect(log.warn).not.toHaveBeenCalled();
    }
  },
);

test("dropping the first page of the 2024 sample keeps the remaining text", async () => {
  await usePoppler();
  const input = await readFile(new URL("../../fixtures/golden/sample-2024.pdf", import.meta.url));
  const output = await keepPdfPages(input, [1, 2]);
  expect(log.warn).not.toHaveBeenCalled();
  expect(await pdfPageTexts(output)).toEqual([
    expect.stringContaining("Total Leucocyte Count"),
    expect.stringContaining("Red Blood Cells"),
  ]);
});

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
  expect(log.warn).not.toHaveBeenCalled();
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
  const pixels = await sharp(await renderPdfPage(output, 1))
    .extract({ left: 190, top: 640, width: 360, height: 180 })
    .raw()
    .toBuffer();
  expect(pixels.some((value) => value < 250)).toBe(true);
  expect(await pdfPageTexts(output)).toEqual([null, null, null, null]);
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
  ["conversion failure", null, "tool_error"],
  ["conversion warning", "A\fB\f", "warning"],
  ["a visible annotation", "A\fB\f", "visible_annotation"],
  ["one block just over 24", "A\fB\f", "pages_differ"],
  ["one block just under 24", "A\fB\f", null],
  ["scattered pixel noise", "A\fB\f", null],
  ["changed dimensions", "A\fB\f", "pages_differ"],
  ["missing page", "A\fB\f", "pages_differ"],
  ["changed text", "A\fX\f", "text_differs"],
  ["moved page break", "AB\f\f", "text_differs"],
  ["spacing changes", " A\n\fB \f", null],
  ["a ligature", "\ufb01\fB\f", null],
])("trimming selects the correct PDF after %s", async (problem, text, warning) => {
  const jpeg = await sharp({ create: { width: 2, height: 1, channels: 3, background: "red" } })
    .jpeg()
    .toBuffer();
  let input = "";
  run.mockImplementation(async (command: string, args: string[]) => {
    const out = args.at(-1)!;
    if (command === "pdftocairo") {
      if (text === null) throw new Error("killed");
      input = args.at(-2)!;
      await writeFile(out, "vector result");
      if (problem === "conversion warning") return { stdout: "", stderr: "decode error" };
    }
    const first = args.includes(input);
    if (command === "pdftoppm" && args.includes("-jpeg")) {
      await writeFile(`${out}.jpg`, jpeg);
      return { stdout: "", stderr: "" };
    }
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
    const original = problem === "a ligature" ? "fi\fB\f" : "A\fB\f";
    return { stdout: first ? original : text, stderr: "" };
  });
  const output = await keepPdfPages(pdf, [0, 1]);
  if (warning) {
    expect(output.includes(jpeg)).toBe(true);
    expect(run).toHaveBeenCalledWith(
      "pdftoppm",
      expect.arrayContaining(["-jpeg", "-scale-to", "1568", "-cropbox"]),
      limit,
    );
    expect(output.toString("latin1").match(/\/DCTDecode/g)).toHaveLength(2);
  } else {
    expect(output.toString()).toBe("vector result");
  }
  expect(vi.mocked(log.warn).mock.calls).toEqual(
    warning ? [[`PDF trim optimization failed reason=${warning}`]] : [],
  );
  expect(run).toHaveBeenCalledWith("pdftocairo", expect.any(Array), limit);
});

test("a blank render rejects the trim when the second extracted image is damaged", async () => {
  const jpeg = await sharp({ create: { width: 2, height: 1, channels: 3, background: "white" } })
    .jpeg()
    .toBuffer();
  run.mockRejectedValueOnce(new Error("conversion failed"));
  run.mockImplementation(async (command: string, args: string[]) => {
    if (command === "pdftoppm") await writeFile(`${args.at(-1)}.jpg`, jpeg);
    if (command === "pdfimages") {
      await writeFile(`${args.at(-1)}-000.jpg`, jpeg);
      await writeFile(`${args.at(-1)}-001.png`, "damaged");
    }
    return { stdout: "", stderr: "" };
  });
  await expect(keepPdfPages(pdf, [2])).rejects.toMatchObject({
    status: 422,
    message: pdfTrimFailureMessage,
  });
  const range = ["-f", "3", "-l", "3", expect.stringMatching(/in\.pdf$/)];
  expect(run).toHaveBeenCalledWith(
    "pdfimages",
    ["-j", "-png", ...range, expect.any(String)],
    limit,
  );
});

test("a raster result over the file size limit rejects the trim", async () => {
  const jpeg = await sharp({ create: { width: 2, height: 1, channels: 3, background: "red" } })
    .jpeg()
    .toBuffer();
  const padded = Buffer.alloc(maxFileBytes);
  jpeg.copy(padded);
  padded.writeUInt16BE(0xffd9, padded.length - 2);
  run.mockRejectedValueOnce(new Error("conversion failed"));
  run.mockImplementationOnce(async (_tool: string, args: string[]) => {
    await writeFile(`${args.at(-1)}.jpg`, padded);
    return { stdout: "", stderr: "" };
  });
  const length = keepPdfPages(pdf, [0]).then((output) => output.length);
  await expect(length).rejects.toMatchObject({ status: 422, message: pdfTrimFailureMessage });
});

test.each([0, 1])("a vector trim checks the file size limit plus %i bytes", async (extra) => {
  run.mockImplementation(async (command: string, args: string[]) => {
    const out = args.at(-1)!;
    if (command === "pdftocairo") await writeFile(out, Buffer.alloc(maxFileBytes + extra));
    if (command === "pdftoppm") await writeFile(`${out}-1.ppm`, "P6\n1 1\n255\nabc");
    return { stdout: "", stderr: "" };
  });
  const length = keepPdfPages(pdf, [0]).then((output) => output.length);
  if (extra) {
    await expect(length).rejects.toMatchObject({ status: 422, message: pdfTrimFailureMessage });
  } else {
    await expect(length).resolves.toBe(maxFileBytes);
  }
  expect(log.warn).not.toHaveBeenCalled();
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

test.each(["timeout", "unreadable JPEG"])("a raster %s rejects the trim", async (failure) => {
  run.mockRejectedValueOnce(new Error("conversion failed"));
  if (failure === "timeout") run.mockRejectedValueOnce(new Error("timeout"));
  await expect(keepPdfPages(pdf, [0])).rejects.toMatchObject({
    status: 422,
    message: pdfTrimFailureMessage,
  });
  expect(log.warn).toHaveBeenCalledTimes(1);
});

test.each([
  ["Syntax Error (12): Bad image parameters", true],
  ["Syntax Error: Unknown filter 'X'", true],
  ["Syntax Error: Did no succeed opening JPX Stream.", true],
  ["Syntax Error (9): Unknown segment type in JBIG2 stream", true],
  ["Syntax Error: Invalid segment reference in JBIG2 text region", true],
  ["Syntax Error: Invalid JBIG2 symbol dictionary", true],
  ["Syntax Error: NULL bitmap", true],
  ["Syntax Error: Unknown operator 'foo'", false],
  ["Syntax Error: No font in show", false],
  ["66 extraneous bytes after segment", false],
])("raster rendering handles %s", async (stderr, damaged) => {
  const jpeg = await sharp({ create: { width: 2, height: 1, channels: 3, background: "red" } })
    .jpeg()
    .toBuffer();
  run.mockRejectedValueOnce(Object.assign(new Error("conversion failed"), { code: 1 }));
  run.mockImplementationOnce(async (_tool: string, args: string[]) => {
    await writeFile(`${args.at(-1)}.jpg`, jpeg);
    return { stdout: "", stderr: `warning\n${stderr}\n` };
  });
  const result = keepPdfPages(pdf, [0]);
  if (damaged) {
    await expect(result).rejects.toMatchObject({ status: 422 });
  } else {
    expect((await result).includes(jpeg)).toBe(true);
  }
});

test.each([
  { details: { code: "ENOSPC" }, retry: true },
  { details: { code: "ENOMEM" }, retry: true },
  { details: { code: "EAGAIN" }, retry: true },
  { details: { code: "EMFILE" }, retry: true },
  { details: { code: "ENOENT" }, retry: true },
  { details: { code: "ENFILE" }, retry: true },
  { details: { code: "EIO" }, retry: true },
  { details: { code: "EDQUOT" }, retry: true },
  { details: { signal: "SIGKILL", killed: false }, retry: true },
  { details: { stderr: "Error: out of disk space" }, retry: true },
  { details: { stderr: "Error writing to output stream" }, retry: true },
  { details: { stderr: "Couldn't open image file" }, retry: true },
  { details: { code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" }, retry: false },
  { details: { code: 1 }, retry: false },
  { details: { signal: "SIGKILL", killed: true }, retry: false },
])("the trim handles $details with retry=$retry", async ({ details, retry }) => {
  const error = Object.assign(new Error("tool failure"), details);
  run.mockRejectedValueOnce(error);
  if (!retry) {
    run.mockRejectedValueOnce(error);
    await expect(keepPdfPages(pdf, [0])).rejects.toMatchObject({ status: 422 });
    expect(run).toHaveBeenLastCalledWith("pdftoppm", expect.arrayContaining(["-jpeg"]), limit);
    return;
  }
  await expect(keepPdfPages(pdf, [0])).rejects.toBe(error);
  run.mockRejectedValueOnce(new Error("killed")).mockRejectedValueOnce(error);
  await expect(keepPdfPages(pdf, [0])).rejects.toBe(error);
});
