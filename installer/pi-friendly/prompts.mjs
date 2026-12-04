/**
 * Тексты инструкций лежат отдельными markdown-файлами, а не строками в коде:
 * их правит человек, а не программист, и они большие.
 *
 *  - prompts/app-builder.md  — что делать в самом чате: спроектировать и собрать приложение;
 *  - prompts/interview.md    — как формулировать вопросы для формы перед стартом.
 */
import { readFileSync } from 'node:fs';

const CACHE = new Map();

export function readPrompt(name) {
  const key = String(name);
  if (CACHE.has(key)) return CACHE.get(key);
  let text = '';
  try {
    text = readFileSync(new URL('./prompts/' + key + '.md', import.meta.url), 'utf8').trim();
  } catch {
    // Файла нет (например, его не скопировали при установке) — пустой текст,
    // чтобы интерфейс работал, а не падал на импорте.
    text = '';
  }
  CACHE.set(key, text);
  return text;
}

/** Инструкция для чата: как построить приложение по ответам пользователя. */
export const appBuilderPrompt = () => readPrompt('app-builder');

/** Инструкция для генератора вопросов в форме брифа. */
export const interviewPrompt = () => readPrompt('interview');