/**
 * Бриф с вопросами от модели.
 *
 * Сценарий стал коротким, потому что длинный опрос утомляет:
 *   описание задачи (уже подставлено примером) → один блок вопросов с вариантами
 *   на одном экране → «Начать работу» → в чат уходит инструкция вместе с ответами.
 *
 * Модуль не знает про остальное приложение: DOM, `api` и отправку задачи
 * передают снаружи, поэтому поток проверяется тестами на фейковом DOM.
 */

// Один блок вопросов: второй круг — это ещё один запрос к модели и ещё один экран
// ожидания, а спрашивать обычно уже нечего.
export const MAX_ROUNDS = 1;

const DEFAULT_TITLE = 'Какая CRM вам нужна?';
const DEFAULT_SUB = 'Опишите своими словами, как вы работаете. Дальше — несколько вопросов с вариантами, и я начну собирать.';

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
  let plan = null;
  // Вопросы показываются по одному: cursor — номер текущего в блоке.
  let cursor = 0;
  // Заданные вопросы: отсекают повторы, если модель всё же вернула тот же вопрос.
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

  function answeredCount() {
    if (phase !== 'questions') return 0;
    return collectAnswers().length;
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

  /** Пример описания живёт в шаблоне и показывается подсказкой в поле ввода. */
  function starterDescription() {
    return String(template?.description || '').trim();
  }

  /** Подсказка в поле: свой текст шаблона или общий пример. */
  function descriptionPlaceholder() {
    return (
      String(template?.placeholder || '').trim() ||
      'Например: CRM для моей СТО — заявки, машины, мастера и этапы ремонта'
    );
  }

  function renderDescribe() {
    setHead(DEFAULT_TITLE, DEFAULT_SUB, '');
    const area = el('textarea', null, 'interview-input');
    area.id = 'interview-description';
    area.rows = 4;
    area.placeholder = descriptionPlaceholder();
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
    $('interview-next').textContent = 'Дальше';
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
      list.append(area);
    } else {
      const multi = question.type === 'multi';
      for (const option of question.options) {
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

  /**
   * Один вопрос за раз. Пять вопросов списком приходилось листать вниз, поэтому
   * блок листается кнопкой «Дальше»: на экране всегда один вопрос и его варианты.
   */
  function renderQuestions() {
    const total = plan?.questions?.length || 0;
    const question = plan?.questions?.[cursor];
    if (!total || !question) {
      phase = 'describe';
      render();
      return;
    }
    setHead(
      'Осталось несколько вопросов',
      'Выберите подходящий вариант — свой тоже подойдёт.',
      `Вопрос ${cursor + 1} из ${total}`,
    );
    body().replaceChildren(renderQuestion(question));
    $('interview-back').hidden = false;
    $('interview-back').textContent = cursor === 0 ? 'Изменить описание' : 'Назад';
    $('interview-next').textContent = cursor === total - 1 ? 'Начать работу' : 'Дальше';
    $('interview-skip').hidden = !description.trim();
  }

  function renderThinking() {
    setHead(DEFAULT_TITLE, '', '');
    const line = el('div', null, 'interview-thinking');
    line.append(el('span', null, 'spinner'), el('span', 'Подбираю вопросы…'));
    body().replaceChildren(line);
    $('interview-back').hidden = true;
    $('interview-next').disabled = true;
    $('interview-next').textContent = 'Подбираю…';
    $('interview-skip').hidden = true;
  }

  function render() {
    if (!opened) return;
    note = plan?.note || note;
    if (phase === 'describe') renderDescribe();
    else if (phase === 'questions') renderQuestions();
    else renderThinking();
    $('interview-error').textContent = error;
    $('interview-skip').hidden = phase !== 'questions' || !description.trim();
  }

  /* ---------------- шаги ---------------- */

  /** Готовые вопросы шаблона с вариантами ответа: модель для них не нужна. */
  function templateQuestions() {
    const list = Array.isArray(template?.questions) ? template.questions : [];
    const usable = list.filter(
      (question) => question && String(question.text || '').trim() && (question.type === 'text' || (question.options || []).length >= 2),
    );
    return usable.slice(0, 5).map((question, index) => ({
      id: String(question.id || 'q' + (index + 1)),
      text: String(question.text).trim(),
      type: question.type === 'text' ? 'text' : (question.options || []).length ? question.type || 'single' : 'text',
      options: question.type === 'text' ? [] : (question.options || []).slice(0, 5),
      placeholder: String(question.placeholder || ''),
      allowOther: question.allowOther === undefined ? true : Boolean(question.allowOther),
    }));
  }

  async function ask() {
    // В шаблоне уже есть проверенные вопросы с вариантами — показываем их
    // сразу: без запроса к модели, без ожидания и без «странных» формулировок.
    const prepared = templateQuestions();
    if (prepared.length) {
      plan = { questions: prepared };
      cursor = 0;
      resetValues();
      error = '';
      note = '';
      phase = 'questions';
      render();
      return;
    }
    phase = 'thinking';
    error = '';
    note = '';
    render();
    try {
      const data = await api('brief', { description, answers, asked, round: 0 }, 120000);
      const incoming = Array.isArray(data?.questions) ? data.questions : [];
      // Сервер уже отсекает повторы, но клиент делает это ещё раз:
      // так старый сервер и кешированный модуль не вернут тот же вопрос.
      const questions = dropRepeated(incoming);
      for (const question of questions) asked.push(question.text);
      if (data?.status === 'ready' || !questions.length) {
        // Спрашивать нечего — не держим человека на экране вопросов ради самой формы.
        plan = null;
        note = data?.note || '';
        await start({ withAnswers: false });
        return;
      }
      plan = { questions };
      cursor = 0;
      resetValues();
      phase = 'questions';
      note = data?.note || '';
      render();
    } catch (failure) {
      // Модель недоступна — не держим пользователя в тупике: начинаем по описанию.
      plan = null;
      error = (failure?.message || 'Не удалось подобрать вопросы.') + ' Начну по описанию.';
      await start({ withAnswers: false });
    } finally {
      $('interview-next').disabled = false;
    }
  }

  function submitDescribe() {
    if (busy) return;
    const area = $('interview-description');
    if (area) description = area.value;
    // Поле пустое — работаем по примеру из подсказки: человеку достаточно
    // нажать «Дальше», но пример не выглядит как уже написанный текст.
    if (!description.trim()) description = starterDescription();
    if (!description.trim()) {
      error = 'Опишите задачу хотя бы одним предложением.';
      render();
      return;
    }
    error = '';
    return ask();
  }

  function submitAnswers() {
    if (busy) return undefined;
    if (phase !== 'questions') return Promise.resolve(next());
    const collected = collectAnswers();
    if (!collected.length) {
      error = 'Выберите хотя бы один вариант или начните без вопросов.';
      render();
      return;
    }
    const byId = new Map(answers.map((item) => [item.id, item]));
    for (const item of collected) byId.set(item.id, item);
    answers = [...byId.values()];
    return start();
  }

  async function start({ withAnswers = true } = {}) {
    if (busy) return;
    busy = true;
    error = '';
    $('interview-next').disabled = true;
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
      if (!text.trim()) text = fallbackPrompt(withAnswers);
      // onProjectReady закрывает окно, как только чат появился на экране:
      // ждать запуска процесса pi здесь незачем.
      await onStart({
        template,
        prompt: text,
        description,
        answers: withAnswers ? [...answers] : [],
        onProjectReady: close,
      });
      close();
    } catch (failure) {
      error = failure?.message || 'Не удалось начать работу.';
      const visible = opened;
      if (visible) render();
      else showHint(error, true);
    } finally {
      busy = false;
      $('interview-next').disabled = false;
      // Кнопка возвращает своё подпись по текущему шагу, а не по тому,
      // что было в момент нажатия.
      $('interview-next').textContent = phase === 'questions' ? 'Начать работу' : 'Дальше';
    }
  }

  /** Если сервер недоступен, чат всё равно получает описание задачи. */
  function fallbackPrompt(withAnswers = true) {
    const lines = [String(template?.prompt || '').trim()];
    const described = description.trim();
    if (described) lines.push('', '# Что уже известно о задаче', '', described);
    const known = withAnswers ? answers.map((item) => ({ text: item.text, value: item.value })) : [];
    if (known.length) {
      lines.push('', 'Ответы на вопросы брифа:');
      known.forEach((item, index) => lines.push(`${index + 1}. ${item.text} — ${item.value}`));
    }
    lines.push('', 'Начинай работу.');
    return lines.filter((line, index, all) => line || (index > 0 && all[index - 1])).join('\n');
  }

  async function startWithoutQuestions() {
    const area = $('interview-description');
    if (area) description = area.value;
    if (!description.trim()) description = starterDescription();
    if (!description.trim()) {
      error = 'Опишите задачу хотя бы одним предложением.';
      render();
      return;
    }
    await start({ withAnswers: false });
  }

  function back() {
    if (busy || phase === 'thinking') return;
    if (phase === 'questions' && cursor > 0) {
      cursor -= 1;
      error = '';
      render();
      return;
    }
    if (phase === 'questions') {
      // С первого вопроса — назад к описанию: его можно уточнить и подобрать
      // вопросы заново. Список заданных вопросов очищаем: по новому описанию
      // это уже не повторы.
      phase = 'describe';
      plan = null;
      answers = [];
      asked = [];
      values = new Map();
      error = '';
      render();
      return;
    }
    close();
  }

  function next() {
    if (busy) return undefined;
    if (phase === 'describe') return submitDescribe();
    if (phase === 'questions') return stepForward();
    return undefined;
  }

  /** Следующий вопрос в блоке; на последнем — собираем ответы и начинаем работу. */
  function stepForward() {
    if (busy || phase !== 'questions') return undefined;
    const total = plan?.questions?.length || 0;
    if (cursor < total - 1) {
      cursor += 1;
      error = '';
      render();
      return undefined;
    }
    return submitAnswers();
  }

  /* ---------------- окно ---------------- */

  function open(nextTemplate) {
    template = nextTemplate || template;
    phase = 'describe';
    // Поле пустое: пример из шаблона показывается подсказкой внутри поля.
    // Если человек ничего не напишет, «Дальше» возьмёт этот пример как описание,
    // поэтому старт всё равно остаётся одним нажатием.
    description = '';
    answers = [];
    asked = [];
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
