#include "market.hpp"

#include <sqlite3.h>

#include <algorithm>
#include <cmath>
#include <memory>
#include <stdexcept>

namespace {

constexpr int max_candles = 100'000;

void check(sqlite3* db, int code) {
    if (code != SQLITE_OK) {
        throw std::runtime_error(std::string("SQLite: ") + sqlite3_errmsg(db));
    }
}

void read_rows(sqlite3* db, const char* sql, const std::string& symbol,
               const std::string& interval, std::int64_t start, std::int64_t bound,
               std::vector<Candle>& candles) {
    sqlite3_stmt* handle = nullptr;
    const int prepared = sqlite3_prepare_v2(db, sql, -1, &handle, nullptr);
    const std::unique_ptr<sqlite3_stmt, decltype(&sqlite3_finalize)> query(handle, sqlite3_finalize);
    check(db, prepared);
    check(db, sqlite3_bind_text(handle, 1, symbol.c_str(), -1, SQLITE_TRANSIENT));
    check(db, sqlite3_bind_text(handle, 2, interval.c_str(), -1, SQLITE_TRANSIENT));
    check(db, sqlite3_bind_int64(handle, 3, start));
    check(db, sqlite3_bind_int64(handle, 4, bound));

    int result;
    while ((result = sqlite3_step(handle)) == SQLITE_ROW) {
        Candle candle{sqlite3_column_int64(handle, 0), sqlite3_column_int64(handle, 1), {}};
        for (std::size_t i = 0; i < candle.values.size(); ++i) {
            candle.values[i] = sqlite3_column_double(handle, static_cast<int>(i) + 2);
            if (!std::isfinite(candle.values[i]) || candle.values[i] < 0 ||
                (i < 4 && candle.values[i] == 0)) {
                throw std::runtime_error("Некорректная цена или объём в SQLite");
            }
        }
        candles.push_back(candle);
    }
    if (result != SQLITE_DONE) {
        check(db, result);
    }
}

}  // namespace

Market read_market(const char* path, const std::string& symbol, const std::string& interval,
                   std::int64_t start, std::int64_t end, std::size_t warmup) {
    sqlite3* handle = nullptr;
    const int opened = sqlite3_open_v2(path, &handle, SQLITE_OPEN_READONLY, nullptr);
    const std::unique_ptr<sqlite3, decltype(&sqlite3_close)> db(handle, sqlite3_close);
    if (!db) {
        throw std::runtime_error("Не удалось открыть SQLite");
    }
    check(handle, opened);
    check(handle, sqlite3_busy_timeout(handle, 5000));
    check(handle, sqlite3_exec(handle, "BEGIN", nullptr, nullptr, nullptr));

    Market market{{}, warmup};
    if (warmup != 0) {
        read_rows(handle, R"sql(
            SELECT open_time, close_time, open, high, low, close, volume FROM candles
            WHERE symbol = ?1 AND interval = ?2 AND open_time < ?3 AND close_time < ?3
            ORDER BY open_time DESC LIMIT ?4
        )sql", symbol, interval, start, static_cast<std::int64_t>(warmup), market.candles);
        std::reverse(market.candles.begin(), market.candles.end());
    }
    const auto history_size = market.candles.size();
    read_rows(handle, R"sql(
        SELECT open_time, close_time, open, high, low, close, volume FROM candles
        WHERE symbol = ?1 AND interval = ?2 AND open_time >= ?3 AND open_time < ?4
          AND close_time < ?4
        ORDER BY open_time ASC LIMIT 100001
    )sql", symbol, interval, start, end, market.candles);
    check(handle, sqlite3_exec(handle, "COMMIT", nullptr, nullptr, nullptr));

    const auto count = market.candles.size() - history_size;
    if (count == 0) {
        throw std::runtime_error("За указанный период в SQLite нет закрытых свечей");
    }
    if (count > max_candles) {
        throw std::runtime_error("Слишком много свечей: максимум 100000 за прогон");
    }
    if (history_size < warmup) {
        throw std::runtime_error("Недостаточно свечей до начала прогона: нужно " +
                                 std::to_string(warmup) + ", найдено " +
                                 std::to_string(history_size));
    }
    return market;
}
