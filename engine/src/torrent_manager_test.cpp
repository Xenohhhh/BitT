#include "torrent_manager.hpp"

#include <libtorrent/bencode.hpp>
#include <libtorrent/create_torrent.hpp>
#include <libtorrent/file_storage.hpp>
#include <libtorrent/load_torrent.hpp>

#include <algorithm>
#include <chrono>
#include <cstdint>
#include <cstdlib>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <iterator>
#include <sstream>
#include <stdexcept>
#include <string>
#include <thread>
#include <vector>

struct TorrentManagerRegressionAccess
{
    static void recordDiskFull(TorrentManager &manager, std::uint32_t id)
    {
        std::lock_guard<std::mutex> lock(manager.managerMutex_);
        TorrentManager::TorrentError error;
        error.kind = "storage";
        error.code = 28;
        error.category = "generic";
        error.message = "No space left on device";
        error.file = "payload.bin";
        error.operation = 5;
        error.diskFull = true;
        manager.torrentErrors_[id] = std::move(error);
    }
};

namespace
{
    void require(bool condition, const std::string &message)
    {
        if (!condition)
            throw std::runtime_error(message);
    }

    std::filesystem::path makeTorrent(
        const std::filesystem::path &directory,
        std::uintmax_t size)
    {
        const auto payloadDirectory = directory / "payload";
        std::filesystem::create_directories(payloadDirectory);
        const auto payloadPath = payloadDirectory / "payload.bin";

        {
            std::ofstream payload(payloadPath, std::ios::binary);
            std::vector<char> block(1024 * 1024);
            for (std::size_t i = 0; i < block.size(); ++i)
                block[i] = static_cast<char>((i * 37 + 11) & 0xff);
            while (size > 0)
            {
                const auto count = static_cast<std::streamsize>(
                    std::min<std::uintmax_t>(size, block.size()));
                payload.write(block.data(), count);
                size -= static_cast<std::uintmax_t>(count);
            }
            require(static_cast<bool>(payload), "Failed to create local payload");
        }

        lt::file_storage files;
        files.add_file("payload.bin", std::filesystem::file_size(payloadPath));
        lt::create_torrent creator(files, 16 * 1024);
        lt::set_piece_hashes(creator, payloadDirectory.string());

        const auto torrentPath = directory / "local-test.torrent";
        const auto buffer = creator.generate_buf();
        std::ofstream torrent(torrentPath, std::ios::binary);
        torrent.write(buffer.data(), static_cast<std::streamsize>(buffer.size()));
        require(static_cast<bool>(torrent), "Failed to write local torrent metadata");
        return torrentPath;
    }

    void setDataDirectory(const std::filesystem::path &directory)
    {
#ifdef _WIN32
        _putenv_s("BITT_DATA_DIR", directory.string().c_str());
#else
        setenv("BITT_DATA_DIR", directory.string().c_str(), 1);
#endif
    }

    void runCleanLifecycle(const std::filesystem::path &directory)
    {
        setDataDirectory(directory / "clean-data");
        const auto torrentPath = makeTorrent(directory / "clean-fixture", 4 * 1024 * 1024);
        const auto savePath = directory / "clean-download";
        std::filesystem::create_directories(savePath);
        std::filesystem::copy_file(
            directory / "clean-fixture" / "payload" / "payload.bin",
            savePath / "payload.bin");

        TorrentManager manager;
        auto added = manager.addTorrent(
            torrentPath.string(), savePath.string(), true, false);
        const auto id = static_cast<std::uint32_t>(added.handle.id());

        // Exercise the public statistics and pause/resume paths while the
        // actual maintenance thread is running.
        require(manager.getTorrentStatus(id).at("torrentId") == id,
            "Statistics did not return the registered torrent");
        manager.resumeTorrent(id);
        manager.pauseTorrent(id);
        manager.resumeTorrent(id);
        std::this_thread::sleep_for(std::chrono::milliseconds(650));
        require(manager.getTorrentStatus(id).at("torrentId") == id,
            "Statistics became unresponsive while maintenance was running");
        require(!manager.getTorrentStatus(id).at("paused").get<bool>(),
            "Latest resume command was not retained");

        manager.markRecoveryComplete();
        manager.markShutdownRequested();
        const auto marker = directory / "clean-data" / "resume-data" / "engine-running.marker";
        require(std::filesystem::exists(marker), "Running marker was not created");
        manager.shutdown();
        require(!std::filesystem::exists(marker),
            "Successful checkpoint and shutdown did not clear the marker");
    }

    void runRecoveryLifecycle(const std::filesystem::path &directory)
    {
        const auto dataDirectory = directory / "recovery-data";
        const auto marker = dataDirectory / "resume-data" / "engine-running.marker";
        std::filesystem::create_directories(marker.parent_path());
        {
            std::ofstream previousRun(marker);
            previousRun << "running\n";
        }
        setDataDirectory(dataDirectory);

        const auto torrentPath = makeTorrent(directory / "recovery-fixture", 64 * 1024 * 1024);
        const auto savePath = directory / "recovery-download";
        std::filesystem::create_directories(savePath);
        std::filesystem::copy_file(
            directory / "recovery-fixture" / "payload" / "payload.bin",
            savePath / "payload.bin");

        TorrentManager manager;
        auto added = manager.addTorrent(
            torrentPath.string(), savePath.string(), true, true);
        const auto id = static_cast<std::uint32_t>(added.handle.id());

        // Change the desired state while verification is queued or running.
        manager.resumeTorrent(id);
        manager.pauseTorrent(id);
        manager.resumeTorrent(id);

        const auto deadline = std::chrono::steady_clock::now() +
            std::chrono::seconds(20);
        while (std::chrono::steady_clock::now() < deadline)
        {
            const auto status = manager.getTorrentStatus(id);
            const bool checking = status.at("checking").get<bool>();
            if (!checking &&
                !status.at("paused").get<bool>())
                break;
            std::this_thread::sleep_for(std::chrono::milliseconds(20));
        }

        // Allow the maintenance worker to consume the checked alert. Marker
        // removal below is the observable proof that the required recheck
        // completed before shutdown.
        std::this_thread::sleep_for(std::chrono::seconds(1));
        const auto finalStatus = manager.getTorrentStatus(id);
        require(!finalStatus.at("checking").get<bool>(),
            "Recovery verification did not finish");
        require(!finalStatus.at("paused").get<bool>(),
            "Verification completion ignored the latest resume command");

        manager.markRecoveryComplete();
        manager.markShutdownRequested();
        manager.shutdown();
        require(!std::filesystem::exists(marker),
            "Verified recovery did not clear the marker after shutdown");
    }

    void runIncompleteRestoration(const std::filesystem::path &directory)
    {
        const auto dataDirectory = directory / "incomplete-data";
        const auto marker = dataDirectory / "resume-data" / "engine-running.marker";
        std::filesystem::create_directories(marker.parent_path());
        {
            std::ofstream previousRun(marker);
            previousRun << "running\n";
        }
        setDataDirectory(dataDirectory);

        TorrentManager manager;
        manager.markShutdownRequested();
        // No complete_recovery acknowledgement: failed/incomplete restoration.
        manager.shutdown();
        require(std::filesystem::exists(marker),
            "Incomplete restoration incorrectly cleared the marker");
    }

    void runPausedRecoveryIntent(const std::filesystem::path &directory)
    {
        const auto dataDirectory = directory / "paused-recovery-data";
        const auto marker = dataDirectory / "resume-data" / "engine-running.marker";
        std::filesystem::create_directories(marker.parent_path());
        {
            std::ofstream previousRun(marker);
            previousRun << "running\n";
        }
        setDataDirectory(dataDirectory);

        const auto torrentPath = makeTorrent(
            directory / "paused-recovery-fixture", 4 * 1024 * 1024);
        const auto savePath = directory / "paused-recovery-download";
        std::filesystem::create_directories(savePath);
        std::filesystem::copy_file(
            directory / "paused-recovery-fixture" / "payload" / "payload.bin",
            savePath / "payload.bin");

        TorrentManager manager;
        auto added = manager.addTorrent(
            torrentPath.string(), savePath.string(), false, true);
        const auto id = static_cast<std::uint32_t>(added.handle.id());
        manager.pauseTorrent(id);

        const auto deadline = std::chrono::steady_clock::now() +
            std::chrono::seconds(10);
        while (std::chrono::steady_clock::now() < deadline)
        {
            const auto status = manager.getTorrentStatus(id);
            if (!status.at("checking").get<bool>() &&
                status.at("paused").get<bool>())
                break;
            std::this_thread::sleep_for(std::chrono::milliseconds(20));
        }
        std::this_thread::sleep_for(std::chrono::milliseconds(500));

        const auto status = manager.getTorrentStatus(id);
        require(!status.at("checking").get<bool>() &&
                    status.at("paused").get<bool>(),
            "Latest pause command was not applied after verification");

        manager.markRecoveryComplete();
        manager.markShutdownRequested();
        manager.shutdown();
        require(!std::filesystem::exists(marker),
            "Paused recovery verification did not clear its marker");
    }

    void runCorruptResumeRecovery(const std::filesystem::path &directory)
    {
        const auto dataDirectory = directory / "corrupt-resume-data";
        const auto resumeDirectory = dataDirectory / "resume-data";
        const auto marker = resumeDirectory / "engine-running.marker";
        std::filesystem::create_directories(resumeDirectory);
        {
            std::ofstream previousRun(marker);
            previousRun << "running\n";
        }
        setDataDirectory(dataDirectory);

        const auto torrentPath = makeTorrent(
            directory / "corrupt-resume-fixture", 4 * 1024 * 1024);
        const auto savePath = directory / "corrupt-resume-download";
        std::filesystem::create_directories(savePath);
        const auto sourcePath =
            directory / "corrupt-resume-fixture" / "payload" / "payload.bin";
        const auto downloadedPath = savePath / "payload.bin";
        std::filesystem::copy_file(sourcePath, downloadedPath);

        const auto torrent = lt::load_torrent_file(torrentPath.string());
        std::ostringstream infoHash;
        infoHash << torrent.ti->info_hashes().v1;
        const auto resumePath =
            resumeDirectory / (infoHash.str() + ".fastresume");
        const std::string corruptBytes = "not-valid-bencoded-resume-data";
        {
            std::ofstream corruptResume(resumePath, std::ios::binary);
            corruptResume.write(
                corruptBytes.data(),
                static_cast<std::streamsize>(corruptBytes.size()));
            require(static_cast<bool>(corruptResume),
                "Failed to create the corrupt resume-data fixture");
        }

        TorrentManager manager;
        auto added = manager.addTorrent(
            torrentPath.string(), savePath.string(), true, true);
        const auto id = static_cast<std::uint32_t>(added.handle.id());
        require(!std::filesystem::exists(resumePath),
            "Corrupt resume data was not discarded after being rejected");

        const auto deadline = std::chrono::steady_clock::now() +
            std::chrono::seconds(20);
        nlohmann::json status;
        while (std::chrono::steady_clock::now() < deadline)
        {
            status = manager.getTorrentStatus(id);
            if (!status.at("checking").get<bool>() &&
                status.at("totalWantedDone").get<std::uint64_t>() ==
                    std::filesystem::file_size(sourcePath) &&
                status.at("paused").get<bool>())
                break;
            std::this_thread::sleep_for(std::chrono::milliseconds(25));
        }

        require(!status.at("checking").get<bool>(),
            "Piece verification did not finish after corrupt resume rejection");
        require(status.at("totalWantedDone").get<std::uint64_t>() ==
                    std::filesystem::file_size(sourcePath),
            "Verified payload progress was not preserved");
        require(status.at("paused").get<bool>(),
            "Paused desired state was not preserved after piece verification");

        std::ifstream source(sourcePath, std::ios::binary);
        std::ifstream downloaded(downloadedPath, std::ios::binary);
        require(source.good() && downloaded.good(),
            "Unable to read the source and recovered payload files");
        require(std::equal(
                    std::istreambuf_iterator<char>(source),
                    std::istreambuf_iterator<char>(),
                    std::istreambuf_iterator<char>(downloaded),
                    std::istreambuf_iterator<char>()),
            "Recovered payload bytes differ from the original fixture");

        manager.markRecoveryComplete();
        manager.markShutdownRequested();
        manager.shutdown();
        require(!std::filesystem::exists(marker),
            "Verified corrupt-resume recovery did not clear its marker");
    }

    void runStorageErrorRecovery(const std::filesystem::path &directory)
    {
        setDataDirectory(directory / "storage-error-data");
        const auto fixture = directory / "storage-error-fixture";
        const auto torrentPath = makeTorrent(fixture, 2 * 1024 * 1024);
        const auto savePath = directory / "storage-error-download";
        std::filesystem::create_directories(savePath);
        std::filesystem::copy_file(
            fixture / "payload" / "payload.bin", savePath / "payload.bin");

        TorrentManager manager;
        auto added = manager.addTorrent(
            torrentPath.string(), savePath.string(), false, false);
        const auto id = static_cast<std::uint32_t>(added.handle.id());
        const auto otherTorrentPath = makeTorrent(
            directory / "unrelated-fixture", 1 * 1024 * 1024);
        const auto otherSavePath = directory / "unrelated-download";
        std::filesystem::create_directories(otherSavePath);
        auto other = manager.addTorrent(
            otherTorrentPath.string(), otherSavePath.string(), false, false);
        const auto otherId = static_cast<std::uint32_t>(other.handle.id());

        // The test injects the same normalized record the single alert
        // consumer stores. This avoids filling a real volume or relying on
        // peer traffic to trigger a write failure.
        added.handle.set_flags(lt::torrent_flags::upload_mode);
        const auto uploadModeDeadline = std::chrono::steady_clock::now() +
            std::chrono::seconds(2);
        while (std::chrono::steady_clock::now() < uploadModeDeadline &&
               !manager.getTorrentStatus(id).at("uploadMode").get<bool>())
            std::this_thread::sleep_for(std::chrono::milliseconds(10));
        require(manager.getTorrentStatus(id).at("uploadMode").get<bool>(),
            "Unable to establish the isolated upload-mode test state");
        other.handle.set_flags(lt::torrent_flags::upload_mode);
        const auto otherUploadModeDeadline = std::chrono::steady_clock::now() +
            std::chrono::seconds(2);
        while (std::chrono::steady_clock::now() < otherUploadModeDeadline &&
               !manager.getTorrentStatus(otherId).at("uploadMode").get<bool>())
            std::this_thread::sleep_for(std::chrono::milliseconds(10));
        require(manager.getTorrentStatus(otherId).at("uploadMode").get<bool>(),
            "Unable to establish unrelated upload-mode test state");
        require(manager.getTorrentStatus(otherId).at("error").is_null(),
            "Upload mode alone was incorrectly classified as a storage error");

        TorrentManagerRegressionAccess::recordDiskFull(manager, id);
        auto status = manager.getTorrentStatus(id);
        require(!status.at("error").is_null(),
            "Storage failure was not exposed in torrent statistics");
        require(status.at("error").at("kind") == "storage",
            "File I/O failure was not classified as a storage error");
        require(status.at("error").at("diskFull").get<bool>(),
            "No-space error was not identified as disk full");
        require(status.at("error").at("message").get<std::string>().size() > 0,
            "Storage error did not include a diagnostic message");
        require(manager.getTorrentStatus(otherId).at("error").is_null(),
            "Storage error leaked to an unrelated torrent");

        // Exercise the same explicit resume path the UI uses after the user
        // frees storage. The synthetic upload-mode/error state is isolated to
        // this handle and must not affect any other torrent.
        manager.resumeTorrent(id);

        std::this_thread::sleep_for(std::chrono::milliseconds(100));
        status = manager.getTorrentStatus(id);
        require(status.at("error").is_null(),
            "Explicit resume did not clear the recovered storage error");
        require(!status.at("uploadMode").get<bool>(),
            "Explicit resume did not leave upload mode after storage recovery");
        const auto otherStatus = manager.getTorrentStatus(otherId);
        require(otherStatus.at("uploadMode").get<bool>() &&
                    otherStatus.at("error").is_null(),
            "Resuming one torrent changed the unrelated torrent's state");

        manager.markRecoveryComplete();
        manager.markShutdownRequested();
        manager.shutdown();
    }
}

int main(int argc, char **argv)
{
    const std::string scenario = argc > 1 ? argv[1] : "all";
    const auto directory = std::filesystem::temp_directory_path() /
        ("bitt-engine-lifecycle-" + scenario + "-" + std::to_string(
            std::chrono::steady_clock::now().time_since_epoch().count()));
    std::filesystem::create_directories(directory);

    try
    {
        if (scenario == "clean" || scenario == "all")
            runCleanLifecycle(directory);
        if (scenario == "recovery" || scenario == "all")
            runRecoveryLifecycle(directory);
        if (scenario == "paused_recovery" || scenario == "all")
            runPausedRecoveryIntent(directory);
        if (scenario == "incomplete" || scenario == "all")
            runIncompleteRestoration(directory);
        if (scenario == "corrupt_resume" || scenario == "all")
            runCorruptResumeRecovery(directory);
        if (scenario == "storage_error" || scenario == "all")
            runStorageErrorRecovery(directory);
        require(scenario == "clean" || scenario == "recovery" ||
                    scenario == "incomplete" || scenario == "corrupt_resume" ||
                    scenario == "paused_recovery" ||
                    scenario == "storage_error" ||
                    scenario == "all",
            "Unknown lifecycle scenario");
        std::filesystem::remove_all(directory);
        std::cout << "TorrentManager lifecycle regression passed\n";
        return 0;
    }
    catch (const std::exception &error)
    {
        std::cerr << "TorrentManager lifecycle regression failed: "
                  << error.what() << '\n';
        std::error_code ignored;
        std::filesystem::remove_all(directory, ignored);
        return 1;
    }
}
