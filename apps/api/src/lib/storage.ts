import { releaseFileBytes } from "./file-bytes.js";
import { supabase } from "./supabase.js";

export const reportsBucket = "reports";

const bucket = () => supabase.storage.from(reportsBucket);

/** Surface storage failures as bare 500s to hide provider details. */
function unwrap<T>({ data, error }: { data: T | null; error: Error | null }): T {
  if (error) throw error;
  return data as T;
}

export async function ensureReportsBucket() {
  const { data } = await supabase.storage.getBucket(reportsBucket);
  if (data) return;
  const { error } = await supabase.storage.createBucket(reportsBucket, { public: false });
  if (!error) return;
  const { data: existing } = await supabase.storage.getBucket(reportsBucket);
  if (!existing) throw error;
}

/** Returns a URL the client can PUT one file to, valid for 2 hours. */
export async function createSignedUploadUrl(path: string) {
  return unwrap(await bucket().createSignedUploadUrl(path));
}

const downloadUrlSeconds = 300;

/** Fix download expiry at five minutes so callers cannot extend access to health reports. */
export async function createSignedDownloadUrls<T extends { path: string; name: string }>(
  files: T[],
) {
  if (files.length === 0) return [];
  const signed = unwrap(
    await bucket().createSignedUrls(
      files.map((file) => file.path),
      downloadUrlSeconds,
    ),
  );
  return files.flatMap((file) => {
    const url = signed.find((row) => row.path === file.path && !row.error)?.signedUrl;
    return url ? [{ ...file, url: `${url}&download=${encodeURIComponent(file.name)}` }] : [];
  });
}

export async function list(prefix: string) {
  return unwrap(await bucket().list(prefix));
}

export async function remove(paths: string[]) {
  return unwrap(await bucket().remove(paths));
}

export async function upload(path: string, data: Buffer, contentType: string) {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(data);
      controller.close();
    },
  });
  return unwrap(
    await bucket().upload(path, body, {
      contentType,
      upsert: true,
      duplex: "half",
      headers: { "content-length": String(data.byteLength) },
    }),
  );
}

export async function download(path: string) {
  const stream: ReadableStream<Uint8Array> = unwrap(await bucket().download(path).asStream());
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(chunks);
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
    for (const chunk of chunks) releaseFileBytes(chunk);
  }
}

export async function readFileHeader(path: string) {
  const { signedUrl } = unwrap(await bucket().createSignedUrl(path, downloadUrlSeconds));
  const limit = 1024;
  const response = await fetch(signedUrl, {
    headers: { Range: `bytes=0-${limit - 1}` },
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error("Could not read the stored file header");
  }

  const reader = response.body.getReader();
  const header = Buffer.alloc(limit);
  let size = 0;
  try {
    while (size < limit) {
      const { done, value } = await reader.read();
      if (done) break;
      const bytes = value.subarray(0, limit - size);
      header.set(bytes, size);
      size += bytes.length;
    }
    return header.subarray(0, size);
  } finally {
    await reader.cancel();
  }
}
