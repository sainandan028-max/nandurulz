import asyncio
import base64
import inspect
import os
import re
import shutil
import socket
import subprocess
import time
import uuid
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any, Dict, Optional

# Disable Gradio Node SSR so Gradio doesn't bind port 7860 before Uvicorn does
os.environ["GRADIO_SSR_MODE"] = "False"

import spaces  # Must be imported before gradio/fastapi on ZeroGPU Spaces
import gradio as gr
import httpx
import uvicorn
from fastapi import FastAPI, Header, HTTPException, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse


@spaces.GPU
def _zerogpu_status() -> str:
    return "Upload Bridge Online"

PORT = int(os.environ.get("PORT", "7860"))
ARIA2_RPC_PORT = int(os.environ.get("ARIA2_RPC_PORT", "6800"))
ARIA2_RPC_URL = f"http://127.0.0.1:{ARIA2_RPC_PORT}/jsonrpc"
DEFAULT_FOLDER_ID = os.environ.get("DRIVE_FOLDER_ID", "").strip()
UPLOAD_SECRET = os.environ.get("UPLOAD_SECRET", "").strip()
ALLOWED_ORIGINS = os.environ.get("ALLOWED_ORIGINS", "*").strip()
TEMP_ROOT = Path("/tmp/nandurules-uploads")
VIDEO_EXT_RE = re.compile(r"\.(mp4|mkv|avi|mov|webm|m4v)$", re.IGNORECASE)
SAMPLE_RE = re.compile(r"\bsample\b", re.IGNORECASE)
CHUNK_SIZE = 16 * 1024 * 1024  # 16 MB Drive resumable chunks
STREAM_BLOCK_SIZE = 1024 * 1024  # 1 MB RAM read buffer
MAX_STORED_JOBS = 20

EXTRA_TRACKERS = ",".join(
    [
        "udp://tracker.opentrackr.org:1337/announce",
        "https://tracker.tamersunion.org:443/announce",
        "udp://open.stealth.si:80/announce",
        "udp://tracker.torrent.eu.org:451/announce",
        "udp://tracker.bittor.pw:1337/announce",
        "https://tracker.gbitt.info:443/announce",
        "udp://explodie.org:6969/announce",
        "udp://tracker.tiny-vps.com:6969/announce",
        "udp://open.demonii.com:1337/announce",
        "wss://tracker.openwebtorrent.com",
    ]
)

shutil.rmtree(TEMP_ROOT, ignore_errors=True)
TEMP_ROOT.mkdir(parents=True, exist_ok=True)

aria2_proc: Optional[subprocess.Popen] = None
jobs: Dict[str, Dict[str, Any]] = {}
http_client: Optional[httpx.AsyncClient] = None


def guess_mime_type(filename: str) -> str:
    ext = Path(filename).suffix.lower()
    return {
        ".mp4": "video/mp4",
        ".m4v": "video/mp4",
        ".mkv": "video/x-matroska",
        ".webm": "video/webm",
        ".mov": "video/quicktime",
        ".avi": "video/x-msvideo",
        ".mpeg": "video/mpeg",
        ".mpg": "video/mpeg",
    }.get(ext, "application/octet-stream")


def get_dir_disk_bytes(dir_path: Path) -> int:
    total = 0
    if not dir_path.exists():
        return 0
    for root, _, files in os.walk(dir_path):
        for name in files:
            p = Path(root) / name
            try:
                st = p.stat()
                blocks = getattr(st, "st_blocks", 0)
                physical = blocks * 512 if blocks > 0 else st.st_size
                total += min(st.st_size, physical)
            except OSError:
                pass
    return total


def cleanup_job_files(job: Dict[str, Any]) -> None:
    job["serverDiskBytes"] = 0
    temp_dir = job.get("tempDir")
    if temp_dir:
        shutil.rmtree(temp_dir, ignore_errors=True)


def sanitize_job(job: Dict[str, Any]) -> Dict[str, Any]:
    return {
        "id": job["id"],
        "status": job["status"],
        "pausedStage": job["pausedStage"],
        "pausedReason": job["pausedReason"],
        "stageMessage": job["stageMessage"],
        "fileName": job["fileName"],
        "totalBytes": job["totalBytes"],
        "downloadedBytes": job["downloadedBytes"],
        "downloadProgress": job["downloadProgress"],
        "downloadSpeed": job["downloadSpeed"],
        "numPeers": job["numPeers"],
        "uploadedBytes": job["uploadedBytes"],
        "uploadProgress": job["uploadProgress"],
        "uploadSpeed": job["uploadSpeed"],
        "serverDiskBytes": job["serverDiskBytes"],
        "driveFileId": job["driveFileId"],
        "error": job["error"],
        "createdAt": job["createdAt"],
        "updatedAt": job["updatedAt"],
    }


def trim_old_jobs() -> None:
    cutoff_ms = int(time.time() * 1000) - 10 * 60 * 1000
    for jid in list(jobs.keys()):
        j = jobs[jid]
        if j["status"] in ("completed", "error", "cancelled") and j["updatedAt"] < cutoff_ms:
            jobs.pop(jid, None)
    if len(jobs) <= MAX_STORED_JOBS:
        return
    for jid, j in sorted(jobs.items(), key=lambda kv: kv[1]["createdAt"]):
        if len(jobs) <= MAX_STORED_JOBS:
            break
        if j["status"] in ("completed", "error", "cancelled"):
            jobs.pop(jid, None)


def start_aria2_daemon() -> None:
    global aria2_proc
    if aria2_proc and aria2_proc.poll() is None:
        return
    cmd = [
        "aria2c",
        "--enable-rpc",
        f"--rpc-listen-port={ARIA2_RPC_PORT}",
        "--rpc-listen-all=false",
        "--seed-time=0",
        "--bt-max-peers=100",
        "--bt-request-peer-speed-limit=0",
        "--max-overall-download-limit=0",
        "--split=16",
        "--max-connection-per-server=16",
        f"--bt-tracker={EXTRA_TRACKERS}",
        "--bt-enable-lpd=false",
        "--enable-dht=true",
        "--enable-peer-exchange=true",
        "--file-allocation=none",
        f"--dir={TEMP_ROOT}",
        "--quiet=true",
    ]
    aria2_proc = subprocess.Popen(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


async def aria2_rpc(method: str, params: Optional[list] = None) -> Any:
    if not aria2_proc or aria2_proc.poll() is not None:
        start_aria2_daemon()
        await asyncio.sleep(0.8)
    payload = {
        "jsonrpc": "2.0",
        "id": str(uuid.uuid4()),
        "method": method,
        "params": params or [],
    }
    assert http_client is not None
    res = await http_client.post(ARIA2_RPC_URL, json=payload, timeout=10.0)
    data = res.json()
    if "error" in data and data["error"]:
        raise RuntimeError(data["error"].get("message", "aria2 RPC error"))
    return data.get("result")


def require_secret(x_upload_secret: Optional[str]) -> None:
    if not UPLOAD_SECRET:
        return
    if (x_upload_secret or "").strip() != UPLOAD_SECRET:
        raise HTTPException(status_code=401, detail="Invalid or missing upload PIN/secret.")


def pick_best_video_file(files: list) -> Optional[dict]:
    video_files = [f for f in files if VIDEO_EXT_RE.search(f.get("path", ""))]
    if not video_files:
        return None
    non_samples = [f for f in video_files if not SAMPLE_RE.search(Path(f["path"]).name)]
    pool = non_samples if non_samples else video_files
    return max(pool, key=lambda f: int(f.get("length", 0)))


async def has_internet() -> bool:
    try:
        await asyncio.to_thread(socket.gethostbyname, "www.googleapis.com")
        return True
    except OSError:
        return False


async def abort_drive_session(upload_url: Optional[str], access_token: Optional[str]) -> None:
    if not upload_url or not http_client:
        return
    try:
        headers = {"Authorization": f"Bearer {access_token}"} if access_token else {}
        await http_client.delete(upload_url, headers=headers, timeout=10.0)
    except Exception:
        pass


async def delete_drive_file(file_id: Optional[str], access_token: Optional[str]) -> None:
    if not file_id or not access_token or not http_client:
        return
    try:
        await http_client.delete(
            f"https://www.googleapis.com/drive/v3/files/{file_id}?supportsAllDrives=true",
            headers={"Authorization": f"Bearer {access_token}"},
            timeout=10.0,
        )
    except Exception:
        pass


async def query_resumable_offset(upload_url: str, total_bytes: int, access_token: str) -> Dict[str, Any]:
    assert http_client is not None
    res = await http_client.put(
        upload_url,
        headers={
            "Authorization": f"Bearer {access_token}",
            "Content-Length": "0",
            "Content-Range": f"bytes */{total_bytes}",
        },
        timeout=20.0,
    )
    if res.is_success:
        return {"offset": total_bytes, "completed": res.json()}
    if res.status_code == 308:
        rng = res.headers.get("range", "")
        m = re.match(r"bytes=0-(\d+)", rng)
        return {"offset": int(m.group(1)) + 1 if m else 0, "completed": None}
    if res.status_code == 401:
        raise PermissionError("auth")
    raise ConnectionError(f"Drive resume check returned {res.status_code}")


async def execute_drive_upload(job: Dict[str, Any]) -> None:
    if job["cancelled"] or job["paused"]:
        return

    assert http_client is not None
    local_path = Path(job["localFilePath"])
    if not local_path.exists():
        job["status"] = "error"
        job["error"] = "Downloaded file missing on server."
        job["stageMessage"] = "Downloaded file missing."
        job["updatedAt"] = int(time.time() * 1000)
        return

    total_bytes = local_path.stat().st_size
    if total_bytes <= 0:
        job["status"] = "error"
        job["error"] = "Downloaded file is empty."
        job["updatedAt"] = int(time.time() * 1000)
        cleanup_job_files(job)
        return

    content_type = guess_mime_type(job["fileName"])
    job["status"] = "uploading"
    job["pausedStage"] = None
    job["pausedReason"] = None
    job["totalBytes"] = total_bytes
    job["stageMessage"] = f'Uploading "{job["fileName"]}" to Google Drive...'
    job["updatedAt"] = int(time.time() * 1000)

    offset = 0
    upload_url = job.get("uploadUrl")

    try:
        if upload_url:
            try:
                st = await query_resumable_offset(upload_url, total_bytes, job["accessToken"])
                if st["completed"]:
                    job["status"] = "completed"
                    job["uploadProgress"] = 100
                    job["uploadedBytes"] = total_bytes
                    job["uploadSpeed"] = 0
                    job["driveFileId"] = st["completed"].get("id")
                    job["stageMessage"] = f'"{job["fileName"]}" is now in your Google Drive library!'
                    job["updatedAt"] = int(time.time() * 1000)
                    cleanup_job_files(job)
                    return
                offset = st["offset"]
            except PermissionError:
                job["paused"] = True
                job["status"] = "paused"
                job["pausedStage"] = "uploading"
                job["pausedReason"] = "auth"
                job["uploadSpeed"] = 0
                job["stageMessage"] = "Google login token expired — open NanduRulz to auto-resume."
                job["updatedAt"] = int(time.time() * 1000)
                return
            except Exception:
                if not await has_internet():
                    raise ConnectionError("network")
                upload_url = None
                offset = 0

        if not upload_url:
            init_res = await http_client.post(
                "https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&supportsAllDrives=true&fields=id,name",
                headers={
                    "Authorization": f'Bearer {job["accessToken"]}',
                    "Content-Type": "application/json; charset=UTF-8",
                    "X-Upload-Content-Length": str(total_bytes),
                    "X-Upload-Content-Type": content_type,
                },
                json={"name": job["fileName"], "parents": [job["folderId"]]},
                timeout=30.0,
            )
            if init_res.status_code == 401:
                raise PermissionError("auth")
            if init_res.status_code in (429, 500, 502, 503, 504):
                raise ConnectionError("network")
            if not init_res.is_success:
                raise RuntimeError(f"Drive init failed ({init_res.status_code}): {init_res.text}")
            upload_url = init_res.headers.get("location")
            if not upload_url:
                raise RuntimeError("Drive did not return upload location.")
            job["uploadUrl"] = upload_url

        smoothed_speed = 0.0

        while offset < total_bytes:
            if job["cancelled"]:
                await abort_drive_session(upload_url, job["accessToken"])
                cleanup_job_files(job)
                return
            if job["paused"]:
                return

            chunk_len = min(CHUNK_SIZE, total_bytes - offset)
            range_end = offset + chunk_len - 1

            async def chunk_stream():
                nonlocal smoothed_speed
                sent = 0
                win_bytes = 0
                win_t = time.monotonic()
                with open(local_path, "rb") as f:
                    f.seek(offset)
                    remaining = chunk_len
                    while remaining > 0:
                        if job["cancelled"] or job["paused"]:
                            raise asyncio.CancelledError()
                        buf = f.read(min(STREAM_BLOCK_SIZE, remaining))
                        if not buf:
                            break
                        remaining -= len(buf)
                        sent += len(buf)
                        win_bytes += len(buf)
                        now_t = time.monotonic()
                        dt = now_t - win_t
                        if dt >= 0.4:
                            inst = win_bytes / dt
                            smoothed_speed = smoothed_speed * 0.45 + inst * 0.55 if smoothed_speed > 0 else inst
                            win_bytes = 0
                            win_t = now_t
                            live_off = min(offset + sent, total_bytes)
                            raw_pct = round((live_off / total_bytes) * 1000) / 10
                            job["uploadedBytes"] = live_off
                            job["uploadProgress"] = min(99.9, raw_pct)
                            job["uploadSpeed"] = int(smoothed_speed)
                            if live_off >= total_bytes:
                                job["stageMessage"] = f'Finalizing "{job["fileName"]}" in Google Drive...'
                            job["updatedAt"] = int(time.time() * 1000)
                        yield buf

            try:
                put_res = await http_client.put(
                    upload_url,
                    headers={
                        "Authorization": f'Bearer {job["accessToken"]}',
                        "Content-Length": str(chunk_len),
                        "Content-Range": f"bytes {offset}-{range_end}/{total_bytes}",
                        "Content-Type": content_type,
                    },
                    content=chunk_stream(),
                    timeout=180.0,
                )
            except asyncio.CancelledError:
                if job["cancelled"]:
                    await abort_drive_session(upload_url, job["accessToken"])
                    cleanup_job_files(job)
                return
            except httpx.HTTPError:
                raise ConnectionError("network")

            if put_res.status_code == 401:
                raise PermissionError("auth")
            if put_res.status_code == 308:
                offset += chunk_len
                job["uploadedBytes"] = offset
                job["uploadProgress"] = min(99.9, round((offset / total_bytes) * 1000) / 10)
                job["updatedAt"] = int(time.time() * 1000)
                continue
            if put_res.is_success:
                created = put_res.json()
                if job["cancelled"]:
                    await delete_drive_file(created.get("id"), job["accessToken"])
                    cleanup_job_files(job)
                    return
                job["status"] = "completed"
                job["uploadedBytes"] = total_bytes
                job["uploadProgress"] = 100
                job["uploadSpeed"] = 0
                job["driveFileId"] = created.get("id")
                job["stageMessage"] = f'"{job["fileName"]}" is now in your Google Drive library!'
                job["updatedAt"] = int(time.time() * 1000)
                cleanup_job_files(job)
                return
            if put_res.status_code in (429, 500, 502, 503, 504):
                raise ConnectionError("network")
            raise RuntimeError(f"Drive chunk failed ({put_res.status_code}): {put_res.text}")

    except PermissionError:
        job["paused"] = True
        job["status"] = "paused"
        job["pausedStage"] = "uploading"
        job["pausedReason"] = "auth"
        job["uploadSpeed"] = 0
        job["stageMessage"] = "Google login token expired — open NanduRulz to auto-resume."
        job["updatedAt"] = int(time.time() * 1000)
    except ConnectionError:
        job["paused"] = True
        job["status"] = "paused"
        job["pausedStage"] = "uploading"
        job["pausedReason"] = "network"
        job["uploadSpeed"] = 0
        job["stageMessage"] = f'Network issue at {job["uploadProgress"]}% — paused and auto-retrying...'
        job["updatedAt"] = int(time.time() * 1000)
        job["task"] = asyncio.create_task(auto_resume_network_job(job))
    except Exception as exc:
        job["status"] = "error"
        job["uploadSpeed"] = 0
        job["error"] = str(exc)
        job["stageMessage"] = "Google Drive upload failed."
        job["updatedAt"] = int(time.time() * 1000)
        await abort_drive_session(job.get("uploadUrl"), job.get("accessToken"))
        job["uploadUrl"] = None
        cleanup_job_files(job)


async def auto_resume_network_job(job: Dict[str, Any]) -> None:
    for attempt in range(1, 61):
        if job["cancelled"] or job["status"] != "paused" or job["pausedReason"] != "network":
            return
        await asyncio.sleep(min(30, 8 + attempt * 2))
        if job["cancelled"] or job["status"] != "paused" or job["pausedReason"] != "network":
            return
        if await has_internet():
            job["paused"] = False
            job["pausedReason"] = None
            stage = job["pausedStage"]
            job["pausedStage"] = None
            if stage == "uploading":
                await execute_drive_upload(job)
            else:
                gid = job.get("gid")
                if gid:
                    try:
                        await aria2_rpc("aria2.unpause", [gid])
                    except Exception:
                        pass
                job["status"] = "downloading"
                job["stageMessage"] = f'Network restored — resuming "{job["fileName"]}"...'
                job["updatedAt"] = int(time.time() * 1000)
                job["task"] = asyncio.create_task(monitor_torrent_job(job))
            return


async def monitor_torrent_job(job: Dict[str, Any]) -> None:
    selected_file_set = False
    stall_ticks = 0
    tick = 0

    try:
        while not job["cancelled"]:
            if job["paused"]:
                job["downloadSpeed"] = 0
                job["serverDiskBytes"] = get_dir_disk_bytes(Path(job["tempDir"]))
                await asyncio.sleep(1.5)
                continue

            gid = job.get("gid")
            if not gid:
                await asyncio.sleep(1.0)
                continue

            st = await aria2_rpc("aria2.tellStatus", [gid])
            followed_by = st.get("followedBy") or []
            if followed_by:
                job["gid"] = followed_by[0]
                selected_file_set = False
                continue

            status = st.get("status")
            files = st.get("files") or []
            is_metadata = "[METADATA]" in (files[0].get("path", "") if files else "")

            if not is_metadata and files and not selected_file_set:
                best = pick_best_video_file(files)
                if not best:
                    job["status"] = "error"
                    job["error"] = "No video files (.mp4, .mkv, .avi, .mov, .webm) found in this torrent."
                    job["stageMessage"] = "No video files found."
                    job["updatedAt"] = int(time.time() * 1000)
                    try:
                        await aria2_rpc("aria2.forceRemove", [gid])
                    except Exception:
                        pass
                    cleanup_job_files(job)
                    return

                selected_file_set = True
                if len(files) > 1:
                    try:
                        await aria2_rpc("aria2.changeOption", [gid, {"select-file": str(best["index"])}])
                    except Exception:
                        pass

                raw_name = Path(best["path"]).name
                ext = Path(raw_name).suffix
                if job["customTitle"]:
                    safe_title = re.sub(r'[\\/:*?"<>|]', "", job["customTitle"]).strip()
                    desired_name = f"{safe_title}{ext}" if safe_title else raw_name
                else:
                    desired_name = raw_name
                job["fileName"] = desired_name
                job["localFilePath"] = best["path"]
                job["targetFileIndex"] = str(best["index"])
                job["status"] = "downloading"
                job["stageMessage"] = f'Downloading "{desired_name}" from peers...'

            if selected_file_set and files:
                target = next((f for f in files if str(f.get("index")) == job.get("targetFileIndex")), files[0])
                total = int(target.get("length", 0))
                completed = int(target.get("completedLength", 0))
                job["localFilePath"] = target.get("path") or job["localFilePath"]
            else:
                total = int(st.get("totalLength", 0))
                completed = int(st.get("completedLength", 0))

            pct = min(100.0, round((completed / total) * 1000) / 10) if total > 0 else 0.0
            dl_speed = int(st.get("downloadSpeed", 0))
            peers = int(st.get("connections", 0))

            job["totalBytes"] = total
            job["downloadedBytes"] = completed
            job["downloadProgress"] = pct
            job["downloadSpeed"] = dl_speed
            job["numPeers"] = peers
            tick += 1
            if tick % 3 == 0:
                job["serverDiskBytes"] = get_dir_disk_bytes(Path(job["tempDir"]))
            job["updatedAt"] = int(time.time() * 1000)

            if status == "error":
                err_msg = st.get("errorMessage") or "Torrent download interrupted."
                if completed > 0:
                    job["paused"] = True
                    job["status"] = "paused"
                    job["pausedStage"] = "downloading"
                    job["pausedReason"] = "network"
                    job["downloadSpeed"] = 0
                    job["stageMessage"] = "Network error — paused and waiting to auto-resume..."
                    job["updatedAt"] = int(time.time() * 1000)
                    job["task"] = asyncio.create_task(auto_resume_network_job(job))
                    return
                job["status"] = "error"
                job["error"] = err_msg
                job["stageMessage"] = "Torrent download failed."
                job["updatedAt"] = int(time.time() * 1000)
                cleanup_job_files(job)
                return

            if status == "complete" and not is_metadata:
                job["downloadProgress"] = 100.0
                job["downloadSpeed"] = 0
                job["serverDiskBytes"] = get_dir_disk_bytes(Path(job["tempDir"]))
                try:
                    await aria2_rpc("aria2.removeDownloadResult", [gid])
                except Exception:
                    pass
                await execute_drive_upload(job)
                return

            if job["status"] == "downloading" and dl_speed == 0 and peers == 0 and pct < 100:
                stall_ticks += 1
                if stall_ticks >= 12:
                    stall_ticks = 0
                    if not await has_internet():
                        job["paused"] = True
                        job["status"] = "paused"
                        job["pausedStage"] = "downloading"
                        job["pausedReason"] = "network"
                        try:
                            await aria2_rpc("aria2.forcePause", [gid])
                        except Exception:
                            pass
                        job["stageMessage"] = f"Network lost at {pct}% — paused and waiting to auto-resume..."
                        job["updatedAt"] = int(time.time() * 1000)
                        job["task"] = asyncio.create_task(auto_resume_network_job(job))
                        return
            else:
                stall_ticks = 0

            await asyncio.sleep(1.0)
    except asyncio.CancelledError:
        pass
    except Exception as exc:
        if not job["cancelled"]:
            job["status"] = "error"
            job["error"] = str(exc)
            job["stageMessage"] = "Torrent monitor error."
            job["updatedAt"] = int(time.time() * 1000)
            cleanup_job_files(job)


@asynccontextmanager
async def lifespan(_app: FastAPI):
    global http_client
    http_client = httpx.AsyncClient()
    start_aria2_daemon()
    yield
    if aria2_proc and aria2_proc.poll() is None:
        aria2_proc.terminate()
    if http_client:
        await http_client.aclose()


app = FastAPI(lifespan=lifespan)

origins = ["*"] if ALLOWED_ORIGINS == "*" else [o.strip() for o in ALLOWED_ORIGINS.split(",") if o.strip()]
app.add_middleware(
    CORSMiddleware,
    allow_origins=origins,
    allow_methods=["GET", "POST", "DELETE", "OPTIONS"],
    allow_headers=["Content-Type", "x-upload-secret"],
)


@app.get("/health")
async def health():
    active_count = sum(1 for j in jobs.values() if j["status"] in ("metadata", "downloading", "uploading", "paused"))
    return {
        "ok": True,
        "service": "nandurules-hf-aria2-bridge",
        "requiresSecret": bool(UPLOAD_SECRET),
        "activeJobs": active_count,
        "totalServerDiskBytes": get_dir_disk_bytes(TEMP_ROOT),
    }


@app.get("/api/jobs")
async def list_jobs(x_upload_secret: Optional[str] = Header(default=None)):
    require_secret(x_upload_secret)
    trim_old_jobs()
    ordered = sorted(jobs.values(), key=lambda j: j["createdAt"], reverse=True)
    for j in ordered:
        if j["status"] in ("metadata", "downloading", "uploading", "paused"):
            j["serverDiskBytes"] = get_dir_disk_bytes(Path(j["tempDir"]))
    return {
        "jobs": [sanitize_job(j) for j in ordered],
        "totalServerDiskBytes": get_dir_disk_bytes(TEMP_ROOT),
    }


@app.get("/api/jobs/{job_id}")
async def get_job(job_id: str, x_upload_secret: Optional[str] = Header(default=None)):
    require_secret(x_upload_secret)
    job = jobs.get(job_id)
    if not job:
        raise HTTPException(status_code=404, detail="Job not found.")
    if job["status"] in ("metadata", "downloading", "uploading", "paused"):
        job["serverDiskBytes"] = get_dir_disk_bytes(Path(job["tempDir"]))
    return {"job": sanitize_job(job), "totalServerDiskBytes": get_dir_disk_bytes(TEMP_ROOT)}


@app.post("/api/jobs/{job_id}/token")
async def update_token(job_id: str, request: Request, x_upload_secret: Optional[str] = Header(default=None)):
    require_secret(x_upload_secret)
    job = jobs.get(job_id)
    if not job:
        raise HTTPException(status_code=404, detail="Job not found.")
    body = await request.json()
    token = (body.get("accessToken") or "").strip()
    if not token:
        raise HTTPException(status_code=400, detail="accessToken is required.")
    job["accessToken"] = token
    job["updatedAt"] = int(time.time() * 1000)

    if job["status"] == "paused" and job["pausedReason"] == "auth" and job["pausedStage"] == "uploading":
        job["paused"] = False
        job["pausedReason"] = None
        job["pausedStage"] = None
        job["task"] = asyncio.create_task(execute_drive_upload(job))

    return {"ok": True, "job": sanitize_job(job)}


@app.post("/api/jobs/{job_id}/pause")
async def pause_job(job_id: str, x_upload_secret: Optional[str] = Header(default=None)):
    require_secret(x_upload_secret)
    job = jobs.get(job_id)
    if not job:
        raise HTTPException(status_code=404, detail="Job not found.")
    if job["status"] in ("completed", "error", "cancelled"):
        raise HTTPException(status_code=400, detail=f'Cannot pause a {job["status"]} job.')

    job["paused"] = True
    job["pausedReason"] = "user"
    if job["status"] == "uploading":
        job["pausedStage"] = "uploading"
        job["uploadSpeed"] = 0
        job["status"] = "paused"
        job["stageMessage"] = f'Upload paused at {job["uploadProgress"]}%. '
    else:
        job["pausedStage"] = "downloading"
        job["downloadSpeed"] = 0
        if job.get("gid"):
            try:
                await aria2_rpc("aria2.forcePause", [job["gid"]])
            except Exception:
                pass
        job["status"] = "paused"
        job["stageMessage"] = f'Download paused at {job["downloadProgress"]}%. '
    job["updatedAt"] = int(time.time() * 1000)
    return {"job": sanitize_job(job)}


@app.post("/api/jobs/{job_id}/resume")
async def resume_job(job_id: str, request: Request, x_upload_secret: Optional[str] = Header(default=None)):
    require_secret(x_upload_secret)
    job = jobs.get(job_id)
    if not job:
        raise HTTPException(status_code=404, detail="Job not found.")
    if job["status"] != "paused":
        return {"job": sanitize_job(job)}

    body = await request.json() if request.headers.get("content-type", "").startswith("application/json") else {}
    if isinstance(body, dict) and isinstance(body.get("accessToken"), str) and body["accessToken"].strip():
        job["accessToken"] = body["accessToken"].strip()

    job["paused"] = False
    job["pausedReason"] = None
    stage = job["pausedStage"]
    job["pausedStage"] = None

    if stage == "uploading":
        job["task"] = asyncio.create_task(execute_drive_upload(job))
    else:
        if job.get("gid"):
            try:
                await aria2_rpc("aria2.unpause", [job["gid"]])
            except Exception:
                pass
        job["status"] = "downloading" if job.get("localFilePath") else "metadata"
        job["stageMessage"] = f'Resuming "{job["fileName"]}"...'
        job["task"] = asyncio.create_task(monitor_torrent_job(job))

    job["updatedAt"] = int(time.time() * 1000)
    return {"job": sanitize_job(job)}


@app.post("/api/jobs")
async def create_job(request: Request, x_upload_secret: Optional[str] = Header(default=None)):
    require_secret(x_upload_secret)
    body = await request.json()
    access_token = (body.get("accessToken") or "").strip()
    if not access_token:
        raise HTTPException(status_code=400, detail="Google Drive accessToken is required.")

    folder_id = (body.get("folderId") or DEFAULT_FOLDER_ID or "").strip()
    if not folder_id:
        raise HTTPException(status_code=400, detail="Google Drive folderId is required.")

    magnet_uri = (body.get("magnetUri") or "").strip()
    torrent_b64 = (body.get("torrentBase64") or "").strip()
    custom_title = (body.get("customTitle") or "").strip()

    if not magnet_uri.startswith("magnet:?") and not torrent_b64:
        raise HTTPException(status_code=400, detail="Provide a valid magnet:? link or .torrent file.")

    job_id = str(uuid.uuid4())
    temp_dir = TEMP_ROOT / job_id
    temp_dir.mkdir(parents=True, exist_ok=True)
    now_ms = int(time.time() * 1000)

    job: Dict[str, Any] = {
        "id": job_id,
        "status": "metadata",
        "paused": False,
        "pausedStage": None,
        "pausedReason": None,
        "stageMessage": "Connecting to torrent peers & fetching metadata...",
        "fileName": custom_title or "Fetching torrent info...",
        "customTitle": custom_title,
        "folderId": folder_id,
        "accessToken": access_token,
        "tempDir": str(temp_dir),
        "localFilePath": None,
        "targetFileIndex": None,
        "uploadUrl": None,
        "gid": None,
        "totalBytes": 0,
        "downloadedBytes": 0,
        "downloadProgress": 0.0,
        "downloadSpeed": 0,
        "numPeers": 0,
        "uploadedBytes": 0,
        "uploadProgress": 0.0,
        "uploadSpeed": 0,
        "serverDiskBytes": 0,
        "driveFileId": None,
        "error": None,
        "cancelled": False,
        "task": None,
        "createdAt": now_ms,
        "updatedAt": now_ms,
    }

    try:
        if magnet_uri.startswith("magnet:?"):
            gid = await aria2_rpc("aria2.addUri", [[magnet_uri], {"dir": str(temp_dir)}])
        else:
            # validate base64
            base64.b64decode(torrent_b64, validate=True)
            gid = await aria2_rpc("aria2.addTorrent", [torrent_b64, [], {"dir": str(temp_dir)}])
    except Exception as exc:
        shutil.rmtree(temp_dir, ignore_errors=True)
        raise HTTPException(status_code=500, detail=f"Failed to queue torrent in aria2: {exc}")

    job["gid"] = gid
    jobs[job_id] = job
    trim_old_jobs()
    job["task"] = asyncio.create_task(monitor_torrent_job(job))

    return JSONResponse(status_code=202, content={"job": sanitize_job(job)})


@app.delete("/api/jobs/{job_id}")
async def cancel_job(job_id: str, x_upload_secret: Optional[str] = Header(default=None)):
    require_secret(x_upload_secret)
    job = jobs.get(job_id)
    if not job:
        raise HTTPException(status_code=404, detail="Job not found.")

    job["cancelled"] = True
    job["paused"] = False
    job["pausedStage"] = None
    job["pausedReason"] = None
    job["downloadSpeed"] = 0
    job["uploadSpeed"] = 0
    job["status"] = "cancelled"
    job["stageMessage"] = "Cancelled — all temporary & partial Drive data removed."
    job["updatedAt"] = int(time.time() * 1000)

    if job.get("task") and not job["task"].done():
        job["task"].cancel()

    if job.get("gid"):
        try:
            await aria2_rpc("aria2.forceRemove", [job["gid"]])
        except Exception:
            pass
        try:
            await aria2_rpc("aria2.removeDownloadResult", [job["gid"]])
        except Exception:
            pass

    await abort_drive_session(job.get("uploadUrl"), job.get("accessToken"))
    if job.get("driveFileId"):
        await delete_drive_file(job["driveFileId"], job.get("accessToken"))

    job["uploadUrl"] = None
    job["driveFileId"] = None
    cleanup_job_files(job)

    return {"job": sanitize_job(job)}


with gr.Blocks(title="Upload Bridge") as demo:
    gr.Markdown("## Cloud Upload Bridge\nService is online.")
    status_btn = gr.Button("Check Status")
    status_out = gr.Textbox(label="Status", value="Online")
    status_btn.click(fn=_zerogpu_status, outputs=status_out)

_mount_kwargs: Dict[str, Any] = {"path": "/"}
if "ssr_mode" in inspect.signature(gr.mount_gradio_app).parameters:
    _mount_kwargs["ssr_mode"] = False

app = gr.mount_gradio_app(app, demo, **_mount_kwargs)


if __name__ == "__main__":
    uvicorn.run(app, host="0.0.0.0", port=PORT)
