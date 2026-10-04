// RTDE client: Universal Robots' Real-Time Data Exchange, protocol version 2, on port 30004.
// The controller streams the variables we ask for at up to 500 Hz. Every packet is
// big-endian: uint16 size (header included), uint8 type, then the payload.

import { Socket } from "node:net";
import { EventEmitter } from "node:events";

export const RTDE_PORT = 30004;

/** Packet types: the ASCII code of each command letter. */
export const Kind = {
  ProtocolVersion: 86, // 'V'
  ControlVersion: 118, // 'v'
  TextMessage: 77, // 'M'
  Data: 85, // 'U'
  SetupOutputs: 79, // 'O'
  SetupInputs: 73, // 'I'
  Start: 83, // 'S'
  Pause: 80, // 'P'
} as const;
export type Kind = (typeof Kind)[keyof typeof Kind];

const SIZES: Record<string, number> = {
  BOOL: 1,
  UINT8: 1,
  UINT32: 4,
  INT32: 4,
  UINT64: 8,
  DOUBLE: 8,
  VECTOR3D: 24,
  VECTOR6D: 48,
  VECTOR6INT32: 24,
  VECTOR6UINT32: 24,
};

export type Value = number | boolean | bigint | number[];

export function packet(kind: Kind, payload: Buffer = Buffer.alloc(0)): Buffer {
  const head = Buffer.alloc(3);
  head.writeUInt16BE(payload.length + 3, 0);
  head.writeUInt8(kind, 2);
  return Buffer.concat([head, payload]);
}

/** Reads one value of an RTDE type at `at`. */
export function readValue(buf: Buffer, at: number, type: string): Value {
  switch (type) {
    case "BOOL":
      return buf.readUInt8(at) !== 0;
    case "UINT8":
      return buf.readUInt8(at);
    case "UINT32":
      return buf.readUInt32BE(at);
    case "INT32":
      return buf.readInt32BE(at);
    case "UINT64":
      return buf.readBigUInt64BE(at);
    case "DOUBLE":
      return buf.readDoubleBE(at);
    case "VECTOR3D":
    case "VECTOR6D":
      return Array.from({ length: SIZES[type] / 8 }, (_, i) => buf.readDoubleBE(at + i * 8));
    case "VECTOR6INT32":
      return Array.from({ length: 6 }, (_, i) => buf.readInt32BE(at + i * 4));
    case "VECTOR6UINT32":
      return Array.from({ length: 6 }, (_, i) => buf.readUInt32BE(at + i * 4));
    default:
      throw new Error(`unsupported RTDE type ${type}`);
  }
}

/** Splits a byte stream into whole packets; keeps any partial tail for next time. */
export class Framer {
  private pending: Buffer = Buffer.alloc(0);

  push(chunk: Buffer | string): { kind: number; payload: Buffer }[] {
    const bytes = typeof chunk === "string" ? Buffer.from(chunk, "binary") : chunk;
    this.pending = this.pending.length ? Buffer.concat([this.pending, bytes]) : bytes;
    const out: { kind: number; payload: Buffer }[] = [];
    while (this.pending.length >= 3) {
      const size = this.pending.readUInt16BE(0);
      if (size < 3) throw new Error(`bad RTDE packet size ${size}`);
      if (this.pending.length < size) break;
      out.push({ kind: this.pending.readUInt8(2), payload: this.pending.subarray(3, size) });
      this.pending = this.pending.subarray(size);
    }
    return out;
  }
}

export interface RtdeEvents {
  data: [Record<string, Value>];
  message: [{ text: string; source: string; level: number }];
  close: [];
  error: [Error];
}

export class Rtde extends EventEmitter<RtdeEvents> {
  private socket = new Socket();
  private framer = new Framer();
  private waiting: { kind: number; resolve: (p: Buffer) => void }[] = [];
  private recipe: { id: number; names: string[]; types: string[] } | null = null;

  private readonly host: string;
  private readonly port: number;

  constructor(host: string, port = RTDE_PORT) {
    super();
    this.host = host;
    this.port = port;
    this.socket.setNoDelay(true);
    this.socket.on("data", (chunk) => {
      let packets;
      try {
        packets = this.framer.push(chunk);
      } catch (e) {
        this.emit("error", e as Error);
        this.socket.destroy();
        return;
      }
      for (const p of packets) this.handle(p.kind, p.payload);
    });
    this.socket.on("close", () => this.emit("close"));
    this.socket.on("error", (e) => this.emit("error", e));
  }

  async connect(timeoutMs = 5000): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`RTDE: no answer from ${this.host}:${this.port}`)), timeoutMs);
      this.socket.once("error", (e) => {
        clearTimeout(timer);
        reject(e);
      });
      this.socket.connect(this.port, this.host, () => {
        clearTimeout(timer);
        resolve();
      });
    });
    const v = Buffer.alloc(2);
    v.writeUInt16BE(2);
    const ok = await this.request(Kind.ProtocolVersion, v);
    if (ok.readUInt8(0) !== 1) throw new Error("RTDE: controller refused protocol version 2");
  }

  /** Controller software version, e.g. "5.15.0.123". */
  async controlVersion(): Promise<string> {
    const p = await this.request(Kind.ControlVersion);
    return [0, 4, 8, 12].map((o) => p.readUInt32BE(o)).join(".");
  }

  /** Asks for these output variables at `hz`. Fails if the controller doesn't know one. */
  async setupOutputs(names: string[], hz = 125): Promise<void> {
    const freq = Buffer.alloc(8);
    freq.writeDoubleBE(hz);
    const reply = await this.request(Kind.SetupOutputs, Buffer.concat([freq, Buffer.from(names.join(","), "ascii")]));
    const id = reply.readUInt8(0);
    const types = reply.subarray(1).toString("ascii").split(",");
    const missing = names.filter((_, i) => types[i] === "NOT_FOUND" || types[i] === "IN_USE");
    if (id === 0 || missing.length) throw new Error(`RTDE: output setup failed for ${missing.join(", ") || "recipe"}`);
    this.recipe = { id, names, types };
  }

  /** Declares input variables we'll write. Returns the recipe id to send them with. */
  async setupInputs(names: string[]): Promise<{ id: number; types: string[] }> {
    const reply = await this.request(Kind.SetupInputs, Buffer.from(names.join(","), "ascii"));
    const id = reply.readUInt8(0);
    const types = reply.subarray(1).toString("ascii").split(",");
    const bad = names.filter((_, i) => types[i] === "NOT_FOUND" || types[i] === "IN_USE");
    if (id === 0 || bad.length) throw new Error(`RTDE: input setup failed for ${bad.join(", ") || "recipe"}`);
    return { id, types };
  }

  /** Writes one input recipe's values (BOOL, UINT8, INT32, UINT32 or DOUBLE). */
  sendInputs(recipe: { id: number; types: string[] }, values: (number | boolean)[]): void {
    const parts: Buffer[] = [Buffer.from([recipe.id])];
    recipe.types.forEach((type, i) => {
      const v = values[i];
      const b = Buffer.alloc(SIZES[type]);
      if (type === "BOOL" || type === "UINT8") b.writeUInt8(Number(v), 0);
      else if (type === "INT32") b.writeInt32BE(Number(v), 0);
      else if (type === "UINT32") b.writeUInt32BE(Number(v), 0);
      else if (type === "DOUBLE") b.writeDoubleBE(Number(v), 0);
      else throw new Error(`RTDE: can't write ${type}`);
      parts.push(b);
    });
    this.socket.write(packet(Kind.Data, Buffer.concat(parts)));
  }

  async start(): Promise<void> {
    const ok = await this.request(Kind.Start);
    if (ok.readUInt8(0) !== 1) throw new Error("RTDE: controller refused to start streaming");
  }

  close(): void {
    this.socket.end();
    this.socket.destroy();
  }

  private request(kind: Kind, payload?: Buffer): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`RTDE: no reply to request ${String.fromCharCode(kind)}`)), 5000);
      this.waiting.push({
        kind,
        resolve: (p) => {
          clearTimeout(timer);
          resolve(p);
        },
      });
      this.socket.write(packet(kind, payload));
    });
  }

  private handle(kind: number, payload: Buffer): void {
    if (kind === Kind.Data && this.recipe && payload.readUInt8(0) === this.recipe.id) {
      const out: Record<string, Value> = {};
      let at = 1;
      this.recipe.names.forEach((name, i) => {
        const type = this.recipe!.types[i];
        out[name] = readValue(payload, at, type);
        at += SIZES[type];
      });
      this.emit("data", out);
      return;
    }
    if (kind === Kind.TextMessage) {
      const n = payload.readUInt8(0);
      const text = payload.subarray(1, 1 + n).toString("utf8");
      const m = payload.readUInt8(1 + n);
      const source = payload.subarray(2 + n, 2 + n + m).toString("utf8");
      this.emit("message", { text, source, level: payload.readUInt8(2 + n + m) });
      return;
    }
    const i = this.waiting.findIndex((w) => w.kind === kind);
    if (i >= 0) this.waiting.splice(i, 1)[0].resolve(payload);
  }
}
