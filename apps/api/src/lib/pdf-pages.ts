import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { maxFileBytes } from "@mediwise/shared";
import sharp from "sharp";
import { AppError } from "../common/errors.js";
import { pdfTrimFailureMessage } from "../common/problem-copy.js";
import { log } from "../middleware/logger.js";
import { runPdfTool } from "./poppler.js";

class PdfWarning extends Error {}

function rethrowSystemError(error: unknown) {
  if (!error || typeof error !== "object") return;
  const codes = ["ENOSPC", "ENOMEM", "EAGAIN", "EMFILE", "ENOENT", "ENFILE", "EIO", "EDQUOT"];
  if ("code" in error && typeof error.code === "string" && codes.includes(error.code)) throw error;
  if (
    "signal" in error &&
    error.signal === "SIGKILL" &&
    "killed" in error &&
    error.killed === false
  ) {
    throw error;
  }
  if ("stderr" in error && typeof error.stderr === "string") {
    if (/out of disk space|writing to output stream|Couldn't open image file/.test(error.stderr))
      throw error;
  }
}

async function checkedTool(...args: Parameters<typeof runPdfTool>) {
  const { stdout, stderr } = await runPdfTool(...args);
  if (stderr.length) throw new PdfWarning();
  return stdout;
}

function pageRanges(indexes: number[]) {
  const ranges: string[][] = [];
  let start = 0;
  for (const [i, index] of indexes.entries()) {
    if (indexes[i + 1] === index + 1) continue;
    ranges.push(["-f", String(indexes[start]! + 1), "-l", String(index + 1)]);
    start = i + 1;
  }
  return ranges;
}

async function renderRanges(dir: string, input: string, ranges: string[][]) {
  const files: string[] = [];
  for (const [i, range] of ranges.entries()) {
    const path = join(dir, `range-${i}.pdf`);
    await checkedTool("pdftocairo", ["-pdf", ...range, input, path]);
    files.push(path);
  }
  if (files.length === 1) return files[0]!;
  const output = join(dir, "ranges.pdf");
  await checkedTool("pdfunite", [...files, output]);
  return output;
}

async function pageText(path: string, range: string[] = []) {
  const stdout = await checkedTool("pdftotext", ["-layout", "-enc", "UTF-8", ...range, path, "-"], {
    maxBuffer: 64 * 1024 * 1024,
  });
  return stdout
    .replace(/[\ufb00-\ufb06]/g, (ligature) => ligature.normalize("NFKC"))
    .replace(/[ \r\n]/g, "");
}

function samePage(first: Buffer, second: Buffer) {
  if (first.length !== second.length) return false;
  const header = /^P6\n(\d+) (\d+)\n255\n/.exec(first.toString("latin1", 0, 64));
  if (!header || second.toString("latin1", 0, header[0].length) !== header[0]) return false;
  const bytes = first.length - header[0].length;
  const width = Number(header[1]);
  const height = Number(header[2]);
  if (!bytes || bytes !== width * height * 3) return false;
  for (let y = 0; y < height; y += 8) {
    const rows = Math.min(8, height - y);
    for (let x = 0; x < width; x += 8) {
      const cols = Math.min(8, width - x);
      for (let channel = 0; channel < 3; channel++) {
        let difference = 0;
        for (let row = y; row < y + rows; row++) {
          const start = header[0].length + (row * width + x) * 3 + channel;
          for (let i = start; i < start + cols * 3; i += 3) {
            difference += first[i]! - second[i]!;
          }
        }
        if (Math.abs(difference) > 24 * rows * cols) return false;
      }
    }
  }
  return true;
}

async function previews(dir: string, path: string, prefix: string, args: string[] = []) {
  await checkedTool("pdftoppm", ["-scale-to", "421", ...args, path, join(dir, prefix)]);
  return (await readdir(dir))
    .filter((name) => name.startsWith(`${prefix}-`) && name.endsWith(".ppm"))
    .sort((a, b) => a.localeCompare(b, "en", { numeric: true }))
    .map((name) => join(dir, name));
}

async function vectorTrim(dir: string, input: string, indexes: number[]) {
  const ranges = pageRanges(indexes);
  const rendered = await renderRanges(dir, input, ranges);
  let text = "";
  for (const range of ranges) text += await pageText(input, range);
  if (text !== (await pageText(rendered))) return "text_differs";

  const originals: string[] = [];
  const hidden: string[] = [];
  for (const [i, range] of ranges.entries()) {
    originals.push(...(await previews(dir, input, `original${i}`, range)));
    hidden.push(...(await previews(dir, input, `hidden${i}`, ["-hide-annotations", ...range])));
  }
  const count = indexes.length;
  if (originals.length !== count || hidden.length !== count) return "pages_differ";
  const pages = await previews(dir, rendered, "rendered");
  if (pages.length !== count) return "pages_differ";
  for (const [i, path] of originals.entries()) {
    const original = await readFile(path);
    if (!original.equals(await readFile(hidden[i]!))) return "visible_annotation";
    if (!samePage(original, await readFile(pages[i]!))) return "pages_differ";
  }
  const data = await readFile(rendered);
  return data.includes("/JBIG2Decode") ? "shared_image_data" : data;
}

async function pageImage(input: string, index: number, out: string) {
  const page = String(index + 1);
  const range = ["-f", page, "-l", page];
  const { stderr } = await runPdfTool("pdftoppm", [
    "-jpeg",
    "-cropbox",
    "-scale-to",
    "1568",
    ...range,
    "-singlefile",
    input,
    out,
  ]);
  const imageError =
    /Error.*(image|xobject|filter|jpx|jp2|jbig2|jpeg|dct|flate|ccitt|lzw|bitmap|invalid width|readGenericRefinement)/i;
  if (imageError.test(stderr)) throw new Error("Invalid page image");
  const jpeg = await readFile(`${out}.jpg`);
  const { format, width, height, channels } = await sharp(jpeg).metadata();
  const complete = jpeg.readUInt16BE(jpeg.length - 2) === 0xffd9;
  if (format !== "jpeg" || !width || !height || channels !== 3 || !complete) {
    throw new Error("Invalid page image");
  }
  const stats = await sharp(jpeg).stats();
  if (stats.channels.every(({ min }) => min >= 250)) {
    await runPdfTool("pdfimages", ["-j", "-png", ...range, input, out]);
    const dir = dirname(out);
    const prefix = `${basename(out)}-`;
    for (const file of await readdir(dir)) {
      if (!file.startsWith(prefix)) continue;
      try {
        await sharp(join(dir, file)).stats();
      } catch (error) {
        rethrowSystemError(error);
        throw new Error("Invalid page image", { cause: error });
      }
    }
  }
  return { jpeg, width, height };
}

async function rasterTrim(dir: string, input: string, indexes: number[]) {
  const chunks: Buffer[] = [];
  const offsets: number[] = [];
  let length = 0;
  function append(data: string | Buffer) {
    const bytes = typeof data === "string" ? Buffer.from(data, "latin1") : data;
    chunks.push(bytes);
    length += bytes.length;
  }
  function object(body: string, stream?: Buffer) {
    offsets.push(length);
    append(`${offsets.length} 0 obj\n<<${body}`);
    if (stream) {
      append(`/Length ${stream.length}>>\nstream\n`);
      append(stream);
      append("\nendstream");
    } else {
      append(">>");
    }
    append("\nendobj\n");
  }

  append("%PDF-1.4\n%\xe2\xe3\xcf\xd3\n");
  object("/Type/Catalog/Pages 2 0 R");
  const kids = indexes.map((_, i) => `${3 + i * 3} 0 R`).join(" ");
  object(`/Type/Pages/Kids[${kids}]/Count ${indexes.length}`);
  for (const [i, index] of indexes.entries()) {
    const { jpeg, width, height } = await pageImage(input, index, join(dir, `page-${i}`));
    const w = (842 * width) / Math.max(width, height);
    const h = (842 * height) / Math.max(width, height);
    const id = offsets.length + 1;
    object(
      `/Type/Page/Parent 2 0 R/MediaBox[0 0 ${w} ${h}]/Resources<</XObject<</Im ${id + 1} 0 R>>>>/Contents ${id + 2} 0 R`,
    );
    object(
      `/Type/XObject/Subtype/Image/Width ${width}/Height ${height}/ColorSpace/DeviceRGB/BitsPerComponent 8/Filter/DCTDecode`,
      jpeg,
    );
    object("", Buffer.from(`q ${w} 0 0 ${h} 0 0 cm /Im Do Q`));
  }
  const xref = length;
  const size = offsets.length + 1;
  append(`xref\n0 ${size}\n0000000000 65535 f \n`);
  for (const offset of offsets) append(`${String(offset).padStart(10, "0")} 00000 n \n`);
  append(`trailer\n<</Size ${size}/Root 1 0 R>>\nstartxref\n${xref}\n%%EOF\n`);
  return Buffer.concat(chunks);
}

export async function keepPdfPages(data: Buffer, pageIndexes: number[]) {
  const dir = await mkdtemp(join(tmpdir(), "mediwise-pages-"));
  try {
    const input = join(dir, "in.pdf");
    await writeFile(input, data);
    let result = await vectorTrim(dir, input, pageIndexes).catch((error: unknown) => {
      rethrowSystemError(error);
      return error instanceof PdfWarning ? "warning" : "tool_error";
    });
    if (!Buffer.isBuffer(result)) {
      log.warn(`PDF trim optimization failed reason=${result}`);
      try {
        result = await rasterTrim(dir, input, pageIndexes);
      } catch (error) {
        rethrowSystemError(error);
      }
    }
    if (Buffer.isBuffer(result) && result.length <= maxFileBytes) return result;
    throw new AppError(422, pdfTrimFailureMessage);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
