// 暗号化した中を流れるメッセージの形式（protobuf）。
// 項目の番号は Muse Gadget SDK（Apache-2.0）の linux/src/musegadget/noise/{envelope,framing}.py に合わせる。
import { concat } from "./noise";

const NONE = new Uint8Array();
const utf8 = (s: string) => new TextEncoder().encode(s);
const MAX_PART = 65_489;
const MAX_MESSAGE = 1024 * 1024;

type Value = string | number | boolean | Uint8Array;

function varint(value: number): Uint8Array {
  const out: number[] = [];
  let v = value;
  while (v > 127) {
    out.push((v % 128) | 128);
    v = Math.floor(v / 128);
  }
  return Uint8Array.from([...out, v]);
}

/** [番号, 値] を並べて1つのメッセージにする。空の値は省く。 */
export function encode(fields: [number, Value][]): Uint8Array {
  return concat(...fields.flatMap(([no, value]) => {
    if (typeof value === "number" || typeof value === "boolean") return value ? [varint(no * 8), varint(Number(value))] : [];
    const bytes = typeof value === "string" ? utf8(value) : value;
    return bytes.length ? [varint(no * 8 + 2), varint(bytes.length), bytes] : [];
  }));
}

/** 番号ごとに最後の値だけを取り出す（繰り返しの項目は使わない）。 */
export function decode(data: Uint8Array) {
  const values = new Map<number, bigint | Uint8Array>();
  let at = 0;
  const read = () => {
    let value = 0n;
    for (let shift = 0n; shift < 70n; shift += 7n) {
      const byte = data[at++];
      if (byte === undefined) break;
      value |= BigInt(byte & 127) << shift;
      if (byte < 128) return value;
    }
    throw new Error("Muse sent a malformed message");
  };
  while (at < data.length) {
    const tag = Number(read());
    const no = Math.floor(tag / 8);
    const type = tag % 8;
    if (type === 0) values.set(no, read());
    else {
      const size = type === 2 ? Number(read()) : type === 1 ? 8 : type === 5 ? 4 : NaN;
      if (!(at + size <= data.length)) throw new Error("Muse sent a malformed message");
      if (type === 2) values.set(no, data.subarray(at, at + size));
      at += size;
    }
  }
  return {
    has: (no: number) => values.has(no),
    bytes: (no: number) => { const v = values.get(no); return v instanceof Uint8Array ? v : NONE; },
    int: (no: number, fallback = 0n) => { const v = values.get(no); return typeof v === "bigint" ? v : fallback; },
  };
}

export type Service = "daemon" | "gadget";
const envelope = (service: Service, stream: number, kind: number, value: Uint8Array) =>
  encode([[1, service === "gadget" ? 6 : 0], [2, encode([[1, stream], [kind, value]])]]);

export const request = (service: Service, stream: number, path: string, headers: Record<string, string>, body = NONE, end = true) =>
  envelope(service, stream, 2, encode([
    [1, "POST"], [2, path],
    ...Object.entries(headers).map(([k, v]): [number, Value] => [3, encode([[1, k], [2, v]])]),
    [4, body], [5, end],
  ]));

export const bodyChunk = (service: Service, stream: number, data: Uint8Array) => envelope(service, stream, 4, encode([[1, data]]));

/** 大きいものは分けて送る。 */
export function split(message: Uint8Array): Uint8Array[] {
  const id = crypto.getRandomValues(new Uint32Array(1))[0]!;
  const count = Math.max(1, Math.ceil(message.length / MAX_PART));
  return Array.from({ length: count }, (_, i) => encode([[1, id], [2, i], [3, count], [4, message.subarray(i * MAX_PART, (i + 1) * MAX_PART)]]));
}

export interface Frame { stream: number; status?: number; body: Uint8Array; end: boolean; reset: boolean }

/** 分けて届いたものをつなぎ、応答として読む。 */
export class Receiver {
  private pending = new Map<bigint, Uint8Array[]>();

  push(part: Uint8Array): Frame | undefined {
    const p = decode(part);
    const id = p.int(1);
    const index = Number(p.int(2));
    const count = Number(p.int(3, 1n));
    if (count < 1 || count > 256 || index >= count) throw new Error("Muse sent a malformed message");
    const parts = this.pending.get(id) ?? [];
    parts[index] = p.bytes(4);
    this.pending.set(id, parts);
    let size = 0;
    for (const list of this.pending.values()) list.forEach((b) => (size += b.length));
    if (size > MAX_MESSAGE || this.pending.size > 16) throw new Error("Muse sent too much data");
    if (Object.keys(parts).length < count) return undefined;
    this.pending.delete(id);

    const frame = decode(decode(concat(...parts)).bytes(1));
    const stream = Number(frame.int(1));
    if (frame.has(3)) {
      const r = decode(frame.bytes(3));
      return { stream, status: Number(r.int(1)), body: r.bytes(3), end: r.int(4) !== 0n, reset: false };
    }
    const chunk = decode(frame.bytes(4));
    return { stream, body: chunk.bytes(1), end: chunk.int(2) !== 0n, reset: frame.has(5) };
  }
}

/** 端末の制御用ストリームは、長さ4バイト + JSON の並び。 */
export function controlMessage(value: unknown): Uint8Array {
  const json = utf8(JSON.stringify(value));
  const size = new Uint8Array(4);
  new DataView(size.buffer).setUint32(0, json.length, true);
  return concat(size, json);
}

export class ControlReader {
  private rest: Uint8Array<ArrayBuffer> = new Uint8Array();

  push(data: Uint8Array): Record<string, unknown>[] {
    this.rest = concat(this.rest, data);
    const out: Record<string, unknown>[] = [];
    while (this.rest.length >= 4) {
      const size = new DataView(this.rest.buffer).getUint32(0, true);
      if (size > MAX_MESSAGE) throw new Error("Muse sent too much data");
      if (this.rest.length < 4 + size) break;
      const json = new TextDecoder().decode(this.rest.subarray(4, 4 + size));
      this.rest = this.rest.slice(4 + size);
      const value: unknown = json ? JSON.parse(json) : null; // 空はつなぎ続けるための合図
      if (value && typeof value === "object") out.push(value as Record<string, unknown>);
    }
    return out;
  }
}
