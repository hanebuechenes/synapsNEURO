cmake_minimum_required(VERSION 3.16)
project(synaps_dsp_renderer LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)

add_executable(synaps_dsp_renderer
    src/main.cpp
)

target_include_directories(synaps_dsp_renderer PRIVATE
    /opt/synapsDSP/include
)

target_link_libraries(synaps_dsp_renderer PRIVATE dl pthread m)
