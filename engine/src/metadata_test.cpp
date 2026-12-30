#include <algorithm>
#include <cstddef>
#include <iostream>
#include <string>
#include <libtorrent/load_torrent.hpp>
#include "torrent_metadata.hpp"

int main(int argc, char* argv[])
{
    if (argc < 2)
    {
        std::cerr << "Usage: metadata_test <torrent-file>\n";
        return 1;
    }

    nlohmann::json result = inspectTorrent(argv[1]);

    std::cout << result.dump(4) << '\n';

    if (!result["success"].get<bool>())
    {
        return 1;
    }

    const auto metadata = result.at("metadata");
    if (!metadata.at("totalSize").is_string())
    {
        std::cerr << "Expected totalSize to be a decimal string\n";
        return 1;
    }

    const auto params = libtorrent::load_torrent_file(argv[1]);
    const auto expectedSize = std::to_string(params.ti->total_size());
    if (metadata.at("totalSize").get<std::string>() != expectedSize)
    {
        std::cerr << "Serialized totalSize does not match torrent metadata\n";
        return 1;
    }

    const auto& fileStorage = params.ti->files();
    const auto& serializedFiles = metadata.at("files");
    if (serializedFiles.size() != fileStorage.num_files())
    {
        std::cerr << "Serialized file count does not match libtorrent storage metadata\n";
        return 1;
    }

    std::size_t serializedIndex = 0;
    for (auto const fileIndex : fileStorage.file_range())
    {
        const auto& file = serializedFiles.at(serializedIndex++);
        if (!file.at("size").is_string())
        {
            std::cerr << "Expected file size to be a decimal string\n";
            return 1;
        }

        if (file.at("size").get<std::string>() != std::to_string(fileStorage.file_size(fileIndex)))
        {
            std::cerr << "Serialized file size does not match libtorrent storage metadata\n";
            return 1;
        }

        std::string expectedPath = fileStorage.file_path(fileIndex);
#ifdef _WIN32
        std::replace(expectedPath.begin(), expectedPath.end(), '\\', '/');
#endif
        if (file.at("path").get<std::string>() != expectedPath)
        {
            std::cerr << "Serialized file path does not match normalized libtorrent storage path\n";
            return 1;
        }
    }

    return 0;
}
