/// <reference lib="webworker" />
/**
 * Web Worker host: runs the NOVA engine off the main thread so many files can be processed in
 * parallel (one worker per CPU core). Files never leave the browser.
 */
import { compress, decompress, type ArchiveInfo, type CompressEvent, type CompressReport, type Level } from "./archive";

export type WorkerRequest =
  | { id: number; type: "compress"; buffer: ArrayBuffer; name?: string; level: Level; verify: boolean }
  | { id: number; type: "decompress"; buffer: ArrayBuffer };

export type WorkerResponse =
  | { id: number; type: "event"; event: CompressEvent }
  | { id: number; type: "progress"; fraction: number }
  | { id: number; type: "compressed"; archive: ArrayBuffer; report: CompressReport }
  | { id: number; type: "decompressed"; data: ArrayBuffer; info: ArchiveInfo; ms: number }
  | { id: number; type: "error"; message: string };

const ctx = self as unknown as DedicatedWorkerGlobalScope;

ctx.onmessage = (ev: MessageEvent<WorkerRequest>) => {
  const msg = ev.data;
  try {
    if (msg.type === "compress") {
      const { archive, report } = compress(new Uint8Array(msg.buffer), {
        level: msg.level,
        name: msg.name,
        verify: msg.verify,
        onEvent: (event) => ctx.postMessage({ id: msg.id, type: "event", event } satisfies WorkerResponse),
      });
      const buf = archive.buffer.slice(archive.byteOffset, archive.byteOffset + archive.byteLength) as ArrayBuffer;
      ctx.postMessage({ id: msg.id, type: "compressed", archive: buf, report } satisfies WorkerResponse, [buf]);
    } else {
      const t = performance.now();
      const { data, info } = decompress(new Uint8Array(msg.buffer), (fraction) =>
        ctx.postMessage({ id: msg.id, type: "progress", fraction } satisfies WorkerResponse),
      );
      const buf = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer;
      ctx.postMessage({ id: msg.id, type: "decompressed", data: buf, info, ms: performance.now() - t } satisfies WorkerResponse, [buf]);
    }
  } catch (e) {
    ctx.postMessage({ id: msg.id, type: "error", message: e instanceof Error ? e.message : String(e) } satisfies WorkerResponse);
  }
};
