#ifndef NOMINMAX
#define NOMINMAX
#endif

#ifdef _WIN32
#include <winsock2.h>
#include <windows.h>
#endif

#include "torrent_manager.hpp"
#include <libtorrent/settings_pack.hpp>
#include <chrono>
#include <cstdlib>
#include <filesystem>
#include <fstream>
#include <iterator>
#include <iostream>
#include <sstream>
#include <stdexcept>
#include <utility>
#include <vector>

#include <libtorrent/add_torrent_params.hpp>
#include <libtorrent/alert.hpp>
#include <libtorrent/alert_types.hpp>
#include <libtorrent/load_torrent.hpp>
#include <libtorrent/read_resume_data.hpp>
#include <libtorrent/torrent_status.hpp>
#include <libtorrent/write_resume_data.hpp>
#include <boost/system/error_code.hpp>

namespace
{
    bool isDiskFull(const lt::error_code &error)
    {
        return error == boost::system::errc::no_space_on_device;
    }

    std::filesystem::path getResumeDataDirectory()
    {
        const char *configuredDirectory = std::getenv("BITT_DATA_DIR");

        const std::filesystem::path dataDirectory =
            configuredDirectory != nullptr && configuredDirectory[0] != '\0'
                ? std::filesystem::path(configuredDirectory)
                : std::filesystem::current_path() / "data";

        return dataDirectory / "resume-data";
    }

    std::filesystem::path getResumeDataPath(
        const lt::info_hash_t &hashes)
    {
        std::ostringstream stream;

        if (!hashes.v1.is_all_zeros())
        {
            stream << hashes.v1;
        }
        else if (!hashes.v2.is_all_zeros())
        {
            stream << hashes.v2;
        }
        else
        {
            throw std::runtime_error(
                "Torrent does not contain a valid info hash");
        }

        return getResumeDataDirectory() / (stream.str() + ".fastresume");
    }

    std::vector<std::string> getInfoHashKeys(
        const lt::torrent_info &torrentInfo)
    {
        const auto hashes = torrentInfo.info_hashes();

        std::vector<std::string> keys;

        if (!hashes.v1.is_all_zeros())
        {
            std::ostringstream stream;
            stream << hashes.v1;

            keys.push_back("v1:" + stream.str());
        }

        if (!hashes.v2.is_all_zeros())
        {
            std::ostringstream stream;
            stream << hashes.v2;

            keys.push_back("v2:" + stream.str());
        }

        if (keys.empty())
        {
            throw std::runtime_error(
                "Torrent does not contain a valid info hash");
        }

        return keys;
    }

    bool haveSameInfoHash(
        const lt::info_hash_t &first,
        const lt::info_hash_t &second)
    {
        return first == second;
    }
}

void TorrentManager::initializeShutdownMarker()
{
    shutdownMarkerPath_ =
        getResumeDataDirectory() / "engine-running.marker";

    std::filesystem::create_directories(
        shutdownMarkerPath_.parent_path());

    previousShutdownUnclean_ =
        std::filesystem::exists(shutdownMarkerPath_);

    if (previousShutdownUnclean_)
    {
        std::cerr
            << "[Recovery] Previous unclean shutdown detected\n";
    }

    std::ofstream marker(
        shutdownMarkerPath_,
        std::ios::out | std::ios::trunc);

    if (!marker)
    {
        throw std::runtime_error(
            "Failed to create engine shutdown marker");
    }

    marker << "running\n";
    marker.flush();
    marker.close();

    if (!marker)
    {
        throw std::runtime_error(
            "Failed to write engine shutdown marker");
    }

    std::cout
        << "[Recovery] Engine shutdown marker initialized\n";
}

void TorrentManager::clearShutdownMarker()
{
    std::filesystem::remove(shutdownMarkerPath_);

    std::cout
        << "[Recovery] Engine shutdown marker cleared\n";
}

TorrentManager::TorrentManager()
    : session_()
{
    initializeShutdownMarker();

    auto settings = session_.get_settings();

    settings.set_int(
        lt::settings_pack::alert_mask,
        settings.get_int(lt::settings_pack::alert_mask) |
            static_cast<int>(
                static_cast<std::uint32_t>(
                    lt::alert_category::status |
                    lt::alert_category::error |
                    lt::alert_category::storage)));

    session_.apply_settings(settings);

    maintenanceThread_ = std::thread(
        &TorrentManager::maintenanceLoop,
        this);
}

void TorrentManager::markRecoveryComplete()
{
    std::lock_guard<std::mutex> lock(managerMutex_);
    recoveryComplete_ = true;
}

void TorrentManager::markShutdownRequested()
{
    std::lock_guard<std::mutex> lock(managerMutex_);
    shutdownRequested_ = true;
}

void TorrentManager::shutdown()
{
    {
        std::lock_guard<std::mutex> lock(maintenanceMutex_);
        stopping_ = true;
    }

    maintenanceCv_.notify_all();

    if (maintenanceThread_.joinable())
    {
        maintenanceThread_.join();
    }

    std::lock_guard<std::mutex> managerLock(managerMutex_);

    if (shutdownFinalized_)
        return;
    // Checked alerts drained during checkpointing must never restart a transfer.
    shutdownFinalized_ = true;

    bool shutdownSuccessful = true;

    // Stop transfers before saving final checkpoints.
    try
    {
        session_.pause();
    }
    catch (const std::exception &e)
    {
        shutdownSuccessful = false;

        std::cerr
            << "[Recovery] Failed to pause session: "
            << e.what() << '\n';
    }

    // The backend allows 30s for this request, followed by a 5s forced-exit
    // grace. Reserve 7s for session abort and process teardown; checkpointing
    // therefore has an 18s hard deadline shared across all torrents.
    const auto shutdownDeadline =
        std::chrono::steady_clock::now() + std::chrono::seconds(18);

    // Persist the latest state of every managed torrent.
    for (const auto &torrent : torrents_)
    {
        if (!torrent.second.is_valid())
        {
            shutdownSuccessful = false;
            continue;
        }

        try
        {
            persistResumeData(torrent.second, shutdownDeadline);
        }
        catch (const std::exception &e)
        {
            shutdownSuccessful = false;

            std::cerr
                << "[Recovery] Final checkpoint failed for torrent "
                << torrent.first << ": "
                << e.what() << '\n';
        }
    }

    if (!pendingResumeRequests_.empty() ||
        !pendingRecoveryChecks_.empty() ||
        !resumeSaveErrors_.empty())
    {
        std::cerr << "[Recovery] Shutdown has pending resume="
                  << pendingResumeRequests_.size()
                  << " verification=" << pendingRecoveryChecks_.size()
                  << " checkpoint-errors=" << resumeSaveErrors_.size() << '\n';
        shutdownSuccessful = false;
    }

    // Marker clearing requires explicit graceful shutdown and completed
    // backend recovery. For clean startups, recovery is acknowledged with
    // zero pending torrents, while unclean startups also require completed
    // piece verification.
    if (!shutdownRequested_ || !recoveryComplete_)
    {
        shutdownSuccessful = false;
    }

    if (previousShutdownUnclean_ && !pendingRecoveryChecks_.empty())
    {
        shutdownSuccessful = false;
    }

    {
        lt::session_proxy proxy = session_.abort();
        // Release the session's thread ownership before the proxy. Its
        // destructor joins once it is the last owner, so marker removal below
        // happens only after the libtorrent thread has actually stopped.
        lt::session endingSession(std::move(session_));
    }

    if (shutdownSuccessful)
    {
        try
        {
            clearShutdownMarker();
        }
        catch (const std::exception &e)
        {
            std::cerr
                << "[Recovery] Failed to clear shutdown marker: "
                << e.what() << '\n';
        }
    }
    else
    {
        std::cerr
            << "[Recovery] Retaining shutdown marker\n";
    }

    shutdownFinalized_ = true;
}

void TorrentManager::maintenanceLoop()
{
    auto nextCheckpoint =
        std::chrono::steady_clock::now() + resumeCheckpointInterval_;

    std::unique_lock<std::mutex> lock(maintenanceMutex_);

    while (!stopping_)
    {
        maintenanceCv_.wait_for(
            lock,
            std::chrono::milliseconds(250),
            [this]()
            { return stopping_; });

        if (stopping_)
        {
            break;
        }

        lock.unlock();

        try
        {
            std::lock_guard<std::mutex> managerLock(managerMutex_);
            processResumeDataAlerts();
            advanceRecoveryChecks();

            const auto now = std::chrono::steady_clock::now();
            for (auto request = pendingResumeRequests_.begin();
                 request != pendingResumeRequests_.end();)
            {
                if (now - request->second >= std::chrono::seconds(10))
                {
                    // A late alert has no request token, so retain this
                    // per-handle request until its alert arrives. Issuing a
                    // retry now could mistake that late alert for new data.
                    if (!resumeSaveErrors_.count(request->first))
                        resumeSaveErrors_[request->first] =
                            "Timed out waiting for torrent resume data";
                    ++request;
                }
                else
                {
                    ++request;
                }
            }

            if (now >= nextCheckpoint)
            {
                nextCheckpoint = now + resumeCheckpointInterval_;
                requestPeriodicResumeData();
            }
        }
        catch (const std::exception &e)
        {
            std::cerr << "[ResumeData] Maintenance failed: "
                      << e.what() << '\n';
        }

        lock.lock();
    }
}

AddTorrentResult TorrentManager::addTorrent(
    const std::string &torrentPath,
    const std::string &savePath,
    bool desiredPaused,
    bool recoveryTorrent)
{
    std::lock_guard<std::mutex> lock(managerMutex_);
    lt::add_torrent_params params;

    try
    {
        params = lt::load_torrent_file(
            torrentPath,
            lt::load_torrent_limits{});
    }
    catch (const std::exception &e)
    {
        throw std::runtime_error(
            "Failed to load torrent: " + std::string(e.what()));
    }

    // Validate metadata.
    if (!params.ti)
    {
        throw std::runtime_error(
            "Torrent metadata is unavailable");
    }

    // Generate info-hash lookup keys before moving params.
    const std::vector<std::string> hashKeys =
        getInfoHashKeys(*params.ti);

    const auto trustedTorrentInfo = params.ti;
    const auto trustedTrackers = params.trackers;
    const auto trustedTrackerTiers = params.tracker_tiers;
    const auto trustedUrlSeeds = params.url_seeds;
    const auto trustedDhtNodes = params.dht_nodes;

    // Load only BitT's own resume data.
    // Verify the embedded torrent identity before accepting it.
    const auto resumePath =
        getResumeDataPath(params.ti->info_hashes());

    std::error_code resumeFileError;

    if (std::filesystem::is_regular_file(
            resumePath,
            resumeFileError) &&
        !resumeFileError)
    {
        try
        {
            std::ifstream input(resumePath, std::ios::binary);

            std::vector<char> resumeBuffer(
                (std::istreambuf_iterator<char>(input)),
                std::istreambuf_iterator<char>());
            // Windows may not allow deleting an open file. Close the stream
            // before the invalid-data branches try to remove this checkpoint.
            input.close();

            lt::error_code resumeError;

            auto resumedParams =
                lt::read_resume_data(resumeBuffer, resumeError);

            if (!resumeError &&
                haveSameInfoHash(
                    resumedParams.info_hashes,
                    trustedTorrentInfo->info_hashes()))
            {
                params = std::move(resumedParams);

                params.ti = trustedTorrentInfo;
                params.trackers = trustedTrackers;
                params.tracker_tiers = trustedTrackerTiers;
                params.url_seeds = trustedUrlSeeds;
                params.dht_nodes = trustedDhtNodes;

                params.peers.clear();
                params.banned_peers.clear();
                params.renamed_files.clear();
            }
            else
            {
                std::error_code ignored;
                std::filesystem::remove(resumePath, ignored);
            }
        }
        catch (const std::exception &)
        {
            // Discard corrupt or incompatible resume data.
            std::error_code ignored;
            std::filesystem::remove(resumePath, ignored);
        }
    }

    // Check whether this torrent is already managed.
    for (const auto &key : hashKeys)
    {
        auto existing = infoHashToTorrentId_.find(key);

        if (existing == infoHashToTorrentId_.end())
        {
            continue;
        }

        const std::uint32_t existingId = existing->second;

        auto torrent = torrents_.find(existingId);

        if (torrent != torrents_.end() &&
            torrent->second.is_valid())
        {
            return {
                torrent->second,
                false};
        }

        // Remove stale lookup entries.
        infoHashToTorrentId_.erase(existing);
    }

    // Always override the storage path.
    params.save_path = savePath;

    // Disable automatic torrent management.
    params.flags = lt::torrent_flags::default_flags;
    params.flags &= ~lt::torrent_flags::auto_managed;

    // Skip libtorrent's automatic resume-data check only for crash recovery.
    // A forced full check is scheduled below with stop_when_ready protection.
    if (previousShutdownUnclean_ && recoveryTorrent)
        params.flags |= lt::torrent_flags::no_verify_files;

    // Add torrent in paused state.
    params.flags |= lt::torrent_flags::paused;

    // Add torrent to the existing session.
    lt::error_code ec;

    lt::torrent_handle handle =
        session_.add_torrent(std::move(params), ec);

    if (ec)
    {
        throw std::runtime_error(
            "Failed to add torrent: " + ec.message());
    }

    // Keep the ID's 32-bit bit pattern consistently as unsigned.
    const std::uint32_t torrentId =
        static_cast<std::uint32_t>(handle.id());

    // Register the new handle.
    torrents_.emplace(torrentId, handle);

    // Register its info hashes.
    for (const auto &key : hashKeys)
    {
        infoHashToTorrentId_[key] = torrentId;
    }

    torrentHashKeys_[torrentId] = hashKeys;

    // Verify existing pieces after an unexpected engine shutdown.
    if (previousShutdownUnclean_ && recoveryTorrent)
    {
        pendingRecoveryChecks_.insert(torrentId);
        recoveryDesiredPaused_[torrentId] = desiredPaused;

        // Verification starts while paused. The checked alert will preserve
        // paused state or resume active torrents after checking completes.
        handle.pause();

        std::cout
            << "[Recovery] Requesting piece verification for torrent "
            << torrentId << '\n';

        advanceRecoveryChecks();
    }

    return {
        handle,
        true};
}

lt::torrent_handle TorrentManager::findTorrent(
    std::uint32_t torrentId) const
{
    auto it = torrents_.find(torrentId);

    if (it == torrents_.end())
    {
        throw std::runtime_error("Torrent not found");
    }

    if (!it->second.is_valid())
    {
        throw std::runtime_error("Invalid torrent handle");
    }

    return it->second;
}

nlohmann::json TorrentManager::getTorrentStatus(
    std::uint32_t torrentId)
{
    std::lock_guard<std::mutex> lock(managerMutex_);
    // Find the torrent.
    lt::torrent_handle handle = findTorrent(torrentId);

    // Retrieve current libtorrent statistics.
    lt::torrent_status status = handle.status();

    // Convert libtorrent state into a readable string.
    std::string state;

    switch (status.state)
    {
    case lt::torrent_status::checking_files:
        state = "checking_files";
        break;

    case lt::torrent_status::downloading_metadata:
        state = "downloading_metadata";
        break;

    case lt::torrent_status::downloading:
        state = "downloading";
        break;

    case lt::torrent_status::finished:
        state = "finished";
        break;

    case lt::torrent_status::seeding:
        state = "seeding";
        break;

    case lt::torrent_status::checking_resume_data:
        state = "checking_resume_data";
        break;

    default:
        state = "unknown";
        break;
    }

    // Check whether the torrent is paused.
    const bool paused =
        (status.flags & lt::torrent_flags::paused) !=
        lt::torrent_flags_t{};

    const bool uploadMode =
        (status.flags & lt::torrent_flags::upload_mode) !=
        lt::torrent_flags_t{};

    auto error = torrentErrors_.find(torrentId);
    if (error != torrentErrors_.end() && uploadMode)
        error->second.uploadModeObserved = true;
    if (error != torrentErrors_.end() &&
        error->second.uploadModeObserved && !uploadMode && !status.errc)
    {
        // Libtorrent periodically leaves upload mode after a storage failure
        // when the underlying condition has cleared. Do not keep showing a
        // recovered error after that state transition.
        torrentErrors_.erase(error);
        error = torrentErrors_.end();
    }

    nlohmann::json errorStatus = nullptr;
    if (error != torrentErrors_.end())
    {
        const auto &current = error->second;
        errorStatus = {
            {"kind", current.kind},
            {"code", current.code},
            {"category", current.category},
            {"message", current.message},
            {"file", current.file},
            {"operation", current.operation},
            {"diskFull", current.diskFull}};
    }
    else if (status.errc)
    {
        errorStatus = {
            {"kind", "torrent"},
            {"code", status.errc.value()},
            {"category", status.errc.category().name()},
            {"message", status.errc.message()},
            {"file", ""},
            {"operation", -1},
            {"diskFull", isDiskFull(status.errc)}};
    }

    // Return live torrent statistics.
    return {
        {"torrentId", torrentId},
        {"name", status.name},
        {"state", state},
        {"paused", paused},
        {"uploadMode", uploadMode},
        {"errorFile", static_cast<int>(status.error_file)},
        {"error", errorStatus},
        {"checking",
         status.state == lt::torrent_status::checking_files ||
             status.state == lt::torrent_status::checking_resume_data},

        // Progress
        {"progress", status.progress},
        {"downloaded", status.total_done},
        {"total", status.total},

        // Transfer statistics (bytes per second)
        {"downloadRate", status.download_rate},
        {"uploadRate", status.upload_rate},

        // Peer statistics
        {"connectedPeers", status.num_peers},
        {"connectedSeeds", status.num_seeds},

        // Wanted data
        {"totalWanted", status.total_wanted},
        {"totalWantedDone", status.total_wanted_done}};
}

void TorrentManager::pauseTorrent(std::uint32_t torrentId)
{
    std::lock_guard<std::mutex> lock(managerMutex_);
    lt::torrent_handle handle = findTorrent(torrentId);

    if (pendingRecoveryChecks_.count(torrentId))
    {
        recoveryDesiredPaused_[torrentId] = true;
        return;
    }

    handle.pause();
    persistResumeData(handle);
}

void TorrentManager::resumeTorrent(std::uint32_t torrentId)
{
    std::lock_guard<std::mutex> lock(managerMutex_);
    lt::torrent_handle handle = findTorrent(torrentId);

    if (shutdownFinalized_)
        throw std::runtime_error("Cannot resume torrent during shutdown");

    if (pendingRecoveryChecks_.count(torrentId))
    {
        recoveryDesiredPaused_[torrentId] = false;
        // Do not resume before the check completes; the checked alert applies
        // this latest user intent after verification succeeds.
        return;
    }

    const auto currentError = torrentErrors_.find(torrentId);
    if (currentError != torrentErrors_.end() &&
        currentError->second.kind == "storage")
    {
        // A disk-full write error places libtorrent in upload mode without
        // necessarily setting status.errc. Leave that mode only on an
        // explicit user resume, after storage is expected to be available.
        handle.unset_flags(lt::torrent_flags::upload_mode);
    }
    handle.resume();
    torrentErrors_.erase(torrentId);
}

void TorrentManager::writeResumeData(
    const lt::add_torrent_params &params)
{
    const auto resumePath =
        getResumeDataPath(params.info_hashes);

    auto temporaryPath = resumePath;
    temporaryPath += ".tmp";

    std::filesystem::create_directories(
        resumePath.parent_path());

    const auto resumeBuffer =
        lt::write_resume_data_buf(params);

    try
    {
        std::ofstream output(
            temporaryPath,
            std::ios::binary | std::ios::trunc);

        if (!output)
        {
            throw std::runtime_error(
                "Failed to open temporary resume-data file");
        }

        output.write(
            resumeBuffer.data(),
            static_cast<std::streamsize>(
                resumeBuffer.size()));

        output.flush();

        if (!output)
        {
            throw std::runtime_error(
                "Failed to write temporary resume-data file");
        }

        output.close();

        if (!output)
        {
            throw std::runtime_error(
                "Failed to close temporary resume-data file");
        }

#ifdef _WIN32
        if (!MoveFileExW(
                temporaryPath.c_str(),
                resumePath.c_str(),
                MOVEFILE_REPLACE_EXISTING |
                    MOVEFILE_WRITE_THROUGH))
        {
            const auto errorCode = GetLastError();

            throw std::runtime_error(
                "Failed to replace resume-data file: " +
                std::to_string(errorCode));
        }
#else
        std::filesystem::rename(
            temporaryPath,
            resumePath);
#endif
    }
    catch (...)
    {
        std::error_code ignored;

        std::filesystem::remove(
            temporaryPath,
            ignored);

        throw;
    }
}

void TorrentManager::requestPeriodicResumeData()
{

    for (const auto &entry : torrents_)
    {
        const auto id = entry.first;
        const auto &handle = entry.second;
        if (!handle.is_valid() || pendingResumeRequests_.count(id))
            continue;

        try
        {
            const auto status = handle.status();
            if (status.state == lt::torrent_status::checking_files ||
                status.state == lt::torrent_status::checking_resume_data ||
                (!handle.need_save_resume_data() && !resumeSaveErrors_.count(id)))
                continue;

            pendingResumeRequests_.emplace(id, std::chrono::steady_clock::now());
            resumeSaveErrors_.erase(id);
            handle.save_resume_data(lt::torrent_handle::flush_disk_cache);
        }
        catch (const std::exception &e)
        {
            pendingResumeRequests_.erase(id);
            std::cerr << "[ResumeData] Checkpoint request failed: " << e.what() << '\n';
        }
    }
}

void TorrentManager::processResumeDataAlerts()
{

    std::vector<lt::alert *> alerts;
    session_.pop_alerts(&alerts);

    for (auto *alert : alerts)
    {
        if (auto *fileError = lt::alert_cast<lt::file_error_alert>(alert))
        {
            for (const auto &entry : torrents_)
            {
                if (entry.second != fileError->handle)
                    continue;

                TorrentError error;
                error.kind = "storage";
                error.code = fileError->error.value();
                error.category = fileError->error.category().name();
                error.message = fileError->error.message();
                error.file = fileError->filename() ? fileError->filename() : "";
                error.operation = static_cast<int>(fileError->op);
                error.diskFull = isDiskFull(fileError->error);

                auto previous = torrentErrors_.find(entry.first);
                const bool changed = previous == torrentErrors_.end() ||
                    previous->second.kind != error.kind ||
                    previous->second.code != error.code ||
                    previous->second.category != error.category ||
                    previous->second.file != error.file ||
                    previous->second.operation != error.operation;
                torrentErrors_[entry.first] = std::move(error);
                if (changed)
                {
                    const auto &stored = torrentErrors_.at(entry.first);
                    std::cerr << "[Storage] Torrent " << entry.first
                              << " storage error (" << stored.category << ':'
                              << stored.code << "): " << stored.message;
                    if (!stored.file.empty())
                        std::cerr << " [" << stored.file << ']';
                    std::cerr << '\n';
                }
                break;
            }
            continue;
        }

        if (auto *torrentError = lt::alert_cast<lt::torrent_error_alert>(alert))
        {
            for (const auto &entry : torrents_)
            {
                if (entry.second != torrentError->handle)
                    continue;

                TorrentError error;
                error.kind = "torrent";
                error.code = torrentError->error.value();
                error.category = torrentError->error.category().name();
                error.message = torrentError->error.message();
                error.file = torrentError->filename() ? torrentError->filename() : "";
                error.diskFull = isDiskFull(torrentError->error);

                auto previous = torrentErrors_.find(entry.first);
                const bool changed = previous == torrentErrors_.end() ||
                    previous->second.kind != error.kind ||
                    previous->second.code != error.code ||
                    previous->second.category != error.category ||
                    previous->second.file != error.file;
                torrentErrors_[entry.first] = std::move(error);
                if (changed)
                {
                    const auto &stored = torrentErrors_.at(entry.first);
                    std::cerr << "[Torrent] Torrent " << entry.first
                              << " error (" << stored.category << ':'
                              << stored.code << "): " << stored.message << '\n';
                }
                break;
            }
            continue;
        }

        // Detect completion of torrent piece verification.
        if (auto *checked =
                lt::alert_cast<lt::torrent_checked_alert>(alert))
        {
            for (const auto &entry : torrents_)
            {
                if (entry.second != checked->handle)
                {
                    continue;
                }

                const auto id = entry.first;

                if (pendingRecoveryChecks_.count(id) > 0 &&
                    recoveryCheckRequested_.erase(id) > 0)
                {
                    pendingRecoveryChecks_.erase(id);
                    auto desired = recoveryDesiredPaused_.find(id);
                    if (desired != recoveryDesiredPaused_.end())
                    {
                        if (!shutdownFinalized_)
                        {
                            if (desired->second)
                                entry.second.pause();
                            else
                                entry.second.resume();
                        }
                        else
                        {
                            entry.second.pause();
                        }
                        recoveryDesiredPaused_.erase(desired);
                    }

                    std::cout
                        << "[Recovery] Piece verification completed for torrent "
                        << id << '\n';
                }

                break;
            }

            continue;
        }
        auto *saved = lt::alert_cast<lt::save_resume_data_alert>(alert);
        auto *failed = lt::alert_cast<lt::save_resume_data_failed_alert>(alert);
        if (!saved && !failed)
            continue;

        const auto &handle = saved ? saved->handle : failed->handle;
        // Match the actual handle, not just its numeric ID. Ignore removed torrents.
        for (const auto &entry : torrents_)
        {
            if (entry.second != handle)
                continue;
            const auto id = entry.first;
            if (!pendingResumeRequests_.count(id))
                break;

            try
            {
                if (failed)
                    throw std::runtime_error(failed->error.message());
                writeResumeData(saved->params);
                resumeSaveErrors_.erase(id);
            }
            catch (const std::exception &e)
            {
                resumeSaveErrors_[id] = e.what();
                std::cerr << "[ResumeData] Checkpoint failed: " << e.what() << '\n';
            }
            pendingResumeRequests_.erase(id);
            break;
        }
    }
}

void TorrentManager::advanceRecoveryChecks()
{
    const std::vector<std::uint32_t> pending(
        pendingRecoveryChecks_.begin(), pendingRecoveryChecks_.end());
    for (const auto id : pending)
    {
        if (recoveryCheckRequested_.count(id) > 0)
            continue;

        auto torrent = torrents_.find(id);
        if (torrent == torrents_.end() || !torrent->second.is_valid())
            continue;

        const auto status = torrent->second.status();
        if (status.state == lt::torrent_status::checking_files ||
            status.state == lt::torrent_status::checking_resume_data)
            continue;

        // Discard completion of an initial resume-data check before this
        // explicit recovery recheck is registered.
        processResumeDataAlerts();
        if (pendingRecoveryChecks_.count(id) == 0)
            continue;

        recoveryCheckRequested_.insert(id);
        startRecoveryCheck(torrent->second);
    }
}

void TorrentManager::startRecoveryCheck(const lt::torrent_handle &handle)
{
    // A paused handle does not reliably enter this libtorrent build's
    // checking queue. stop_when_ready lets checking run, then force-stops the
    // torrent before it can transfer data.
    handle.set_flags(lt::torrent_flags::stop_when_ready);
    handle.resume();
    handle.force_recheck();
}

void TorrentManager::persistResumeData(const lt::torrent_handle &handle)
{
    persistResumeData(handle,
        std::chrono::steady_clock::now() + std::chrono::seconds(10));
}

void TorrentManager::persistResumeData(
    const lt::torrent_handle &handle,
    std::chrono::steady_clock::time_point deadline)
{
    if (!handle.is_valid())
        return;

    const auto id = static_cast<std::uint32_t>(handle.id());

    auto waitForPending = [&]()
    {
        while (pendingResumeRequests_.count(id))
        {
            processResumeDataAlerts();
            if (!pendingResumeRequests_.count(id))
                break;
            if (std::chrono::steady_clock::now() >= deadline)
                throw std::runtime_error("Timed out waiting for torrent resume data");
            session_.wait_for_alert(std::chrono::milliseconds(100));
        }
    };

    // Drain an older periodic request before requesting a fresh checkpoint.
    waitForPending();
    resumeSaveErrors_.erase(id);
    pendingResumeRequests_.emplace(id, std::chrono::steady_clock::now());
    try
    {
        handle.save_resume_data(lt::torrent_handle::flush_disk_cache);
    }
    catch (...)
    {
        pendingResumeRequests_.erase(id);
        throw;
    }
    waitForPending();
    const auto error = resumeSaveErrors_.find(id);
    if (error != resumeSaveErrors_.end())
        throw std::runtime_error("Failed to save torrent resume data: " + error->second);
}

void TorrentManager::removeTorrent(std::uint32_t torrentId)
{
    std::lock_guard<std::mutex> lock(managerMutex_);
    auto it = torrents_.find(torrentId);

    if (it == torrents_.end())
    {
        throw std::runtime_error("Torrent not found");
    }

    session_.remove_torrent(it->second);
    pendingResumeRequests_.erase(torrentId);
    resumeSaveErrors_.erase(torrentId);
    torrentErrors_.erase(torrentId);
    pendingRecoveryChecks_.erase(torrentId);
    recoveryCheckRequested_.erase(torrentId);
    recoveryDesiredPaused_.erase(torrentId);

    // Remove its info-hash lookup entries.
    auto hashKeys = torrentHashKeys_.find(torrentId);

    if (hashKeys != torrentHashKeys_.end())
    {
        for (const auto &key : hashKeys->second)
        {
            auto hashEntry = infoHashToTorrentId_.find(key);

            if (hashEntry != infoHashToTorrentId_.end() &&
                hashEntry->second == torrentId)
            {
                infoHashToTorrentId_.erase(hashEntry);
            }
        }

        torrentHashKeys_.erase(hashKeys);
    }

    torrents_.erase(it);
}

TorrentManager::~TorrentManager()
{
    shutdown();
}
