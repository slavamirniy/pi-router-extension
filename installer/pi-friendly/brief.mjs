/**
 * Бриф перед стартом работы: вопросы придумывает модель, а не список в коде.
 *
 * Пользователь описывает задачу своими словами, модель возвращает блок вопросов
 * (один вариант — радиокнопки, несколько — галочки, свободный ввод — текст).
 * После ответов модель либо задаёт следующий блок, либо говорит «готово».
 * В чат уходит инструкция app-builder.md плюс описание и все ответы.
 */
import { interviewPrompt } from './prompts.mjs';

// Один круг: пользователь отвечает на 4–5 вопросов с вариантами и сразу уходит в работу.
// Второй круг — это ещё один запрос к модели и ещё один экран ожидания: чаще всего он
// нужен только для вопросов, которые повторяют первый блок.
export const MAX_ROUNDS = 1;
export const MAX_QUESTIONS = 5;
export const MAX_OPTIONS = 5;
export const MAX_DESCRIPTION = 4000;

const TYPES = new Set(['single', 'multi', 'text']);

const clip = (value, limit) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, limit);

/** Идентификатор вопроса: латиница/цифры, иначе — q1, q2, … */
function questionId(raw, index, taken) {
  const base = String(raw ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '')
    .slice(0, 32);
  const start = base || 'q' + (index + 1);
  let id = start;
  let suffix = 2;
  while (taken.has(id)) id = start + '_' + suffix++;
  taken.add(id);
  return id;
}

function normalizeQuestion(raw, index, taken) {
  const text = clip(raw?.text, 300);
  if (!text) return null;
  const asked = String(raw?.type || '').trim().toLowerCase();
  let type = TYPES.has(asked) ? asked : Array.isArray(raw?.options) && raw.options.length ? 'single' : 'text';
  const options = [];
  if (type !== 'text') {
    for (const option of Array.isArray(raw?.options) ? raw.options : []) {
      const label = clip(option, 120);
      if (label && !options.includes(label)) options.push(label);
      if (options.length >= MAX_OPTIONS) break;
    }
    // Выбор без вариантов превращается в свободный ответ, а не в пустой список.
    if (options.length < 2) type = 'text';
  }
  return {
    id: questionId(raw?.id, index, taken),
    text,
    type,
    options: type === 'text' ? [] : options,
    placeholder: clip(raw?.placeholder, 160),
    allowOther: raw?.allowOther === undefined ? type !== 'text' : Boolean(raw.allowOther),
  };
}

/** Достаём JSON даже если модель добавила markdown-обёртку или текст вокруг. */
function extractJson(raw) {
  const text = String(raw ?? '').replace(/\r/g, '');
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  const candidates = [];
  if (fenced) candidates.push(fenced[1]);
  candidates.push(text);
  for (const candidate of candidates) {
    const start = candidate.indexOf('{');
    const end = candidate.lastIndexOf('}');
    if (start < 0 || end <= start) continue;
    try {
      return JSON.parse(candidate.slice(start, end + 1));
    } catch {
      // пробуем следующий кандидат
    }
  }
  return null;
}

/**
 * Разбор ответа модели. Мусор и усечённые записи отбрасываются: список вопросов
 * приходит из сети, и один испорченный элемент не должен ломать форму.
 */
export function parseBriefPlan(raw) {
  const data = typeof raw === 'string' ? extractJson(raw) : raw;
  if (!data || typeof data !== 'object') throw new Error('Модель вернула не JSON.');
  const taken = new Set();
  const questions = [];
  for (const item of Array.isArray(data.questions) ? data.questions : []) {
    const question = normalizeQuestion(item, questions.length, taken);
    if (!question) continue;
    questions.push(question);
    if (questions.length >= MAX_QUESTIONS) break;
  }
  const asked = String(data.status || '').trim().toLowerCase();
  // Пустой список вопросов — это тоже «готово»: спрашивать нечего.
  const status = asked === 'ready' || !questions.length ? 'ready' : 'questions';
  return {
    status,
    note: clip(data.note, 300),
    questions: status === 'ready' ? [] : questions,
  };
}

/**
 * Текст вопроса в нормальном виде: без регистра, пунктуации и лишних пробелов.
 * По нему сравниваем вопросы, чтобы модель не задавала одно и то же дважды.
 */
export function normalizeQuestionText(text) {
  return String(text ?? '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Убирает вопросы, которые уже задавали: и точные повторы, и переформулировки
 * с тем же набором слов. Модель иногда возвращает тот же вопрос во втором круге.
 */
export function dropAskedQuestions(questions, asked = []) {
  const seen = new Set((Array.isArray(asked) ? asked : []).map(normalizeQuestionText).filter(Boolean));
  const kept = [];
  for (const question of Array.isArray(questions) ? questions : []) {
    const key = normalizeQuestionText(question?.text);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    kept.push(question);
  }
  return kept;
}

/** Ответы пользователя в виде плоского списка: одна запись — один вопрос. */
export function normalizeAnswers(list) {
  const out = [];
  for (const item of Array.isArray(list) ? list : []) {
    const text = clip(item?.text || item?.question, 300);
    const value = clip(Array.isArray(item?.values) ? item.values.join(', ') : item?.value, 1200);
    if (!text || !value) continue;
    out.push({ text, value });
    if (out.length >= 200) break;
  }
  return out;
}

/** Запрос к модели: описание пользователя плюс всё, что уже спросили и узнали. */
export function buildInterviewInput({ description = '', answers = [], asked = [], round = 0 } = {}) {
  const lines = [];
  const total = Math.min(MAX_ROUNDS, Math.max(1, Number(round) + 1));
  if (total === 1) lines.push('Это единственный блок вопросов: после ответов сразу начинается работа.');
  else lines.push('Круг вопросов: ' + total + ' из ' + MAX_ROUNDS + '.');
  lines.push('');
  lines.push('Описание задачи от пользователя:');
  lines.push('<<<');
  lines.push(clip(description, MAX_DESCRIPTION) || '(пусто)');
  lines.push('>>>');
  const known = normalizeAnswers(answers);
  const askedList = (Array.isArray(asked) ? asked : [])
    .map((text) => clip(text, 300))
    .filter(Boolean);
  if (known.length) {
    lines.push('');
    lines.push('Уже спросили и получили ответы:');
    known.forEach((item, index) => lines.push(index + 1 + '. ' + item.text + ' → ' + item.value));
  } else {
    lines.push('');
    lines.push('Это первый блок вопросов: уточни главное, чтобы можно было начать разработку.');
  }
  if (askedList.length) {
    lines.push('');
    lines.push('Эти вопросы уже задавали — не повторяй их и не переформулируй:');
    askedList.forEach((text, index) => lines.push(index + 1 + '. ' + text));
  }
  lines.push('');
  lines.push('В этом блоке не больше ' + MAX_QUESTIONS + ' вопросов, и у каждого должны быть варианты ответа.');
  if (round > 0) {
    lines.push('Если данных достаточно — верни status "ready" с пустым списком.');
  }
  return lines.join('\n');
}

/**
 * Итоговый текст для чата: инструкция разработчику, описание и ответы.
 * Последняя строка — команда начать, чтобы помощник не переспрашивал опрос заново.
 */
export function buildBuildPrompt({ prompt = '', description = '', answers = [] } = {}) {
  const instruction = String(prompt || '').trim();
  const known = normalizeAnswers(answers);
  const lines = [];
  if (instruction) lines.push(instruction, '', '---', '');
  lines.push('# Что уже известно о задаче');
  lines.push('');
  lines.push('Пользователь описал задачу так:');
  lines.push('<<<');
  lines.push(clip(description, MAX_DESCRIPTION) || '(без описания)');
  lines.push('>>>');
  if (known.length) {
    lines.push('');
    lines.push('Ответы на вопросы брифа:');
    known.forEach((item, index) => lines.push(index + 1 + '. ' + item.text + ' — ' + item.value));
  }
  lines.push('');
  lines.push('Опрос уже проведён через форму — не задавай эти вопросы повторно.');
  lines.push('');
  lines.push('Начинай работу.');
  return lines.join('\n');
}

/** Короткая сводка ответов для экрана подтверждения. */
export function briefSummary(answers = []) {
  return normalizeAnswers(answers).map((item) => ({ question: item.text, answer: item.value }));
}

/**
 * Генератор вопросов поверх модели pi. Как и название чата, это отдельный
 * небольшой запрос: он не мешает основному разговору и не тратит его контекст.
 */
export function createBriefGenerator({ complete, resolveModel } = {}) {
  if (typeof complete !== 'function') throw new Error('Brief generator needs a complete function.');
  return async (input, signal) => {
    const model = resolveModel?.();
    if (!model) throw new Error('Нет доступной модели для вопросов брифа.');
    const response = await complete(
      model,
      {
        systemPrompt: interviewPrompt() || 'Ты продуктовый аналитик. Задай уточняющие вопросы и верни JSON.',
        messages: [{ role: 'user', content: [{ type: 'text', text: input }] }],
      },
      {
        maxTokens: 1600,
        temperature: 0.4,
        cacheRetention: 'none',
        signal,
        ...(model.reasoning ? { reasoning: 'minimal' } : {}),
      },
    );
    if (response?.stopReason === 'error')
      throw new Error(response.errorMessage || 'Модель не смогла придумать вопросы.');
    if (response?.stopReason === 'length') throw new Error('Ответ модели обрезан по лимиту токенов.');
    const value = (response?.content || [])
      .filter((part) => part.type === 'text')
      .map((part) => part.text)
      .join('\n');
    if (!value.trim()) throw new Error('Модель вернула пустой ответ.');
    return value;
  };
}