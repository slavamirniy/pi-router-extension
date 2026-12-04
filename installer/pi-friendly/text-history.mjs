// Tool output is capped only during a cleanup, never while a turn is running: a fresh result
// is what the model is working with right now. Pi already caps a single result (50 KB or 2000
// lines), so text alone never makes a request huge - but across a long turn the results add up,
// and the cleanup shortens the ones from finished turns to their first characters plus a note
// about where they came from. The note doubles as a marker: a shortened result ends with it,
// so the same text is never shortened twice and the request stays byte-identical between sends.

import { resolve } from "node:path";
import { shortenHead } from "./turn-history.mjs";

export const DEFAULT_TEXT_CAP_CHARS = 4000;

const BASH_TOOLS = new Set(["bash", "powershell", "shell"]);

export function textCapChars(prefs) {
  const env = String(process.env.PI_FRIENDLY_TEXT_CAP ?? "").trim();
  const raw = Number(env !== "" ? env : prefs?.textCap);
  if (Number.isInteger(raw) && raw >= 200 && raw <= 200_000) return raw;
  return DEFAULT_TEXT_CAP_CHARS;
}

function textBlocks(content) {
  if (!Array.isArray(content)) return [];
  return content.filter((block) => block?.type === "text" && typeof block.text === "string");
}

function toolArguments(messages) {
  const calls = new Map();
  for (const message of messages) {
    if (!Array.isArray(message?.content)) continue;
    for (const block of message.content) {
      if (block?.type === "toolCall" && typeof block.id === "string") calls.set(block.id, block.arguments || {});
    }
  }
  return calls;
}

function fullPath(value, cwd) {
  const raw = String(value || "").trim();
  if (!raw || !cwd) return raw;
  try {
    return resolve(cwd, raw);
  } catch {
    return raw;
  }
}

function command(value) {
  const text = String(value || "").replace(/\s+/g, " ").trim();
  return Array.from(text).slice(0, 200).join("");
}

function noteFor(message, args, cwd) {
  const tool = String(message.toolName || "").toLowerCase();
  if (message.role === "bashExecution" || BASH_TOOLS.has(tool)) {
    const text = command(args?.command || message.command);
    return text ? `выдача была сокращена, консольная команда: ${text}` : "выдача была сокращена";
  }
  const path = fullPath(args?.path || args?.file_path || args?.filePath, cwd);
  if (tool === "read") return path ? `выдача была сокращена, был прочитан файл ${path}` : "выдача была сокращена";
  if (tool === "write") return path ? `выдача была сокращена, был записан файл ${path}` : "выдача была сокращена";
  if (tool === "edit") return path ? `выдача была сокращена, был изменён файл ${path}` : "выдача была сокращена";
  return tool ? `выдача была сокращена (${message.toolName})` : "выдача была сокращена";
}

const alreadyShortened = (text, note) => text.endsWith(note);

// `limitIndex` protects everything from that message on (the running turn). Returns the original
// array when nothing changes; the input is never mutated.
export function capToolTexts(messages, options = {}) {
  if (!Array.isArray(messages)) return messages;
  const cap = Number.isInteger(options.capChars) && options.capChars > 0 ? options.capChars : DEFAULT_TEXT_CAP_CHARS;
  const cwd = typeof options.cwd === "string" ? options.cwd : "";
  const limit = Number.isInteger(options.limitIndex) ? options.limitIndex : messages.length;
  const calls = toolArguments(messages);
  let changed = false;
  const result = messages.slice();

  for (let index = 0; index < messages.length && index < limit; index += 1) {
    const message = messages[index];
    if (!message) continue;
    if (message.role === "bashExecution") {
      const output = typeof message.output === "string" ? message.output : "";
      if (Array.from(output).length <= cap) continue;
      const note = noteFor(message, undefined, cwd);
      if (alreadyShortened(output, note)) continue;
      result[index] = { ...message, output: shortenHead(output, cap, note) };
      changed = true;
      continue;
    }
    if (message.role !== "toolResult") continue;
    const blocks = textBlocks(message.content);
    if (!blocks.length) continue;
    const full = blocks.map((block) => block.text).join("\n");
    if (Array.from(full).length <= cap) continue;
    const note = noteFor(message, calls.get(message.toolCallId), cwd);
    if (alreadyShortened(full, note)) continue;
    const others = message.content.filter((block) => block?.type !== "text");
    result[index] = { ...message, content: [{ type: "text", text: shortenHead(full, cap, note) }, ...others] };
    changed = true;
  }
  return changed ? result : messages;
}