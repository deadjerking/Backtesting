cmake_minimum_required(VERSION 3.16)
project(backtesting LANGUAGES CXX)

find_package(SQLite3 REQUIRED)
find_package(nlohmann_json 3.11 REQUIRED)

add_executable(backtest_engine engine/main.cpp engine/market.cpp engine/strategy.cpp)
target_compile_features(backtest_engine PRIVATE cxx_std_20)
target_link_libraries(backtest_engine PRIVATE SQLite::SQLite3 nlohmann_json::nlohmann_json)
if(CMAKE_CXX_COMPILER_ID MATCHES "GNU|Clang")
    target_compile_options(backtest_engine PRIVATE -Wall -Wextra -Wpedantic)
endif()
