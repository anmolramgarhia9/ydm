# ============================================================================
# core/downloader/tasks.py
# ============================================================================
#
# ROOT CAUSE FIXED HERE:
#
# The original task fetched metadata (title, channel, duration) via a
# standalone yt-dlp call BEFORE handing off to DownloadService.execute().
# DownloadService.execute() then called yt-dlp AGAIN to probe whether the
# URL is a playlist — two full extract_info() round-trips before a single
# byte was downloaded.
#
# For a 100-song playlist each round-trip takes 1–3 seconds (YouTube API
# latency + TLS handshake). That's 2–6 seconds of pure overhead BEFORE
# any music starts downloading.
#
# FIX: Remove the early metadata fetch entirely from the task. 
# DownloadService.execute() does exactly ONE probe call that:
#   (a) detects playlist vs single
#   (b) extracts title / channel / duration
#   (c) hands the flat entry list directly to the parallel workers
#
# The task layer's only job is: fetch the Download ORM object, guard
# against double-processing, and call service.execute().
#
# ============================================================================

import logging
from celery import shared_task
from django.db import transaction

logger = logging.getLogger("downloader")


@shared_task(
    bind=True,
    ignore_result=True,
    max_retries=2,
    default_retry_delay=60,
    time_limit=3600,       # Hard kill after 1 hour (runaway guard)
    soft_time_limit=3300,  # Soft signal at 55 min so we can clean up
    acks_late=True,        # Re-queue on unexpected worker death
    reject_on_worker_lost=True,
)
def download_task(self, download_id: int):
    """
    Execute a download job identified by `download_id`.

    Deliberately thin — all download logic lives in DownloadService.
    This task does NOT fetch metadata; that is handled inside execute()
    with a single probe call shared with playlist detection.
    """
    logger.info(f"📥 Task started: download_id={download_id}")

    try:
        from .models import Download
        from .services import DownloadService

        # Guard against double-processing (e.g. task re-queued after crash).
        with transaction.atomic():
            download = Download.objects.select_for_update().get(id=download_id)

            if download.status not in ("queued", "failed"):
                logger.warning(
                    f"⏭️ Download {download_id} already '{download.status}', skipping"
                )
                return {"status": "skipped", "reason": f"Already {download.status}"}

            # Mark as downloading so a second worker won't pick it up.
            download.status = "downloading"
            download.progress = 5
            download.save(update_fields=["status", "progress", "updated_at"])

        # Execute outside the transaction — the download takes minutes and we
        # don't want to hold a DB row lock for the entire duration.
        service = DownloadService(download)
        success = service.execute()

        download.refresh_from_db()

        result = {
            "status": download.status,
            "file_path": download.file_path,
            "error": download.error,
            "progress": download.progress,
        }

        if success:
            logger.info(f"✅ Completed: {download.file_path}")
        else:
            logger.error(f"❌ Failed: {download.error}")

        return result

    except Exception as exc:
        from .models import Download

        logger.exception(f"❌ Task exception for download_id={download_id}")

        try:
            dl = Download.objects.get(id=download_id)
            dl.status = "failed"
            dl.error = f"Task error: {str(exc)[:200]}"
            dl.save(update_fields=["status", "error", "updated_at"])
        except Exception:
            pass

        if self.request.retries < self.max_retries:
            countdown = 60 * (2 ** self.request.retries)  # 60 s, 120 s
            logger.info(
                f"🔄 Retrying in {countdown}s "
                f"(attempt {self.request.retries + 1}/{self.max_retries})"
            )
            raise self.retry(exc=exc, countdown=countdown)

        logger.error(f"❌ Max retries reached for download_id={download_id}")
        raise