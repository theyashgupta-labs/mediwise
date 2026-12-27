import type Anthropic from "@anthropic-ai/sdk";
import { type PageClass, pageClasses } from "@mediwise/shared";
import sharp from "sharp";
import { z } from "zod";
import { redraft } from "../../common/redraft.js";
import { compactPageTexts } from "../../lib/poppler.js";
import {
  addUnrecordedCall,
  callTool,
  type ReportPage,
  type StepUsage,
  stepUsage,
  toolRequest,
} from "../extraction/index.js";

const snippetChars = 1000;
const thumbnailPixels = 768;

const classifySchema = z.object({ pages: z.array(z.enum(pageClasses)) });

const classifySystem = `You sort the pages of files from a health check. Call the classify_pages tool once, with one class per page in page order.

Classes:
- lab_panel: printed laboratory test results, such as blood, urine or hormone tests with values.
- pathology_report: a cytology, histopathology, biopsy, PAP smear or FNAC report, with a specimen and a written result. Never lab_panel.
- imaging_report: a written report of an X-ray, ultrasound, CT or MRI scan.
- ecg_printout: an ECG tracing or its printed values.
- examination_form: a medical examination or fitness form that a doctor filled in, printed or by hand.
- identity_document: a copy of an identity document, such as a passport, national ID card, driving licence, insurance card, Aadhaar, PAN or social security card.
- raw_image: an X-ray film, a scan image or a photo with no report text.
- other: anything else.`;

const classifyTool: Anthropic.Tool = {
  name: "classify_pages",
  description: "Records the class of every page, in page order.",
  input_schema: z.toJSONSchema(classifySchema) as Anthropic.Tool.InputSchema,
};

/** Check every page because identity documents can occur anywhere in a scan. */
function pageBlocks(pages: ReportPage[], thumbnails?: string[]) {
  const compact = compactPageTexts(pages.map((page) => ("text" in page ? page.text : "")));
  const blocks: Anthropic.ContentBlockParam[] = [];
  for (const [index, page] of pages.entries()) {
    if ("text" in page) {
      const snippet = (compact[index] ?? "").replace(/\s+/g, " ").slice(0, snippetChars);
      blocks.push({ type: "text", text: `<page ${index + 1}>\n${snippet}\n</page>` });
      continue;
    }
    blocks.push(
      { type: "text", text: `Page ${index + 1} is an image:` },
      {
        type: "image",
        source: { type: "base64", media_type: "image/jpeg", data: thumbnails?.[index] ?? "" },
      },
    );
  }
  return blocks;
}

function classificationPrompt(count: number) {
  return `This file has ${count} pages. Classify each page with the classify_pages tool.`;
}

export function classificationAllowance(pages: ReportPage[], usage: StepUsage) {
  const allowance = stepUsage(usage.model);
  const blocks = pageBlocks(pages);
  blocks.push({ type: "text", text: classificationPrompt(pages.length) });
  addUnrecordedCall(allowance, toolRequest(classifyTool, classifySystem, blocks, usage));
  return allowance;
}

/** Retry count mismatches once and fail before storage to avoid retaining unclassified identity pages. */
export async function classifyPages(pages: ReportPage[], usage: StepUsage): Promise<PageClass[]> {
  const thumbnails: string[] = [];
  for (const [index, page] of pages.entries()) {
    if ("text" in page) continue;
    const thumbnail = await sharp(page.image)
      .resize(thumbnailPixels, thumbnailPixels, { fit: "inside", withoutEnlargement: true })
      .jpeg()
      .toBuffer();
    thumbnails[index] = thumbnail.toString("base64");
  }
  const blocks = pageBlocks(pages, thumbnails);
  const ask = classificationPrompt(pages.length);
  const result = await redraft(2, ask, async (text) => {
    const content = [...blocks, { type: "text" as const, text }];
    const input = await callTool(classifyTool, classifySystem, content, usage);
    const classes = classifySchema.safeParse(input).data?.pages;
    if (classes?.length === pages.length) return { value: classes };
    const feedback = classes
      ? `Your previous call gave ${classes.length} classes. Give exactly ${pages.length}.`
      : "Your previous call was not valid. Call classify_pages with one class per page.";
    return { feedback };
  });
  if (!result) throw new Error("Claude did not classify every page");
  return result;
}
