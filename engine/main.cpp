#include "market.hpp"
#include "strategy.hpp"

#include <nlohmann/json.hpp>

#include <algorithm>
#include <cmath>
#include <iostream>
#include <limits>
#include <stdexcept>
#include <utility>

namespace {

using Json = nlohmann::json;

std::int64_t read_time(const Json& request, const char* key) {
    const auto& value = request.at(key);
    if (value.is_number_unsigned() && value.get<std::uint64_t>() >
                                          std::numeric_limits<std::int64_t>::max()) {
        throw std::runtime_error(std::string(key) + " выходит за диапазон int64");
    }
    if (!value.is_number_integer() || value.get<std::int64_t>() < 0) {
        throw std::runtime_error(std::string(key) + " должен быть неотрицательным целым");
    }
    return value.get<std::int64_t>();
}

double read_number(const Json& request, const char* key, double minimum, double maximum) {
    const auto& value = request.at(key);
    if (!value.is_number()) {
        throw std::runtime_error(std::string(key) + " должен быть числом");
    }
    const auto number = value.get<double>();
    if (!std::isfinite(number) || number < minimum || number > maximum) {
        throw std::runtime_error(std::string(key) + " выходит за допустимый диапазон");
    }
    return number;
}

double to_number(long double value) {
    const auto result = static_cast<double>(value);
    if (!std::isfinite(result) || (result == 0 && value != 0)) {
        throw std::runtime_error("Результат выходит за числовой диапазон симуляции");
    }
    return result;
}

Json simulate(const Market& market, Strategy& strategy, long double capital,
              long double fee_rate, long double slippage_rate) {
    const auto& candles = market.candles;
    for (auto& indicator : strategy.indicators) {
        indicator.calculate(candles);
    }

    auto trades = Json::array();
    long double cash = capital;
    long double quantity = 0;
    long double equity = capital;
    long double peak = capital;
    long double max_drawdown = 0;
    long double fees = 0;
    bool pending = false;

    for (std::size_t i = market.warmup; i < candles.size(); ++i) {
        const auto& candle = candles[i];
        if (pending) {
            const bool buy = quantity == 0;
            const long double open = candle.value(Field::Open);
            const auto price = open * (buy ? 1 + slippage_rate : 1 - slippage_rate);
            const auto traded = buy ? cash / (price * (1 + fee_rate)) : quantity;
            const auto notional = traded * price;
            const auto fee = notional * fee_rate;
            cash = buy ? 0 : notional - fee;
            quantity = buy ? traded : 0;
            fees += fee;
            trades.push_back({
                {"side", buy ? "buy" : "sell"},
                {"signal_close_time_ms", candles[i - 1].close_time},
                {"open_time_ms", candle.open_time},
                {"price", to_number(price)},
                {"quantity", to_number(traded)},
                {"notional", to_number(notional)},
                {"fee", to_number(fee)},
            });
        }

        equity = cash + quantity * candle.value(Field::Close);
        peak = std::max(peak, equity);
        max_drawdown = std::max(max_drawdown, (peak - equity) / peak);
        if (i + 1 < candles.size()) {
            const auto& rule = quantity == 0 ? strategy.entry : strategy.exit;
            pending = strategy.evaluate(rule, candles, i);
        }
    }

    Json summary{
        {"candles", candles.size() - market.warmup},
        {"warmup_candles", market.warmup},
        {"first_open_time_ms", candles[market.warmup].open_time},
        {"last_open_time_ms", candles.back().open_time},
        {"trades_count", trades.size()},
        {"initial_capital", to_number(capital)},
        {"ending_equity", to_number(equity)},
        {"ending_cash", to_number(cash)},
        {"ending_position", to_number(quantity)},
        {"return_pct", to_number(100 * (equity / capital - 1))},
        {"max_drawdown_pct", to_number(100 * max_drawdown)},
        {"fees_paid", to_number(fees)},
    };
    return {{"summary", std::move(summary)}, {"trades", std::move(trades)}};
}

Json run(const Json& request, const char* database) {
    auto strategy = read_strategy(request.at("strategy"));
    const auto symbol = request.at("symbol").get<std::string>();
    const auto interval = request.at("interval").get<std::string>();
    const auto start = read_time(request, "start_ms");
    const auto end = read_time(request, "end_ms");
    if (start >= end) {
        throw std::runtime_error("start_ms должен быть раньше end_ms");
    }
    const auto capital = read_number(request, "capital", std::numeric_limits<double>::denorm_min(),
                                     1e12);
    const auto fee = read_number(request, "fee_bps", 0, 9999);
    const auto slippage = read_number(request, "slippage_bps", 0, 9999);

    const auto market = read_market(database, symbol, interval, start, end, strategy.warmup());
    auto result = simulate(market, strategy, capital, fee / 10'000.L, slippage / 10'000.L);
    result["strategy"] = strategy.name;
    result["symbol"] = symbol;
    result["interval"] = interval;
    result["start_ms"] = start;
    result["end_ms"] = end;
    result["fee_bps"] = fee;
    result["slippage_bps"] = slippage;
    return result;
}

}  // namespace

int main(int argc, char* argv[]) {
    if (argc != 2) {
        std::cerr << "Usage: backtest_engine DATABASE (request JSON on stdin)\n";
        return 2;
    }
    try {
        constexpr std::size_t max_input_size = 256 * 1024;
        std::string input(max_input_size + 1, '\0');
        std::cin.read(input.data(), static_cast<std::streamsize>(input.size()));
        input.resize(static_cast<std::size_t>(std::cin.gcount()));
        if (input.size() > max_input_size) {
            throw std::runtime_error("Запрос превышает 256 КиБ");
        }
        std::cout << run(Json::parse(input), argv[1]).dump() << '\n';
        return 0;
    } catch (const std::exception& error) {
        std::cerr << error.what() << '\n';
        return 1;
    }
}
