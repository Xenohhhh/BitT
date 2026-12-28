# Resume recovery finding and correction

## Corrupt resume data was rejected but not removed on Windows

The Storage system test reproduced this with a generated torrent in an isolated `qa/artifacts/<run-id>/` directory. It replaced the exact `<info-hash>.fastresume` file with invalid bencoded bytes, restarted Electron, and observed the same bytes still on disk after backend recovery.

Libtorrent 2.0.11 reports a bdecode error for those bytes. `TorrentManager::addTorrent()` correctly falls back to metadata loaded from the `.torrent` file. The cleanup attempt failed because the input stream was still open when `std::filesystem::remove()` ran; the removal error was ignored. The bytes were therefore rejected for this recovery but could be re-read on a later launch.

The engine now closes the input stream before attempting removal. The regression test verifies that the matching corrupt file is removed, a fully present 4 MiB payload passes unclean-start piece verification, its bytes and completed progress are preserved, and the paused desired state remains paused. The real Storage QA test also passes with the production engine.
