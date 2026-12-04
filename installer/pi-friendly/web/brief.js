/**
 * Бриф с вопросами от модели.
 *
 * Сценарий: пользователь описывает задачу одним абзацем → модель возвращает
 * блок вопросов (один вариант, несколько, свободный ввод) → ответы уходят
 * обратно модели → она либо спрашивает ещё, либо говорит «готово» → в чат
 * отправляется инструкция разработчику вместе с описанием и ответами.
 *
 * Модуль не знает про остальное приложение: DOM, `api` и отправку задачи
 * передают снаружи, поэтому поток проверяется тестами на фейковом DOM.
 */

export const MAX_ROUNDS = 4;

const DEFAULT_TITLE = 'Какая CRM вам нужна?';

export function createInterviewFlow({
  document,
  el,
  api,
  icon = () => document.createElement('span'),
  onStart = async () => {},
  showHint = () => {},
  frame = typeof requestAnimationFrame === 'function' ? requestAnimationFrame : (run) => setTimeout(run, 0),
  maxRounds = MAX_ROUNDS,
}) {
  const $ = (id) => document.getElementById(id);

  let template = null;
  let phase = 'describe';
  let description = '';
  let round = 0;
  let plan = null;
  // Вопросы показываем по одному: cursor — номер текущего в блоке.
  let cursor = 0;
  // Все заданные вопросы: уходят в модель, чтобы она не повторялась,
  // и отсекают повторы, если она всё же вернула тот же вопрос.
  let asked = [];
  let answers = [];
  let values = new Map();
  let busy = false;
  let note = '';
  let error = '';
  let opened = false;

  /* ---------------- данные ответов ---------------- */

  function resetValues() {
    values = new Map((plan?.questions || []).map((question) => [question.id, question.type === 'multi' ? [] : '']));
  }

  function valueOf(id) {
    return values.get(id);
  }

  function setValue(id, value) {
    const question = plan?.questions?.find((item) => item.id === id);
    if (!question) return;
    if (question.type === 'multi') {
      const list = Array.isArray(value) ? value : [value];
      values.set(id, list.map((item) => String(item || '').trim()).filter(Boolean));
    } else {
      values.set(id, String(value ?? ''));
    }
  }

  function collectAnswers() {
    const collected = [];
    for (const question of plan?.questions || []) {
      const raw = valueOf(question.id);
      const value = Array.isArray(raw) ? raw.join(', ') : String(raw ?? '');
      if (!value.trim()) continue;
      collected.push({ id: question.id, text: question.text, value: value.trim() });
    }
    return collected;
  }

  /* ---------------- отрисовка ---------------- */

  function body() {
    return $('interview-body');
  }

  function setHead(title, subtitle, step) {
    $('interview-title').textContent = title;
    $('interview-sub').textContent = subtitle;
    $('interview-sub').hidden = !subtitle;
    $('interview-step').textContent = step;
    $('interview-note').textContent = note;
    $('interview-note').hidden = !note;
    $('interview-error').textContent = error;
  }

  function renderDescribe() {
    setHead(DEFAULT_TITLE, 'Опишите своими словами, как вы работаете с клиентами и что должно быть в системе. Дальше я задам несколько вопросов — по одному.', 'Описание задачи');
    const area = el('textarea', null, 'interview-input');
    area.id = 'interview-description';
    area.rows = 5;
    area.placeholder = 'Например: CRM для моей СТО — заявки, машины, мастера и этапы ремонта';
    area.value = description;
    area.setAttribute('aria-label', 'Описание задачи');
    area.oninput = () => {
      description = area.value;
    };
    area.onkeydown = (event) => {
      if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
        event.preventDefault();
        void submitDescribe();
      }
    };
    body().replaceChildren(area);
    $('interview-back').hidden = true;
    $('interview-next').textContent = 'Подобрать вопросы';
    setTimeout(() => area.focus?.(), 40);
  }

  const normalizeText = (text) =>
    String(text ?? '')
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, ' ')
      .replace(/\s+/g, ' ')
      .trim();

  function dropRepeated(questions) {
    const seen = new Set(asked.map(normalizeText).filter(Boolean));
    const kept = [];
    for (const question of questions) {
      const key = normalizeText(question?.text);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      kept.push(question);
    }
    return kept;
  }

  function optionRow(question, label, input) {
    const row = el('label', null, 'interview-option');
    row.append(input, el('span', label));
    return row;
  }

  function renderQuestion(question) {
    const card = el('div', null, 'interview-question');
    card.append(el('p', question.text, 'interview-question-text'));
    const list = el('div', null, 'interview-options');
    const current = valueOf(question.id);

    if (question.type === 'text') {
      const area = el('textarea', null, 'interview-input interview-input-small');
      area.rows = 2;
      area.placeholder = question.placeholder || 'Напишите ответ…';
      area.value = String(current || '');
      area.oninput = () => setValue(question.id, area.value);
      // Enter подтверждает ответ и ведёт к следующему вопросу.
      area.onkeydown = (event) => {
        if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
          event.preventDefault();
          next();
        }
      };
      list.append(area);
    } else {
      for (const option of question.options) {
        const multi = question.type === 'multi';
        const input = el('input', null, 'interview-check');
        input.type = multi ? 'checkbox' : 'radio';
        input.name = question.id;
        input.value = option;
        input.checked = multi ? Array.isArray(current) && current.includes(option) : current === option;
        input.onchange = () => {
          if (multi) {
            const list_ = new Set(Array.isArray(valueOf(question.id)) ? valueOf(question.id) : []);
            if (input.checked) list_.add(option);
            else list_.delete(option);
            setValue(question.id, [...list_]);
          } else {
            setValue(question.id, option);
          }
        };
        list.append(optionRow(question, option, input));
      }
      if (question.allowOther !== false) {
        const other = el('input', null, 'interview-other');
        other.type = 'text';
        other.placeholder = 'Другое: свой вариант';
        other.value = question.type === 'multi' ? '' : otherValue(current, question.options);
        other.oninput = () => {
          const text = other.value.trim();
          if (question.type === 'multi') {
            const base = collectMulti(question);
            setValue(question.id, text ? [...base, text] : base);
          } else if (text) {
            setValue(question.id, text);
          }
        };
        list.append(other);
      }
    }
    card.append(list);
    return card;
  }

  function collectMulti(question) {
    return (Array.isArray(valueOf(question.id)) ? valueOf(question.id) : []).filter((item) => question.options.includes(item));
  }

  function otherValue(current, options) {
    return typeof current === 'string' && current && !options.includes(current) ? current : '';
  }

  function renderQuestions() {
    const total = plan?.questions?.length || 0;
    const question = plan?.questions?.[cursor];
    if (!question) {
      phase = 'confirm';
      render();
      return;
    }
    setHead('Уточню детали', '', `Вопрос ${cursor + 1} из ${total}`);
    body().replaceChildren(renderQuestion(question));
    $('interview-back').hidden = false;
    $('interview-back').textContent = cursor === 0 ? 'К описанию' : 'Назад';
    $('interview-next').textContent = cursor === total - 1 ? 'Дальше' : 'Следующий';
  }

  function renderThinking() {
    setHead(DEFAULT_TITLE, '', phase === 'describe' ? 'Описание задачи' : `Круг ${round + 1} из ${maxRounds}`);
    const line = el('div', null, 'interview-thinking');
    line.append(el('span', null, 'spinner'), el('span', 'Подбираю вопросы…'));
    body().replaceChildren(line);
    $('interview-back').hidden = true;
    $('interview-next').disabled = true;
    $('interview-next').textContent = 'Подбираю…';
  }

  function renderConfirm() {
    const known = answers.length;
    setHead('Понял задачу', 'Проверьте, всё ли верно. Дальше помощник начнёт работу и соберёт приложение.', `Ответов: ${known}`);
    const wrap = el('div', null, 'interview-summary');
    if (description.trim()) {
      const block = el('div', null, 'interview-summary-block');
      block.append(el('p', 'Задача', 'interview-summary-label'), el('p', description.trim(), 'interview-summary-text'));
      wrap.append(block);
    }
    for (const item of answers) {
      const block = el('div', null, 'interview-summary-block');
      block.append(el('p', item.text, 'interview-summary-label'), el('p', item.value, 'interview-summary-text'));
      wrap.append(block);
    }
    if (!known) wrap.append(el('p', 'Ответов нет — соберу приложение по описанию.', 'interview-summary-empty'));
    body().replaceChildren(wrap);
    $('interview-back').hidden = false;
    $('interview-back').textContent = 'Вернуться к вопросам';
    $('interview-next').textContent = 'Начать работу';
  }

  function render() {
    if (!opened) return;
    note = plan?.note || note;
    error = error || '';
    if (phase === 'describe') renderDescribe();
    else if (phase === 'questions') renderQuestions();
    else if (phase === 'thinking') renderThinking();
    else renderConfirm();
    $('interview-error').textContent = error;
    $('interview-skip').hidden = phase === 'thinking' || phase === 'confirm' || !description.trim();
  }

  /* ---------------- шаги ---------------- */

  async function ask() {
    phase = 'thinking';
    error = '';
    note = '';
    render();
    try {
      const data = await api('brief', { description, answers, asked, round }, 120000);
      const incoming = Array.isArray(data?.questions) ? data.questions : [];
      // Сервер уже отсекает повторы, но клиент делает это ещё раз:
      // так старый сервер и кешированный модуль не вернут тот же вопрос.
      const questions = dropRepeated(incoming);
      for (const question of questions) asked.push(question.text);
      if (data?.status === 'ready' || !questions.length) {
        plan = null;
        phase = 'confirm';
        note = data?.note || '';
        render();
        return;
      }
      plan = { questions };
      cursor = 0;
      resetValues();
      phase = 'questions';
      note = data?.note || '';
      render();
    } catch (failure) {
      // Модель недоступна — не держим пользователя в тупике: показываем экран
      // подтверждения, откуда можно начать работу по одному описанию.
      plan = null;
      phase = 'confirm';
      error = (failure?.message || 'Не удалось подобрать вопросы.') + ' Можно начать без вопросов.';
      render();
    } finally {
      $('interview-next').disabled = false;
    }
  }

  function submitDescribe() {
    if (busy) return;
    const area = $('interview-description');
    if (area) description = area.value;
    if (!description.trim()) {
      error = 'Опишите задачу хотя бы одним предложением.';
      render();
      return;
    }
    round = 0;
    void ask();
  }

  function submitAnswers() {
    if (busy || phase !== 'questions') return;
    const collected = collectAnswers();
    if (!collected.length) {
      error = 'Ответьте хотя бы на один вопрос или начните без вопросов.';
      render();
      return;
    }
    // Повторные ответы на тот же вопрос заменяют прежние, а не дублируются.
    const byId = new Map(answers.map((item) => [item.id, item]));
    for (const item of collected) byId.set(item.id, item);
    answers = [...byId.values()];
    round += 1;
    if (round >= maxRounds) {
      phase = 'confirm';
      render();
      return;
    }
    void ask();
  }

  async function start({ withAnswers = true } = {}) {
    if (busy) return;
    busy = true;
    error = '';
    $('interview-next').disabled = true;
    const label = $('interview-next').textContent;
    $('interview-next').replaceChildren(el('span', null, 'spinner'), el('span', 'Начинаю'));
    try {
      let text = '';
      try {
        const data = await api('brief-prompt', {
          template: template?.id,
          description,
          answers: withAnswers ? answers : [],
        }, 30000);
        text = String(data?.text || '');
      } catch {
        text = '';
      }
      if (!text.trim()) text = fallbackPrompt();
      await onStart({ template, prompt: text, description, answers: withAnswers ? [...answers] : [] });
      close();
    } catch (failure) {
      error = failure?.message || 'Не удалось начать работу.';
      const visible = opened;
      if (visible) render();
      else showHint(error, true);
    } finally {
      busy = false;
      $('interview-next').disabled = false;
      $('interview-next').textContent = label;
    }
  }

  /** Если сервер недоступен, чат всё равно получает описание задачи. */
  function fallbackPrompt() {
    const lines = [String(template?.prompt || '').trim()];
    const known = withKnownAnswers();
    const described = description.trim();
    if (described) lines.push('', '# Что уже известно о задаче', '', described);
    if (known.length) {
      lines.push('', 'Ответы на вопросы брифа:');
      known.forEach((item, index) => lines.push(`${index + 1}. ${item.text} — ${item.value}`));
    }
    lines.push('', 'Начинай работу.');
    return lines.filter((line, index, all) => line || (index > 0 && all[index - 1])).join('\n');
  }

  function withKnownAnswers() {
    return answers.map((item) => ({ text: item.text, value: item.value }));
  }

  async function startWithoutQuestions() {
    const area = $('interview-description');
    if (area) description = area.value;
    if (!description.trim()) {
      error = 'Опишите задачу хотя бы одним предложением.';
      render();
      return;
    }
    await start({ withAnswers: false });
  }

  function back() {
    if (busy || phase === 'thinking') return;
    if (phase === 'confirm') {
      // Опрос закончен: возвращаемся к описанию, чтобы можно было его уточнить.
      phase = 'describe';
      error = '';
      render();
      return;
    }
    if (phase === 'questions' && cursor > 0) {
      // Внутри блока просто возвращаемся к предыдущему вопросу.
      cursor -= 1;
      error = '';
      render();
      return;
    }
    if (phase === 'questions' && round > 0) {
      round -= 1;
      plan = null;
      cursor = 0;
      void ask();
      return;
    }
    if (phase === 'questions') {
      plan = null;
      cursor = 0;
      phase = 'describe';
      error = '';
      note = '';
      render();
      return;
    }
    close();
  }

  function next() {
    if (busy) return;
    if (phase === 'describe') submitDescribe();
    else if (phase === 'questions') stepForward();
    else if (phase === 'confirm') void start();
  }

  /** Следующий вопрос в блоке; на последнем — отправляем ответы модели. */
  function stepForward() {
    const total = plan?.questions?.length || 0;
    if (cursor < total - 1) {
      cursor += 1;
      error = '';
      render();
      return;
    }
    submitAnswers();
  }

  /* ---------------- окно ---------------- */

  function open(nextTemplate) {
    template = nextTemplate || template;
    phase = 'describe';
    description = '';
    answers = [];
    asked = [];
    round = 0;
    plan = null;
    cursor = 0;
    values = new Map();
    note = '';
    error = '';
    busy = false;
    const overlay = $('interview');
    if (!overlay) return;
    overlay.hidden = false;
    overlay.classList.remove('is-open');
    opened = true;
    render();
    frame(() => overlay.classList.add('is-open'));
  }

  function close() {
    const overlay = $('interview');
    opened = false;
    if (!overlay) return;
    overlay.classList.remove('is-open');
    setTimeout(() => {
      overlay.hidden = true;
    }, 180);
  }

  function wire() {
    const overlay = $('interview');
    if (!overlay) return;
    $('interview-next').onclick = () => next();
    $('interview-back').onclick = () => back();
    $('interview-skip').onclick = () => void startWithoutQuestions();
    overlay.addEventListener('click', (event) => {
      if (event.target === overlay && !busy) close();
    });
    document.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape' || busy) return;
      if (!opened) return;
      if (phase === 'describe') close();
      else back();
    });
  }

  return {
    open,
    close,
    wire,
    next,
    back,
    start,
    submitDescribe,
    submitAnswers,
    setValue,
    stepForward,
    get cursor() {
      return cursor;
    },
    get asked() {
      return asked;
    },
    get isOpen() {
      return opened;
    },
    get phase() {
      return phase;
    },
    get description() {
      return description;
    },
    get answers() {
      return answers;
    },
    get value() {
      return valueOf;
    },
  };
}