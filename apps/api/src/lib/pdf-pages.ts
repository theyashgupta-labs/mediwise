import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { log } from "../middleware/logger.js";
import { runPdfTool } from "./poppler.js";

async function unitePages(pages: string[], output: string) {
  if (pages.length === 1) return pages[0]!;
  await runPdfTool("pdfunite", [...pages, output]);
  return output;
}

async function renderRanges(dir: string, input: string, indexes: number[]) {
  const ranges: string[] = [];
  let start = 0;
  for (const [i, index] of indexes.entries()) {
    if (indexes[i + 1] === index + 1) continue;
    const range = join(dir, `range-${i}.pdf`);
    const { stderr } = await runPdfTool("pdftocairo", [
      "-pdf",
      "-f",
      String(indexes[start]! + 1),
      "-l",
      String(index + 1),
      input,
      range,
    ]);
    if (stderr.length) return;
    ranges.push(range);
    start = i + 1;
  }
  return unitePages(ranges, join(dir, "ranges.pdf"));
}

async function pageText(path: string) {
  const { stdout } = await runPdfTool("pdftotext", ["-layout", "-enc", "UTF-8", path, "-"], {
    maxBuffer: 64 * 1024 * 1024,
  });
  return stdout.replace(/[ \r\n]/g, "");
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

async function samePages(dir: string, output: string, rendered: string, count: number) {
  await runPdfTool("pdftoppm", ["-r", "36", output, join(dir, "first")]);
  await runPdfTool("pdftoppm", ["-hide-annotations", "-r", "36", output, join(dir, "hidden")]);
  await runPdfTool("pdftoppm", ["-r", "36", rendered, join(dir, "second")]);
  const files = await readdir(dir);
  const first = files.filter((name) => /^first-\d+\.ppm$/.test(name));
  const second = files.filter((name) => /^second-\d+\.ppm$/.test(name));
  if (first.length !== count || second.length !== count) return false;
  for (const name of first) {
    const a = await readFile(join(dir, name));
    if (!a.equals(await readFile(join(dir, name.replace("first-", "hidden-"))))) return false;
    const b = await readFile(join(dir, name.replace("first-", "second-")));
    if (!samePage(a, b)) return false;
  }
  return true;
}

function rejectTrim(reason: "warning" | "not_smaller" | "text_differs" | "pages_differ") {
  log.warn(`PDF trim optimization failed reason=${reason}`);
  return undefined;
}

async function smallerTrim(
  dir: string,
  input: string,
  indexes: number[],
  output: string,
  originalSize: number,
) {
  const originalTrim = await stat(output).catch(() => undefined);
  if (!originalTrim || originalTrim.size <= originalSize) return;
  const rendered = await renderRanges(dir, input, indexes);
  if (!rendered) return rejectTrim("warning");
  if ((await stat(rendered)).size >= originalTrim.size) return rejectTrim("not_smaller");
  if ((await pageText(output)) !== (await pageText(rendered))) return rejectTrim("text_differs");
  if (!(await samePages(dir, output, rendered, indexes.length))) return rejectTrim("pages_differ");
  return readFile(rendered);
}

export async function keepPdfPages(data: Buffer, pageIndexes: number[]) {
  const dir = await mkdtemp(join(tmpdir(), "mediwise-pages-"));
  try {
    const input = join(dir, "in.pdf");
    await writeFile(input, data);
    await runPdfTool("pdfseparate", [input, join(dir, "page-%d.pdf")]);
    const pages = pageIndexes.map((index) => join(dir, `page-${index + 1}.pdf`));
    const output = await unitePages(pages, join(dir, "out.pdf"));
    const smaller = await smallerTrim(dir, input, pageIndexes, output, data.length).catch(
      (error: unknown) => {
        const name = error instanceof Error ? error.name : "unknown";
        log.warn(`PDF trim optimization failed error=${name}`);
        return undefined;
      },
    );
    return smaller ?? (await readFile(output));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
