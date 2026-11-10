#pragma once

#include "market.hpp"

#include <nlohmann/json_fwd.hpp>

#include <variant>

enum class IndicatorType { Sma, Ema, Rsi, Highest, Lowest };

struct Indicator {
    std::string name;
    IndicatorType type;
    Field source;
    std::size_t period;
    std::size_t offset;
    std::vector<double> values;

    std::size_t warmup() const;
    void calculate(const std::vector<Candle>& candles);
};

using Operand = std::variant<double, Field, std::size_t>;

enum class Op { False, True, All, Any, Lt, Lte, Gt, Gte, Eq, CrossAbove, CrossBelow };

struct Rule {
    Op op;
    std::array<Operand, 2> operands{};
    std::vector<Rule> children;
    std::size_t warmup = 0;
};

struct Strategy {
    std::string name;
    std::vector<Indicator> indicators;
    Rule entry;
    Rule exit;

    std::size_t warmup() const;
    bool evaluate(const Rule& rule, const std::vector<Candle>& candles, std::size_t index) const;
};

Strategy read_strategy(const nlohmann::json& json);
