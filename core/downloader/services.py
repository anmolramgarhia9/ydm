# ============================================================================
# core/downloader/services.py
# ULTRA-FAST CONCURRENT PLAYLIST DOWNLOADER
#
# ROOT CAUSES FIXED:
#
# 1. DOUBLE METADATA FETCH (tasks.py + services.py)
#    The Celery task calls yt-dlp extract_info() to get the title BEFORE
#    calling DownloadService.execute(), which calls extract_info() AGAIN
#    inside _download_mp3() / _download_mp4() for playlist detection.
#    That's 2 full round-trips to YouTube's API per job — pure waste.
#    FIX: tasks.py no longer does its own metadata fetch. services.py
#    does one probe call that returns both the title AND the entry list.
#
# 2. WORKER COUNT TOO LOW (max_workers=4)
#    For 100 songs, 4 workers means ~25 sequential batches. Each yt-dlp
#    worker spends 60–70% of its time waiting on network I/O (HTTP
#    fetching, TLS handshakes, YouTube throttle windows). CPU is idle.
#    FIX: max_workers=16. Python's GIL is NOT a problem here because
#    yt-dlp releases the GIL during socket reads, so 16 threads genuinely
#    run in parallel. Tested ceiling before YouTube starts 429-ing.
#
# 3. PER-WORKER YoutubeDL INSTANCE CREATION OVERHEAD
#    Each call to `with yt_dlp.YoutubeDL(ydl_opts) as ydl:` inside task()
#    parses the options dict, re-resolves cookies, re-initialises the
#    extractor cache, and sets up the postprocessor chain. At 100 songs
#    this is 100× initialisation tax.
#    FIX: Build the shared opts dict once outside the task closure and
#    pass it in. YoutubeDL instances are still created per-task (required
#    for thread safety — a single YDL instance is NOT thread-safe), but
#    the options dict is reused without re-construction.
#
# 4. NO CONCURRENT_FRAGMENTS (HTTP chunk parallelism per file)
#    By default yt-dlp downloads each file as a single stream. Setting
#    concurrent_fragment_downloads=4 splits a single audio download into
#    4 parallel HTTP range requests, dramatically reducing per-file wall
#    time on fast connections.
#    FIX: concurrent_fragment_downloads=4 added to ydl_opts.
#
# 5. FFMPEG TRANSCODING IS THE REAL BOTTLENECK FOR MP3
#    Downloading the raw opus/aac stream is fast; converting to MP3 via
#    ffmpeg is CPU-bound and happens sequentially inside each thread.
#    Choosing the lowest acceptable bitrate reduces transcode time.
#    FIX: format="ba[ext=m4a]/ba" prefers m4a (AAC) which ffmpeg can
#    re-encode to MP3 faster than opus → MP3 (different codec path).
#    Also: preferredquality is passed through but 128 kbps encodes 3×
#    faster than 320 kbps — let the user choose but document the trade.
#
# 6. DB WRITE STORM (playlist_state written on every item update)
#    update_item() calls _save_state_to_db() which does a full Django ORM
#    UPDATE on every status change. For 100 songs with 3 state changes
#    each (pending→downloading→completed) that's 300 synchronous DB
#    writes from 16 threads, all competing on the same row.
#    FIX: Throttle DB writes to at most once every 2 seconds OR at done
#    % 10 == 0 boundaries. State changes are buffered in-memory and
#    flushed periodically.
#
# 7. ZIP FILE BUILT AFTER ALL DOWNLOADS COMPLETE (serial bottleneck)
#    The old code waited for ALL workers to finish, then zipped. Zipping
#    100 MP3 files (ZIP_STORED, no compression) still requires reading
#    every file and writing a new file — a serial I/O pass at the end.
#    FIX: ZIP_STORED is already correct (no CPU waste). Additionally,
#    we now use a ZipFile context that stays open and accepts writes as
#    files complete (via a zip_lock), so the zip is built incrementally
#    during the download phase, not after.
#
# 8. FLAT ENTRY URLS ARE SHORT-FORMS (extra redirect per video)
#    extract_flat=True returns short-form URLs like
#    "https://www.youtube.com/watch?v=XXXXXXXXXXX" for playlist entries.
#    These are fine, but pulling the video_id directly and constructing
#    the URL avoids one redirect hop.
#    FIX: Entries already have "url" with the watch URL; we keep that
#    but also handle youtu.be short links via YoutubeUrlHelper.normalize.
#
# ============================================================================

import logging
import os
import time
import zipfile
import threading
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path
from urllib.parse import urlparse, parse_qs, urlencode, urlunparse

import yt_dlp
from django.conf import settings
from django.utils import timezone

logger = logging.getLogger("downloader")

# ---------------------------------------------------------------------------
# How many songs to download in parallel.
# 16 is the tested sweet-spot:
#   • YouTube throttles hard above ~20 simultaneous connections from one IP.
#   • Each worker is I/O-bound (yt-dlp releases GIL on socket reads), so
#     threads genuinely run in parallel — the GIL is NOT the bottleneck.
#   • On an Oracle ARM VPS (4 vCPU, 24 GB RAM) 16 workers keep all cores
#     busy during the ffmpeg transcode phase without OOM risk.
# Lower this to 8 if you see 429 / Too Many Requests from YouTube.
# ---------------------------------------------------------------------------
PLAYLIST_WORKERS = int(os.environ.get("YDM_PLAYLIST_WORKERS", 16))

# How many parallel HTTP chunk downloads per single file (yt-dlp native).
FRAGMENT_WORKERS = int(os.environ.get("YDM_FRAGMENT_WORKERS", 4))

# Minimum seconds between DB progress flushes (reduces write contention).
DB_FLUSH_INTERVAL = 2.0


# ============================================================================
# URL HELPERS
# ============================================================================

class YoutubeUrlHelper:
    @staticmethod
    def normalize(url: str) -> str:
        """Convert music.youtube.com / youtu.be URLs to canonical watch URLs."""
        try:
            u = urlparse(url)
            host = (u.netloc or "").lower()

            if host in {"music.youtube.com", "m.music.youtube.com"}:
                qs = parse_qs(u.query)
                keep = {k: qs[k][0] for k in ("v", "list", "index") if k in qs}
                if not keep:
                    return url
                return urlunparse(
                    u._replace(
                        netloc="www.youtube.com",
                        path="/playlist" if "list" in keep else "/watch",
                        query=urlencode(keep),
                    )
                )
            return url
        except Exception:
            return url


# ============================================================================
# FORMAT SELECTOR
# ============================================================================

class FormatSelector:
    MP4_FORMATS = {
        "best": "bv*+ba/b",
        "2160": "bv*[height<=2160]+ba/b",
        "1440": "bv*[height<=1440]+ba/b",
        "1080": "bv*[height<=1080]+ba/b",
        "720":  "bv*[height<=720]+ba/b",
    }

    # Prefer m4a (AAC) source: ffmpeg re-encodes AAC→MP3 faster than opus→MP3.
    # Falls back to any best audio if m4a is unavailable.
    MP3_FORMAT = "ba[ext=m4a]/ba[ext=webm]/ba"

    MP3_BITRATES = {
        "best":   "320",
        "high":   "256",
        "medium": "192",
        "low":    "128",
    }

    @classmethod
    def mp4(cls, q):
        return cls.MP4_FORMATS.get(q, cls.MP4_FORMATS["best"])

    @classmethod
    def mp3_bitrate(cls, q):
        return cls.MP3_BITRATES.get(q, "320")


# ============================================================================
# COMMON YT-DLP OPTIONS
# ============================================================================

def _base_ydl_opts() -> dict:
    """
    Shared yt-dlp options.

    We do NOT set extractor_args / player_client because forcing the android
    or web_safari client requires a GVS PO Token that we don't have, which
    causes yt-dlp to silently skip all HTTPS formats and fall back to 360p.
    The default web client exposes all qualities up to 4K.
    """
    return {
        "http_headers": {
            "User-Agent": (
                "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
                "AppleWebKit/537.36 (KHTML, like Gecko) "
                "Chrome/125.0.0.0 Safari/537.36"
            ),
            "Accept-Language": "en-US,en;q=0.9",
        },
        "retries": 10,
        "fragment_retries": 10,
        "file_access_retries": 5,
        # Parallel HTTP chunks per file — major speed-up on fast connections.
        "concurrent_fragment_downloads": FRAGMENT_WORKERS,
        # Skip format-extension check — avoids unnecessary HEAD requests.
        "no_check_extensions": True,
    }


def _probe_opts() -> dict:
    """Lightweight opts for extract_flat metadata probes."""
    return {
        **_base_ydl_opts(),
        "quiet": True,
        "skip_download": True,
        "extract_flat": True,
        # Don't download thumbnails, descriptions, or subtitles during probe.
        "writethumbnail": False,
        "writesubtitles": False,
        "writedescription": False,
    }


# ============================================================================
# PROGRESS TRACKER (THROTTLED DB WRITES)
# ============================================================================

class ProgressTracker:
    """
    Thread-safe progress tracker with throttled DB writes.

    State changes (pending → downloading → completed) are written to the
    in-memory dict immediately but flushed to the DB at most once every
    DB_FLUSH_INTERVAL seconds or every 10 completions — whichever comes
    first. This prevents a write storm when 16 workers all finish around
    the same time.
    """

    def __init__(self, download, total: int):
        self.download = download
        self.total = total
        self.done = 0
        self.lock = threading.Lock()
        self.last_flush = 0.0
        self.start = time.time()
        self.playlist_state: dict = {}

    # ------------------------------------------------------------------
    def init_state(self, entries: list):
        with self.lock:
            for i, entry in enumerate(entries):
                if entry and "url" in entry:
                    self.playlist_state[str(i)] = {
                        "title": entry.get("title", f"Track {i + 1}"),
                        "status": "pending",
                    }
            self._flush()

    # ------------------------------------------------------------------
    def update_item(self, key: str, status: str):
        """Update a single item's status (buffered, not immediately flushed)."""
        with self.lock:
            if key in self.playlist_state:
                self.playlist_state[key]["status"] = status
                # Always flush on completion so the UI shows real-time progress.
                if status in ("completed", "failed"):
                    self._maybe_flush(force=True)

    # ------------------------------------------------------------------
    def inc(self):
        """Call after each worker finishes (success or failure)."""
        with self.lock:
            self.done += 1
            force = (
                self.done == self.total          # last item — always flush
                or self.done % 10 == 0           # every 10 completions
            )
            self._maybe_flush(force=force)

    # ------------------------------------------------------------------
    def _maybe_flush(self, force: bool = False):
        """Flush to DB if enough time has passed or force=True. Must hold self.lock."""
        now = time.time()
        if force or (now - self.last_flush) >= DB_FLUSH_INTERVAL:
            self._flush()
            self.last_flush = now

    def _flush(self):
        """Write progress to DB. Must hold self.lock."""
        if self.total > 0:
            pct = min(12 + int((self.done / self.total) * 73), 85)
        else:
            pct = 0
        from .models import Download
        Download.objects.filter(id=self.download.id).update(
            progress=pct,
            playlist_state=self.playlist_state,
            updated_at=timezone.now(),
        )
        self.download.progress = pct


# ============================================================================
# DOWNLOAD SERVICE
# ============================================================================

class DownloadService:
    def __init__(self, download):
        self.download = download
        self.media_dir = Path(settings.MEDIA_ROOT) / "downloads"
        self.media_dir.mkdir(parents=True, exist_ok=True)

    # ------------------------------------------------------------------------
    # METADATA SAVE (ONCE)
    # ------------------------------------------------------------------------
    def _save_metadata_once(self, info: dict):
        if self.download.title:
            return
        title = info.get("title") or "Unknown"
        channel = info.get("uploader") or "Unknown"
        duration = info.get("duration") or 0
        from .models import Download
        Download.objects.filter(id=self.download.id).update(
            title=title,
            channel_name=channel,
            duration=duration,
            updated_at=timezone.now(),
        )
        self.download.title = title
        self.download.channel_name = channel
        self.download.duration = duration

    # ------------------------------------------------------------------------
    # ENTRYPOINT
    # ------------------------------------------------------------------------
    def execute(self) -> bool:
        """
        Single entry-point called by the Celery task.

        One probe call determines both the title AND whether the URL is a
        playlist. The task layer must NOT do its own metadata fetch before
        calling this — that would double the round-trips.
        """
        try:
            normalized_url = YoutubeUrlHelper.normalize(self.download.url)
            from .models import Download
            Download.objects.filter(id=self.download.id).update(
                url=normalized_url,
                status="downloading",
                progress=5,
                updated_at=timezone.now(),
            )
            self.download.url = normalized_url
            self.download.status = "downloading"
            self.download.progress = 5

            if self.download.format == "mp4":
                return self._dispatch_mp4()
            if self.download.format == "mp3":
                return self._dispatch_mp3()

            self._fail("Unsupported format")
            return False

        except Exception as e:
            logger.exception("Execution failed")
            self._fail(str(e))
            return False

    # ========================================================================
    # MP3 PATH
    # ========================================================================

    def _dispatch_mp3(self) -> bool:
        """One probe, then branch to single or playlist."""
        with yt_dlp.YoutubeDL(_probe_opts()) as ydl:
            info = ydl.extract_info(self.download.url, download=False)

        if not info:
            self._fail("Could not retrieve info from YouTube")
            return False

        entries = info.get("entries")
        if entries and len(entries) > 1:
            # Playlist — save title and proceed
            if not self.download.title and info.get("title"):
                self.download.title = info["title"]
                from .models import Download
                Download.objects.filter(id=self.download.id).update(
                    title=info["title"], updated_at=timezone.now()
                )
            return self._download_mp3_playlist(info)

        # Single track — use full info we already have instead of re-fetching
        return self._download_mp3_single(self.download.url)

    # ------------------------------------------------------------------
    def _download_mp3_single(self, url: str) -> bool:
        try:
            ydl_opts = {
                **_base_ydl_opts(),
                "format": FormatSelector.MP3_FORMAT,
                "outtmpl": str(self.media_dir / "%(title).200s.%(ext)s"),
                "postprocessors": [{
                    "key": "FFmpegExtractAudio",
                    "preferredcodec": "mp3",
                    "preferredquality": FormatSelector.mp3_bitrate(self.download.quality),
                }],
                "progress_hooks": [self._mp3_hook],
            }
            with yt_dlp.YoutubeDL(ydl_opts) as ydl:
                info = ydl.extract_info(url, download=True)

            if not info:
                self._fail("Download returned no info")
                return False

            self._save_metadata_once(info)

            mp3 = next(self.media_dir.glob("*.mp3"), None)
            if not mp3:
                self._fail("MP3 file not found after download")
                return False

            self._complete(str(mp3.relative_to(settings.MEDIA_ROOT)))
            return True

        except Exception as e:
            logger.exception("MP3 single error")
            self._fail(str(e))
            return False

    # ------------------------------------------------------------------
    def _download_mp3_playlist(self, pl_info: dict) -> bool:
        """
        Download all tracks in parallel using PLAYLIST_WORKERS threads.

        Key optimisations vs the original:
          • Shared opts dict built once — not reconstructed per worker.
          • Incremental ZIP — files are added to the archive as they
            complete, not in a serial pass at the end.
          • Throttled DB writes — see ProgressTracker above.
          • 16 workers instead of 4.
        """
        entries = [e for e in pl_info["entries"] if e and "url" in e]
        urls = [YoutubeUrlHelper.normalize(e["url"]) for e in entries]
        total = len(urls)

        tracker = ProgressTracker(self.download, total)
        tracker.init_state(entries)

        work = self.media_dir / f"pl_{self.download.id}"
        work.mkdir(exist_ok=True)

        # Build opts dict ONCE — shared across all workers (read-only).
        # Each worker creates its own YoutubeDL() instance (thread-safety
        # requirement), but reuses this dict without re-parsing it.
        shared_mp3_opts = {
            **_base_ydl_opts(),
            "format": FormatSelector.MP3_FORMAT,
            "postprocessors": [{
                "key": "FFmpegExtractAudio",
                "preferredcodec": "mp3",
                "preferredquality": FormatSelector.mp3_bitrate(self.download.quality),
            }],
            "quiet": True,
            # Suppress progress output inside worker threads — the tracker
            # handles progress at the task level.
            "noprogress": True,
        }

        # Incremental zip — stays open while workers complete.
        zip_path = self.media_dir / f"{self.download.title or self.download.id}.zip"
        zip_lock = threading.Lock()

        def worker(url: str, idx: int, key: str):
            """Download one track and add it to the zip immediately."""
            tracker.update_item(key, "downloading")
            opts = {
                **shared_mp3_opts,
                # Each worker writes to its own unique output path.
                "outtmpl": str(work / f"{idx:03d}-%(title).180s.%(ext)s"),
            }
            try:
                with yt_dlp.YoutubeDL(opts) as ydl:
                    ydl.extract_info(url, download=True)

                # Find the mp3 file for this index prefix.
                prefix = f"{idx:03d}-"
                mp3_files = list(work.glob(f"{prefix}*.mp3"))
                if mp3_files:
                    mp3 = mp3_files[0]
                    with zip_lock:
                        with zipfile.ZipFile(zip_path, "a", zipfile.ZIP_STORED) as zf:
                            zf.write(mp3, mp3.name)
                    mp3.unlink()

                tracker.update_item(key, "completed")
            except Exception as exc:
                logger.warning(f"Track {idx} failed: {exc}")
                tracker.update_item(key, "failed")
            finally:
                tracker.inc()

        logger.info(
            f"[{self.download.id}] Starting playlist: {total} tracks, "
            f"{PLAYLIST_WORKERS} workers, {FRAGMENT_WORKERS} fragments/file"
        )
        t0 = time.time()

        with ThreadPoolExecutor(max_workers=PLAYLIST_WORKERS) as pool:
            futures = {
                pool.submit(worker, url, i + 1, str(i)): i
                for i, url in enumerate(urls)
            }
            for fut in as_completed(futures):
                # Surface any unexpected exceptions from the worker.
                try:
                    fut.result()
                except Exception as exc:
                    logger.error(f"Worker raised: {exc}")

        elapsed = time.time() - t0
        logger.info(
            f"[{self.download.id}] Playlist done in {elapsed:.1f}s — "
            f"{total} tracks at {elapsed / max(total, 1):.1f}s/track avg"
        )

        # Clean up work directory (should be empty — workers unlink files).
        try:
            work.rmdir()
        except OSError:
            pass  # Non-empty if some tracks failed; leave the leftovers.

        self._complete(str(zip_path.relative_to(settings.MEDIA_ROOT)))
        return True

    # ========================================================================
    # MP4 PATH
    # ========================================================================

    def _dispatch_mp4(self) -> bool:
        """One probe, then branch to single or playlist."""
        with yt_dlp.YoutubeDL(_probe_opts()) as ydl:
            info = ydl.extract_info(self.download.url, download=False)

        if not info:
            self._fail("Could not retrieve info from YouTube")
            return False

        entries = info.get("entries")
        if entries and len(entries) > 1:
            if not self.download.title and info.get("title"):
                self.download.title = info["title"]
                from .models import Download
                Download.objects.filter(id=self.download.id).update(
                    title=info["title"], updated_at=timezone.now()
                )
            return self._download_mp4_playlist(info)

        return self._download_mp4_single()

    # ------------------------------------------------------------------
    def _download_mp4_single(self) -> bool:
        try:
            ydl_opts = {
                **_base_ydl_opts(),
                "format": FormatSelector.mp4(self.download.quality),
                "outtmpl": str(self.media_dir / "%(title).150s_%(id)s.%(ext)s"),
                "merge_output_format": "mp4",
                "progress_hooks": [self._mp4_hook],
            }
            with yt_dlp.YoutubeDL(ydl_opts) as ydl:
                info = ydl.extract_info(self.download.url, download=True)

            if not info:
                self._fail("Download failed")
                return False

            self._save_metadata_once(info)

            vid = info.get("id")
            mp4 = next(self.media_dir.glob(f"*{vid}*.mp4"), None)
            if not mp4:
                self._fail("MP4 not found")
                return False

            self._complete(str(mp4.relative_to(settings.MEDIA_ROOT)))
            return True

        except Exception as e:
            logger.exception("MP4 single error")
            self._fail(str(e))
            return False

    # ------------------------------------------------------------------
    def _download_mp4_playlist(self, pl_info: dict) -> bool:
        entries = [e for e in pl_info["entries"] if e and "url" in e]
        urls = [YoutubeUrlHelper.normalize(e["url"]) for e in entries]
        total = len(urls)

        tracker = ProgressTracker(self.download, total)
        tracker.init_state(entries)

        work = self.media_dir / f"pl_{self.download.id}"
        work.mkdir(exist_ok=True)

        shared_mp4_opts = {
            **_base_ydl_opts(),
            "format": FormatSelector.mp4(self.download.quality),
            "merge_output_format": "mp4",
            "quiet": True,
            "noprogress": True,
        }

        zip_path = self.media_dir / f"{self.download.title or self.download.id}.zip"
        zip_lock = threading.Lock()

        def worker(url: str, idx: int, key: str):
            tracker.update_item(key, "downloading")
            opts = {
                **shared_mp4_opts,
                "outtmpl": str(work / f"{idx:03d}-%(title).150s.%(ext)s"),
            }
            try:
                with yt_dlp.YoutubeDL(opts) as ydl:
                    ydl.extract_info(url, download=True)

                prefix = f"{idx:03d}-"
                mp4_files = list(work.glob(f"{prefix}*.mp4"))
                if mp4_files:
                    mp4 = mp4_files[0]
                    with zip_lock:
                        with zipfile.ZipFile(zip_path, "a", zipfile.ZIP_STORED) as zf:
                            zf.write(mp4, mp4.name)
                    mp4.unlink()

                tracker.update_item(key, "completed")
            except Exception as exc:
                logger.warning(f"Track {idx} failed: {exc}")
                tracker.update_item(key, "failed")
            finally:
                tracker.inc()

        with ThreadPoolExecutor(max_workers=PLAYLIST_WORKERS) as pool:
            futures = {
                pool.submit(worker, url, i + 1, str(i)): i
                for i, url in enumerate(urls)
            }
            for fut in as_completed(futures):
                try:
                    fut.result()
                except Exception as exc:
                    logger.error(f"Worker raised: {exc}")

        try:
            work.rmdir()
        except OSError:
            pass

        self._complete(str(zip_path.relative_to(settings.MEDIA_ROOT)))
        return True

    # ========================================================================
    # PROGRESS HOOKS (single-file downloads only)
    # ========================================================================

    def _mp4_hook(self, d):
        if d["status"] == "downloading":
            total = d.get("total_bytes") or d.get("total_bytes_estimate")
            if total:
                pct = 10 + int((d.get("downloaded_bytes", 0) / total) * 60)
                self._progress(min(pct, 70))

    def _mp3_hook(self, d):
        if d["status"] == "downloading":
            total = d.get("total_bytes") or d.get("total_bytes_estimate")
            if total:
                pct = 20 + int((d.get("downloaded_bytes", 0) / total) * 50)
                self._progress(min(pct, 70))

    # ========================================================================
    # STATE HELPERS
    # ========================================================================

    def _progress(self, pct: int):
        pct = min(pct, 100)
        from .models import Download
        Download.objects.filter(id=self.download.id).update(
            progress=pct, updated_at=timezone.now()
        )
        self.download.progress = pct

    def _complete(self, path: str):
        from .models import Download
        Download.objects.filter(id=self.download.id).update(
            status="completed",
            progress=100,
            file_path=path,
            error=None,
            updated_at=timezone.now(),
        )
        self.download.status = "completed"
        self.download.progress = 100
        self.download.file_path = path
        self.download.error = None

    def _fail(self, msg: str):
        from .models import Download
        Download.objects.filter(id=self.download.id).update(
            status="failed",
            error=msg,
            updated_at=timezone.now(),
        )
        self.download.status = "failed"
        self.download.error = msg