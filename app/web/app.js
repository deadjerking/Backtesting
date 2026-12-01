import { mountStrategyEditor } from "./strategy.js";

const byId = (id) => document.getElementById(id);
const runForm = byId("run-form");
const importForm = byId("import-form");
const runButton = byId("run-submit");
const importButton = byId("import-submit");
const quickStrategy = byId("quick-strategy");
const countFormat = new Intl.NumberFormat("ru-RU");
const decimalFormat = new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 8 });
const moneyFormat = new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 2 });
const utcFormat = new Intl.DateTimeFormat("ru-RU", {
    timeZone: "UTC", dateStyle: "short", timeStyle: "medium",
});

let editor;
let presets = [];
let engineReady = false;
let serverReady = false;
let running = false;
let importing = false;
let currentRun;
let shownTrades = 0;
let runFormTouched = false;

async function request(path, { method = "GET", body } = {}) {
    let response;
    try {
        response = await fetch(path, {
            method,
            cache: "no-store",
            ...(body && { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
        });
    } catch (error) {
        throw new Error("Сервер недоступен. Проверь, запущен ли Backtesting.", { cause: error });
    }
    const data = await response.json().catch(() => null);
    if (response.ok && data !== null) return data;

    const detail = data?.detail;
    const message = Array.isArray(detail)
        ? detail.map(({ loc, msg }) => `${loc.slice(1).join(".")} — ${msg}`).join(". ")
        : detail;
    const error = new Error(message || `Ошибка запроса (${response.status})`);
    error.status = response.status;
    throw error;
}

function showMessage(id, message, error = false) {
    const element = byId(id);
    element.textContent = message;
    element.toggleAttribute("data-error", error);
}

function updateButtons() {
    runButton.disabled = running || !editor || !serverReady || !engineReady;
    importButton.disabled = importing || !serverReady;
}

function refreshStrategySummary() {
    if (!editor) return;
    try {
        const strategy = editor.getStrategy();
        byId("selected-strategy").textContent = strategy.name || "Стратегия без названия";
        const samePreset = presets.findIndex((preset) => JSON.stringify(strategy) === JSON.stringify(preset));
        quickStrategy.value = samePreset < 0 ? "" : String(samePreset);
    } catch (error) {
        byId("selected-strategy").textContent = error.message;
        quickStrategy.value = "";
    }
}

function showPage() {
    const pages = ["backtest", "candles", "strategy", "results"];
    const requested = location.hash.slice(1);
    const page = pages.includes(requested) ? requested : "backtest";
    for (const id of pages) {
        byId(id).hidden = id !== page;
        const link = document.querySelector(`nav a[href="#${id}"]`);
        if (id === page) link.setAttribute("aria-current", "page");
        else link.removeAttribute("aria-current");
    }
    if (page === "backtest") refreshStrategySummary();
}

function option(value, label) {
    const element = document.createElement("option");
    element.value = value;
    element.textContent = label;
    return element;
}

async function refreshConnection() {
    try {
        const [config] = await Promise.all([request("/ui/config"), request("/health")]);
        serverReady = true;
        engineReady = config.engine_ready;
        if (!editor) {
            for (const form of [runForm, importForm]) {
                const select = form.elements.namedItem("interval");
                select.replaceChildren(...config.intervals.map((value) => option(value, value)));
                select.value = config.intervals.includes("5m") ? "5m" : config.intervals[0];
            }
            presets = config.presets;
            quickStrategy.replaceChildren(option("", "Текущая стратегия"), ...presets.map(
                (preset, index) => option(String(index), preset.name || `Шаблон ${index + 1}`),
            ));
            quickStrategy.options[0].disabled = true;
            quickStrategy.disabled = presets.length === 0;
            editor = mountStrategyEditor(byId("strategy-editor"), { presets });
            refreshStrategySummary();
        }
        byId("server-state").textContent = "Сервер доступен";
        byId("engine-state").textContent = engineReady ? "Движок готов" : "Собери C++-движок";
    } catch (error) {
        serverReady = engineReady = false;
        byId("server-state").textContent = "Сервер недоступен";
        byId("engine-state").textContent = "Статус движка неизвестен";
        if (!editor) byId("strategy-editor").textContent = error.message;
    } finally {
        byId("server-dot").dataset.state = serverReady ? "online" : "offline";
        byId("engine-dot").dataset.state = engineReady ? "online" : "offline";
        updateButtons();
    }
}

function marketFields(form) {
    const fields = Object.fromEntries(new FormData(form));
    const start = `${fields.start}Z`;
    const end = fields.end ? `${fields.end}Z` : undefined;
    if (end && Date.parse(start) >= Date.parse(end)) {
        throw new Error("Начало периода должно быть раньше конца.");
    }
    return { symbol: fields.symbol.trim().toUpperCase(), interval: fields.interval, start, end };
}

function appendCells(row, values) {
    for (const value of values) {
        const cell = row.insertCell();
        if (value instanceof Node) cell.append(value);
        else cell.textContent = value;
    }
}

function utcInput(milliseconds) {
    return new Date(milliseconds).toISOString().slice(0, -1);
}

async function useDataset(dataset, button = null) {
    if (button) button.disabled = true;
    try {
        const query = new URLSearchParams({
            symbol: dataset.symbol,
            interval: dataset.interval,
            start: new Date(dataset.last_open_time).toISOString(),
            limit: "1",
        });
        const data = await request(`/candles?${query}`);
        const last = data.candles[0];
        if (last?.open_time !== dataset.last_open_time) {
            throw new Error("Набор свечей изменился. Обнови список.");
        }
        if (!button && runFormTouched) return;
        runFormTouched = true;
        runForm.elements.namedItem("symbol").value = dataset.symbol;
        runForm.elements.namedItem("interval").value = dataset.interval;
        runForm.elements.namedItem("start").value = utcInput(dataset.first_open_time);
        runForm.elements.namedItem("end").value = utcInput(last.close_time + 1);
        showMessage("run-message", "Выбран весь набор. Для стратегии с индикаторами оставь перед началом свечи на прогрев.");
        if (button) location.hash = "backtest";
    } catch (error) {
        showMessage("datasets-state", error.message, true);
        byId("datasets-state").hidden = false;
    } finally {
        if (button) button.disabled = false;
    }
}

async function refreshDatasets() {
    const button = byId("refresh-datasets");
    button.disabled = true;
    try {
        const datasets = await request("/datasets");
        const rows = byId("datasets-rows");
        rows.replaceChildren();
        for (const dataset of datasets) {
            const use = document.createElement("button");
            use.type = "button";
            use.className = "button secondary";
            use.textContent = "Выбрать";
            use.setAttribute("aria-label", `Выбрать ${dataset.symbol} ${dataset.interval}`);
            use.addEventListener("click", () => useDataset(dataset, use));
            appendCells(rows.insertRow(), [
                dataset.symbol, dataset.interval, countFormat.format(dataset.candle_count),
                utcFormat.format(dataset.first_open_time), utcFormat.format(dataset.last_open_time), use,
            ]);
        }
        byId("datasets-table").hidden = datasets.length === 0;
        byId("datasets-state").hidden = datasets.length > 0;
        showMessage("datasets-state", "В базе пока нет свечей.");
        return datasets;
    } catch (error) {
        byId("datasets-state").hidden = false;
        showMessage("datasets-state", error.message, true);
        return [];
    } finally {
        button.disabled = false;
    }
}

function appendMetric(parent, label, value, className = "") {
    const group = document.createElement("div");
    group.className = className;
    const term = document.createElement("dt");
    term.textContent = label;
    const description = document.createElement("dd");
    description.textContent = value;
    group.append(term, description);
    parent.append(group);
    return description;
}

function showTradePage() {
    const trades = currentRun?.result?.trades || [];
    const next = Math.min(shownTrades + 100, trades.length);
    for (const trade of trades.slice(shownTrades, next)) {
        const row = byId("trades-rows").insertRow();
        appendCells(row, [
            utcFormat.format(trade.open_time_ms), trade.side === "buy" ? "Покупка" : "Продажа",
            ...[trade.price, trade.quantity, trade.notional, trade.fee].map((value) => decimalFormat.format(value)),
        ]);
        row.cells[1].className = trade.side === "buy" ? "buy" : "sell";
    }
    shownTrades = next;
    byId("trades-state").textContent = trades.length
        ? `Показано ${countFormat.format(shownTrades)} из ${countFormat.format(trades.length)}`
        : "За этот период стратегия не совершила сделок.";
    byId("trades-table").hidden = trades.length === 0;
    byId("more-trades").hidden = shownTrades >= trades.length;
}

function showRun(run) {
    currentRun = run;
    const states = {
        queued: "Прогон в очереди", running: "Движок выполняет прогон", completed: "Прогон завершён",
        failed: run.error || "Прогон завершился с ошибкой",
    };
    const result = run.result;
    byId("result-status").hidden = Boolean(result);
    showMessage("result-status", states[run.status], run.status === "failed");
    byId("recent-run").textContent = result ? `${result.strategy} · ${result.symbol}` : states[run.status];
    byId("recent-link").hidden = false;
    byId("result-content").hidden = !result;
    byId("save-result").hidden = !result;
    byId("result-context").textContent = result ? `${result.strategy} · ${result.symbol} · ${result.interval}` : `Прогон ${run.run_id}`;
    if (!result) return;

    const summary = result.summary;
    const metrics = byId("result-metrics");
    metrics.replaceChildren();
    const sign = summary.return_pct > 0 ? "+" : "";
    const returnValue = appendMetric(metrics, "Доходность", `${sign}${moneyFormat.format(summary.return_pct)} %`, "card");
    if (summary.return_pct !== 0) returnValue.className = summary.return_pct > 0 ? "positive" : "negative";
    appendMetric(metrics, "Макс. просадка", `${moneyFormat.format(summary.max_drawdown_pct)} %`, "card");
    appendMetric(metrics, "Стоимость портфеля", moneyFormat.format(summary.ending_equity), "card");
    appendMetric(metrics, "Сделки", countFormat.format(summary.trades_count), "card");

    const details = byId("result-details");
    details.replaceChildren();
    const values = [
        ["Начало, UTC", utcFormat.format(result.start_ms)], ["Конец, UTC", utcFormat.format(result.end_ms)],
        ["Свечи", countFormat.format(summary.candles)], ["Свечи прогрева", countFormat.format(summary.warmup_candles)],
        ["Стартовый капитал", moneyFormat.format(summary.initial_capital)],
        ["Свободный остаток", moneyFormat.format(summary.ending_cash)],
        ["Открытая позиция", decimalFormat.format(summary.ending_position)],
        ["Комиссии", decimalFormat.format(summary.fees_paid)],
    ];
    for (const [label, value] of values) appendMetric(details, label, value);
    byId("trades-rows").replaceChildren();
    shownTrades = 0;
    showTradePage();
}

function rememberRun(id) {
    try {
        sessionStorage.setItem("backtesting.last-run", id);
    } catch {
        // A disabled browser store does not prevent running a test.
    }
}

function lastRun() {
    try {
        return sessionStorage.getItem("backtesting.last-run");
    } catch {
        return null;
    }
}

async function pollRun(id) {
    let failures = 0;
    while (true) {
        try {
            const run = await request(`/backtests/${encodeURIComponent(id)}`);
            showRun(run);
            if (run.status === "completed" || run.status === "failed") return;
            failures = 0;
        } catch (error) {
            failures += 1;
            if (error.status === 404 || failures >= 4) {
                showRun({ run_id: id, status: "failed", error: error.message });
                return;
            }
            showMessage("result-status", "Восстанавливаем связь с сервером…");
        }
        await new Promise((resolve) => setTimeout(resolve, 750));
    }
}

importForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (importing) return;
    importing = true;
    updateButtons();
    showMessage("import-message", "Загружаем свечи…");
    const started = performance.now();
    try {
        const data = await request("/candles/import", { method: "POST", body: marketFields(importForm) });
        const seconds = moneyFormat.format((performance.now() - started) / 1000);
        const counts = `Получено ${countFormat.format(data.fetched)}, записано ${countFormat.format(data.inserted)}, уже в базе ${countFormat.format(data.duplicates)}.`;
        showMessage("import-message", `${counts} Запрос занял ${seconds} с.`);
        await refreshDatasets();
    } catch (error) {
        showMessage("import-message", error.message, true);
    } finally {
        importing = false;
        updateButtons();
    }
});

runForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (running) return;
    running = true;
    updateButtons();
    showMessage("run-message", "Запускаем тест…");
    try {
        const body = marketFields(runForm);
        for (const key of ["capital", "fee_bps", "slippage_bps"]) {
            body[key] = runForm.elements.namedItem(key).valueAsNumber;
        }
        if (body.capital <= 0) throw new Error("Капитал должен быть больше нуля.");
        body.strategy = editor.getStrategy();
        const run = await request("/backtests", { method: "POST", body });
        rememberRun(run.run_id);
        showRun(run);
        location.hash = "results";
        showMessage("run-message", "");
        await pollRun(run.run_id);
    } catch (error) {
        showMessage("run-message", error.message, true);
    } finally {
        running = false;
        updateButtons();
    }
});

quickStrategy.addEventListener("change", () => {
    if (quickStrategy.value === "") return;
    try {
        editor.loadStrategy(presets[Number(quickStrategy.value)]);
        refreshStrategySummary();
        showMessage("run-message", "");
    } catch (error) {
        showMessage("run-message", error.message, true);
        refreshStrategySummary();
    }
});

byId("save-result").addEventListener("click", () => {
    if (!currentRun?.result) return;
    const file = new Blob([JSON.stringify(currentRun, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(file);
    const link = document.createElement("a");
    link.href = url;
    link.download = `backtest-${currentRun.run_id}.json`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
});
byId("more-trades").addEventListener("click", showTradePage);
byId("refresh-datasets").addEventListener("click", refreshDatasets);
window.addEventListener("hashchange", showPage);
runForm.addEventListener("input", () => { runFormTouched = true; });

showPage();
const today = new Date();
today.setUTCHours(0, 0, 0, 0);
importForm.elements.namedItem("start").value = utcInput(today.getTime() - 86_400_000);
importForm.elements.namedItem("end").value = utcInput(today.getTime());
const savedRun = lastRun();
if (savedRun) running = true;
void Promise.all([refreshConnection(), refreshDatasets()]).then(([, datasets]) => {
    const initial = datasets.find(({ symbol, interval }) => symbol === "BTCUSDT" && interval === "5m") || datasets[0];
    if (initial && !runFormTouched && editor) return useDataset(initial);
    if (!initial) showMessage("run-message", "Сначала загрузи историю в разделе «Свечи».");
});
setInterval(refreshConnection, 15_000);
if (savedRun) {
    void pollRun(savedRun).finally(() => {
        running = false;
        updateButtons();
    });
}
