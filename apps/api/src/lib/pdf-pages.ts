import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
    await runPdfTool("pdftocairo", [
      "-pdf",
      "-f",
      String(indexes[start]! + 1),
      "-l",
      String(index + 1),
      input,
      range,
    ]);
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

async function smallerTrim(
  dir: string,
  input: string,
  indexes: number[],
  output: string,
  originalSize: number,
) {
  const { size } = await stat(output);
  if (size <= originalSize) return;
  const rendered = await renderRanges(dir, input, indexes);
  if ((await stat(rendered)).size >= size) return;
  if ((await pageText(output)) !== (await pageText(rendered))) return;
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
      () => undefined,
    );
    return smaller ?? (await readFile(output));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
