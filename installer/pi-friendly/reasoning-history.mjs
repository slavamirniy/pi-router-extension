// Reasoning travels to the model as the provider sent it. Trimming it is off by default: the
// model keeps its own train of thought between the steps of a turn, and the payload cost is
// small next to images. When it is enabled (`PI_FRIENDLY_REASONING_TRIM=1`) the decision is
// made once per message, before its first send, so already sent messages keep arriving byte
// for byte and the provider's prompt cache stays warm. The cleanup step can also drop reasoning
// from finished turns, but only when a request grows past its budget.

export const DEFAULT_REASONING_TRIM = false;
export const DEFAULT_REASONING_KEEP_RECENT = 0;

export const REASONING_NOTE = "[Размышление этого хода не отправляется повторно.]";

const thinkingOf = (message) =>
  (Array.isArray(message?.content) ? message.content : []).filter((block) => block?.type === "thinking");

const hasThinking = (message) => thinkingOf(message).some((block) => String(block.thinking || "").trim());

function booleanSetting(variable, value, fallback) {
  const env = String(process.env[variable] ?? "").trim().toLowerCase();
  if (env === "1" || env === "true" || env === "on") return true;
  if (env === "0" || env === "false" || env === "off") return false;
  if (env !== "") return fallback;
  return typeof value === "boolean" ? value : fallback;
}

export function reasoningTrimEnabled(prefs) {
  return booleanSetting("PI_FRIENDLY_REASONING_TRIM", prefs?.reasoningTrim, DEFAULT_REASONING_TRIM);
}

export function reasoningKeepRecent(prefs) {
  const env = String(process.env.PI_FRIENDLY_REASONING_KEEP ?? "").trim();
  const raw = Number(env !== "" ? env : prefs?.reasoningKeep);
  if (Number.isInteger(raw) && raw >= 0 && raw <= 50) return raw;
  return DEFAULT_REASONING_KEEP_RECENT;
}

// Drops thinking blocks from the newest `keepRecent`-exempt messages. Returns the original array
// when nothing changes; the input is never mutated.
export function pressReasoning(messages, options = {}) {
  if (!Array.isArray(messages)) return messages;
  // Anthropic replays signed thinking blocks verbatim; touching them breaks the request.
  if (options.strictSignatures === true) return messages;
  const keep = Number.isInteger(options.keepRecent) && options.keepRecent >= 0 ? options.keepRecent : DEFAULT_REASONING_KEEP_RECENT;

  let skip = keep;
  let changed = false;
  const result = messages.slice();

  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role !== "assistant" || !Array.isArray(message.content)) continue;
    if (!hasThinking(message)) continue;
    if (skip > 0) {
      skip -= 1;
      continue;
    }
    const content = [];
    let dropped = 0;
    for (const block of message.content) {
      if (block?.type === "thinking") {
        dropped += 1;
        continue;
      }
      content.push(block);
    }
    if (!dropped) continue;
    if (content.length === 0) content.push({ type: "text", text: REASONING_NOTE });
    result[index] = { ...message, content };
    changed = true;
  }
  return changed ? result : messages;
}

// Cleanup step: drops reasoning from the finished turns, oldest first, until `enough` reports
// that the request is small enough again. The running turn is never touched.
export function dropOldReasoning(messages, options = {}) {
  if (!Array.isArray(messages)) return messages;
  if (options.strictSignatures === true) return messages;
  const limit = Number.isInteger(options.limitIndex) ? options.limitIndex : messages.length;
  const enough = typeof options.enough === "function" ? options.enough : () => false;
  let changed = false;
  const result = messages.slice();
  for (let index = 0; index < messages.length && index < limit; index += 1) {
    const message = messages[index];
    if (message?.role !== "assistant" || !Array.isArray(message.content)) continue;
    if (!hasThinking(message)) continue;
    if (enough()) break;
    const content = [];
    for (const block of message.content) {
      if (block?.type === "thinking") continue;
      content.push(block);
    }
    if (content.length === 0) content.push({ type: "text", text: REASONING_NOTE });
    result[index] = { ...message, content };
    changed = true;
  }
  return changed ? result : messages;
}