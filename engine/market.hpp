#pragma once

#include <array>
#include <cstddef>
#include <cstdint>
#include <string>
#include <vector>

enum class Field { Open, High, Low, Close, Volume };

struct Candle {
    std::int64_t open_time;
    std::int64_t close_time;
    std::array<double, 5> values;

    double value(Field field) const { return values[static_cast<std::size_t>(field)]; }
};

struct Market {
    std::vector<Candle> candles;
    std::size_t warmup;
};

Market read_market(const char* path, const std::string& symbol, const std::string& interval,
                   std::int64_t start, std::int64_t end, std::size_t warmup);
