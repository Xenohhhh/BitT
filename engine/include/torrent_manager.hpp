#pragma once
#include <filesystem>
#include <cstdint>
#include <string>
#include <unordered_map>
#include <vector>
#include <chrono>
#include <unordered_set>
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
        const std::string &savePath,
        bool desiredPaused = false,
        bool recoveryTorrent = false);

    nlohmann::json getTorrentStatus(std::uint32_t torrentId);

    void pauseTorrent(std::uint32_t torrentId);
    void resumeTorrent(std::uint32_t torrentId);
    void removeTorrent(std::uint32_t torrentId);

    // Backend acknowledgement that every SQLite torrent was restored.
    void markRecoveryComplete();

    // Only an explicit shutdown command makes marker clearing safe.
    void markShutdownRequested();
    void shutdown();

private:
    friend struct TorrentManagerRegressionAccess;

    struct TorrentError
    {
        std::string kind;
        int code = 0;
        std::string category;
        std::string message;
        std::string file;
        int operation = -1;
        bool diskFull = false;
        bool uploadModeObserved = false;
    };

    lt::torrent_handle findTorrent(std::uint32_t torrentId) const;
    void persistResumeData(const lt::torrent_handle &handle);
    void persistResumeData(
        const lt::torrent_handle &handle,
        std::chrono::steady_clock::time_point deadline);
    void maintenanceLoop();
    void requestPeriodicResumeData();
    void processResumeDataAlerts();
    void advanceRecoveryChecks();
    void startRecoveryCheck(const lt::torrent_handle &handle);
    void writeResumeData(const lt::add_torrent_params &params);
    // Persistent engine lifecycle tracking.
    void initializeShutdownMarker();
    void clearShutdownMarker();
    lt::session session_;
    // Track whether the previous engine session ended unexpectedly.
    std::filesystem::path shutdownMarkerPath_;
    bool previousShutdownUnclean_ = false;
    // Torrents awaiting recovery piece verification.
    std::unordered_set<std::uint32_t> pendingRecoveryChecks_;
    // Alerts are drained after any initial check ends and before a recovery
    // check is queued, so subsequent checked alerts belong to that request.
    std::unordered_set<std::uint32_t> recoveryCheckRequested_;

    // Engine ID -> torrent handle.
    std::unordered_map<std::uint32_t, lt::torrent_handle> torrents_;

    // Info hash -> engine ID.
    // Separate prefixes allow v1 and v2 hashes to be checked independently.
    std::unordered_map<std::string, std::uint32_t> infoHashToTorrentId_;

    // Engine ID -> all info-hash keys belonging to that torrent.
    std::unordered_map<std::uint32_t, std::vector<std::string>> torrentHashKeys_;
    // Last storage/torrent error alert for each live handle. Entries are
    // cleared after an explicit resume or when libtorrent leaves upload mode.
    std::unordered_map<std::uint32_t, TorrentError> torrentErrors_;
    // Ownership: every TorrentManager public operation and every maintenance
    // pass holds managerMutex_. Private helpers below require that lock.
    // This also makes the maintenance thread the sole alert consumer except
    // while a public operation synchronously waits for its own resume alert.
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

    // Track whether backend recovery restoration was acknowledged.
    bool recoveryComplete_ = false;
    // Track whether shutdown is explicitly requested by the backend.
    bool shutdownRequested_ = false;
    // Preserve desired paused state while recovery verification is pending.
    std::unordered_map<std::uint32_t, bool> recoveryDesiredPaused_;
    bool shutdownFinalized_ = false;
};
