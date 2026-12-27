#pragma once

#include <cstdint>
#include <string>
#include <unordered_map>
#include <vector>
#include <chrono>
#include <condition_variable>
#include <mutex>
#include <thread>
#include <libtorrent/session.hpp>
#include <libtorrent/torrent_handle.hpp>
#include <nlohmann/json.hpp>
#include <libtorrent/add_torrent_params.hpp>

namespace lt = libtorrent;

// Result returned when adding a torrent.
struct AddTorrentResult
{
    lt::torrent_handle handle;
    bool added;
};

class TorrentManager
{
public:
    TorrentManager();
    ~TorrentManager();

    AddTorrentResult addTorrent(
        const std::string &torrentPath,
        const std::string &savePath);

    nlohmann::json getTorrentStatus(std::uint32_t torrentId);

    void pauseTorrent(std::uint32_t torrentId);
    void resumeTorrent(std::uint32_t torrentId);
    void removeTorrent(std::uint32_t torrentId);

private:
    lt::torrent_handle findTorrent(std::uint32_t torrentId) const;
    void persistResumeData(const lt::torrent_handle &handle);
    void maintenanceLoop();
    void requestPeriodicResumeData();
    void processResumeDataAlerts();
    void writeResumeData(const lt::add_torrent_params &params);
    lt::session session_;

    // Engine ID -> torrent handle.
    std::unordered_map<std::uint32_t, lt::torrent_handle> torrents_;

    // Info hash -> engine ID.
    // Separate prefixes allow v1 and v2 hashes to be checked independently.
    std::unordered_map<std::string, std::uint32_t> infoHashToTorrentId_;

    // Engine ID -> all info-hash keys belonging to that torrent.
    std::unordered_map<std::uint32_t, std::vector<std::string>> torrentHashKeys_;
    // Synchronise access to torrent state and session alerts.
    std::mutex managerMutex_;

    // Background maintenance worker lifecycle.
    std::mutex maintenanceMutex_;
    std::condition_variable maintenanceCv_;
    bool stopping_ = false;
    std::thread maintenanceThread_;

    // Track outstanding asynchronous resume-data requests.
    std::unordered_map<
        std::uint32_t,
        std::chrono::steady_clock::time_point>
        pendingResumeRequests_;
    // Track checkpoint failures for reporting and retry.
    std::unordered_map<std::uint32_t, std::string>
        resumeSaveErrors_;

    // Periodic resume-data checkpoint interval.
    static constexpr std::chrono::seconds
        resumeCheckpointInterval_{30};
};
