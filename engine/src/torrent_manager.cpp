#ifndef NOMINMAX
#define NOMINMAX
#endif

#ifdef _WIN32
#include <winsock2.h>
#include <windows.h>
#endif

#include "torrent_manager.hpp"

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

namespace
{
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

TorrentManager::TorrentManager()
    : session_()
{
    maintenanceThread_ = std::thread(
        &TorrentManager::maintenanceLoop,
        this);
}

TorrentManager::~TorrentManager()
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

    for (const auto &torrent : torrents_)
    {
        if (!torrent.second.is_valid())
        {
            continue;
        }

        try
        {
            persistResumeData(torrent.second);
        }
        catch (const std::exception &)
        {
            // Shutdown remains best-effort if resume persistence fails.
        }
    }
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
            [this]() { return stopping_; });

        if (stopping_)
        {
            break;
        }

        lock.unlock();

        try
        {
            std::lock_guard<std::mutex> managerLock(managerMutex_);
            processResumeDataAlerts();

            const auto now = std::chrono::steady_clock::now();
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
    const std::string &savePath)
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

    // Return live torrent statistics.
    return {
        {"torrentId", torrentId},
        {"name", status.name},
        {"state", state},
        {"paused", paused},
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

    handle.pause();

    persistResumeData(handle);
}

void TorrentManager::resumeTorrent(std::uint32_t torrentId)
{
    std::lock_guard<std::mutex> lock(managerMutex_);
    lt::torrent_handle handle = findTorrent(torrentId);

    handle.resume();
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

// All callers hold managerMutex_, or run after the worker has joined.
void TorrentManager::requestPeriodicResumeData()
{
    for (const auto& entry : torrents_)
    {
        const auto id = entry.first;
        const auto& handle = entry.second;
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
        catch (const std::exception& e)
        {
            pendingResumeRequests_.erase(id);
            std::cerr << "[ResumeData] Checkpoint request failed: " << e.what() << '\n';
        }
    }
}

void TorrentManager::processResumeDataAlerts()
{
    std::vector<lt::alert*> alerts;
    session_.pop_alerts(&alerts);

    for (auto* alert : alerts)
    {
        auto* saved = lt::alert_cast<lt::save_resume_data_alert>(alert);
        auto* failed = lt::alert_cast<lt::save_resume_data_failed_alert>(alert);
        if (!saved && !failed)
            continue;

        const auto& handle = saved ? saved->handle : failed->handle;
        // Match the actual handle, not just its numeric ID. Ignore removed torrents.
        for (const auto& entry : torrents_)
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
            catch (const std::exception& e)
            {
                resumeSaveErrors_[id] = e.what();
                std::cerr << "[ResumeData] Checkpoint failed: " << e.what() << '\n';
            }
            pendingResumeRequests_.erase(id);
            break;
        }
    }
}

void TorrentManager::persistResumeData(const lt::torrent_handle& handle)
{
    if (!handle.is_valid())
        return;

    const auto id = static_cast<std::uint32_t>(handle.id());
    const auto deadline = std::chrono::steady_clock::now() + std::chrono::seconds(10);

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