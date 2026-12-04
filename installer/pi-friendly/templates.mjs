/**
 * Шаблоны проектов.
 *
 * Шаблон — это готовый бриф: при выборе создаётся проект, и помощник задаёт
 * пользователю вопросы по одному, а затем сразу начинает работу.
 *
 * Список приходит с сервера-роутера (GET /router/templates). Если сервер
 * недоступен, используется сохранённая копия, а затем — встроенный список.
 * Форма данных одинаковая для всех источников.
 *
 * Поля:
 *  - id        — стабильный идентификатор, используется в данных проекта;
 *  - name      — что получится («Сайт с формой заявки»);
 *  - hint      — одна строка под названием в плитке;
 *  - lead      — описание в карточке, 1–2 предложения;
 *  - description — пример описания задачи для брифа (можно менять);
 *  - kind      — вид превью (site, shop, bot, game, board);
 *  - icon      — имя иконки для компактных списков;
 *  - questions — вопросы брифа: { id, text, short, placeholder };
 *  - prompt    — стартовая задача, которую получает помощник после ответов;
 *  - order     — порядок внутри одной группы;
 *  - group     — группа сортировки: сначала популярные, затем остальные;
 *  - popular   — показывать в первом ряду без раскрытия полного списка.
 */

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { appBuilderPrompt } from './prompts.mjs';

/**
 * Адрес готового списка шаблонов на нашем сервере. Файл статический: правишь
 * его на сервере — шаблоны обновляются у всех без выпуска новой версии.
 */
export const TEMPLATES_URL = process.env.PI_FRIENDLY_TEMPLATES_URL || 'https://aipipego.com/install/templates.json';

export const templates = [
  {
    id: 'crm',
    name: 'CRM-система',
    hint: 'Клиенты, заявки, этапы и отчёты',
    lead: 'Опишите, как вы работаете с клиентами. Задам пару вопросов с вариантами ответа, а затем соберу рабочую CRM: клиенты, сделки, этапы, задачи и показатели.',
    description: 'CRM для учёта клиентов: заявки, сделки, этапы работы и задачи. Нужно видеть, что происходит сейчас и что делать дальше.',
    placeholder: 'Например: CRM для моей СТО — заявки, машины, мастера и этапы ремонта',
    kind: 'board',
    icon: 'agents',
    order: 10,
    group: 'popular',
    popular: true,
    // Вопросы не зашиты в шаблон: их подбирает модель под конкретную задачу.
    interview: true,
    questions: [],
    prompt: appBuilderPrompt(),
  },
];

const GROUP_ORDER = { popular: 0, more: 1 };

// Последний успешно загруженный список и его происхождение. Живёт в модуле,
// чтобы /api/templates и создание проекта видели один и тот же набор.
let loaded = null;
let loadedSource = 'builtin';
// null — ещё не спрашивали; иначе известно, отдаёт ли сервер список шаблонов.
let loadedSupported = null;
let loadedEtag = '';
let lastError = null;
let inflight = null;

/**
 * Сортировка списка шаблонов.
 * Сначала популярные, затем остальные; внутри группы — по `order`, затем по названию.
 * Функция чистая, чтобы её можно было покрыть тестом и переиспользовать на клиенте.
 */
export function sortTemplates(list) {
  return [...list].sort((a, b) => {
    const groupA = GROUP_ORDER[a.group] ?? 9;
    const groupB = GROUP_ORDER[b.group] ?? 9;
    if (groupA !== groupB) return groupA - groupB;
    const orderA = Number(a.order ?? 0);
    const orderB = Number(b.order ?? 0);
    if (orderA !== orderB) return orderA - orderB;
    return String(a.name || '').localeCompare(String(b.name || ''), 'ru');
  });
}

/** Публичная форма: без служебных полей сортировки. */
export function publicTemplates(list = templates) {
  return sortTemplates(list).map((item) => ({
    id: item.id,
    name: item.name,
    hint: item.hint,
    lead: item.lead,
    // Пример описания задачи и подсказка в поле ввода. Живут в шаблоне, а не
    // в коде клиента: правится на сервере без выпуска новой версии.
    description: item.description || '',
    placeholder: item.placeholder || '',
    kind: item.kind,
    icon: item.icon,
    popular: Boolean(item.popular),
    // Шаблон без готовых вопросов: бриф собирает модель.
    interview: Boolean(item.interview),
    questions: item.questions.map((question) => ({
      id: question.id,
      text: question.text,
      short: question.short,
      placeholder: question.placeholder || '',
      // Вопросы с вариантами приходят с сервера целиком: модель для брифа
      // тогда не нужна.
      type: question.type || (question.options?.length ? 'single' : 'text'),
      options: Array.isArray(question.options) ? question.options.slice(0, 5) : [],
      allowOther: question.allowOther === undefined ? true : Boolean(question.allowOther),
    })),
    prompt: item.prompt,
  }));
}

/**
 * Загрузка шаблонов с сервера.
 *
 * Источник списка — роутер (`GET {baseURL}/router/templates`), тот же сервис,
 * что выдаёт доступ и считает лимиты. Схема данных не изменилась: шаблон —
 * это стартовый промпт и бриф.
 *
 * Порядок поиска: сервер → сохранённая копия на диске → встроенный список.
 * Так интерфейс не остаётся пустым ни при обрыве сети, ни при выключенном
 * роутере, а правки из панели подхватываются при следующем запуске.
 *
 * `templatesSource()` сообщает, откуда пришёл текущий список, чтобы интерфейс
 * мог честно сказать: «показаны сохранённые шаблоны».
 */
export async function loadTemplates({ getConnection, cacheFile, fetcher = fetch, timeoutMs = 8000, delayMs = 0, force = false } = {}) {
  if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
  if (!getConnection) {
    loaded = publicTemplates();
    loadedSource = 'builtin';
    loadedSupported = false;
    return loaded;
  }
  if (inflight && !force) return inflight;
  const run = (async () => {
    const cached = await readTemplateCache(cacheFile);
    try {
      const connection = await getConnection();
      const baseURL = connection?.baseURL;
      const apiKey = connection?.apiKey;
      if (!baseURL || !apiKey) throw new Error('Подключение роутера не настроено.');
      const headers = { Authorization: 'Bearer ' + apiKey, Accept: 'application/json' };
      if (cached?.etag) headers['If-None-Match'] = cached.etag;
      const response = await fetcher(routerEndpoint(baseURL, '/router/templates'), {
        headers,
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (response.status === 304 && cached?.templates?.length) {
        loaded = cached.templates;
        loadedSource = 'server';
        loadedSupported = true;
        loadedEtag = cached.etag || '';
        return loaded;
      }
      if (!response.ok) {
        // 404/405/501 — на сервере просто нет такого раздела. Это не сбой связи:
        // встроенный набор остаётся основным, и просить «обновить» нечего.
        if ([404, 405, 501].includes(response.status)) loadedSupported = false;
        const error = new Error('Сервер шаблонов ответил ' + response.status + '.');
        error.status = response.status;
        throw error;
      }
      const data = await response.json();
      const list = normalizeRemoteTemplates(data?.templates);
      loaded = list;
      loadedSource = 'server';
      loadedSupported = true;
      lastError = null;
      loadedEtag = response.headers?.get?.('etag') || String(data?.version || '');
      await writeTemplateCache(cacheFile, { etag: loadedEtag, savedAt: Date.now(), templates: list });
      return loaded;
    } catch (error) {
      lastError = error;
      // Роутер может ещё не отдавать шаблоны — берём список с нашего сервера.
      try {
        const headers = { Accept: 'application/json' };
        if (cached?.etag) headers['If-None-Match'] = cached.etag;
        const response = await fetcher(TEMPLATES_URL, {
          headers,
          redirect: 'error',
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (response.status === 304 && cached?.templates?.length) {
          loaded = cached.templates;
          loadedSource = 'server';
          loadedEtag = cached.etag || '';
          return loaded;
        }
        if (response.ok) {
          const data = await response.json();
          const list = normalizeRemoteTemplates(data?.templates);
          if (list.length) {
            loaded = list;
            loadedSource = 'server';
            loadedSupported = true;
            lastError = null;
            loadedEtag = response.headers?.get?.('etag') || String(data?.version || '');
            await writeTemplateCache(cacheFile, { etag: loadedEtag, savedAt: Date.now(), templates: list });
            return loaded;
          }
        }
      } catch {}
      if (cached?.templates?.length) {
        loaded = cached.templates;
        loadedSource = 'cache';
        loadedEtag = cached.etag || '';
        return loaded;
      }
      loaded = publicTemplates();
      loadedSource = 'builtin';
      return loaded;
    }
  })();
  inflight = run;
  try {
    return await run;
  } finally {
    if (inflight === run) inflight = null;
  }
}

/** Откуда взят текущий список шаблонов: server, cache или builtin. */
export function templatesSource() {
  return loadedSource;
}

/**
 * Умеет ли сервер отдавать шаблоны. `false` — раздела на сервере нет (404),
 * и тогда встроенный список это норма, а не ошибка загрузки.
 */
export function templatesSupported() {
  return loadedSupported;
}

/** Последняя ошибка загрузки с сервера (для подсказки в интерфейсе). */
export function templatesError() {
  return lastError;
}

/** Адрес роутера: как в billing.mjs — только https или локальный http. */
export function routerEndpoint(baseURL, path) {
  const url = new URL(String(baseURL));
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) {
    throw new Error('Небезопасный адрес сервиса.');
  }
  if (url.username || url.password || url.search || url.hash) throw new Error('Подключение роутера не настроено.');
  return url.href.replace(/\/v1\/?$/, '').replace(/\/$/, '') + path;
}

const TEMPLATE_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
const TEMPLATE_KINDS = new Set(['site', 'shop', 'bot', 'game', 'board']);

/**
 * Проверка ответа сервера. Неизвестные или неполные записи отбрасываются:
 * список приходит из сети, и один испорченный элемент не должен ломать плитки.
 */
export function normalizeRemoteTemplates(raw) {
  if (!Array.isArray(raw)) throw new Error('Сервер вернул некорректный список шаблонов.');
  const out = [];
  for (const item of raw) {
    const id = String(item?.id || '').trim();
    const name = String(item?.name || '').trim();
    // Пустой prompt — норма: серверный шаблон может не нести инструкцию,
    // и тогда работает та, что лежит в расширении.
    const prompt = String(item?.prompt || '').trim() || appBuilderPrompt();
    if (!TEMPLATE_ID.test(id) || !name) continue;
    const questions = (Array.isArray(item.questions) ? item.questions : [])
      .filter((question) => question && String(question.text || '').trim())
      .map((question, index) => {
        const options = (Array.isArray(question.options) ? question.options : [])
          .map((option) => String(option || '').trim())
          .filter(Boolean)
          .slice(0, 5);
        const type = ['single', 'multi', 'text'].includes(question.type) ? question.type : options.length ? 'single' : 'text';
        return {
          id: String(question.id || 'q' + (index + 1)),
          text: String(question.text).trim(),
          short: String(question.short || question.text).trim().slice(0, 200),
          placeholder: String(question.placeholder || ''),
          type: type === 'text' || options.length ? type : 'text',
          options: type === 'text' ? [] : options,
          allowOther: question.allowOther === undefined ? true : Boolean(question.allowOther),
        };
      });
    out.push({
      id,
      name,
      hint: String(item.hint || ''),
      lead: String(item.lead || ''),
      // Текст для примера и подсказка поля ввода приезжают вместе с шаблоном.
      description: String(item.description || ''),
      placeholder: String(item.placeholder || ''),
      kind: TEMPLATE_KINDS.has(item.kind) ? item.kind : 'board',
      icon: String(item.icon || 'file'),
      popular: Boolean(item.popular),
      // Сервер может пометить шаблон как интервью: тогда вопросов в нём нет,
      // их подбирает модель по описанию задачи.
      interview: Boolean(item.interview),
      questions,
      prompt,
    });
  }
  return out;
}

async function readTemplateCache(file) {
  if (!file) return null;
  try {
    const data = JSON.parse(await readFile(file, 'utf8'));
    return { etag: String(data?.etag || ''), templates: normalizeRemoteTemplates(data?.templates) };
  } catch {
    return null;
  }
}

async function writeTemplateCache(file, data) {
  if (!file) return;
  try {
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify(data), { encoding: 'utf8', mode: 0o600 });
  } catch {
    // Кеш — удобство, а не условие работы: сбой записи не мешает интерфейсу.
  }
}

/** Поиск шаблона: сначала загруженный с сервера список, затем встроенный. */
export function findTemplate(id, list) {
  // Пустой серверный список — это тоже ответ: не подменяем его встроенным.
  const source = list || (loaded || templates);
  return source.find((item) => item.id === id) || null;
}
