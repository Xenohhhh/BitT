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

    for (const auto& file : metadata.at("files"))
    {
        if (!file.at("size").is_string())
        {
            std::cerr << "Expected file size to be a decimal string\n";
            return 1;
        }
    }

    return 0;
}