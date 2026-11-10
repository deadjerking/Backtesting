#include "strategy.hpp"

#include <nlohmann/json.hpp>

#include <algorithm>
#include <cmath>
#include <deque>
#include <initializer_list>
#include <optional>
#include <stdexcept>
#include <string_view>
#include <utility>

namespace {

using Json = nlohmann::json;

constexpr std::array<std::string_view, 5> fields{"open", "high", "low", "close", "volume"};

std::optional<Field> find_field(std::string_view name) {
    const auto found = std::find(fields.begin(), fields.end(), name);
    if (found == fields.end()) {
        return std::nullopt;
    }
    return static_cast<Field>(found - fields.begin());
}

void check_keys(const Json& json, std::initializer_list<std::string_view> allowed,
                std::string_view context) {
    if (!json.is_object()) {
        throw std::runtime_error(std::string(context) + " должен быть объектом JSON");
    }
    for (const auto& [key, value] : json.items()) {
        if (std::find(allowed.begin(), allowed.end(), key) == allowed.end()) {
            throw std::runtime_error(std::string(context) + ": неизвестное поле " + key);
        }
    }
}

std::size_t read_window(const Json& value, std::string_view key, int minimum) {
    if (!value.is_number_integer() || value < minimum || value > 10000) {
        throw std::runtime_error(std::string(key) + " должен быть целым от " +
                                 std::to_string(minimum) + " до 10000");
    }
    return value.get<std::size_t>();
}

Indicator read_indicator(const std::string& name, const Json& spec) {
    if (name.empty() || name.size() > 64 || find_field(name) ||
        name.find_first_not_of("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_") !=
            std::string::npos) {
        throw std::runtime_error("Недопустимое имя индикатора: " + name);
    }
    check_keys(spec, {"type", "source", "period", "offset"}, "Индикатор " + name);
    const std::string type = spec.at("type").get<std::string>();
    constexpr std::pair<std::string_view, IndicatorType> types[]{
        {"sma", IndicatorType::Sma}, {"ema", IndicatorType::Ema}, {"rsi", IndicatorType::Rsi},
        {"highest", IndicatorType::Highest}, {"lowest", IndicatorType::Lowest},
    };
    const auto found = std::ranges::find_if(types, [&](const auto& item) { return item.first == type; });
    if (found == std::end(types)) {
        throw std::runtime_error("Неизвестный индикатор: " + type);
    }
    const auto source_name = spec.value("source", std::string("close"));
    const auto source = find_field(source_name);
    if (!source) {
        throw std::runtime_error("Неизвестное поле свечи: " + source_name);
    }
    const auto period = read_window(spec.at("period"), "period", 1);
    const auto offset = spec.contains("offset") ? read_window(spec.at("offset"), "offset", 0) : 0;
    return {name, found->second, *source, period, offset, {}};
}

Operand read_operand(const Json& operand, const std::vector<Indicator>& indicators) {
    if (operand.is_number()) {
        const auto number = operand.get<double>();
        if (std::isfinite(number)) {
            return number;
        }
    }
    if (!operand.is_string()) {
        throw std::runtime_error("Операнд должен быть числом, полем свечи или именем индикатора");
    }
    const auto& name = operand.get_ref<const std::string&>();
    if (const auto field = find_field(name)) {
        return *field;
    }
    const auto found = std::ranges::find(indicators, name, &Indicator::name);
    if (found == indicators.end()) {
        throw std::runtime_error("Неизвестный операнд: " + name);
    }
    return static_cast<std::size_t>(found - indicators.begin());
}

Rule read_rule(const Json& json, const std::vector<Indicator>& indicators,
               int depth, int& rule_count) {
    if (depth > 16 || ++rule_count > 128) {
        throw std::runtime_error("Правила слишком сложные: максимум 128 условий и 16 уровней");
    }
    Rule rule{};
    if (json.is_boolean()) {
        rule.op = json.get<bool>() ? Op::True : Op::False;
        return rule;
    }
    if (!json.is_object() || json.size() != 1) {
        throw std::runtime_error("Условие должно быть булевым значением или объектом с оператором");
    }
    const auto node = json.begin();
    const auto& args = node.value();
    constexpr std::pair<std::string_view, Op> operators[]{
        {"all", Op::All}, {"any", Op::Any}, {"lt", Op::Lt}, {"lte", Op::Lte},
        {"gt", Op::Gt}, {"gte", Op::Gte}, {"eq", Op::Eq},
        {"crosses_above", Op::CrossAbove}, {"crosses_below", Op::CrossBelow},
    };
    const auto found = std::ranges::find_if(operators, [&](const auto& item) {
        return item.first == node.key();
    });
    if (found == std::end(operators)) {
        throw std::runtime_error("Неизвестный оператор: " + node.key());
    }
    rule.op = found->second;
    if (rule.op == Op::All || rule.op == Op::Any) {
        if (!args.is_array() || args.empty()) {
            throw std::runtime_error(node.key() + " требует непустой массив условий");
        }
        for (const auto& arg : args) {
            auto child = read_rule(arg, indicators, depth + 1, rule_count);
            rule.warmup = std::max(rule.warmup, child.warmup);
            rule.children.push_back(std::move(child));
        }
        return rule;
    }
    if (!args.is_array() || args.size() != 2) {
        throw std::runtime_error(node.key() + " требует два операнда");
    }
    for (std::size_t i = 0; i < rule.operands.size(); ++i) {
        rule.operands[i] = read_operand(args[i], indicators);
        if (const auto* index = std::get_if<std::size_t>(&rule.operands[i])) {
            rule.warmup = std::max(rule.warmup, indicators[*index].warmup());
        }
    }
    if (rule.op == Op::CrossAbove || rule.op == Op::CrossBelow) {
        ++rule.warmup;
    }
    return rule;
}

}  // namespace

std::size_t Indicator::warmup() const {
    return offset + period - (type == IndicatorType::Rsi ? 0 : 1);
}

void Indicator::calculate(const std::vector<Candle>& candles) {
    values.resize(candles.size());
    const auto first = warmup();
    const auto source_at = [&](std::size_t i) { return candles[i - offset].value(source); };

    if (type == IndicatorType::Highest || type == IndicatorType::Lowest) {
        std::deque<std::size_t> window;
        for (std::size_t i = offset; i < candles.size(); ++i) {
            if (!window.empty() && i - window.front() >= period) {
                window.pop_front();
            }
            const auto value = source_at(i);
            while (!window.empty()) {
                const auto back = source_at(window.back());
                if (type == IndicatorType::Highest ? back > value : back < value) {
                    break;
                }
                window.pop_back();
            }
            window.push_back(i);
            if (i >= first) {
                values[i] = source_at(window.front());
            }
        }
        return;
    }

    if (type == IndicatorType::Rsi) {
        long double gains = 0;
        long double losses = 0;
        for (std::size_t i = offset + 1; i < candles.size(); ++i) {
            const long double change = static_cast<long double>(source_at(i)) - source_at(i - 1);
            const auto gain = std::max(change, 0.L);
            const auto loss = std::max(-change, 0.L);
            if (i <= first) {
                gains += gain / period;
                losses += loss / period;
            } else {
                gains += (gain - gains) / period;
                losses += (loss - losses) / period;
            }
            if (i >= first) {
                const auto total = gains + losses;
                values[i] = total == 0 ? 50 : static_cast<double>(100 * gains / total);
            }
        }
        return;
    }

    long double average = 0;
    for (std::size_t i = offset; i < candles.size(); ++i) {
        const long double price = source_at(i);
        if (i <= first) {
            average += price / period;
        } else if (type == IndicatorType::Sma) {
            average += (price - source_at(i - period)) / period;
        } else {
            average += 2 * (price - average) / (period + 1);
        }
        if (i >= first) {
            values[i] = static_cast<double>(average);
        }
    }
}

std::size_t Strategy::warmup() const {
    return std::max(entry.warmup, exit.warmup);
}

bool Strategy::evaluate(const Rule& rule, const std::vector<Candle>& candles,
                        std::size_t index) const {
    const auto evaluate_child = [&](const Rule& child) { return evaluate(child, candles, index); };
    switch (rule.op) {
        case Op::False: return false;
        case Op::True: return true;
        case Op::All: return std::ranges::all_of(rule.children, evaluate_child);
        case Op::Any: return std::ranges::any_of(rule.children, evaluate_child);
        default: break;
    }
    const auto value = [&](const Operand& operand, std::size_t i) {
        if (const auto* constant = std::get_if<double>(&operand)) {
            return *constant;
        }
        if (const auto* field = std::get_if<Field>(&operand)) {
            return candles[i].value(*field);
        }
        return indicators[std::get<std::size_t>(operand)].values[i];
    };
    const auto& [lhs, rhs] = rule.operands;
    const auto left = value(lhs, index);
    const auto right = value(rhs, index);
    switch (rule.op) {
        case Op::Lt: return left < right;
        case Op::Lte: return left <= right;
        case Op::Gt: return left > right;
        case Op::Gte: return left >= right;
        case Op::Eq: return left == right;
        case Op::CrossAbove: return left > right && value(lhs, index - 1) <= value(rhs, index - 1);
        case Op::CrossBelow: return left < right && value(lhs, index - 1) >= value(rhs, index - 1);
        default: throw std::logic_error("Неизвестный оператор условия");
    }
}

Strategy read_strategy(const nlohmann::json& json) {
    check_keys(json, {"name", "indicators", "entry", "exit"}, "Стратегия");
    Strategy strategy{};
    strategy.name = json.value("name", std::string("Без названия"));
    if (strategy.name.empty() || strategy.name.size() > 200) {
        throw std::runtime_error("name должен содержать от 1 до 200 байт UTF-8");
    }
    const auto specs = json.value("indicators", Json::object());
    if (!specs.is_object() || specs.size() > 16) {
        throw std::runtime_error("indicators должен быть объектом с максимум 16 индикаторами");
    }
    for (const auto& [name, spec] : specs.items()) {
        strategy.indicators.push_back(read_indicator(name, spec));
    }
    int rule_count = 0;
    strategy.entry = read_rule(json.at("entry"), strategy.indicators, 1, rule_count);
    strategy.exit = read_rule(json.at("exit"), strategy.indicators, 1, rule_count);
    return strategy;
}
