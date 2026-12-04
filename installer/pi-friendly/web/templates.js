/**
 * Шаблоны проектов во веб-интерфейсе.
 *
 * Шаблон — готовый бриф: клик по плитке открывает карточку с описанием,
 * «Начать» создаёт проект и по одному задаёт вопросы, после чего начинает работу.
 *
 * Список приходит с сервера (/api/templates) и может загружаться долго,
 * поэтому ряд плиток сначала показывает скелеты.
 */

export const ROW_SIZE = 4;

/** Русское склонение: plural(2, 'вопрос', 'вопроса', 'вопросов') → «2 вопроса». */
export function plural(count, one, few, many) {
  const n = Number(count) || 0;
  const rest = n % 100;
  if (rest >= 11 && rest <= 14) return `${n} ${many}`;
  const last = n % 10;
  if (last === 1) return `${n} ${one}`;
  if (last >= 2 && last <= 4) return `${n} ${few}`;
  return `${n} ${many}`;
}

/** Сколько вопросов показывать в плитке: «3 вопроса», «1 вопрос». */
export function questionsLabel(count) {
  const n = Number(count) || 0;
  if (!n) return 'без вопросов';
  return plural(n, 'вопрос', 'вопроса', 'вопросов');
}

/** Две части списка: то, что видно сразу, и то, что скрыто за «Все шаблоны». */
export function splitTemplates(list, limit = ROW_SIZE) {
  const all = Array.isArray(list) ? list : [];
  return { visible: all.slice(0, limit), rest: all.slice(limit), total: all.length };
}

/**
 * Текст задачи для помощника: краткая постановка из шаблона плюс ответы пользователя.
 * Пропущенные вопросы не попадают в текст.
 */
export function buildBriefPrompt(template, answers = []) {
  const lines = [String(template?.prompt || '').trim()].filter(Boolean);
  const pairs = (template?.questions || [])
    .map((question, index) => ({ question, answer: String(answers[index] ?? '').trim() }))
    .filter((pair) => pair.answer);
  if (pairs.length) {
    lines.push('', 'Ответы на вопросы:');
    for (const { question, answer } of pairs) lines.push(`— ${question.text}: ${answer}`);
  }
  return lines.join('\n');
}

/**
 * Управление стартовым рядом шаблонов, карточкой и брифом.
 * Все обращения к DOM идут через переданные функции, чтобы это можно было тестировать.
 */
export function createTemplateFlow({
  document,
  el,
  icon,
  thumb,
  api,
  frame = typeof requestAnimationFrame === 'function' ? requestAnimationFrame : (run) => setTimeout(run, 0),
  canRender = () => true,
  onStart,
  onProjectCreated,
  interview = null,
  showHint = () => {},
  renderRoute = () => {},
  setPage = () => {},
  rowSize = ROW_SIZE,
}) {
  let list = [];
  let loading = false;
  let refreshing = false;
  let failed = null;
  // Умеет ли сервер отдавать список шаблонов. Если нет (404) — встроенный набор
  // это норма, и никаких «обновить» в интерфейсе нет.
  let supported = true;
  // Откуда список: server — свежий с сервера, cache — сохранённая копия,
  // builtin — встроенный набор. В двух последних случаях показываем,
  // что данные могли устареть, и даём обновить вручную.
  let source = 'builtin';
  let shown = 0;
  let current = null;
  let answers = [];
  let step = 0;
  let busy = false;
  let signature = '';

  const $ = (id) => document.getElementById(id);

  /* ---------------- ряд плиток ---------------- */

  function skeletonRow() {
    const row = $('onboarding-templates');
    if (!row) return;
    row.replaceChildren();
    // Скелеты ровно на одну строку: «Создать проект» и шаблоны. Ряд не растягивается
    // и не сдвигает блок проектов под ним.
    for (let i = 0; i < rowSize + 1; i += 1) {
      const tile = el('div', null, 'tpl-tile skeleton');
      tile.setAttribute('aria-hidden', 'true');
      tile.append(el('span', null, 'tpl-thumb'), el('span', null, 'bar'), el('span', null, 'bar short'));
      row.append(tile);
    }
  }

  function newProjectTile() {
    const tile = el('button', null, 'tpl-tile is-new');
    tile.type = 'button';
    const preview = el('span', null, 'tpl-thumb');
    preview.append(icon('plus'));
    const name = el('span', 'Создать проект', 'tpl-name');
    const meta = el('span', 'С нуля, своими словами', 'tpl-meta');
    tile.append(preview, name, meta);
    tile.onclick = () => onStart?.({ kind: 'blank' });
    return tile;
  }

  /* ---------------- служебная строка под плитками ---------------- */

  /** Ссылка-действие: тонкий текст с иконкой, а не ещё одна прямоугольная кнопка. */
  function linkButton(label, iconName) {
    const link = el('button', null, 'tpl-link');
    link.type = 'button';
    link.append(icon(iconName), el('span', label));
    return link;
  }

  function footLine(...links) {
    const line = el('div', null, 'tpl-foot');
    line.append(...links);
    return line;
  }

  function moreLink(expanded) {
    const link = linkButton(expanded ? 'Свернуть' : `Все шаблоны · ${list.length}`, expanded ? 'chevron-down' : 'chevron-right');
    link.title = expanded ? 'Оставить только первые шаблоны' : 'Показать остальные шаблоны';
    link.onclick = () => {
      shown = expanded ? rowSize : list.length;
      renderRow();
    };
    return link;
  }

  function refreshLink() {
    const link = linkButton(refreshing ? 'Обновляю…' : 'Обновить шаблоны', 'refresh');
    link.classList.toggle('is-busy', refreshing);
    link.disabled = refreshing;
    // Плитки при повторном запросе остаются на месте: меняется только ссылка.
    link.title = 'Запросить список шаблонов заново';
    link.onclick = () => void reload();
    return link;
  }

  function templateTile(template) {
    const tile = el('button', null, 'tpl-tile');
    tile.type = 'button';
    tile.dataset.template = template.id;
    tile.title = template.lead || template.name;
    const preview = el('span', null, 'tpl-thumb');
    preview.append(thumb(template.kind));
    tile.append(
      preview,
      el('span', template.name, 'tpl-name'),
      // Для шаблона-промпта без брифа подпись «без вопросов» ничего не говорит,
      // поэтому показываем короткую подсказку из самого шаблона.
      el('span', template.questions?.length ? questionsLabel(template.questions.length) : template.hint || 'Стартовый промпт', 'tpl-meta'),
    );
    tile.onclick = () => openCard(template);
    return tile;
  }

  function renderRow() {
    const row = $('onboarding-templates');
    if (!row) return;
    if (!canRender() || $('onboarding-start')?.hidden) return;
    if (loading && !list.length && !refreshing) {
      signature = '';
      skeletonRow();
      row.hidden = false;
      return;
    }
    // Перерисовываем только при реальном изменении: иначе разметка мигает на каждом
    // обновлении состояния и сбрасывает наведение и раскрытый список.
    const next = JSON.stringify([list.map((item) => item.id), shown, loading, refreshing, source, Boolean(failed), supported]);
    if (next === signature) {
      row.hidden = false;
      return;
    }
    signature = next;
    row.replaceChildren();
    if (!list.length) {
      // Шаблоны недоступны: остаётся «создать проект» и, если сервер не ответил,
      // повтор запроса — иначе пользователю пришлось бы перезагружать страницу.
      row.append(newProjectTile());
      if (failed && supported !== false) row.append(footLine(refreshLink()));
      row.hidden = false;
      return;
    }
    const expanded = shown >= list.length;
    const { visible } = splitTemplates(list, expanded ? list.length : Math.max(shown, rowSize));
    // «Создать проект» первой, затем шаблоны: ровно rowSize колонок в строке.
    row.append(newProjectTile());
    for (const template of visible) row.append(templateTile(template));
    const links = [];
    if (list.length > visible.length || (expanded && list.length > rowSize)) links.push(moreLink(expanded));
    // Список из кеша или встроенного набора: сервер был недоступен либо ещё не
    // умеет отдавать шаблоны. Во втором случае обновлять нечего — ссылки нет.
    if (supported !== false && (source !== 'server' || failed)) links.push(refreshLink());
    if (links.length) row.append(footLine(...links));
    row.hidden = false;
  }

  /**
   * Загрузка списка. Может занять время: пока идёт запрос, ряд показывает скелеты.
   * Повторный вызов безопасен — он либо вернёт уже загруженный список, либо повторит запрос.
   */
  async function load({ quiet = false, force = false } = {}) {
    if (loading) return list;
    if (list.length && !force) return list;
    loading = true;
    if (!list.length) failed = null;
    renderRow();
    try {
      const data = await api('templates', undefined, 30000);
      const next = Array.isArray(data?.templates) ? data.templates : [];
      // Пустой ответ не стирает уже показанный ряд.
      if (next.length) list = next;
      supported = data?.supported !== false;
      source = data?.source || (next.length ? 'server' : 'builtin');
      failed = null;
      // Список из кеша или встроенный означает, что сервер не ответил:
      // говорим об этом один раз и оставляем ссылку «Обновить шаблоны».
      if (!quiet && supported && source !== 'server') showHint(source === 'cache' ? 'Сервер недоступен: показаны сохранённые шаблоны.' : 'Сервер шаблонов недоступен: показаны встроенные.');
    } catch (error) {
      failed = error;
      if (!list.length) list = [];
      if (!quiet) showHint('Не удалось загрузить шаблоны. Можно создать проект с нуля.', true);
    } finally {
      loading = false;
      refreshing = false;
      renderRow();
    }
    return list;
  }

  /**
   * Повторная загрузка по ссылке «Обновить шаблоны».
   * Плитки остаются на месте: ряд не мигает скелетами и не сдвигает проекты.
   */
  async function reload() {
    if (loading || refreshing) return list;
    refreshing = true;
    renderRow();
    return load({ force: true });
  }

  /* ---------------- карточка ---------------- */

  function fillCard(template) {
    $('tpl-card-name').textContent = template.name;
    $('tpl-card-lead').textContent = template.lead || '';
    const list_ = $('tpl-card-questions');
    list_.replaceChildren();
    const label = $('tpl-card-label');
    if (template.questions?.length) {
      // Вопросы пришли с сервера вместе с шаблоном: показываем их как есть.
      const count = template.questions.length;
      $('tpl-card-count').textContent = questionsLabel(count);
      if (label) label.hidden = false;
      list_.hidden = false;
      template.questions.forEach((question, index) => {
        const li = el('li');
        li.append(el('span', String(index + 1).padStart(2, '0'), 'num'), el('span', question.text));
        list_.append(li);
      });
    } else if (template.interview) {
      // Вопросов нет — их подберёт модель под описание задачи.
      $('tpl-card-count').textContent = 'Вопросы подберу под задачу';
      if (label) label.hidden = true;
      list_.hidden = true;
    } else {
      const count = template.questions?.length || 0;
      $('tpl-card-count').textContent = count ? questionsLabel(count) : 'Стартовый промпт';
      if (label) label.hidden = !count;
      list_.hidden = !count;
      template.questions.forEach((question, index) => {
        const li = el('li');
        li.append(el('span', String(index + 1).padStart(2, '0'), 'num'), el('span', question.text));
        list_.append(li);
      });
    }
    const preview = $('tpl-card-preview');
    preview.replaceChildren(thumb(template.kind));
    const start = $('tpl-card-start');
    start.textContent = 'Начать';
    start.disabled = false;
  }

  function openCard(template) {
    current = template;
    fillCard(template);
    const overlay = $('template-card');
    overlay.hidden = false;
    overlay.classList.remove('is-open');
    frame(() => overlay.classList.add('is-open'));
    setTimeout(() => $('tpl-card-start').focus(), 60);
  }

  function closeCard() {
    const overlay = $('template-card');
    if (!overlay || overlay.hidden) return;
    overlay.classList.remove('is-open');
    current = null;
    setTimeout(() => {
      overlay.hidden = true;
    }, 200);
  }

  /* ---------------- бриф ---------------- */

  function briefVisible() {
    const overlay = $('brief');
    return Boolean(overlay && !overlay.hidden);
  }

  function renderBrief() {
    if (!current) return;
    const total = current.questions.length;
    $('brief-title').textContent = current.name;
    $('brief-step').textContent = `Вопрос ${Math.min(step + 1, total)} из ${total}`;
    $('brief-question').textContent = current.questions[step].text;
    $('brief-progress-bar').style.width = `${Math.round((step / total) * 100)}%`;
    const area = $('brief-answer');
    area.value = answers[step] || '';
    area.placeholder = current.questions[step].placeholder || 'Напишите ответ…';
    area.style.height = 'auto';
    area.style.height = `${Math.min(area.scrollHeight || 64, 180)}px`;
    $('brief-back').textContent = step === 0 ? 'Пропустить' : 'Назад';
    $('brief-next').textContent = step === total - 1 ? 'Начать работу' : 'Дальше';
    $('brief-error').textContent = '';
    setTimeout(() => area.focus(), 40);
  }

  function openBrief(template = current) {
    current = template;
    step = 0;
    answers = [];
    if (!current?.questions?.length) {
      void finishBrief();
      return;
    }
    const overlay = $('brief');
    overlay.hidden = false;
    overlay.classList.remove('is-open');
    frame(() => overlay.classList.add('is-open'));
    renderBrief();
  }

  function closeBrief() {
    const overlay = $('brief');
    if (!overlay) return;
    overlay.classList.remove('is-open');
    setTimeout(() => {
      overlay.hidden = true;
    }, 180);
  }

  async function finishBrief() {
    if (!current || busy) return;
    // Защита от двойного клика: создание проекта и отправка задачи должны пройти один раз.
    busy = true;
    const next = $('brief-next');
    next.disabled = true;
    next.replaceChildren(el('span', null, 'spinner'), el('span', 'Начинаю'));
    $('brief-error').textContent = '';
    try {
      const text = buildBriefPrompt(current, answers);
      await onProjectCreated?.({ template: current, prompt: text, answers: [...answers] });
      closeBrief();
      closeCard();
    } catch (error) {
      const message = error?.message || 'Не удалось начать работу.';
      if (briefVisible()) $('brief-error').textContent = message;
      else showHint(message, true);
    } finally {
      busy = false;
      next.disabled = false;
      next.replaceChildren(document.createTextNode(step === (current?.questions.length || 1) - 1 ? 'Начать работу' : 'Дальше'));
    }
  }

  function nextStep() {
    if (!current || busy) return;
    const value = $('brief-answer').value;
    answers[step] = value.trim();
    if (step === current.questions.length - 1) {
      void finishBrief();
      return;
    }
    step += 1;
    renderBrief();
  }

  function prevStep() {
    if (!current || busy) return;
    answers[step] = $('brief-answer').value.trim();
    if (step === 0) {
      // «Пропустить» на первом вопросе: начинаем с того, что есть
      answers = [];
      void finishBrief();
      return;
    }
    step -= 1;
    renderBrief();
  }

  /* ---------------- события ---------------- */

  function wire() {
    const overlay = $('template-card');
    if (!overlay) return;
    $('tpl-card-back').onclick = closeCard;
    $('tpl-card-start').onclick = () => {
      if (!current || busy) return;
      // Шаблон запоминаем до закрытия карточки: closeCard сбрасывает current.
      const template = current;
      // Шаблон с моделью-интервью: описание задачи, вопросы от модели, ответы.
      if (template.interview && interview) {
        closeCard();
        interview.open(template);
        return;
      }
      closeCard();
      openBrief(template);
    };
    overlay.addEventListener('click', (event) => {
      if (event.target === overlay) closeCard();
    });

    $('brief-back').onclick = prevStep;
    $('brief-next').onclick = nextStep;
    $('brief-answer').oninput = () => {
      const area = $('brief-answer');
      area.style.height = 'auto';
      area.style.height = `${Math.min(area.scrollHeight || 64, 180)}px`;
    };
    $('brief-answer').onkeydown = (event) => {
      if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
        event.preventDefault();
        nextStep();
      }
    };

    document.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape' || busy) return;
      if (briefVisible()) {
        closeBrief();
        return;
      }
      if (!$('template-card').hidden) closeCard();
    });
  }

  return {
    load,
    reload,
    wire,
    renderRow,
    openCard,
    closeCard,
    get list() {
      return list;
    },
    get loading() {
      return loading;
    },
    get failed() {
      return failed;
    },
    get source() {
      return source;
    },
    get briefOpen() {
      return briefVisible();
    },
  };
}
