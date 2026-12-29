# Resume recovery finding and correction

## Corrupt resume data was rejected but not removed on Windows

The Storage system test reproduced this with a generated torrent in an isolated `qa/artifacts/<run-id>/` directory. It replaced the exact `<info-hash>.fastresume` file with invalid bencoded bytes, restarted Electron, and observed the same bytes still on disk after backend recovery.

Libtorrent 2.0.11 reports a bdecode error for those bytes. `TorrentManager::addTorrent()` correctly falls back to metadata loaded from the `.torrent` file. The cleanup attempt failed because the input stream was still open when `std::filesystem::remove()` ran; the removal error was ignored. The bytes were therefore rejected for this recovery but could be re-read on a later launch.

The engine now closes the input stream before attempting removal. The regression test verifies that the matching corrupt file is removed, a fully present 4 MiB payload passes unclean-start piece verification, its bytes and completed progress are preserved, and the paused desired state remains paused. The real Storage QA test also passes with the production engine.

# M07: Windows disk-full recovery remains unresolved

The deterministic M07 investigation used a separate temporary NTFS VHD, a generated 16 MiB torrent, and a localhost range-capable web seed. A no-fill control completed with the expected payload hash. During a debugger-attached full-volume run, CDB observed a first-chance `0xC0000006` in-page I/O exception with underlying `0xC000007F` (`STATUS_DISK_FULL`) on a libtorrent disk thread. The faulting instruction was `libcrypto_3_x64!sha1_block_data_order+0x10fe`, reading mapped storage. Other disk-thread stacks included `libtorrent::aux::pwrite_all` and mmap storage-write frames. No access violation occurred in that attached run, so no M07 full dump was produced. Earlier runs exited with `0xC0000005` after `resume_torrent`; those crashes remain unexplained.

Later manual observation confirmed that BitT surfaced storage-error reporting during a real disk-full condition. That observation did not complete the required controlled recovery sequence. The debugger run did not reach Resume while full, recovery after freeing space, torrent completion, or a final SHA-256 assertion. The native mmap failure and reliable real disk-full recovery therefore remain unverified.

Engine, backend, SSE, and frontend synthetic regressions cover structured storage-error propagation, torrent isolation, explicit-resume state handling, and error clearance. The engine test injects a normalized error record; it does not produce a real filesystem write failure or prove native alert delivery. Keep libtorrent 2.0.11 and its default mmap disk I/O backend. The available evidence does not establish mmap as the cause of the earlier access violations.

The visual presentation of unusually long storage-error text can overflow its available area. This minor UI issue is deferred and was not addressed by the packaged smoke test.
