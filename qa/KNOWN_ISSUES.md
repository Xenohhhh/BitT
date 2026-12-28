# Resume recovery finding and correction

## Corrupt resume data was rejected but not removed on Windows

The Storage system test reproduced this with a generated torrent in an isolated `qa/artifacts/<run-id>/` directory. It replaced the exact `<info-hash>.fastresume` file with invalid bencoded bytes, restarted Electron, and observed the same bytes still on disk after backend recovery.

Libtorrent 2.0.11 reports a bdecode error for those bytes. `TorrentManager::addTorrent()` correctly falls back to metadata loaded from the `.torrent` file. The cleanup attempt failed because the input stream was still open when `std::filesystem::remove()` ran; the removal error was ignored. The bytes were therefore rejected for this recovery but could be re-read on a later launch.

The engine now closes the input stream before attempting removal. The regression test verifies that the matching corrupt file is removed, a fully present 4 MiB payload passes unclean-start piece verification, its bytes and completed progress are preserved, and the paused desired state remains paused. The real Storage QA test also passes with the production engine.

# M07 — Windows disk-full handling remains unverified

The deterministic real disk-full QA run used a separate temporary NTFS VHD, a generated 16 MiB torrent, and a localhost range-capable web seed. The no-fill control completed and its payload hash matched. In the one debugger-attached disk-full run, the harness failed at its first assertion waiting for a structured storage alert. At the last REST observation, progress was 11.62% (1,949,696 of 16,777,216 bytes) and `error` was null; the local web seed had served all 16,777,216 bytes. The run did not reach Resume while full, recovery after freeing space, completion, or the final SHA-256 assertion.

CDB observed a first-chance `0xC0000006` in-page I/O exception with underlying `0xC000007F` (`STATUS_DISK_FULL`) on a libtorrent disk thread. The faulting instruction was `libcrypto_3_x64!sha1_block_data_order+0x10fe`, reading mapped storage. Other disk-thread stacks included `libtorrent::aux::pwrite_all` and mmap storage write frames. No access violation occurred in that debugger-attached run, so no M07 full dump was produced. Earlier M07 attempts exited with `0xC0000005` after `resume_torrent`; their root cause remains unresolved.

The engine, backend, SSE, and frontend storage-error behavior has synthetic regression coverage. The engine regression injects an already-normalized error record and checks torrent isolation and explicit-resume state handling; it does not generate a real filesystem write failure or prove native alert delivery. The real disk-full scenario is therefore not verified. Retain libtorrent 2.0.11 and its default mmap disk I/O backend; no conclusion has been established that mmap caused the earlier access violations.
