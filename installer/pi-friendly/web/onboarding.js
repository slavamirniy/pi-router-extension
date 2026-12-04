// Contextual instructions use real input, recording and request state.
export const voiceIsAvailable = (phase) => ["ready", "starting", "recording", "transcribing"].includes(phase);

// Подсказка стоит рядом с элементом, а не поверх него. Отступ небольшой: прежние
// 78 пикселей при узком окне выталкивали её на заголовок страницы.
export const COACH_GAP = 28;
/** Поля экрана, в которые подсказка не должна выезжать. */
export const COACH_MARGIN = 12;

const clamp = (value, min, max) => Math.min(Math.max(value, min), max);

function overlaps(a, b) {
  return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
}

/**
 * Куда поставить подсказку. Сначала сбоку от элемента — там она не мешает читать
 * форму. Если сбоку места нет, подсказка может встать над или под целым блоком
 * (`container`, например полем ввода сообщения), но никогда — поверх самого
 * элемента, поверх соседних кнопок и за краем экрана. Если места нет совсем,
 * возвращается null: лучше без подсказки, чем текст, наложенный на заголовок.
 */
export function coachPlacement(target, size, viewport, preferred = "right", container = null, allowVertical = false) {
  const width = Math.max(1, Number(size?.width) || 224);
  const height = Math.max(1, Number(size?.height) || 50);
  const maxLeft = Math.max(COACH_MARGIN, viewport.width - width - COACH_MARGIN);
  const maxTop = Math.max(COACH_MARGIN, viewport.height - height - COACH_MARGIN);
  const centered = clamp(target.top + target.height / 2 - height / 2, COACH_MARGIN, maxTop);
  const sideTop = centered;
  const anchoredLeft = clamp(target.left + target.width / 2 - width / 2, COACH_MARGIN, maxLeft);
  const box = container || target;
  const candidates = {
    left: { left: target.left - COACH_GAP - width, top: sideTop },
    right: { left: target.right + COACH_GAP, top: sideTop },
    below: { left: anchoredLeft, top: box.bottom + COACH_GAP },
    above: { left: anchoredLeft, top: box.top - COACH_GAP - height },
    voice: {
      left: clamp(target.right - width, COACH_MARGIN, maxLeft),
      top: box.top - COACH_GAP - height,
    },
  };
  // Порядок перебора: желаемая сторона, затем остальные. Вертикальные варианты
  // разрешены только там, где известен весь блок (поле ввода сообщения): у формы
  // подсказка сверху или снизу ложится на соседнюю кнопку, поэтому в этом случае
  // лучше её не показывать вовсе.
  const orders = {
    right: ["right", "left", "below", "above"],
    left: ["left", "right", "below", "above"],
    above: ["above", "right", "left", "below"],
    below: ["below", "right", "left", "above"],
    voice: ["voice", "above", "below", "right", "left"],
  };
  const vertical = new Set(["above", "below", "voice"]);
  const order = (orders[preferred] || orders.right).filter((side) => allowVertical || !vertical.has(side));
  const blocks = [
    { left: target.left - 6, right: target.right + 6, top: target.top - 6, bottom: target.bottom + 6 },
  ];
  // Подсказка над или под блоком не должна задевать сам блок целиком: иначе на
  // узком экране она ложится на соседнюю кнопку «Создать проект».
  if (container) blocks.push({ left: container.left - 6, right: container.right + 6, top: container.top - 6, bottom: container.bottom + 6 });
  const fits = (candidate) => {
    if (!candidate) return false;
    if (candidate.left < COACH_MARGIN || candidate.top < COACH_MARGIN) return false;
    if (candidate.left + width > viewport.width - COACH_MARGIN) return false;
    if (candidate.top + height > viewport.height - COACH_MARGIN) return false;
    const rect = { left: candidate.left, right: candidate.left + width, top: candidate.top, bottom: candidate.top + height };
    return !blocks.some((block) => overlaps(rect, block));
  };
  for (const side of order) {
    const candidate = candidates[side];
    if (!fits(candidate)) continue;
    return {
      side,
      left: Math.round(candidate.left),
      top: Math.round(candidate.top),
      // Куда показывает стрелка: середина элемента в координатах подсказки.
      anchor: Math.round(clamp(target.left + target.width / 2 - candidate.left, 16, Math.max(16, width - 16))),
    };
  }
  return null;
}

export function createOnboarding({ document, window, icon, setTimer = setTimeout, clearTimer = clearTimeout }) {
  const hints = new Map();
  const chats = new Map();
  let context = {};
  let project = null;
  let positionFrame;
  const $ = (id) => document.getElementById(context.elements?.[id] || id);

  function hint(id, target, text, side = "right", symbol) {
    let item = hints.get(id);
    if (!item) {
      const node = document.createElement("aside");
      node.className = "coachmark";
      node.dataset.kind = id;
      node.setAttribute("role", "note");
      const copy = document.createElement("span");
      copy.className = "coachmark-copy";
      const arrow = document.createElementNS("http://www.w3.org/2000/svg", "svg");
      arrow.setAttribute("viewBox", "0 0 32 32");
      arrow.setAttribute("aria-hidden", "true");
      const path = document.createElementNS(arrow.namespaceURI, "path");
      path.setAttribute("d", "M29 16H4m7-7-7 7 7 7");
      arrow.append(path);
      node.append(arrow, copy);
      document.body.append(node);
      item = { id, node, copy, target, side, key: "", scope: "", timer: null, expired: false };
      hints.set(id, item);
    }
    item.target = target;
    item.side = side;
    const key = text + "|" + (symbol || "");
    const scope = `${context.page}|${context.chatId || ""}|${Boolean(context.wizard)}`;
    if (item.key !== key || item.scope !== scope) {
      clearTimer(item.timer);
      item.timer = null;
      item.expired = false;
      item.scope = scope;
      item.key = key;
      item.copy.replaceChildren();
      if (symbol) {
        const keycap = document.createElement("span");
        keycap.className = "coachmark-symbol";
        keycap.append(icon(symbol));
        item.copy.append(keycap);
      }
      const label = document.createElement("span");
      label.className = "coachmark-label";
      label.textContent = text;
      item.copy.append(label);
    }
    if (item.expired) { hide(id); return; }
    item.node.classList.add("is-visible");
    item.node.setAttribute("aria-hidden", "false");
    positionLater(120);
    positionLater(420);
    if (item.timer === null) {
      item.timer = setTimer(() => { item.expired = true; hide(id); }, 3000);
    }
    positionSoon();
  }

  function hide(id) {
    const item = hints.get(id);
    if (!item) return;
    clearTimer(item.timer);
    item.timer = null;
    item.node.classList.remove("is-visible");
    item.node.setAttribute("aria-hidden", "true");
  }

  /**
   * Стрелка от подсказки к цели. Кончается на краю блока (поля ввода сообщения),
   * а не внутри него: иначе при подсказке над полем стрелка перечёркивала текст
   * в поле. Для элементов вне блока цель — сам элемент.
   */
  function drawArrow(item, place, target, size, edge) {
    const arrow = item.node.firstChild;
    const path = arrow?.firstChild;
    if (!arrow || !path) return;
    const vertical = place.side === "above" || place.side === "below" || place.side === "voice";
    if (vertical) {
      const upward = place.side === "below";
      const border = upward ? edge.bottom : edge.top;
      const from = upward ? place.top : place.top + size.height;
      const length = Math.max(18, Math.round(Math.abs(border - from) - 4));
      arrow.setAttribute("viewBox", `0 0 32 ${length}`);
      arrow.style.width = "32px";
      arrow.style.height = `${length}px`;
      arrow.style.left = "calc(var(--coach-anchor) - 16px)";
      arrow.style.top = upward ? `-${length + 6}px` : "calc(100% + 6px)";
      path.setAttribute(
        "d",
        upward ? `M16 ${length - 2}V3m-6 6 6-6 6 6` : `M16 2V${length - 3}m-6-6 6 6 6-6`,
      );
      return;
    }
    const toRight = place.side === "right";
    const border = toRight ? edge.right : edge.left;
    const from = toRight ? place.left : place.left + size.width;
    const length = Math.max(22, Math.round(Math.abs(border - from) - 4));
    // Линия стрелки идёт ровно в центр элемента: подсказка высотой в одну
    // строку (21 px) с прежним «не ниже 16 px» уезжала на 5 px вниз.
    const lineY = Math.round(
      Math.min(Math.max(target.top + target.height / 2 - place.top, 8), Math.max(8, size.height - 8)),
    );
    arrow.setAttribute("viewBox", `0 0 ${length} 32`);
    arrow.style.width = `${length}px`;
    arrow.style.height = "32px";
    arrow.style.left = toRight ? `${-length - 6}px` : `calc(100% + 6px)`;
    arrow.style.top = `${lineY - 16}px`;
    path.setAttribute(
      "d",
      toRight ? `M${length - 2} 16H2m7-7-7 7 7 7` : `M2 16H${length - 2}m-7-7 7 7-7 7`,
    );
  }

  function positionLater(delay) {
    // Карточка создания проекта сужается уже после вызова update(), поэтому
    // одного кадра мало: повторяем пересчёт, когда вёрстка устоялась.
    setTimer(() => {
      if ([...hints.values()].some((item) => item.node.classList.contains("is-visible"))) positionSoon();
    }, delay);
  }

  function positionSoon() {
    if (positionFrame) return;
    positionFrame = window.requestAnimationFrame(() => {
      positionFrame = null;
      const viewport = { width: window.innerWidth, height: window.innerHeight };
      for (const item of hints.values()) {
        if (!item.node.classList.contains("is-visible")) continue;
        if (!item.target?.isConnected) { item.node.classList.remove("is-visible"); continue; }
        const target = item.target.getBoundingClientRect();
        const node = item.node;
        // Ширину задаём до измерения: от неё зависит, влезет ли подсказка сбоку.
        node.style.width = item.id === "draft" ? "180px" : "224px";
        const size = { width: node.offsetWidth || 224, height: node.offsetHeight || 50 };
        // Подсказки в чате живут у поля ввода сообщения и считаются от него,
        // чтобы не оказаться поверх кнопок отправки.
        const wrap = item.target.closest?.(".composer-wrap");
        const container = wrap && wrap !== item.target ? wrap.getBoundingClientRect() : null;
        const place = coachPlacement(target, size, viewport, item.side, container, Boolean(container));
        if (!place) {
          // Места нет ни сбоку, ни снизу, ни сверху — подсказка не показывается,
          // иначе её текст ложится на заголовок страницы. На следующем кадре
          // (после resize или смены экрана) она появится снова.
          node.classList.remove("is-visible");
          node.setAttribute("aria-hidden", "true");
          continue;
        }
        node.dataset.side = place.side;
        node.style.left = `${place.left}px`;
        node.style.top = `${place.top}px`;
        node.style.setProperty("--coach-anchor", `${place.anchor}px`);
        // Подсказка стоит вне поля ввода сообщения — стрелка кончается на его краю,
        // чтобы не перечёркивать текст внутри поля.
        const outside = !container
          || place.left + size.width <= container.left
          || place.left >= container.right
          || place.top + size.height <= container.top
          || place.top >= container.bottom;
        drawArrow(item, place, target, size, outside && container ? container : target);
      }
    });
  }

  function projectHint() {
    if (context.page !== "create" || !project?.input.isConnected) { hide("project"); return; }
    if (project.loading) {
      hint("project", project.submit, "Подождите, пока проект создаётся");
    } else if (project.ready && project.input.value.trim()) {
      hint("project", project.submit, "Создайте проект");
    } else {
      hint("project", project.input, "Введи название проекта");
    }
  }

  function chat() {
    if (!context.chatId) return null;
    if (!chats.has(context.chatId)) chats.set(context.chatId, { timer: null, ready: false, submitted: false });
    return chats.get(context.chatId);
  }

  function refreshChat() {
    const current = chat();
    // ready !== false: пока чат открывается, стрелки не показываем.
    const active = context.page === "chat" && context.ready !== false && current && !current.submitted &&
      !context.hasMessages && !context.busy && !context.loading && !context.readOnly &&
      context.connected && !context.imageOpen;
    const text = $("draft")?.value.trim();
    const phase = context.voicePhase;
    const voiceBusy = ["starting", "recording", "transcribing"].includes(phase) && context.voiceTarget !== "panel";
    const send = Boolean(context.wizard && active && current.ready && text && !voiceBusy && !$("send").disabled);
    const wrap = $("composer")?.closest(".composer-wrap") || $("composer");
    // Hints are overlays and must never reserve space or lift the composer.
    wrap?.classList.remove("has-send-coachmark");
    if (!active) {
      hide("draft"); hide("voice"); hide("send");
      return;
    }
    if (!text && !voiceBusy) hint("draft", $("draft"), "Здесь опиши задачу", context.wizard ? "left" : "above");
    else hide("draft");
    if (voiceIsAvailable(phase) && !send && context.voiceTarget !== "panel") {
      if (phase === "recording") hint("voice", $("mic"), "Нажми эту кнопку, чтобы закончить говорить", context.wizard ? "right" : "voice", "stop");
      else if (phase === "ready") hint("voice", $("mic"), "Нажми микрофон, чтобы надиктовать задачу", context.wizard ? "right" : "voice", "mic");
      else hide("voice");
    } else hide("voice");
    if (send) hint("send", $("send"), "Нажми «Отправить», чтобы начать создавать", "below");
    else hide("send");
  }

  function update(next) {
    if (next.page !== "create" && project) {
      clearTimer(project.timer);
      project = null;
    }
    context = next;
    projectHint();
    refreshChat();
    positionSoon();
  }

  function bindProject(input, submit) {
    if (project) clearTimer(project.timer);
    const previousHint = hints.get("project");
    if (previousHint) previousHint.scope = "";
    project = { input, submit, ready: false, loading: false, timer: null };
    input.addEventListener("input", () => {
      if (project?.input !== input) return;
      if (!input.value.trim()) {
        clearTimer(project.timer); project.timer = null; project.ready = false;
      } else if (!project.timer && !project.ready) {
        project.timer = setTimer(() => {
          if (project?.input !== input) return;
          project.ready = true; project.timer = null; projectHint();
        }, 2000);
      }
      projectHint();
    });
    projectHint();
  }

  function projectLoading(value) {
    if (!project) return;
    project.loading = value;
    if (value) { clearTimer(project.timer); project.timer = null; }
    projectHint();
  }

  function typed() {
    const current = chat();
    if (!current) return;
    if (!$("draft").value.trim()) {
      clearTimer(current.timer); current.timer = null; current.ready = false;
    } else if (!current.timer && !current.ready) {
      // Start once on the first character, not again on every keystroke.
      current.timer = setTimer(() => { current.ready = true; current.timer = null; refreshChat(); }, 5000);
    }
    refreshChat();
  }

  function dictated() {
    const current = chat();
    if (!current) return;
    clearTimer(current.timer); current.timer = null; current.ready = true;
    refreshChat();
  }

  function submitted(value = true) {
    const current = chat();
    if (!current) return;
    clearTimer(current.timer); current.timer = null; current.submitted = value;
    refreshChat();
  }

  window.addEventListener("resize", positionSoon);
  document.addEventListener("scroll", positionSoon, true);
  return { update, bindProject, projectLoading, typed, dictated, submitted };
}
