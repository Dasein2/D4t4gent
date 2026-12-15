import { extname } from "node:path";
import { crc32 } from "node:zlib";
import { resizeImage } from "@earendil-works/pi-coding-agent";
import { AppError } from "../errors.js";

const MAX_SIDE = 8192;
const MAX_PIXELS = 16_000_000;
const MAX_BYTES = 5 * 1024 * 1024;
const INVALID = "图片损坏或与文件扩展名不符，请重新导出 PNG、JPEG 或 WebP 图片。";
const STATIC_ONLY = "仅支持静态图片，请先将动图导出为单张图片。";

function check(valid: unknown, message = INVALID): asserts valid {
  if (!valid) throw new AppError("INVALID_INPUT", message);
}

// Check dimensions before handing the file to a decoder that allocates a pixel buffer.
function dimensions(width: number, height: number) {
  check(width > 0 && height > 0);
  check(width <= MAX_SIDE && height <= MAX_SIDE && width * height <= MAX_PIXELS,
    "图片过大，请将长边缩至 8192 像素以内，总像素不超过 1600 万。");
  return { width, height };
}

function png(bytes: Buffer) {
  check(bytes.length >= 33 && bytes.toString("hex", 0, 8) === "89504e470d0a1a0a");
  check(bytes.readUInt32BE(8) === 13 && bytes.toString("latin1", 12, 16) === "IHDR");
  const size = dimensions(bytes.readUInt32BE(16), bytes.readUInt32BE(20));
  let imageBytes = 0;
  for (let at = 8, chunks = 0; at + 12 <= bytes.length; chunks++) {
    const length = bytes.readUInt32BE(at);
    const type = bytes.toString("latin1", at + 4, at + 8);
    const end = at + 8 + length;
    check(chunks < 4096 && end + 4 <= bytes.length && (at === 8 || type !== "IHDR"));
    check(crc32(bytes.subarray(at + 4, end)) === bytes.readUInt32BE(end));
    check(type !== "acTL" && type !== "fcTL" && type !== "fdAT", STATIC_ONLY);
    if (type === "IDAT") imageBytes += length;
    if (type === "IEND") {
      check(length === 0 && imageBytes > 0 && end + 4 === bytes.length);
      return size;
    }
    at = end + 4;
  }
  throw new AppError("INVALID_INPUT", INVALID);
}

function jpeg(bytes: Buffer) {
  check(bytes.length >= 4 && bytes.readUInt16BE(0) === 0xffd8);
  let size, scanned = false;
  for (let at = 2, markers = 0; at < bytes.length; markers++) {
    check(markers < 4096 && bytes[at++] === 0xff);
    while (bytes[at] === 0xff) at++;
    const marker = bytes[at++];
    if (marker === 0xd9) {
      check(scanned && size && at === bytes.length);
      return size;
    }
    check(marker && marker !== 0xd8 && at + 2 <= bytes.length);
    const length = bytes.readUInt16BE(at);
    check(length >= 2 && at + length <= bytes.length);
    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      check(!size && length >= 8);
      size = dimensions(bytes.readUInt16BE(at + 5), bytes.readUInt16BE(at + 3));
    }
    at += length;
    if (marker === 0xda) {
      check(size && length >= 6);
      scanned = true;
      // Entropy data escapes FF as FF00 and may contain restart markers. Progressive
      // JPEGs can have further tables and scans before the final EOI.
      while (true) {
        at = bytes.indexOf(0xff, at);
        check(at >= 0 && at + 1 < bytes.length);
        const next = bytes[at + 1]!;
        if (next !== 0 && (next < 0xd0 || next > 0xd7)) break;
        at += 2;
      }
    }
  }
  throw new AppError("INVALID_INPUT", INVALID);
}

function webp(bytes: Buffer) {
  check(bytes.length >= 20 && bytes.toString("latin1", 0, 4) === "RIFF" &&
    bytes.readUInt32LE(4) === bytes.length - 8 && bytes.toString("latin1", 8, 12) === "WEBP");
  let canvas, size;
  for (let at = 12, chunks = 0; at < bytes.length; chunks++) {
    const start = at + 8;
    check(chunks < 4096 && start <= bytes.length);
    const type = bytes.toString("latin1", at, at + 4);
    const length = bytes.readUInt32LE(at + 4);
    const end = start + length + (length & 1);
    check(end <= bytes.length);
    check(type !== "ANIM" && type !== "ANMF", STATIC_ONLY);
    if (type === "VP8X") {
      check(at === 12 && length === 10);
      check(!(bytes[start]! & 2), STATIC_ONLY);
      canvas = dimensions(bytes.readUIntLE(start + 4, 3) + 1, bytes.readUIntLE(start + 7, 3) + 1);
    } else if (type === "VP8 ") {
      check(!size && length >= 10 && bytes.toString("hex", start + 3, start + 6) === "9d012a");
      size = dimensions(bytes.readUInt16LE(start + 6) & 0x3fff, bytes.readUInt16LE(start + 8) & 0x3fff);
    } else if (type === "VP8L") {
      check(!size && length >= 5 && bytes[start] === 0x2f);
      const bits = bytes.readUInt32LE(start + 1);
      size = dimensions((bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1);
    }
    at = end;
  }
  check(size && (!canvas || (size.width === canvas.width && size.height === canvas.height)));
  return size;
}

let decoding = 0;

export async function parseUploadImage(name: string, bytes: Buffer) {
  check(bytes.length <= MAX_BYTES, "单张图片不能超过 5 MB。");
  const ext = extname(name).toLowerCase();
  check(ext === ".png" || ext === ".jpeg" || ext === ".jpg" || ext === ".webp");
  const mimeType = ext === ".png" ? "image/png" : ext === ".webp" ? "image/webp" : "image/jpeg";
  const size = ext === ".png" ? png(bytes) : ext === ".webp" ? webp(bytes) : jpeg(bytes);

  // Require a full decode, even when valid headers and checksums accompany corrupt pixel data.
  // Pi's worker can return the original bytes after decoding. Its byte limit counts base64.
  check(decoding < 4, "正在处理其他图片，请稍后重试。");
  decoding++;
  try {
    const decoded = await resizeImage(bytes, mimeType, {
      maxWidth: MAX_SIDE, maxHeight: MAX_SIDE, maxBytes: Math.ceil(MAX_BYTES / 3) * 4 + 1,
    }).catch(() => null);
    // EXIF orientation may interchange the two axes.
    check(decoded && !decoded.wasResized && (
      (decoded.width === size.width && decoded.height === size.height) ||
      (decoded.width === size.height && decoded.height === size.width)));
    return { type: "image" as const, data: decoded.data, mimeType };
  } finally {
    decoding--;
  }
}
