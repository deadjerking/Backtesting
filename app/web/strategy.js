const candleFields = [
  ['open', 'Цена открытия'], ['high', 'Максимум'], ['low', 'Минимум'],
  ['close', 'Цена закрытия'], ['volume', 'Объём'],
];
const indicatorTypes = [
  ['sma', 'SMA'], ['ema', 'EMA'], ['rsi', 'RSI'], ['highest', 'Максимум'], ['lowest', 'Минимум'],
];
const operators = [
  ['true', 'Всегда'], ['false', 'Никогда'],
  ['gt', 'Больше (>)'], ['gte', 'Больше или равно (≥)'], ['lt', 'Меньше (<)'],
  ['lte', 'Меньше или равно (≤)'], ['eq', 'Равно (=)'],
  ['crosses_above', 'Пересекает снизу вверх'], ['crosses_below', 'Пересекает сверху вниз'],
  ['all', 'Все условия'], ['any', 'Любое условие'],
];
const fieldNames = candleFields.map(([name]) => name);
const storageKey = 'backtesting.strategies.v1';
const draftKey = 'backtesting.strategy-draft.v1';
const defaultStrategy = { name: 'Buy & Hold', entry: true, exit: false };

function node(tag, className = '', text = '') {
  const element = document.createElement(tag);
  element.className = className;
  element.textContent = text;
  return element;
}

function button(text, onClick, className = 'secondary') {
  const element = node('button', `button ${className}`, text);
  element.type = 'button';
  element.addEventListener('click', onClick);
  return element;
}

function label(text, ...controls) {
  const element = node('label');
  element.append(node('span', '', text), ...controls);
  return element;
}

function select(options, value) {
  const element = node('select');
  for (const [id, text] of options) {
    const option = node('option', '', text);
    option.value = id;
    element.append(option);
  }
  element.value = value;
  return element;
}

function input(type, value) {
  const element = node('input');
  element.type = type;
  element.value = value;
  return element;
}

function integerInput(value, minimum) {
  const element = input('number', value);
  element.min = minimum;
  element.max = 10000;
  return element;
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function checkKeys(object, allowed, title) {
  if (!isObject(object)) throw new Error(`${title} должен быть объектом JSON.`);
  const unknown = Object.keys(object).find((key) => !allowed.includes(key));
  if (unknown !== undefined) throw new Error(`${title} содержит неизвестное поле «${unknown}».`);
}

function checkIndicatorName(name) {
  if (!/^[a-zA-Z0-9_]{1,64}$/.test(name) || fieldNames.includes(name)) {
    throw new Error('Имя индикатора должно содержать 1–64 латинские буквы, цифры или знак _. Имена полей свечей зарезервированы.');
  }
}

function checkInteger(value, minimum, title) {
  if (!Number.isInteger(value) || value < minimum || value > 10000) {
    throw new Error(`${title} должен быть целым числом от ${minimum} до 10000.`);
  }
}

function validateStrategy(strategy) {
  checkKeys(strategy, ['name', 'indicators', 'entry', 'exit'], 'Объект стратегии');
  const name = strategy.name === undefined ? 'Без названия' : strategy.name;
  if (typeof name !== 'string' || name.length === 0 || new TextEncoder().encode(name).length > 200) {
    throw new Error('Укажите название стратегии длиной до 200 байт UTF-8.');
  }
  const indicators = strategy.indicators === undefined ? {} : strategy.indicators;
  if (!isObject(indicators) || Object.keys(indicators).length > 16) {
    throw new Error('Стратегия может содержать до 16 индикаторов, заданных объектом indicators.');
  }
  for (const [id, indicator] of Object.entries(indicators)) {
    checkIndicatorName(id);
    checkKeys(indicator, ['type', 'source', 'period', 'offset'], `Индикатор «${id}»`);
    if (!indicatorTypes.some(([type]) => indicator.type === type)) {
      throw new Error(`Укажите поддерживаемый тип индикатора «${id}».`);
    }
    if (indicator.source !== undefined && !fieldNames.includes(indicator.source)) {
      throw new Error(`Выберите поле свечи для индикатора «${id}».`);
    }
    checkInteger(indicator.period, 1, `Период индикатора «${id}»`);
    if (indicator.offset !== undefined) checkInteger(indicator.offset, 0, `Сдвиг индикатора «${id}»`);
  }
  const references = new Set([...fieldNames, ...Object.keys(indicators)]);
  let count = 0;
  function checkRule(rule, title, depth) {
    count += 1;
    if (count > 128 || depth > 16) throw new Error('Допустимо до 128 условий и 16 уровней вложенности.');
    if (typeof rule === 'boolean') return;
    if (!isObject(rule) || Object.keys(rule).length !== 1) {
      throw new Error(`${title} должен быть true, false или объектом с одним оператором.`);
    }
    const [[operator, operands]] = Object.entries(rule);
    if (!operators.slice(2).some(([id]) => id === operator)) {
      throw new Error(`${title} содержит неизвестный оператор «${operator}».`);
    }
    if (operator === 'all' || operator === 'any') {
      if (!Array.isArray(operands) || operands.length === 0) {
        throw new Error(`${title} должен содержать минимум одно условие в группе.`);
      }
      operands.forEach((child, index) => checkRule(child, `${title}, условие ${index + 1}`, depth + 1));
      return;
    }
    if (!Array.isArray(operands) || operands.length !== 2) throw new Error(`${title} должен сравнивать два значения.`);
    for (const operand of operands) {
      if (!Number.isFinite(operand) && !references.has(operand)) {
        throw new Error(`${title} должен сравнивать числа, поля свечей или заданные индикаторы.`);
      }
    }
  }
  checkRule(strategy.entry, 'Вход', 1);
  checkRule(strategy.exit, 'Выход', 1);
  return { ...strategy, name };
}

function replaceReference(rule, previous, replacement) {
  if (typeof rule === 'boolean') return rule;
  const [[operator, operands]] = Object.entries(rule);
  if (operator === 'all' || operator === 'any') {
    return { [operator]: operands.map((child) => replaceReference(child, previous, replacement)) };
  }
  return { [operator]: operands.map((operand) => operand === previous ? replacement : operand) };
}

function readSavedStrategies() {
  try {
    const items = JSON.parse(localStorage.getItem(storageKey) ?? '[]');
    return Array.isArray(items) ? items.map(validateStrategy) : [];
  } catch {
    return [];
  }
}

export function mountStrategyEditor(container, { presets = [] } = {}) {
  const templates = [];
  for (const preset of presets) {
    try { templates.push(validateStrategy(preset)); } catch { /* Skip invalid files. */ }
  }
  if (templates.length === 0) templates.push(defaultStrategy);
  let draft;
  try { draft = validateStrategy(JSON.parse(localStorage.getItem(draftKey))); } catch { /* Start on the default. */ }
  let current = structuredClone(draft ?? templates[0]);
  let saved = readSavedStrategies();
  let selection = draft ? '' : 'preset:0';
  let rawMode = false;

  const toolbar = node('div', 'stack strategy-toolbar');
  const editor = node('div', 'stack');
  const message = node('p', 'muted strategy-message');
  message.setAttribute('role', 'status');
  const json = node('textarea', 'strategy-json');
  json.rows = 13;
  json.spellcheck = false;
  const file = input('file', '');
  file.accept = '.json,application/json';
  file.hidden = true;
  container.replaceChildren(toolbar, editor, message, file);

  function showMessage(text = '', isError = false) {
    message.textContent = text;
    message.hidden = text === '';
    message.classList.toggle('error', isError);
  }

  function attempt(action) {
    showMessage();
    try {
      action();
    } catch (error) {
      showMessage(error.message, true);
    }
  }

  function getStrategy() {
    if (!rawMode) return structuredClone(validateStrategy(current));
    return validateStrategy(parseJson(json.value));
  }

  function rememberDraft() {
    try {
      localStorage.setItem(draftKey, JSON.stringify(getStrategy()));
    } catch { /* Keep the last valid draft when the current edit is incomplete. */ }
  }

  function setStrategy(strategy, nextSelection = '') {
    current = structuredClone(validateStrategy(strategy));
    selection = nextSelection;
    rawMode = false;
    render();
  }

  function loadStrategy(strategy) {
    const normalized = validateStrategy(strategy);
    const index = templates.findIndex((preset) => JSON.stringify(preset) === JSON.stringify(normalized));
    setStrategy(normalized, index === -1 ? '' : `preset:${index}`);
  }

  function parseJson(text) {
    try {
      return JSON.parse(text);
    } catch {
      throw new Error('Проверьте синтаксис JSON.');
    }
  }

  function renderToolbar() {
    const choices = [['', 'Текущая стратегия']];
    templates.forEach((strategy, index) => choices.push([`preset:${index}`, `Шаблон · ${strategy.name}`]));
    saved.forEach((strategy) => choices.push([`saved:${strategy.name}`, `Моя · ${strategy.name}`]));
    const picker = select(choices, selection);
    picker.addEventListener('change', () => attempt(() => {
      const id = picker.value;
      if (id.startsWith('preset:')) setStrategy(templates[Number(id.slice(7))], id);
      if (id.startsWith('saved:')) setStrategy(saved.find(({ name }) => name === id.slice(6)), id);
    }));
    const actions = node('div', 'actions');
    actions.append(
      button('Сохранить в браузере', () => attempt(() => {
        const strategy = getStrategy();
        const next = [...readSavedStrategies().filter(({ name }) => name !== strategy.name), strategy];
        try {
          localStorage.setItem(storageKey, JSON.stringify(next));
        } catch {
          throw new Error('Браузер не смог сохранить стратегию. Её можно скачать в JSON.');
        }
        saved = next;
        selection = `saved:${strategy.name}`;
        renderToolbar();
        showMessage(`«${strategy.name}» сохранена в браузере.`);
      })),
      button('Импорт JSON', () => file.click()),
      button('Скачать JSON', () => attempt(() => {
        const strategy = getStrategy();
        const url = URL.createObjectURL(new Blob([JSON.stringify(strategy, null, 2)], { type: 'application/json' }));
        const download = node('a');
        download.href = url;
        download.download = `${strategy.name.replace(/[^\p{L}\p{N}_.-]+/gu, '_')}.json`;
        download.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      })),
      button(rawMode ? 'Применить JSON' : 'Редактировать JSON', () => attempt(() => {
        if (rawMode) {
          current = getStrategy();
        } else {
          json.value = JSON.stringify(current, null, 2);
        }
        rawMode = !rawMode;
        render();
      })),
    );
    toolbar.replaceChildren(label('Стратегия', picker), actions);
  }

  function indicatorRow(id, spec) {
    const row = node('div', 'field-grid indicator-row');
    const name = input('text', id);
    name.maxLength = 64;
    name.addEventListener('change', () => {
      attempt(() => {
        const next = name.value.trim();
        if (next === id) return;
        checkIndicatorName(next);
        if (Object.hasOwn(current.indicators, next)) throw new Error(`Индикатор «${next}» уже существует.`);
        current.indicators = Object.fromEntries(Object.entries(current.indicators).map(([key, value]) => [key === id ? next : key, value]));
        current.entry = replaceReference(current.entry, id, next);
        current.exit = replaceReference(current.exit, id, next);
        renderEditor();
      });
      name.value = id;
    });
    const type = select(indicatorTypes, spec.type);
    type.addEventListener('change', () => { spec.type = type.value; });
    const source = select(candleFields, spec.source ?? 'close');
    source.addEventListener('change', () => { spec.source = source.value; });
    const period = integerInput(spec.period, 1);
    period.addEventListener('input', () => { spec.period = period.valueAsNumber; });
    const offset = integerInput(spec.offset ?? 0, 0);
    offset.addEventListener('input', () => { spec.offset = offset.valueAsNumber; });
    const remove = button('Удалить', () => attempt(() => {
      if ([current.entry, current.exit].some((rule) => JSON.stringify(rule) !== JSON.stringify(replaceReference(rule, id, null)))) {
        throw new Error(`«${id}» используется в условии. Сначала измените условие.`);
      }
      delete current.indicators[id];
      renderEditor();
    }), 'danger');
    remove.setAttribute('aria-label', `Удалить индикатор ${id}`);
    row.append(label('Имя', name), label('Тип', type), label('Поле свечи', source),
      label('Период', period), label('Сдвиг', offset), remove);
    return row;
  }

  function operandEditor(title, value, update) {
    const refs = [
      ...candleFields,
      ...Object.keys(current.indicators ?? {}).map((id) => [id, id]),
    ];
    const choices = [['number', 'Число'], ...refs.map(([id, text]) => [`ref:${id}`, text])];
    const isNumber = typeof value === 'number';
    const choice = select(choices, isNumber ? 'number' : `ref:${value}`);
    const number = input('number', value);
    number.className = 'strategy-number';
    number.step = 'any';
    number.hidden = !isNumber;
    number.setAttribute('aria-label', `${title}, число`);
    choice.addEventListener('change', () => {
      number.hidden = choice.value !== 'number';
      if (number.hidden) {
        update(choice.value.slice(4));
      } else {
        if (!Number.isFinite(number.valueAsNumber)) number.value = '0';
        update(number.valueAsNumber);
        number.focus();
      }
    });
    number.addEventListener('input', () => update(number.valueAsNumber));
    const field = label(title, choice, number);
    field.classList.add('strategy-operand');
    return field;
  }

  function ruleEditor(rule, update, depth = 1, remove) {
    const block = node('div', 'rule stack');
    const operator = typeof rule === 'boolean' ? String(rule) : Object.keys(rule)[0];
    const group = operator === 'all' || operator === 'any';
    const available = depth < 16 ? operators : operators.filter(([id]) => id !== 'all' && id !== 'any');
    const operation = select(available, operator);
    operation.addEventListener('change', () => {
      const next = operation.value;
      if (next === 'true' || next === 'false') {
        update(next === 'true');
      } else if (next === 'all' || next === 'any') {
        update({ [next]: group ? rule[operator] : [rule] });
      } else {
        update({ [next]: typeof rule === 'boolean' || group ? ['close', 0] : rule[operator] });
      }
      renderEditor();
    });
    const header = node('div', 'actions');
    header.append(label('Условие', operation));
    if (remove) header.append(button('Убрать', remove, 'danger'));
    block.append(header);
    if (group) {
      for (const [index, child] of rule[operator].entries()) {
        const children = rule[operator];
        const removeChild = children.length > 1 ? () => { children.splice(index, 1); renderEditor(); } : undefined;
        block.append(ruleEditor(child, (changed) => { children[index] = changed; }, depth + 1, removeChild));
      }
      const add = node('div', 'actions');
      add.append(button('Добавить условие', () => attempt(() => {
        const children = rule[operator];
        children.push({ gt: ['close', 0] });
        renderEditor();
      })));
      block.append(add);
    } else if (typeof rule !== 'boolean') {
      const values = node('div', 'field-grid strategy-condition');
      rule[operator].forEach((operand, index) => {
        values.append(operandEditor(index ? 'Правое значение' : 'Левое значение', operand, (changed) => {
          rule[operator][index] = changed;
        }));
      });
      block.append(values);
    }
    return block;
  }

  function renderEditor() {
    rememberDraft();
    if (rawMode) {
      const field = label('JSON стратегии', json);
      const reset = button('Отмена', () => { rawMode = false; showMessage(); render(); });
      const actions = node('div', 'actions');
      actions.append(reset);
      editor.replaceChildren(field, actions);
      return;
    }
    const name = input('text', current.name);
    name.addEventListener('input', () => { current.name = name.value; });
    const indicators = node('div', 'stack');
    indicators.append(node('h3', '', 'Индикаторы'));
    const specs = Object.entries(current.indicators ?? {});
    for (const [id, spec] of specs) indicators.append(indicatorRow(id, spec));
    const actions = node('div', 'actions');
    const add = button('Добавить индикатор', () => attempt(() => {
      current.indicators ??= {};
      let index = 1;
      while (Object.hasOwn(current.indicators, `indicator_${index}`)) index += 1;
      current.indicators[`indicator_${index}`] = { type: 'sma', source: 'close', period: 20 };
      renderEditor();
    }));
    add.disabled = specs.length >= 16;
    actions.append(add);
    indicators.append(actions);
    const rules = node('div', 'field-grid');
    for (const [side, title] of [['entry', 'Вход'], ['exit', 'Выход']]) {
      const section = node('div', 'stack');
      section.append(node('h3', '', title), ruleEditor(current[side], (changed) => { current[side] = changed; }));
      rules.append(section);
    }
    editor.replaceChildren(label('Название', name), indicators, rules);
  }

  function render() {
    renderToolbar();
    renderEditor();
  }

  file.addEventListener('change', async () => {
    const chosen = file.files[0];
    if (!chosen) return;
    file.value = '';
    showMessage();
    try {
      if (chosen.size > 256 * 1024) throw new Error('Размер файла должен быть меньше 256 КиБ.');
      setStrategy(parseJson(await chosen.text()));
      showMessage(`Стратегия «${current.name}» загружена.`);
    } catch (error) {
      showMessage(error.message, true);
    }
  });
  editor.addEventListener('input', rememberDraft);
  editor.addEventListener('change', rememberDraft);

  showMessage();
  render();
  return { getStrategy, loadStrategy };
}
