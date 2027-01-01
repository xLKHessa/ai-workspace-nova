/**
 * Browser worker pool: N engines in parallel, FIFO queue, per-job progress callbacks.
 * (Client-side only - it creates Web Workers.)
 */
import type { ArchiveInfo, CompressEvent, CompressReport, Level } from "./archive";
import type { WorkerRequest, WorkerResponse } from "./worker";
import NovaWorker from "./worker?worker&inline";

export type JobResult =
  | { type: "compressed"; archive: Uint8Array; report: CompressReport }
  | { type: "decompressed"; data: Uint8Array; info: ArchiveInfo; ms: number };

export type JobSpec =
  | { type: "compress"; data: Uint8Array; name?: string; level: Level; verify: boolean }
  | { type: "decompress"; data: Uint8Array };

interface Pending {
  spec: JobSpec;
  resolve: (r: JobResult) => void;
  reject: (e: Error) => void;
  onProgress?: (fraction: number, message: string) => void;
}

export class NovaPool {
  private workers: Worker[] = [];
  private idle: Worker[] = [];
  private queue: { id: number; p: Pending }[] = [];
  private running = new Map<number, { w: Worker; p: Pending }>();
  private nextId = 1;
  private dead = false;

  constructor(readonly size: number) {
    for (let i = 0; i < size; i++) this.spawn();
  }

  private spawn() {
    const w: Worker = new NovaWorker();
    w.onmessage = (ev: MessageEvent<WorkerResponse>) => this.onMessage(w, ev.data);
    w.onerror = (ev) => this.fail(w, new Error(ev.message || "Worker crashed (file may be too large for this device)"));
    this.workers.push(w);
    this.idle.push(w);
  }

  run(spec: JobSpec, onProgress?: Pending["onProgress"]): Promise<JobResult> {
    return new Promise((resolve, reject) => {
      if (this.dead) return reject(new Error("Pool terminated"));
      this.queue.push({ id: this.nextId++, p: { spec, resolve, reject, onProgress } });
      this.pump();
    });
  }

  private pump() {
    while (this.idle.length && this.queue.length) {
      const w = this.idle.pop()!;
      const job = this.queue.shift()!;
      this.running.set(job.id, { w, p: job.p });
      const buf = job.p.spec.data.slice().buffer as ArrayBuffer;
      const req: WorkerRequest =
        job.p.spec.type === "compress"
          ? { id: job.id, type: "compress", buffer: buf, name: job.p.spec.name, level: job.p.spec.level, verify: job.p.spec.verify }
          : { id: job.id, type: "decompress", buffer: buf };
      w.postMessage(req, [buf]);
    }
  }

  private onMessage(w: Worker, m: WorkerResponse) {
    const job = this.running.get(m.id);
    if (!job) return;
    if (m.type === "event") {
      const e: CompressEvent = m.event;
      job.p.onProgress?.(e.fraction ?? 0, e.message);
      return;
    }
    if (m.type === "progress") {
      job.p.onProgress?.(m.fraction, "Decoding");
      return;
    }
    this.running.delete(m.id);
    this.idle.push(w);
    if (m.type === "error") job.p.reject(new Error(m.message));
    else if (m.type === "compressed") job.p.resolve({ type: "compressed", archive: new Uint8Array(m.archive), report: m.report });
    else job.p.resolve({ type: "decompressed", data: new Uint8Array(m.data), info: m.info, ms: m.ms });
    this.pump();
  }

  private fail(w: Worker, err: Error) {
    for (const [id, j] of this.running) {
      if (j.w === w) {
        this.running.delete(id);
        j.p.reject(err);
      }
    }
    // replace the dead worker so queued jobs do not stall
    w.terminate();
    this.workers = this.workers.filter((x) => x !== w);
    this.idle = this.idle.filter((x) => x !== w);
    if (!this.dead) {
      this.spawn();
      this.pump();
    }
  }

  terminate() {
    this.dead = true;
    for (const w of this.workers) w.terminate();
    for (const j of this.queue) j.p.reject(new Error("Cancelled"));
    for (const j of this.running.values()) j.p.reject(new Error("Cancelled"));
    this.queue = [];
    this.running.clear();
  }
}
