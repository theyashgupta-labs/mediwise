import { isMarkedAsUntransferable } from "node:worker_threads";

export function releaseFileBytes(data: Uint8Array) {
  const { buffer } = data;
  if (
    buffer instanceof ArrayBuffer &&
    data.byteLength > 0 &&
    data.byteOffset === 0 &&
    data.byteLength === buffer.byteLength &&
    !isMarkedAsUntransferable(buffer) &&
    "transfer" in buffer &&
    typeof buffer.transfer === "function"
  ) {
    buffer.transfer(0);
  }
}
