cmake_minimum_required(VERSION 3.20)

project(BitTEngine LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)

# Find dependencies
find_package(LibtorrentRasterbar CONFIG REQUIRED)
find_package(nlohmann_json CONFIG REQUIRED)
find_package(Threads REQUIRED)

# Structured logging
include(FetchContent)

FetchContent_Declare(
    spdlog
    GIT_REPOSITORY https://github.com/gabime/spdlog.git
    GIT_TAG v1.15.3
)

FetchContent_MakeAvailable(spdlog)

# Existing TCP IPC server
add_executable(tcp_server
    src/tcp_server.cpp
    src/torrent_metadata.cpp
    src/torrent_manager.cpp
)

target_include_directories(tcp_server
    PRIVATE
        ${CMAKE_CURRENT_SOURCE_DIR}/include
)

target_link_libraries(tcp_server
    PRIVATE
        nlohmann_json::nlohmann_json
        LibtorrentRasterbar::torrent-rasterbar
        spdlog::spdlog
)

if(WIN32)
    target_link_libraries(tcp_server PRIVATE ws2_32)
endif()

# Separate libtorrent initialization test
add_executable(libtorrent_smoke
    src/libtorrent_smoke.cpp
)

target_link_libraries(libtorrent_smoke
    PRIVATE
        LibtorrentRasterbar::torrent-rasterbar
)

# Torrent metadata inspection test
add_executable(metadata_test
    src/metadata_test.cpp
    src/torrent_metadata.cpp
)

target_include_directories(metadata_test
    PRIVATE
        ${CMAKE_CURRENT_SOURCE_DIR}/include
)

target_link_libraries(metadata_test
    PRIVATE
        LibtorrentRasterbar::torrent-rasterbar
        nlohmann_json::nlohmann_json
)

# Torrent manager lifecycle test
add_executable(torrent_manager_test
    src/torrent_manager_test.cpp
    src/torrent_manager.cpp
)

target_include_directories(torrent_manager_test
    PRIVATE
        ${CMAKE_CURRENT_SOURCE_DIR}/include
)

target_link_libraries(torrent_manager_test
    PRIVATE
        LibtorrentRasterbar::torrent-rasterbar
)

# Torrent addition test
add_executable(torrent_add_test
    src/torrent_add_test.cpp
    src/torrent_manager.cpp
)

target_include_directories(torrent_add_test
    PRIVATE
        ${CMAKE_CURRENT_SOURCE_DIR}/include
)

target_link_libraries(torrent_add_test
    PRIVATE
        LibtorrentRasterbar::torrent-rasterbar
)

# Torrent duplicate detection test
add_executable(torrent_duplicate_test
    src/torrent_duplicate_test.cpp
    src/torrent_manager.cpp
)

target_include_directories(torrent_duplicate_test
    PRIVATE
        ${CMAKE_CURRENT_SOURCE_DIR}/include
)

target_link_libraries(torrent_duplicate_test
    PRIVATE
        LibtorrentRasterbar::torrent-rasterbar
)

if(WIN32)
    add_compile_definitions(_WIN32_WINNT=0x0A00)
endif()

# Thread support for targets using TorrentManager.
foreach(target IN ITEMS
    tcp_server
    torrent_manager_test
    torrent_add_test
    torrent_duplicate_test
)
    target_link_libraries(${target} PRIVATE Threads::Threads)
endforeach()
include(CTest)

# Register self-contained tests with CTest.
# Tests requiring local torrent fixtures or a database are intentionally excluded.
if(BUILD_TESTING)
    add_test(
        NAME libtorrent_smoke
        COMMAND $<TARGET_FILE:libtorrent_smoke>
    )

    add_test(
        NAME torrent_manager_clean_shutdown
        COMMAND $<TARGET_FILE:torrent_manager_test> clean
    )

    add_test(
        NAME torrent_manager_recovery_verification
        COMMAND $<TARGET_FILE:torrent_manager_test> recovery
    )

    add_test(
        NAME torrent_manager_paused_recovery_intent
        COMMAND $<TARGET_FILE:torrent_manager_test> paused_recovery
    )

    add_test(
        NAME torrent_manager_incomplete_recovery_marker
        COMMAND $<TARGET_FILE:torrent_manager_test> incomplete
    )

    add_test(
        NAME torrent_manager_corrupt_resume_recovery
        COMMAND $<TARGET_FILE:torrent_manager_test> corrupt_resume
    )

    add_test(
        NAME torrent_manager_storage_error_recovery
        COMMAND $<TARGET_FILE:torrent_manager_test> storage_error
    )

    find_program(NODE_EXECUTABLE NAMES node)
    if(NODE_EXECUTABLE)
        add_test(
            NAME torrent_metadata_multifile_path_normalization
            COMMAND ${NODE_EXECUTABLE}
                ${CMAKE_CURRENT_SOURCE_DIR}/tests/multifile_metadata_test.cjs
                $<TARGET_FILE:metadata_test>
        )
        set_tests_properties(
            torrent_metadata_multifile_path_normalization
            PROPERTIES TIMEOUT 20
        )
    endif()

    set_tests_properties(
        libtorrent_smoke
        torrent_manager_clean_shutdown
        torrent_manager_recovery_verification
        torrent_manager_paused_recovery_intent
        torrent_manager_incomplete_recovery_marker
        torrent_manager_corrupt_resume_recovery
        torrent_manager_storage_error_recovery
        PROPERTIES TIMEOUT 30
    )
endif()
