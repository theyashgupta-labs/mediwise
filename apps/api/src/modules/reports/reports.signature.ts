const jpeg = Buffer.from([0xff, 0xd8, 0xff]);
const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export function matchesReportSignature(mime: string, header: Buffer) {
  switch (mime) {
    case "application/pdf":
      return header.subarray(0, 1024).includes("%PDF-");
    case "image/jpeg":
      return header.subarray(0, jpeg.length).equals(jpeg);
    case "image/png":
      return header.subarray(0, png.length).equals(png);
    case "image/webp":
      return (
        header.toString("latin1", 0, 4) === "RIFF" && header.toString("latin1", 8, 12) === "WEBP"
      );
    default:
      return false;
  }
}
