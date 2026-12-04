// Images are what make a request weigh megabytes: pi keeps one image up to 4.5 MB of base64,
// and the model reads generated files back through `read`, so a handful of screenshots is
// larger than the whole conversation. Images are therefore shaped once, before their first
// send, and afterwards keep arriving byte for byte:
//   * every image is re-encoded down to a small width so a request stays a few hundred KB;
//   * an image that is already in the request is not attached a second time;
//   * when the request still grows past the budget, the oldest images are dropped by a cleanup
//     that runs rarely, not on every request.
// Shrinking is idempotent by construction (an image already inside the limit is left alone),
// and the decision for each image depends only on that image, never on how old it is now.

import { createHash } from "node:crypto";

export const DEFAULT_IMAGE_MAX_BASE64 = 350_000; // ~256 КБ картинки
export const DEFAULT_IMAGE_MAX_WIDTH = 1024;
export const DEFAULT_IMAGE_PLACEHOLDER =
  "[Изображение не отправляется повторно: в запросе остаются только последние картинки.]";
export const DUPLICATE_IMAGE_PLACEHOLDER = "[Это же изображение уже есть выше и повторно не прикладывается.]";

const MIN_IMAGE_MAX_BASE64 = 40_000;
const MAX_IMAGE_MAX_BASE64 = 4_000_000;

function integerFrom(variable, value, fallback, min, max) {
  const env = String(process.env[variable] ?? "").trim();
  const raw = Number(env !== "" ? env : value);
  if (Number.isInteger(raw) && raw >= min && raw <= max) return raw;
  return fallback;
}

export function imagePressSettings(prefs) {
  return {
    maxChars: integerFrom("PI_FRIENDLY_IMAGE_MAX", prefs?.imageMaxBase64, DEFAULT_IMAGE_MAX_BASE64, MIN_IMAGE_MAX_BASE64, MAX_IMAGE_MAX_BASE64),
    maxWidth: integerFrom("PI_FRIENDLY_IMAGE_WIDTH", prefs?.imageWidth, DEFAULT_IMAGE_MAX_WIDTH, 256, 2000),
  };
}

// Cheap, stable fingerprint: length plus both ends of the base64 payload. Hashing megabytes on
// every request would cost more than it saves, and real images never collide on this.
export function imageKey(data) {
  const text = String(data || "");
  return `${text.length}:${createHash("sha1").update(text.slice(0, 2048)).update(text.slice(-2048)).digest("base64")}`;
}

export function imageChars(messages) {
  let total = 0;
  for (const message of messages || []) {
    if (!Array.isArray(message?.content)) continue;
    for (const block of message.content) if (block?.type === "image" && typeof block.data === "string") total += block.data.length;
  }
  return total;
}

// Ordered image blocks, oldest first - the order the cleanup drops them in.
export function imageEntries(messages) {
  const entries = [];
  (messages || []).forEach((message, index) => {
    if (!Array.isArray(message?.content)) return;
    message.content.forEach((block, position) => {
      if (block?.type === "image" && typeof block.data === "string") entries.push({ index, position, chars: block.data.length });
    });
  });
  return entries;
}

export function dropImageEntries(messages, entries) {
  if (!Array.isArray(messages) || !entries?.length) return messages;
  const byMessage = new Map();
  for (const entry of entries) {
    if (!byMessage.has(entry.index)) byMessage.set(entry.index, new Set());
    byMessage.get(entry.index).add(entry.position);
  }
  const result = messages.slice();
  for (const [index, positions] of byMessage) {
    const message = messages[index];
    result[index] = {
      ...message,
      content: message.content.map((block, position) =>
        positions.has(position) && block?.type === "image" ? { type: "text", text: DEFAULT_IMAGE_PLACEHOLDER } : block,
      ),
    };
  }
  return result;
}

async function shrinkOnce(block, options) {
  const resize = options.resize;
  if (typeof resize !== "function") return null;
  let bytes;
  try {
    bytes = Buffer.from(block.data, "base64");
  } catch {
    return null;
  }
  const maxChars = options.maxChars;
  // The encoder may overshoot the byte limit; a second, tighter attempt keeps the result inside
  // the limit, which is what makes the size check in pressImages idempotent.
  for (const factor of [1, 0.7]) {
    let result;
    try {
      result = await resize(bytes, block.mimeType || "image/png", {
        maxWidth: options.maxWidth,
        maxHeight: options.maxWidth,
        maxBytes: Math.max(1, Math.floor((maxChars * 3 * factor) / 4)),
        jpegQuality: 80,
      });
    } catch {
      return null;
    }
    if (!result || typeof result.data !== "string") return null;
    if (result.data.length <= maxChars) {
      return { type: "image", data: result.data, mimeType: result.mimeType || block.mimeType || "image/jpeg" };
    }
  }
  return null;
}

// Shrinks oversized images and drops repeats. Async because re-encoding runs in a worker.
// Returns the original array when nothing changes; the input is never mutated.
export async function pressImages(messages, options = {}) {
  if (!Array.isArray(messages)) return messages;
  const maxChars = Number.isInteger(options.maxChars) && options.maxChars > 0 ? options.maxChars : DEFAULT_IMAGE_MAX_BASE64;
  const cache = options.cache;
  const seen = new Set();
  let changed = false;
  const result = messages.slice();

  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];
    if (!Array.isArray(message?.content)) continue;
    let contentChanged = false;
    const next = message.content.slice();
    for (let position = 0; position < next.length; position += 1) {
      const block = next[position];
      if (block?.type !== "image" || typeof block.data !== "string" || block.data.length === 0) continue;
      const key = imageKey(block.data);
      if (seen.has(key)) {
        next[position] = { type: "text", text: DUPLICATE_IMAGE_PLACEHOLDER };
        contentChanged = true;
        continue;
      }
      seen.add(key);
      if (block.data.length <= maxChars) continue;
      const cached = cache?.get?.(key);
      const shrunk = cached ?? (await shrinkOnce(block, { ...options, maxChars }));
      if (!shrunk) continue;
      if (!cached) cache?.set?.(key, shrunk);
      next[position] = shrunk;
      contentChanged = true;
    }
    if (contentChanged) {
      result[index] = { ...message, content: next };
      changed = true;
    }
  }
  return changed ? result : messages;
}