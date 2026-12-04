// Shaping the model context for every request, in two steps.
//
// 1. Press, every request: reasoning is dropped and oversized images are re-encoded down. Both
//    decisions depend only on the message itself, so a message that was already sent keeps
//    arriving as exactly the same bytes. That is what keeps the provider's prompt cache warm.
//
// 2. Cleanup, rarely: only when the request as a whole grows past the budget. It shortens tool
//    output from finished turns and drops the oldest images until the request is back under the
//    target, which leaves a wide margin before the next cleanup. A cleanup is the only moment
//    an already sent message changes, so it costs one cache miss instead of one per turn.

import { currentTurnStart } from "./turn-history.mjs";
import { capToolTexts, DEFAULT_TEXT_CAP_CHARS } from "./text-history.mjs";
import { pressReasoning, dropOldReasoning, DEFAULT_REASONING_KEEP_RECENT } from "./reasoning-history.mjs";
import {
  imageEntries,
  dropImageEntries,
  imagePressSettings,
  pressImages,
  DEFAULT_IMAGE_MAX_BASE64,
  DEFAULT_IMAGE_MAX_WIDTH,
} from "./image-history.mjs";

export const DEFAULT_REQUEST_BUDGET_CHARS = 3_500_000; // ~3.3 МБ тела запроса
export const DEFAULT_REQUEST_TARGET_CHARS = 1_200_000; // ~1.1 МБ после уборки
export const DEFAULT_IMAGE_CACHE_ENTRIES = 64;

const MB = 1_000_000;

function megabytes(variable, value, fallback, min, max) {
  const env = String(process.env[variable] ?? "").trim();
  const raw = Number(env !== "" ? env : value);
  if (Number.isFinite(raw) && raw >= min && raw <= max) return Math.round(raw * MB);
  return fallback;
}

export function requestSizeSettings(prefs) {
  const budget = megabytes("PI_FRIENDLY_REQUEST_BUDGET", prefs?.requestBudgetMb, DEFAULT_REQUEST_BUDGET_CHARS, 0.2, 64);
  const target = megabytes("PI_FRIENDLY_REQUEST_TARGET", prefs?.requestTargetMb, DEFAULT_REQUEST_TARGET_CHARS, 0.1, 64);
  return { budget, target: Math.min(target, budget) };
}

// Rough size of what actually travels: block payloads dominate, JSON scaffolding does not.
export function messageChars(messages) {
  let total = 0;
  for (const message of messages || []) {
    if (!message) continue;
    if (typeof message.output === "string") total += message.output.length;
    if (!Array.isArray(message.content)) {
      if (typeof message.content === "string") total += message.content.length;
      continue;
    }
    for (const block of message.content) {
      if (!block) continue;
      if (typeof block.text === "string") total += block.text.length;
      else if (typeof block.thinking === "string") total += block.thinking.length;
      else if (typeof block.data === "string") total += block.data.length;
      else if (block.type === "toolCall") total += JSON.stringify(block.arguments || {}).length;
    }
  }
  return total;
}

// One cleanup: finished turns lose their long tool output, then their reasoning, then the oldest
// images go, oldest first, until the request fits the target. The running turn keeps its tool
// output: the model is still working with it.
export function evictOversize(messages, options = {}) {
  if (!Array.isArray(messages)) return messages;
  const budget = Number.isInteger(options.budget) && options.budget > 0 ? options.budget : DEFAULT_REQUEST_BUDGET_CHARS;
  const target = Number.isInteger(options.target) && options.target > 0 ? Math.min(options.target, budget) : Math.min(DEFAULT_REQUEST_TARGET_CHARS, budget);
  if (messageChars(messages) <= budget) return messages;

  const turnStart = currentTurnStart(messages);
  let current = capToolTexts(messages, {
    capChars: Number.isInteger(options.capChars) ? options.capChars : DEFAULT_TEXT_CAP_CHARS,
    cwd: typeof options.cwd === "string" ? options.cwd : "",
    limitIndex: turnStart,
  });

  let total = messageChars(current);
  if (total <= target) return current;

  current = dropOldReasoning(current, {
    limitIndex: turnStart,
    strictSignatures: options.strictSignatures === true,
    enough: () => total <= target,
  });
  total = messageChars(current);
  if (total <= target) return current;

  const dropped = [];
  for (const entry of imageEntries(current)) {
    if (total <= target) break;
    dropped.push(entry);
    total -= entry.chars;
  }
  if (dropped.length) current = dropImageEntries(current, dropped);
  return current;
}

function createImageCache(limit) {
  const entries = new Map();
  return {
    get(key) {
      if (!entries.has(key)) return undefined;
      const value = entries.get(key);
      entries.delete(key);
      entries.set(key, value);
      return value;
    },
    set(key, value) {
      entries.set(key, value);
      while (entries.size > limit) entries.delete(entries.keys().next().value);
    },
    clear() {
      entries.clear();
    },
  };
}

// `settings` returns the current limits, `resize` is the pi image resizer (injected so the module
// stays testable without the pi package).
export function createRequestShaper(options = {}) {
  const readSettings = typeof options.settings === "function" ? options.settings : () => ({});
  const resize = typeof options.resize === "function" ? options.resize : undefined;
  const cache = createImageCache(Number.isInteger(options.imageCacheEntries) ? options.imageCacheEntries : DEFAULT_IMAGE_CACHE_ENTRIES);

  async function shape(messages, context = {}) {
    if (!Array.isArray(messages)) return messages;
    const settings = readSettings() || {};
    const reasoned = settings.reasoningTrim === true
      ? pressReasoning(messages, {
          keepRecent: Number.isInteger(settings.reasoningKeep) ? settings.reasoningKeep : DEFAULT_REASONING_KEEP_RECENT,
          strictSignatures: context.strictSignatures === true,
        })
      : messages;
    const pressed = await pressImages(reasoned, {
      maxChars: Number.isInteger(settings.imageMaxChars) ? settings.imageMaxChars : DEFAULT_IMAGE_MAX_BASE64,
      maxWidth: Number.isInteger(settings.imageMaxWidth) ? settings.imageMaxWidth : DEFAULT_IMAGE_MAX_WIDTH,
      resize,
      cache,
    });
    return evictOversize(pressed, {
      budget: settings.requestBudget,
      target: settings.requestTarget,
      capChars: Number.isInteger(settings.textCap) ? settings.textCap : DEFAULT_TEXT_CAP_CHARS,
      cwd: typeof context.cwd === "string" ? context.cwd : "",
      strictSignatures: context.strictSignatures === true,
    });
  }

  return { shape, clearCache: () => cache.clear() };
}