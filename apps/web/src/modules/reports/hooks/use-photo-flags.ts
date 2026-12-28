import { useEffect, useRef, useState } from "react";
import { fileKind } from "../config/files";
import { checkSize, photoFlags, type PhotoFlags } from "../config/photo-check";

/**
 * Draws a photo on a canvas at check size and flags it.
 *
 * @remarks
 * High smoothing makes the canvas average the pixels it drops, as the calibration resize did.
 */
async function readPhotoFlags(file: File) {
  const bitmap = await createImageBitmap(file);
  const { width, height } = bitmap;
  const size = checkSize(width, height);
  const canvas = document.createElement("canvas");
  canvas.width = size.width;
  canvas.height = size.height;
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (!context) throw new Error("No canvas");
  context.imageSmoothingQuality = "high";
  context.drawImage(bitmap, 0, 0, size.width, size.height);
  bitmap.close();
  const { data } = context.getImageData(0, 0, size.width, size.height);
  const grey = new Uint8ClampedArray(size.width * size.height);
  for (let i = 0; i < grey.length; i++)
    grey[i] =
      0.299 * (data[i * 4] ?? 0) + 0.587 * (data[i * 4 + 1] ?? 0) + 0.114 * (data[i * 4 + 2] ?? 0);
  return photoFlags(width, height, grey);
}

function photoKey(file: File) {
  const kind = fileKind(file.name, file.type);
  if (kind === "pdf" || kind === "heic") return;
  return `${file.name}:${file.size}:${file.lastModified}`;
}

/**
 * Checks each selected JPG, PNG or WebP photo in the browser and returns its flags, in file order.
 *
 * @remarks
 * PDF and HEIC files get no flags, because Chrome cannot draw HEIC. A photo the browser cannot decode gets none.
 */
export function usePhotoFlags(files: File[]) {
  const [flags, setFlags] = useState<Record<string, PhotoFlags>>({});
  const started = useRef(new Set<string>());

  useEffect(() => {
    const keys = started.current;
    for (const file of files) {
      const key = photoKey(file);
      if (!key || keys.has(key)) continue;
      keys.add(key);
      void readPhotoFlags(file).then(
        (value) => setFlags((previous) => ({ ...previous, [key]: value })),
        () => keys.delete(key),
      );
    }
  }, [files]);

  return files.map((file) => {
    const key = photoKey(file);
    return key ? flags[key] : undefined;
  });
}
