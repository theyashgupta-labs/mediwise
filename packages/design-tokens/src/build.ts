import { fileURLToPath } from "node:url";
import StyleDictionary from "style-dictionary";
import { cssFormat } from "./formats.ts";

const packageRoot = fileURLToPath(new URL("..", import.meta.url));

/**
 * Creates the Style Dictionary that turns `tokens/*.json` into `build/tokens.css`.
 */
export async function createDictionary(source = [`${packageRoot}tokens/**/*.json`]) {
  const dictionary = new StyleDictionary({
    source,
    log: { verbosity: "silent", warnings: "disabled" },
    platforms: {
      css: {
        buildPath: `${packageRoot}build/`,
        files: [{ destination: "tokens.css", format: "mediwise/css" }],
      },
    },
  });
  dictionary.registerFormat({
    name: "mediwise/css",
    format: ({ dictionary: { allTokens } }) => cssFormat(allTokens),
  });
  await dictionary.hasInitialized;
  if (!dictionary.allTokens.length) throw new Error("No design tokens found.");
  return dictionary;
}

if (import.meta.main) await (await createDictionary()).buildAllPlatforms();
