"""Local web console for QQNT chat media inspection and safe per-chat cleanup."""

import argparse
import csv
import hashlib
import http.server
import io
import json
import mimetypes
import os
import re
import secrets
import shutil
import stat
import subprocess
import sys
import tempfile
import threading
import time
import urllib.parse
import webbrowser
from collections import OrderedDict, defaultdict
from contextlib import closing, contextmanager, nullcontext
from pathlib import Path

try:
    from PIL import Image, ImageOps
    HAS_PIL = True
except Exception:
    HAS_PIL = False

try:
    import cv2
    HAS_CV2 = True
except Exception:
    HAS_CV2 = False

try:
    import pysilk
    HAS_PYSILK = True
except Exception:
    HAS_PYSILK = False

FFMPEG_BIN = shutil.which("ffmpeg")

IS_FROZEN = getattr(sys, "frozen", False)
if IS_FROZEN:
    BUNDLE_DIR = Path(getattr(sys, "_MEIPASS", Path(sys.executable).resolve().parent))
    APP_DIR = Path(sys.executable).resolve().parent
    SCRIPT_DIR = BUNDLE_DIR
    WEB_DIR = BUNDLE_DIR / "web"
else:
    SCRIPT_DIR = Path(__file__).resolve().parent
    BUNDLE_DIR = SCRIPT_DIR.parent
    APP_DIR = SCRIPT_DIR.parent
    WEB_DIR = SCRIPT_DIR.parent / "web"

if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

import fetch_sqlcipher
import plan_by_chat
from plan_by_chat import (
    ALL_FOLDERS,
    CHAT_TABLES,
    HEX_RE,
    RAW16_MD5_RE,
    MEDIA_STEM,
    PLAN_HEADER,
    csv_bytes,
    file_version,
    ident,
    is_reparse,
    message_refs,
    open_plain,
    snapshot,
    write_atomic,
)
from qq_db import friend_names, group_names


def _utf8_env() -> dict[str, str]:
    env = os.environ.copy()
    env["PYTHONUTF8"] = "1"
    env["PYTHONIOENCODING"] = "utf-8:replace"
    return env


def _plan_cmd_prefix() -> list[str]:
    if IS_FROZEN:
        return [sys.executable, "--internal-plan"]
    return [sys.executable, "-B", "-X", "utf8", str(SCRIPT_DIR / "plan_by_chat.py")]


def _fetch_sqlcipher_cmd(dest: Path) -> list[str]:
    if IS_FROZEN:
        return [sys.executable, "--internal-fetch-sqlcipher", "--dest", str(dest)]
    return [sys.executable, "-B", "-X", "utf8", str(SCRIPT_DIR / "fetch_sqlcipher.py"), "--dest", str(dest)]


MONTH_RE = re.compile(r"^\d{4}-\d{2}$")
IMAGE_EXTS = {".jpg", ".jpeg", ".png", ".gif", ".webp", ".bmp"}
VIDEO_EXTS = {".mp4", ".mov", ".webm", ".mkv", ".avi"}
AUDIO_EXTS = {".amr", ".silk", ".mp3", ".wav", ".ogg", ".m4a", ".flac", ".aac", ".opus", ".wma"}

LEGACY_PREFIX = "__legacy__/"
LEGACY_FOLDER_MAP = {"Image": "Pic", "Video": "Video", "Audio": "Ptt"}
LEGACY_BUCKETS = (
    ("group2", "群聊图 (Image\\Group2)"),
    ("c2c", "好友图 (Image\\C2C)"),
    ("video", "旧版视频 (Video)"),
    ("audio", "旧版语音 (Audio)"),
    ("image_other", "其他旧图 (Image)"),
)
QQ9_BASE48_ALPHABET = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ~@$%`(){}[]_"
QQ9_BASE48_IDX = {ch: i for i, ch in enumerate(QQ9_BASE48_ALPHABET)}
GUID_STEM_RE = re.compile(
    r"^\{?([0-9a-f]{8})-([0-9a-f]{4})-([0-9a-f]{4})-([0-9a-f]{4})-([0-9a-f]{12})\}?$",
    re.I | re.ASCII,
)
LEGACY_SUFFIX_RE = re.compile(r"(_tmb|_\d{1,4})$", re.I | re.ASCII)


def decode_qq9_stem(stem: str) -> str:
    """Decode legacy QQ 9.x filenames (32-hex MD5, GUID, or 23-char Base-48) into lowercase 32-hex MD5."""
    s = LEGACY_SUFFIX_RE.sub("", stem)
    if len(s) == 32:
        m = MEDIA_STEM.fullmatch(s)
        if m:
            return m.group(1).lower()
    mg = GUID_STEM_RE.fullmatch(s)
    if mg:
        return "".join(mg.groups()).lower()
    if len(s) == 23:
        n = 0
        for ch in reversed(s):
            digit = QQ9_BASE48_IDX.get(ch)
            if digit is None:
                return ""
            n = n * 48 + digit
        if n < (1 << 128):
            return n.to_bytes(16, "little").hex()
    return ""


def _classify_legacy_bucket(legacy_dir: str, rel_sub: str) -> str:
    if legacy_dir == "Video":
        return "video"
    if legacy_dir == "Audio":
        return "audio"
    first = rel_sub.split("/", 1)[0].lower() if "/" in rel_sub else ""
    if first == "group2":
        return "group2"
    if first == "c2c":
        return "c2c"
    return "image_other"

mimetypes.add_type("image/webp", ".webp")
mimetypes.add_type("video/mp4", ".mp4")
mimetypes.add_type("audio/mp4", ".m4a")
mimetypes.add_type("audio/ogg", ".opus")


def sniff_image_format(path: Path) -> tuple[str, bool]:
    """Inspect magic bytes of an image file to detect true format & animation.

    QQNT frequently stores animated GIF stickers with .jpg or .png extensions.
    Returns (real_ext, is_animated), e.g. (".gif", True).
    """
    try:
        with path.open("rb") as f:
            head = f.read(64)
    except OSError:
        return "", False
    if len(head) < 6:
        return "", False
    if head.startswith((b"GIF87a", b"GIF89a")):
        return ".gif", True
    if head.startswith(b"RIFF") and head[8:12] == b"WEBP":
        return ".webp", (b"ANIM" in head or b"ANMF" in head)
    if head.startswith(b"\x89PNG\r\n\x1a\n"):
        # APNG contains an acTL chunk before IDAT
        is_apng = b"acTL" in head
        return ".png", is_apng
    if head.startswith(b"\xff\xd8\xff"):
        return ".jpg", False
    if head.startswith(b"BM"):
        return ".bmp", False
    return "", False


def check_qq_running() -> bool:
    if os.name != "nt":
        return False
    try:
        res = subprocess.run(
            ["tasklist.exe", "/FI", "IMAGENAME eq QQ.exe", "/FO", "CSV", "/NH"],
            capture_output=True,
            timeout=5,
        )
        return b'"qq.exe"' in res.stdout.lower()
    except Exception:
        return False


def classify_media_file(nt_data: Path, path: Path) -> dict:
    rel = path.relative_to(nt_data)
    parts = rel.parts
    folder = parts[0] if parts else "Other"
    month = ""
    for part in parts[1:-1]:
        if MONTH_RE.match(part):
            month = part
            break

    ext = path.suffix.lower()
    stem = path.stem
    m = MEDIA_STEM.fullmatch(stem)
    md5 = m.group(1).lower() if m else ""

    variant = folder.lower()
    if folder == "Pic":
        lower_parts = [p.lower() for p in parts]
        if "ori" in lower_parts:
            variant = "ori"
        elif "thumb" in lower_parts:
            if stem.lower().endswith("_720"):
                variant = "thumb_720"
            elif stem.lower().endswith("_0"):
                variant = "thumb_0"
            else:
                variant = "thumb"
        else:
            variant = "pic"
    elif folder == "Video":
        variant = "video" if ext in VIDEO_EXTS else "video_thumb"
    elif folder == "Emoji":
        variant = "emoji"
    elif folder == "File":
        variant = "file"
    elif folder == "Ptt":
        variant = "ptt"

    media_kind = "other"
    if ext in IMAGE_EXTS:
        media_kind = "image"
    elif ext in VIDEO_EXTS:
        media_kind = "video"
    elif ext in AUDIO_EXTS:
        media_kind = "audio"

    return {
        "rel": rel.as_posix(),
        "name": path.name,
        "folder": folder,
        "month": month,
        "md5": md5,
        "variant": variant,
        "media_kind": media_kind,
        "ext": ext,
    }


WORK_PLAN_FILES = ("cleanup-plan.csv", "cleanup-plan.json", "groups.json", "friends.json", "snapshot.json")
WORK_AUDIT_FILES = ("dedup-hardlink.csv", "deleted.csv")


def _dir_walk_sum(target: Path) -> tuple[int, int]:
    try:
        st0 = target.lstat()
    except OSError:
        return 0, 0
    if is_reparse(st0):
        return 0, 0
    if stat.S_ISREG(st0.st_mode):
        return st0.st_size, 1
    if not stat.S_ISDIR(st0.st_mode):
        return 0, 0
    tot_b = 0
    tot_f = 0
    stack = [str(target)]
    while stack:
        cur = stack.pop()
        try:
            with os.scandir(cur) as it:
                for entry in it:
                    try:
                        st = entry.stat(follow_symlinks=False)
                    except OSError:
                        continue
                    if is_reparse(st):
                        continue
                    if stat.S_ISDIR(st.st_mode):
                        stack.append(entry.path)
                    elif stat.S_ISREG(st.st_mode):
                        tot_b += st.st_size
                        tot_f += 1
        except OSError:
            continue
    return tot_b, tot_f


def _work_entries(work: Path):
    if not work.is_dir():
        return
    with os.scandir(work) as entries:
        for entry in entries:
            try:
                info = entry.stat(follow_symlinks=False)
            except FileNotFoundError:
                continue
            if not is_reparse(info):
                yield Path(entry.path), info


def _snapshot_name(work: Path) -> str:
    try:
        manifest = work / "snapshot.json"
        if is_reparse(manifest.lstat()):
            return ""
        name = json.loads(manifest.read_bytes()).get("directory", "")
        if isinstance(name, str) and name.lower().startswith("snapshot-") and Path(name).name == name:
            return os.path.normcase(name)
    except (OSError, ValueError, AttributeError):
        pass
    return ""


class MediaState:
    """Thread-safe lazy cache for disk media index and decrypted chat alignments."""

    def __init__(self, ntqq: Path, work: Path, sqlcipher: Path):
        self.ntqq = ntqq.resolve()
        self.legacy_root = self.ntqq.parent.resolve()
        self.work = work.resolve()
        self.sqlcipher = sqlcipher.resolve()
        self.include_legacy = True
        self.legacy_detected = self._detect_legacy_dirs()
        self.lock = threading.RLock()
        self._disk_build_lock = threading.Lock()
        self._chat_build_lock = threading.Lock()
        self._progress_lock = threading.Lock()
        self._index_gen = 0
        self._disk_gen = 0
        self._warming_gen: int | None = None

        # Live indexing progress (read lock-free relative to build locks)
        self.index_progress: dict = {
            "phase": "idle",       # idle | disk | chat | ready | error
            "percent": 0.0,
            "stage_label": "准备建立索引...",
            "detail": "",
            "files_scanned": 0,
            "bytes_scanned": 0,
            "rows_scanned": 0,
            "rows_total": 0,
            "matched_md5s": 0,
            "started_at": 0.0,
            "elapsed_sec": 0.0,
            "has_snapshot": False,
            "error": None,
        }

        # Disk index cache
        self.disk_ready = False
        self.disk_building = False
        self.disk_built_at = 0.0
        self.all_files: list[dict] = []
        self.by_md5: dict[str, list[dict]] = defaultdict(list)
        self.disk_summary: dict = {}
        self._disk_legacy_files: list[dict] = []

        # Snapshot / per-chat cache
        self.chat_ready = False
        self.chat_building = False
        self.chat_snapshot_dir: str | None = None
        self.chat_error: str | None = None
        self.md5_chats: dict[str, set[tuple[str, str]]] = defaultdict(set)
        self.chat_md5s: dict[tuple[str, str], set[str]] = defaultdict(set)
        self.group_meta: dict[str, str] = {}
        self.friend_meta: dict[str, tuple[str, str]] = {}
        self.orphan_files: list[dict] = []
        self.legacy_unmatched_files: list[dict] = []

        # Background Analyze job state
        self.analyze_job = {
            "running": False,
            "status": "idle",
            "logs": [],
            "error": None,
            "started_at": None,
            "finished_at": None,
        }

        # Background NTFS Hardlink Deduplication state
        self._dedup_lock = threading.RLock()
        self.dedup_plan: dict | None = None
        self.dedup_job: dict = {
            "phase": "idle",  # idle | scanning | ready | applying | done | error
            "percent": 0.0,
            "stage_label": "",
            "detail": "",
            "error": None,
            "summary": None,
            "sample_groups": [],
            "plan_digest": "",
            "result": None,
            "started_at": 0.0,
            "elapsed_sec": 0.0,
        }
        self.storage_audit_cache: dict | None = None

    def _detect_legacy_dirs(self, legacy_root: Path | None = None) -> bool:
        legacy_root = self.legacy_root if legacy_root is None else legacy_root
        try:
            if is_reparse(legacy_root.lstat()):
                return False
        except OSError:
            return False
        for dname in LEGACY_FOLDER_MAP:
            p = legacy_root / dname
            try:
                st = p.lstat()
                if not is_reparse(st) and stat.S_ISDIR(st.st_mode):
                    return True
            except OSError:
                continue
        return False

    def resolve_rel_path(
        self, rel: str, strict: bool = False, *, ntqq: Path | None = None, legacy_root: Path | None = None,
    ) -> tuple[Path, Path, bool]:
        """Resolve a logical media rel path to (full_path, allowed_root, is_legacy)."""
        if not rel or "\x00" in rel:
            raise ValueError("Invalid media path")
        if rel.startswith(LEGACY_PREFIX):
            sub = rel[len(LEGACY_PREFIX):]
            parts = Path(sub).parts
            if len(parts) < 2 or ".." in parts or parts[0] not in LEGACY_FOLDER_MAP:
                raise ValueError(f"Illegal legacy path: {rel}")
            root = self.legacy_root if legacy_root is None else legacy_root
            folder_root = (root / parts[0]).resolve()
            candidate = (root / sub).resolve(strict=strict)
            if not candidate.is_relative_to(folder_root):
                raise ValueError(f"Legacy path outside allowed folder: {rel}")
            return candidate, root, True
        parts = Path(rel).parts
        if len(parts) < 2 or ".." in parts or parts[0] not in ALL_FOLDERS:
            raise ValueError(f"Illegal nt_data path: {rel}")
        root = ((self.ntqq if ntqq is None else ntqq) / "nt_data").resolve()
        candidate = (root / rel).resolve(strict=strict)
        if not candidate.is_relative_to(root):
            raise ValueError(f"Path outside nt_data: {rel}")
        return candidate, root, False

    def set_include_legacy(self, enabled: bool):
        with self.lock:
            if bool(enabled) != self.include_legacy:
                self.include_legacy = bool(enabled)
                self.invalidate()

    def _set_progress(self, *, generation: int | None = None, **kwargs):
        with self._progress_lock:
            if generation is not None and generation != self._index_gen:
                return
            self.index_progress.update(kwargs)
            started = self.index_progress.get("started_at") or 0.0
            if started > 0:
                self.index_progress["elapsed_sec"] = round(max(0.0, time.time() - started), 1)

    def get_progress(self) -> dict:
        with self._progress_lock:
            out = dict(self.index_progress)
            started = out.get("started_at") or 0.0
            if out["phase"] in ("disk", "chat") and started > 0:
                out["elapsed_sec"] = round(max(0.0, time.time() - started), 1)
            return out

    def start_warmup_async(self):
        with self.lock, self._progress_lock:
            generation = self._index_gen
            if self._warming_gen == generation or self.index_progress.get("phase") == "ready":
                return
            self._warming_gen = generation
            self.index_progress.update({
                "phase": "chat" if self.disk_ready else "disk",
                "percent": 26.0 if self.disk_ready else 0.5,
                "stage_label": ("阶段 2/2 · 准备读取解密聊天记录..." if self.disk_ready
                                else "阶段 1/2 · 准备扫描本地媒体目录..."),
                "detail": "",
                "files_scanned": self.disk_summary.get("total_files", 0),
                "bytes_scanned": self.disk_summary.get("total_bytes", 0),
                "rows_scanned": 0,
                "rows_total": 0,
                "matched_md5s": 0,
                "started_at": time.time(),
                "elapsed_sec": 0.0,
                "error": None,
            })

        def _worker():
            try:
                self.ensure_chat_index(generation=generation)
            except Exception as exc:
                self._set_progress(generation=generation, phase="error", error=str(exc), stage_label="索引构建失败")
            finally:
                with self._progress_lock:
                    if self._warming_gen == generation:
                        self._warming_gen = None

        threading.Thread(target=_worker, daemon=True).start()

    def invalidate(self):
        with self.lock:
            self._disk_gen += 1
            self.disk_ready = False
            self.all_files = []
            self.by_md5 = defaultdict(list)
            self.disk_summary = {}
            self._disk_legacy_files = []
            self.legacy_detected = self._detect_legacy_dirs()
            self._clear_dedup_plan()
            self.invalidate_chat_index()

    def invalidate_chat_index(self):
        with self.lock, self._progress_lock:
            self._index_gen += 1
            self.chat_ready = False
            self.chat_snapshot_dir = None
            self.chat_error = None
            self.md5_chats = defaultdict(set)
            self.chat_md5s = defaultdict(set)
            self.group_meta = {}
            self.friend_meta = {}
            self.orphan_files = []
            self.legacy_unmatched_files = self._disk_legacy_files
            self.storage_audit_cache = None
            self.index_progress.update({
                "phase": "idle",
                "percent": 0.0,
                "stage_label": "准备重新对齐聊天记录..." if self.disk_ready else "准备重新扫描...",
                "detail": "",
                "files_scanned": self.disk_summary.get("total_files", 0),
                "bytes_scanned": self.disk_summary.get("total_bytes", 0),
                "rows_scanned": 0,
                "rows_total": 0,
                "matched_md5s": 0,
                "started_at": 0.0,
                "elapsed_sec": 0.0,
                "has_snapshot": False,
                "error": None,
            })

    def get_snapshot_info(self, args: argparse.Namespace | None = None) -> dict:
        if args is None:
            with self.lock:
                args = argparse.Namespace(ntqq=self.ntqq, work=self.work)
        snap_file = args.work / "snapshot.json"
        if not snap_file.is_file():
            return {"has_snapshot": False, "snapshot_fresh": False, "snapshot_dir": None, "snapshot_error": None}
        try:
            folder, manifest = snapshot(args, fresh=False)
        except Exception as exc:
            return {"has_snapshot": False, "snapshot_fresh": False, "snapshot_dir": None, "snapshot_error": str(exc)}
        fresh = True
        fresh_err = None
        try:
            # Check source mtimes/sizes without failing solely because QQ is running
            from plan_by_chat import sources
            if sources(args.ntqq) != manifest["sources"]:
                fresh = False
                fresh_err = "QQ 数据库已更新，建议退出 QQ 后重新分析以获取最新快照。"
        except Exception as exc:
            fresh = False
            fresh_err = str(exc)
        return {
            "has_snapshot": True,
            "snapshot_fresh": fresh,
            "snapshot_dir": folder.name,
            "snapshot_path": str(folder),
            "snapshot_error": fresh_err,
        }

    @staticmethod
    def _summarize_disk_files(
        entries: list[dict], legacy_detected: bool, include_legacy: bool,
    ) -> tuple[dict[str, list[dict]], dict]:
        by_md5 = defaultdict(list)
        categories = {folder: {"bytes": 0, "files": 0} for folder in ALL_FOLDERS}
        pic_breakdown = {"ori_bytes": 0, "ori_files": 0, "thumb_bytes": 0, "thumb_files": 0}
        months = {}
        legacy_bytes = legacy_files = total_bytes = 0
        hardlink_saved_bytes = hardlink_merged_files = 0
        seen_inodes = set()

        for entry in entries:
            size, folder = entry["bytes"], entry["folder"]
            total_bytes += size
            categories[folder]["bytes"] += size
            categories[folder]["files"] += 1
            if entry["source"] == "qq9":
                legacy_bytes += size
                legacy_files += 1
            if entry["md5"]:
                by_md5[entry["md5"]].append(entry)
            if folder == "Pic":
                variant = "ori" if entry["variant"] == "ori" else "thumb"
                pic_breakdown[f"{variant}_bytes"] += size
                pic_breakdown[f"{variant}_files"] += 1
            month = entry["month"] or "未分月"
            if month not in months:
                months[month] = {"month": month, "bytes": 0, "files": 0, **dict.fromkeys(ALL_FOLDERS, 0)}
            months[month]["bytes"] += size
            months[month]["files"] += 1
            months[month][folder] += size
            inode = entry.get("inode_key")
            if inode:
                if inode in seen_inodes:
                    hardlink_saved_bytes += size
                    hardlink_merged_files += 1
                seen_inodes.add(inode)

        return by_md5, {
            "total_bytes": total_bytes,
            "physical_bytes": total_bytes - hardlink_saved_bytes,
            "hardlink_saved_bytes": hardlink_saved_bytes,
            "hardlink_merged_files": hardlink_merged_files,
            "total_files": len(entries),
            "nt_total_bytes": total_bytes - legacy_bytes,
            "nt_total_files": len(entries) - legacy_files,
            "legacy_detected": legacy_detected,
            "include_legacy": include_legacy,
            "legacy_total_bytes": legacy_bytes,
            "legacy_total_files": legacy_files,
            "categories": categories,
            "pic_breakdown": pic_breakdown,
            "months": sorted(months.values(), key=lambda row: (row["month"] != "未分月", row["month"]), reverse=True),
        }

    def _clear_dedup_plan(self):
        with self._dedup_lock:
            self.dedup_plan = None
            if self.dedup_job["phase"] == "ready":
                self.dedup_job.update(
                    phase="idle", percent=0.0, stage_label="", detail="",
                    summary=None, sample_groups=[], plan_digest="",
                )

    def apply_subtractive_delete(self, deleted_rels: set[str]) -> bool:
        with self.lock:
            if not self.disk_ready or not deleted_rels:
                return False
            entries = [entry for entry in self.all_files if entry["rel"] not in deleted_rels]
            inode_counts = defaultdict(int)
            for entry in entries:
                if entry.get("inode_key"):
                    inode_counts[entry["inode_key"]] += 1
            # Once only one indexed link survives, it is indistinguishable
            # from an ordinary file in a fresh scan.
            for i, entry in enumerate(entries):
                inode = entry.get("inode_key")
                if inode and inode_counts[inode] == 1:
                    entries[i] = {key: value for key, value in entry.items() if key not in ("inode_key", "is_hardlinked")}

            by_md5, summary = self._summarize_disk_files(entries, self.legacy_detected, self.include_legacy)
            by_rel = {entry["rel"]: entry for entry in entries}
            self.orphan_files = [by_rel[e["rel"]] for e in self.orphan_files if e["rel"] in by_rel]
            self.legacy_unmatched_files = [by_rel[e["rel"]] for e in self.legacy_unmatched_files if e["rel"] in by_rel]
            self._disk_legacy_files = [by_rel[e["rel"]] for e in self._disk_legacy_files if e["rel"] in by_rel]
            self.all_files = entries
            self.by_md5 = by_md5
            self.disk_summary = summary
            self.storage_audit_cache = None
            self._clear_dedup_plan()
            matched = len(self.md5_chats.keys() & by_md5.keys()) if self.chat_ready else 0
            self._set_progress(
                phase="ready", percent=100.0, stage_label="索引就绪",
                detail=f'共 {summary["total_files"]:,} 个文件 · {summary["total_bytes"] / (1024**3):.2f} GB',
                files_scanned=summary["total_files"], bytes_scanned=summary["total_bytes"], matched_md5s=matched,
            )
            return True

    def ensure_disk_index(self, *, generation: int | None = None):
        while True:
            with self.lock:
                if self.disk_ready or (generation is not None and generation != self._index_gen):
                    return
            self._build_disk_index(generation)

    def _build_disk_index(self, requested_generation: int | None):
        with self._disk_build_lock:
            with self.lock:
                if self.disk_ready or (requested_generation is not None and requested_generation != self._index_gen):
                    return
                disk_generation = self._disk_gen
                generation = self._index_gen
                args = argparse.Namespace(ntqq=self.ntqq, work=self.work)
                legacy_root = self.legacy_root
                include_legacy = self.include_legacy
            has_snap = self.get_snapshot_info(args)["has_snapshot"]
            disk_max_pct = 26.0 if has_snap else 98.0
            stage_prefix = "阶段 1/2" if has_snap else "扫描磁盘"
            with self._progress_lock:
                if generation == self._index_gen and not self.index_progress.get("started_at"):
                    self.index_progress["started_at"] = time.time()
            self._set_progress(
                generation=generation,
                phase="disk",
                percent=1.0,
                has_snapshot=has_snap,
                stage_label=f"{stage_prefix} · 正在扫描 nt_data 目录结构...",
                detail="",
                files_scanned=0,
                bytes_scanned=0,
                error=None,
            )

            nt_data = args.ntqq / "nt_data"
            legacy_detected = self._detect_legacy_dirs(legacy_root)
            scan_legacy = bool(include_legacy and legacy_detected)
            all_files: list[dict] = []
            nt_data_str = str(nt_data)
            prefix_len = len(nt_data_str.rstrip("\\/")) + 1
            legacy_root_str = str(legacy_root)
            legacy_prefix_len = len(legacy_root_str.rstrip("\\/")) + 1
            scanned_files = 0
            scanned_bytes = 0

            # Pre-collect 1st-level work buckets (e.g. Pic/2024-02, Video/2025-07, Emoji/emoji-recv) for smooth % progress
            work_units: list[tuple[str, str, str, str, bool, bool]] = []
            root_files_to_scan: list[tuple[str, os.DirEntry]] = []
            if nt_data.is_dir() and not is_reparse(nt_data.lstat()):
                for folder in ALL_FOLDERS:
                    start = nt_data / folder
                    if not start.is_dir():
                        continue
                    try:
                        if is_reparse(start.lstat()):
                            continue
                        with os.scandir(str(start)) as top_it:
                            for entry in top_it:
                                try:
                                    st = entry.stat(follow_symlinks=False)
                                except OSError:
                                    continue
                                if is_reparse(st):
                                    continue
                                if stat.S_ISDIR(st.st_mode):
                                    dname = entry.name
                                    m0 = dname if MONTH_RE.match(dname) else ""
                                    dl = dname.lower()
                                    work_units.append((
                                        folder,
                                        entry.path,
                                        f"{folder}/{dname}",
                                        m0,
                                        folder == "Pic" and dl == "ori",
                                        folder == "Pic" and dl == "thumb",
                                    ))
                                elif stat.S_ISREG(st.st_mode):
                                    root_files_to_scan.append((folder, entry))
                    except OSError:
                        continue

            legacy_work_units: list[tuple[str, str, str]] = []
            legacy_root_files: list[tuple[str, os.DirEntry]] = []
            if scan_legacy:
                for ldir in LEGACY_FOLDER_MAP:
                    lstart = legacy_root / ldir
                    if not lstart.is_dir():
                        continue
                    try:
                        if is_reparse(lstart.lstat()):
                            continue
                        with os.scandir(str(lstart)) as top_it:
                            for entry in top_it:
                                try:
                                    st = entry.stat(follow_symlinks=False)
                                except OSError:
                                    continue
                                if is_reparse(st):
                                    continue
                                if stat.S_ISDIR(st.st_mode):
                                    legacy_work_units.append((ldir, entry.path, f"老QQ {ldir}/{entry.name}"))
                                elif stat.S_ISREG(st.st_mode):
                                    legacy_root_files.append((ldir, entry))
                    except OSError:
                        continue

            def _record_file(folder: str, entry_path: str, fname: str, cur_month: str, in_ori: bool, in_thumb: bool, st: os.stat_result):
                nonlocal scanned_files, scanned_bytes
                rel = entry_path[prefix_len:].replace("\\", "/")
                dot = fname.rfind(".")
                stem = fname[:dot] if dot > 0 else fname
                ext = fname[dot:].lower() if dot > 0 else ""
                m = MEDIA_STEM.fullmatch(stem)
                md5 = m.group(1).lower() if m else ""

                if folder == "Pic":
                    if in_ori:
                        variant = "ori"
                    elif in_thumb:
                        sl = stem.lower()
                        if sl.endswith("_720"):
                            variant = "thumb_720"
                        elif sl.endswith("_0"):
                            variant = "thumb_0"
                        else:
                            variant = "thumb"
                    else:
                        variant = "pic"
                elif folder == "Video":
                    variant = "video" if ext in VIDEO_EXTS else "video_thumb"
                else:
                    variant = folder.lower()

                if ext in IMAGE_EXTS:
                    media_kind = "image"
                elif ext in VIDEO_EXTS:
                    media_kind = "video"
                elif ext in AUDIO_EXTS:
                    media_kind = "audio"
                else:
                    media_kind = "other"

                size = st.st_size
                meta = {
                    "rel": rel,
                    "name": fname,
                    "folder": folder,
                    "month": cur_month,
                    "md5": md5,
                    "variant": variant,
                    "media_kind": media_kind,
                    "ext": ext,
                    "bytes": size,
                    "mtime": int(st.st_mtime),
                    "source": "nt",
                    "legacy_bucket": "",
                }
                all_files.append(meta)
                scanned_files += 1
                scanned_bytes += size

            def _record_legacy_file(legacy_dir: str, entry_path: str, fname: str, st: os.stat_result):
                nonlocal scanned_files, scanned_bytes
                raw_sub = entry_path[legacy_prefix_len:].replace("\\", "/")
                rel = LEGACY_PREFIX + raw_sub
                inner_sub = raw_sub[len(legacy_dir) + 1:] if raw_sub.startswith(legacy_dir + "/") else fname
                folder = LEGACY_FOLDER_MAP[legacy_dir]
                dot = fname.rfind(".")
                stem = fname[:dot] if dot > 0 else fname
                ext = fname[dot:].lower() if dot > 0 else ""
                md5 = decode_qq9_stem(stem)
                bucket = _classify_legacy_bucket(legacy_dir, inner_sub)

                if legacy_dir == "Image":
                    sl = stem.lower()
                    if sl.endswith("_tmb") or inner_sub.lower().startswith("thumbnails/"):
                        variant = "thumb"
                    else:
                        variant = "ori"
                elif legacy_dir == "Video":
                    variant = "video" if ext in VIDEO_EXTS else "video_thumb"
                else:
                    variant = "ptt"

                if ext in IMAGE_EXTS or (legacy_dir == "Image" and ext in (".null", "")):
                    media_kind = "image"
                elif ext in VIDEO_EXTS:
                    media_kind = "video"
                elif ext in AUDIO_EXTS:
                    media_kind = "audio"
                else:
                    media_kind = "other"

                mtime_i = int(st.st_mtime)
                try:
                    lt = time.localtime(mtime_i)
                    cur_month = f"{lt.tm_year:04d}-{lt.tm_mon:02d}"
                except Exception:
                    cur_month = ""

                size = st.st_size
                meta = {
                    "rel": rel,
                    "name": fname,
                    "folder": folder,
                    "month": cur_month,
                    "md5": md5,
                    "variant": variant,
                    "media_kind": media_kind,
                    "ext": ext,
                    "bytes": size,
                    "mtime": mtime_i,
                    "source": "qq9",
                    "legacy_bucket": bucket,
                }
                all_files.append(meta)
                scanned_files += 1
                scanned_bytes += size

            for folder, entry in root_files_to_scan:
                try:
                    st = entry.stat(follow_symlinks=False)
                except OSError:
                    continue
                _record_file(folder, entry.path, entry.name, "", False, False, st)

            total_units = max(1, len(work_units) + len(legacy_work_units))
            unit_done = 0
            for folder, u_path, u_label, u_month, u_ori, u_thumb in work_units:
                base_pct = 1.0 + (disk_max_pct - 1.0) * (unit_done / total_units)
                unit_done += 1
                self._set_progress(
                    generation=generation,
                    phase="disk",
                    percent=round(base_pct, 1),
                    stage_label=f"{stage_prefix} · 扫描本地媒体目录 ({u_label})",
                    detail=f"已扫描 {scanned_files:,} 个文件 · {scanned_bytes / (1024**3):.2f} GB",
                    files_scanned=scanned_files,
                    bytes_scanned=scanned_bytes,
                )
                stack = [(u_path, u_month, u_ori, u_thumb)]
                while stack:
                    cur_dir, cur_month, in_ori, in_thumb = stack.pop()
                    try:
                        with os.scandir(cur_dir) as it:
                            for entry in it:
                                try:
                                    st = entry.stat(follow_symlinks=False)
                                except OSError:
                                    continue
                                if is_reparse(st):
                                    continue
                                mode = st.st_mode
                                if stat.S_ISDIR(mode):
                                    dname = entry.name
                                    next_month = cur_month or (dname if MONTH_RE.match(dname) else "")
                                    dl = dname.lower()
                                    stack.append((
                                        entry.path,
                                        next_month,
                                        in_ori or (folder == "Pic" and dl == "ori"),
                                        in_thumb or (folder == "Pic" and dl == "thumb"),
                                    ))
                                    continue
                                if not stat.S_ISREG(mode):
                                    continue
                                _record_file(folder, entry.path, entry.name, cur_month, in_ori, in_thumb, st)
                                if scanned_files % 1200 == 0:
                                    self._set_progress(
                                        generation=generation,
                                        files_scanned=scanned_files,
                                        bytes_scanned=scanned_bytes,
                                        detail=f"已扫描 {scanned_files:,} 个文件 · {scanned_bytes / (1024**3):.2f} GB",
                                    )
                    except OSError:
                        continue

            if scan_legacy:
                for ldir, entry in legacy_root_files:
                    try:
                        st = entry.stat(follow_symlinks=False)
                    except OSError:
                        continue
                    _record_legacy_file(ldir, entry.path, entry.name, st)

                for ldir, u_path, u_label in legacy_work_units:
                    base_pct = 1.0 + (disk_max_pct - 1.0) * (unit_done / total_units)
                    unit_done += 1
                    self._set_progress(
                        generation=generation,
                        phase="disk",
                        percent=round(base_pct, 1),
                        stage_label=f"{stage_prefix} · 扫描老 QQ 媒体目录 ({u_label})",
                        detail=f"已扫描 {scanned_files:,} 个文件 · {scanned_bytes / (1024**3):.2f} GB",
                        files_scanned=scanned_files,
                        bytes_scanned=scanned_bytes,
                    )
                    stack_l = [u_path]
                    while stack_l:
                        cur_dir = stack_l.pop()
                        try:
                            with os.scandir(cur_dir) as it:
                                for entry in it:
                                    try:
                                        st = entry.stat(follow_symlinks=False)
                                    except OSError:
                                        continue
                                    if is_reparse(st):
                                        continue
                                    mode = st.st_mode
                                    if stat.S_ISDIR(mode):
                                        stack_l.append(entry.path)
                                        continue
                                    if not stat.S_ISREG(mode):
                                        continue
                                    _record_legacy_file(ldir, entry.path, entry.name, st)
                                    if scanned_files % 1200 == 0:
                                        self._set_progress(
                                            generation=generation,
                                            files_scanned=scanned_files,
                                            bytes_scanned=scanned_bytes,
                                            detail=f"已扫描 {scanned_files:,} 个文件 · {scanned_bytes / (1024**3):.2f} GB",
                                        )
                        except OSError:
                            continue

            # Windows DirEntry.stat() lacks inode IDs. Probe only sizes
            # that occur more than once, since hardlinks must share a size.
            by_size: dict[int, list[dict]] = defaultdict(list)
            for entry in all_files:
                by_size[entry["bytes"]].append(entry)
            for entries in by_size.values():
                if len(entries) < 2:
                    continue
                by_inode: dict[tuple[int, int], list[dict]] = defaultdict(list)
                for entry in entries:
                    try:
                        full, _, _ = self.resolve_rel_path(entry["rel"], ntqq=args.ntqq, legacy_root=legacy_root)
                        info = full.lstat()
                        if info.st_ino and info.st_size == entry["bytes"] and not is_reparse(info):
                            by_inode[info.st_dev, info.st_ino].append(entry)
                    except (OSError, ValueError):
                        continue
                for (dev, ino), members in by_inode.items():
                    if len(members) > 1:
                        for entry in members:
                            entry["inode_key"] = f"{dev}:{ino}"
                            entry["is_hardlinked"] = True

            by_md5, summary = self._summarize_disk_files(all_files, legacy_detected, include_legacy)
            legacy_all_files = sorted(
                (entry for entry in all_files if entry["source"] == "qq9"),
                key=lambda entry: (-entry["bytes"], -entry["mtime"]),
            )
            total_files, total_bytes = summary["total_files"], summary["total_bytes"]
            with self.lock:
                if disk_generation != self._disk_gen:
                    return
                self.all_files = all_files
                self.by_md5 = by_md5
                self.legacy_detected = legacy_detected
                self._disk_legacy_files = legacy_all_files
                self.legacy_unmatched_files = legacy_all_files
                self.disk_summary = summary
                self.disk_ready = True
                self.disk_built_at = time.time()
                if generation != self._index_gen:
                    # Work-directory changes supersede chat progress, but the media totals still apply.
                    self._set_progress(files_scanned=total_files, bytes_scanned=total_bytes)
                    return
                self._set_progress(
                    generation=generation,
                    phase="chat" if has_snap else "ready",
                    percent=disk_max_pct if has_snap else 100.0,
                    stage_label="阶段 2/2 · 准备读取解密聊天记录..." if has_snap else "本地磁盘媒体索引完成",
                    detail=f"共 {total_files:,} 个文件 · {total_bytes / (1024**3):.2f} GB",
                    files_scanned=total_files,
                    bytes_scanned=total_bytes,
                )

    def ensure_chat_index(self, *, generation: int | None = None):
        while True:
            self.ensure_disk_index(generation=generation)
            built_generation = self._build_chat_index(generation)
            with self.lock:
                if built_generation == self._index_gen or (generation is not None and generation != self._index_gen):
                    return

    def _build_chat_index(self, requested_generation: int | None) -> int | None:
        with self._chat_build_lock:
            with self.lock:
                generation = self._index_gen
                if requested_generation is not None and requested_generation != generation:
                    return None
                # A full invalidation may have occurred while we waited for the chat lock.
                if not self.disk_ready:
                    return None
                args = argparse.Namespace(ntqq=self.ntqq, work=self.work)

            snap_info = self.get_snapshot_info(args)
            if not snap_info["has_snapshot"]:
                with self.lock:
                    if generation != self._index_gen:
                        return generation
                    self.chat_ready = False
                    self.chat_snapshot_dir = None
                    self.legacy_unmatched_files = self._disk_legacy_files
                self._set_progress(
                    generation=generation, phase="ready", percent=100.0, has_snapshot=False,
                    stage_label="本地磁盘媒体索引完成",
                )
                return generation

            with self.lock:
                if generation != self._index_gen:
                    return generation
                if self.chat_ready and self.chat_snapshot_dir == snap_info["snapshot_dir"]:
                    self._set_progress(generation=generation, phase="ready", percent=100.0, stage_label="索引就绪")
                    return generation

                by_md5, all_files = self.by_md5, self.all_files

            try:
                folder, _ = snapshot(args, fresh=False)
                index_keys = set(by_md5)
                index_raw16: dict[bytes, str] = {}
                for _h in index_keys:
                    if len(_h) == 32:
                        try:
                            index_raw16[bytes.fromhex(_h)] = _h
                        except ValueError:
                            pass
                md5_chats: dict[str, set[tuple[str, str]]] = defaultdict(set)
                chat_md5s: dict[tuple[str, str], set[str]] = defaultdict(set)
                referenced_md5s: set[str] = set()

                table_labels = {
                    "group_msg_table": "群聊消息",
                    "c2c_msg_table": "好友消息",
                    "dataline_msg_table": "文件传输助手",
                    "discuss_msg_table": "讨论组消息",
                    "c2c_temp_msg_table": "临时会话",
                    "service_assistant_msg_table": "服务号",
                }

                self._set_progress(
                    generation=generation,
                    phase="chat",
                    percent=27.0,
                    has_snapshot=True,
                    stage_label="阶段 2/2 · 统计聊天数据库消息总量...",
                )

                with closing(open_plain(folder / "nt_msg.plain.db")) as db:
                    tables = {
                        name: {column[1] for column in db.execute(f"PRAGMA table_info({ident(name)})")}
                        for (name,) in db.execute("SELECT name FROM sqlite_master WHERE type='table'")
                    }
                    for name, (_, id_column) in CHAT_TABLES.items():
                        if not {id_column, "40800"} <= tables.get(name, set()):
                            raise ValueError(f"Unsupported message schema in {name}.")
                    if "dataline_msg_table" in tables and "40800" not in tables["dataline_msg_table"]:
                        raise ValueError("Unsupported message schema in dataline_msg_table.")

                    scan_plan: list[tuple[str, str, str, int]] = []
                    total_rows = 0
                    for name, columns in tables.items():
                        if name in CHAT_TABLES:
                            kind, id_column = CHAT_TABLES[name]
                            id_sql = f"CAST({ident(id_column)} AS TEXT)"
                        elif "40800" in columns:
                            kind, id_sql = "", "NULL"
                        else:
                            continue
                        cnt = db.execute(f"SELECT COUNT(*) FROM {ident(name)}").fetchone()[0]
                        scan_plan.append((name, kind, id_sql, cnt))
                        total_rows += cnt

                    total_rows_safe = max(1, total_rows)
                    rows_done = 0
                    self._set_progress(
                        generation=generation,
                        phase="chat",
                        percent=29.0,
                        stage_label="阶段 2/2 · 开始对齐群聊 / 好友媒体引用...",
                        rows_scanned=0,
                        rows_total=total_rows,
                        detail=f"共 {total_rows:,} 条聊天记录待扫描",
                    )

                    for name, kind, id_sql, _cnt in scan_plan:
                        friendly = table_labels.get(name, name)
                        cur_label = f"阶段 2/2 · 对齐聊天消息（{friendly}）"
                        self._set_progress(generation=generation, stage_label=cur_label)
                        for chat_id, payload in db.execute(f'SELECT {id_sql}, CAST("40800" AS BLOB) FROM {ident(name)}'):
                            rows_done += 1
                            if payload:
                                hashes = {
                                    h for m in HEX_RE.finditer(payload)
                                    if (h := m.group().decode("ascii").lower()) in index_keys
                                }
                                if b"\x16\x10" in payload:
                                    for m in RAW16_MD5_RE.finditer(payload):
                                        rh = index_raw16.get(m.group(1))
                                        if rh is not None:
                                            hashes.add(rh)
                                if hashes:
                                    referenced_md5s.update(hashes)
                                    if kind in ("group", "friend") and chat_id:
                                        chat = (kind, chat_id)
                                        chat_md5s[chat].update(hashes)
                                        for h in hashes:
                                            md5_chats[h].add(chat)
                                    else:
                                        for h in hashes:
                                            md5_chats[h].add(("other", "__other__"))
                            if rows_done % 12000 == 0:
                                pct = 29.0 + 67.0 * (rows_done / total_rows_safe)
                                self._set_progress(
                                    generation=generation,
                                    percent=round(min(96.0, pct), 1),
                                    stage_label=cur_label,
                                    rows_scanned=rows_done,
                                    rows_total=total_rows,
                                    matched_md5s=len(referenced_md5s),
                                    detail=f"已扫描 {rows_done:,} / {total_rows:,} 条消息 · 已对齐 {len(referenced_md5s):,} 个媒体 MD5",
                                )

                self._set_progress(
                    generation=generation,
                    percent=97.5,
                    stage_label="阶段 2/2 · 汇总群名、好友备注与孤儿统计...",
                    rows_scanned=rows_done,
                    rows_total=total_rows,
                    matched_md5s=len(referenced_md5s),
                    detail=f"共扫描 {rows_done:,} 条消息 · 匹配 {len(referenced_md5s):,} 个媒体 MD5",
                )

                g_names = {str(k): v for k, v in group_names(folder / "group_info.plain.db").items()}
                f_names = friend_names(folder / "profile_info.plain.db")

                orphans = [
                    f for f in all_files
                    if f.get("source", "nt") == "nt" and f["md5"] and f["md5"] not in referenced_md5s
                ]
                orphans.sort(key=lambda x: (-x["bytes"], -x["mtime"]))

                legacy_unmatched = [
                    f for f in all_files
                    if f.get("source") == "qq9" and (not f["md5"] or f["md5"] not in referenced_md5s)
                ]
                legacy_unmatched.sort(key=lambda x: (-x["bytes"], -x["mtime"]))

                with self.lock:
                    if generation != self._index_gen:
                        return generation
                    self.md5_chats = md5_chats
                    self.chat_md5s = chat_md5s
                    self.group_meta = g_names
                    self.friend_meta = f_names
                    self.orphan_files = orphans
                    self.legacy_unmatched_files = legacy_unmatched
                    self.chat_snapshot_dir = folder.name
                    self.chat_ready = True
                    self.chat_error = None

                self._set_progress(
                    generation=generation,
                    phase="ready",
                    percent=100.0,
                    stage_label="索引构建完成",
                    detail=f"已对齐 {len(referenced_md5s):,} 个媒体 MD5 · {len(orphans):,} 个孤儿 · {len(legacy_unmatched):,} 个老 QQ 未对齐",
                )
            except Exception as exc:
                with self.lock:
                    if generation != self._index_gen:
                        return generation
                    self.chat_ready = False
                    self.chat_error = str(exc)
                    self.legacy_unmatched_files = self._disk_legacy_files
                self._set_progress(
                    generation=generation,
                    phase="ready",
                    percent=100.0,
                    stage_label="本地磁盘索引完成（聊天库未对齐）",
                    error=str(exc),
                )
            return generation

    def get_overview(self) -> dict:
        self.ensure_chat_index()
        snap_info = self.get_snapshot_info()
        with self.lock:
            out = dict(self.disk_summary)
            out["snapshot"] = snap_info
            out["chat_ready"] = self.chat_ready
            out["chat_error"] = self.chat_error
            if self.chat_ready:
                indexed_md5s = self.by_md5.keys()
                groups_cnt = friends_cnt = 0
                for (kind, _), hashes in self.chat_md5s.items():
                    if not indexed_md5s.isdisjoint(hashes):
                        groups_cnt += kind == "group"
                        friends_cnt += kind == "friend"
                out["groups_count"] = groups_cnt
                out["friends_count"] = friends_cnt
                out["orphan_bytes"] = sum(f["bytes"] for f in self.orphan_files)
                out["orphan_files"] = len(self.orphan_files)
                out["referenced_md5s"] = len(indexed_md5s & self.md5_chats.keys())
            else:
                out["groups_count"] = 0
                out["friends_count"] = 0
                out["orphan_bytes"] = 0
                out["orphan_files"] = 0
                out["referenced_md5s"] = 0

            leg_unmatched_bytes = sum(f["bytes"] for f in self.legacy_unmatched_files)
            leg_unmatched_files = len(self.legacy_unmatched_files)
            leg_total_bytes = out.get("legacy_total_bytes", 0)
            leg_total_files = out.get("legacy_total_files", 0)
            out["legacy_unmatched_bytes"] = leg_unmatched_bytes
            out["legacy_unmatched_files"] = leg_unmatched_files
            out["legacy_matched_bytes"] = max(0, leg_total_bytes - leg_unmatched_bytes) if self.chat_ready else 0
            out["legacy_matched_files"] = max(0, leg_total_files - leg_unmatched_files) if self.chat_ready else 0

            bucket_acc = {bk: {"bucket": bk, "label": blabel, "bytes": 0, "files": 0} for bk, blabel in LEGACY_BUCKETS}
            for f in self.legacy_unmatched_files:
                bk = f.get("legacy_bucket") or "image_other"
                if bk not in bucket_acc:
                    bk = "image_other"
                bucket_acc[bk]["bytes"] += f["bytes"]
                bucket_acc[bk]["files"] += 1
            out["legacy_buckets"] = [b for b in bucket_acc.values() if b["files"] > 0]
            return out

    def get_chats(self, mode: str, folders: set[str], query: str, sort_by: str) -> list[dict]:
        self.ensure_chat_index()
        if not self.chat_ready:
            return []
        kind = "group" if mode == "groups" else "friend"
        q = query.strip().lower()
        rows = []
        with self.lock:
            for (chat_kind, chat_id), hashes in self.chat_md5s.items():
                if chat_kind != kind:
                    continue
                if kind == "group":
                    name = self.group_meta.get(chat_id, "")
                    uin = chat_id
                else:
                    name, uin = self.friend_meta.get(chat_id, ("", ""))

                if q and q not in (name or "").lower() and q not in chat_id.lower() and q not in (uin or "").lower():
                    continue

                total_bytes = 0
                total_files = 0
                unique_bytes = 0
                unique_files = 0
                shared_md5s = 0
                by_folder = {f: 0 for f in ALL_FOLDERS}

                for h in hashes:
                    entries = [e for e in self.by_md5.get(h, ()) if e["folder"] in folders]
                    if not entries:
                        continue
                    is_unique = len(self.md5_chats.get(h, ())) == 1
                    if not is_unique:
                        shared_md5s += 1
                    for e in entries:
                        b = e["bytes"]
                        total_bytes += b
                        total_files += 1
                        by_folder[e["folder"]] += b
                        if is_unique:
                            unique_bytes += b
                            unique_files += 1

                if total_files == 0:
                    continue

                rows.append({
                    "kind": kind,
                    "id": chat_id,
                    "name": name or (f"群 {chat_id}" if kind == "group" else (uin or chat_id)),
                    "qq_number": uin,
                    "bytes": total_bytes,
                    "files": total_files,
                    "unique_bytes": unique_bytes,
                    "unique_files": unique_files,
                    "shared_md5s": shared_md5s,
                    "by_folder": by_folder,
                })

        if sort_by == "unique_bytes":
            rows.sort(key=lambda r: (-r["unique_bytes"], -r["bytes"], r["id"]))
        elif sort_by == "files":
            rows.sort(key=lambda r: (-r["files"], -r["bytes"], r["id"]))
        else:
            rows.sort(key=lambda r: (-r["bytes"], -r["unique_bytes"], r["id"]))
        return rows

    def get_month_chats(self, month: str, folders: set[str]) -> list[dict]:
        self.ensure_disk_index()
        self.ensure_chat_index()
        if not self.chat_ready:
            return []
        acc = defaultdict(lambda: {"bytes": 0, "unique_bytes": 0, "files": 0})
        orphan_bytes = 0
        orphan_files = 0
        legacy_un_bytes = 0
        legacy_un_files = 0
        with self.lock:
            for e in self.all_files:
                if (e["month"] or "未分月") != month:
                    continue
                if e["folder"] not in folders:
                    continue
                md5 = e["md5"]
                refs = self.md5_chats.get(md5) if md5 else None
                if not refs:
                    if e.get("source") == "qq9":
                        legacy_un_bytes += e["bytes"]
                        legacy_un_files += 1
                    else:
                        orphan_bytes += e["bytes"]
                        orphan_files += 1
                    continue
                is_unique = len(refs) == 1
                for ck in refs:
                    if ck[0] not in ("group", "friend"):
                        continue
                    slot = acc[ck]
                    slot["bytes"] += e["bytes"]
                    slot["files"] += 1
                    if is_unique:
                        slot["unique_bytes"] += e["bytes"]

            rows = []
            for (kind, cid), st in acc.items():
                if kind == "group":
                    name = self.group_meta.get(cid, "") or f"群 {cid}"
                    uin = cid
                else:
                    nick, uin = self.friend_meta.get(cid, ("", ""))
                    name = nick or uin or cid
                rows.append({
                    "kind": kind,
                    "id": cid,
                    "month": month,
                    "name": name,
                    "qq_number": uin,
                    "bytes": st["bytes"],
                    "unique_bytes": st["unique_bytes"],
                    "files": st["files"],
                })
            if orphan_files > 0:
                rows.append({
                    "kind": "orphan",
                    "id": "all",
                    "month": month,
                    "name": "孤儿 / 未归属媒体 (QQNT)",
                    "qq_number": "",
                    "bytes": orphan_bytes,
                    "unique_bytes": orphan_bytes,
                    "files": orphan_files,
                })
            if legacy_un_files > 0:
                rows.append({
                    "kind": "legacy_unmatched",
                    "id": "all",
                    "month": month,
                    "name": "旧版 QQ 未对齐媒体",
                    "qq_number": "",
                    "bytes": legacy_un_bytes,
                    "unique_bytes": legacy_un_bytes,
                    "files": legacy_un_files,
                })
        rows.sort(key=lambda r: (-r["bytes"], r["id"]))
        return rows

    def get_chat_months(self, kind: str, chat_id: str, folders: set[str]) -> list[dict]:
        self.ensure_disk_index()
        self.ensure_chat_index()
        if not self.chat_ready or kind not in ("group", "friend") or not chat_id:
            return []
        acc = defaultdict(lambda: {"bytes": 0, "unique_bytes": 0, "files": 0, "shared_md5s": 0})
        with self.lock:
            hashes = self.chat_md5s.get((kind, chat_id), set())
            for h in hashes:
                entries = [e for e in self.by_md5.get(h, ()) if e["folder"] in folders]
                if not entries:
                    continue
                is_unique = len(self.md5_chats.get(h, ())) == 1
                hash_months: set[str] = set()
                for e in entries:
                    mk = e["month"] or "未分月"
                    slot = acc[mk]
                    slot["bytes"] += e["bytes"]
                    slot["files"] += 1
                    if is_unique:
                        slot["unique_bytes"] += e["bytes"]
                    else:
                        hash_months.add(mk)
                for mk in hash_months:
                    acc[mk]["shared_md5s"] += 1
        rows = [
            {
                "month": mk,
                "kind": kind,
                "id": chat_id,
                "bytes": st["bytes"],
                "unique_bytes": st["unique_bytes"],
                "files": st["files"],
                "shared_md5s": st["shared_md5s"],
            }
            for mk, st in acc.items()
        ]
        rows.sort(key=lambda r: (r["month"] != "未分月", r["month"]), reverse=True)
        return rows

    def _resolve_sources_unlocked(self, md5: str, max_items: int = 12) -> tuple[list[dict], int]:
        if not self.chat_ready or not md5:
            return [], 0
        refs = self.md5_chats.get(md5)
        if not refs:
            return [], 0
        resolved = []
        for ck, cid in refs:
            if ck == "group":
                name = self.group_meta.get(cid, "") or f"群 {cid}"
                uin = cid
            elif ck == "friend":
                nick, uin = self.friend_meta.get(cid, ("", ""))
                name = nick or uin or cid
            else:
                continue
            resolved.append({"kind": ck, "id": cid, "name": name, "qq_number": uin})
        resolved.sort(key=lambda x: (0 if x["kind"] == "group" else 1, x["name"], x["id"]))
        return resolved[:max_items], len(resolved)

    def get_media(
        self,
        kind: str,
        chat_id: str,
        folder_filter: str,
        month_filter: str,
        variant_filter: str,
        sort_by: str,
        offset: int,
        limit: int,
        month_chats: str = "",
        chats: str = "",
        chat_months: str = "",
        collapse_dups: bool = False,
    ) -> dict:
        self.ensure_disk_index()
        if kind in ("group", "friend", "orphan", "legacy_unmatched", "multi_months", "multi_chats", "disk"):
            self.ensure_chat_index()
            if kind in ("group", "friend", "orphan", "multi_chats") and not self.chat_ready:
                return {"items": [], "total": 0, "months": [], "month_stats": [], "total_bytes": 0, "unique_bytes": 0}

        selected_months = set()
        if kind not in ("multi_months", "multi_chats") and month_filter and month_filter != "All":
            selected_months = {x.strip() for x in month_filter.split(",") if x.strip()}

        if folder_filter == "":
            allowed_folders: set[str] | None = set()
        elif folder_filter and folder_filter != "All":
            allowed_folders = {x.strip() for x in folder_filter.split(",") if x.strip()}
        else:
            allowed_folders = None

        folder_counts = defaultdict(lambda: {"files": 0, "bytes": 0})
        m_acc = defaultdict(lambda: {"month": "", "bytes": 0, "files": 0})
        filtered_raw: list[tuple[dict, int, bool]] = []

        with self.lock:
            chat_ready = self.chat_ready
            md5_chats = self.md5_chats

            def iter_candidates():
                if kind == "disk":
                    for e in self.all_files:
                        yield e, None, None
                elif kind == "multi_months":
                    whole_months = {m.strip() for m in month_filter.split(",") if m.strip() and m.strip() != "All"}
                    mc_by_month: dict[str, list[tuple[str, str]]] = defaultdict(list)
                    for token in (month_chats or "").split(","):
                        token = token.strip()
                        if "|" not in token:
                            continue
                        m_part, chat_part = token.split("|", 1)
                        if ":" not in chat_part:
                            continue
                        ck, cid = chat_part.split(":", 1)
                        mc_by_month[m_part].append((ck, cid))

                    seen_rel = set()
                    for e in self.all_files:
                        mkey = e["month"] or "未分月"
                        matched = False
                        refs = None
                        if mkey in whole_months:
                            matched = True
                        elif mkey in mc_by_month:
                            md5 = e["md5"]
                            refs = md5_chats.get(md5) if (chat_ready and md5) else None
                            for ck, cid in mc_by_month[mkey]:
                                if ck == "orphan":
                                    if not refs and e.get("source", "nt") == "nt":
                                        matched = True
                                        break
                                elif ck == "legacy_unmatched":
                                    if not refs and e.get("source") == "qq9":
                                        matched = True
                                        break
                                elif refs and (ck, cid) in refs:
                                    matched = True
                                    break
                        if not matched:
                            continue
                        rel = e["rel"]
                        if rel in seen_rel:
                            continue
                        seen_rel.add(rel)
                        if refs is None and chat_ready and e["md5"]:
                            refs = md5_chats.get(e["md5"])
                        sc = (len(refs) if refs else 0) if chat_ready else 1
                        uniq = (sc <= 1) if chat_ready else True
                        yield e, sc, uniq
                elif kind == "multi_chats":
                    whole_chats: list[tuple[str, str]] = []
                    for tok in (chats or "").split(","):
                        tok = tok.strip()
                        if ":" not in tok:
                            continue
                        ck, cid = tok.split(":", 1)
                        if ck in ("group", "friend") and cid:
                            whole_chats.append((ck, cid))
                    cm_map: dict[tuple[str, str], set[str]] = defaultdict(set)
                    for tok in (chat_months or "").split(","):
                        tok = tok.strip()
                        if "|" not in tok:
                            continue
                        chat_part, m_part = tok.split("|", 1)
                        if ":" not in chat_part or not m_part:
                            continue
                        ck, cid = chat_part.split(":", 1)
                        if ck in ("group", "friend") and cid:
                            cm_map[(ck, cid)].add(m_part)

                    seen_rel = set()
                    whole_set = set(whole_chats)
                    target_chats = list(dict.fromkeys(whole_chats + list(cm_map.keys())))
                    for ck, cid in target_chats:
                        is_whole_c = (ck, cid) in whole_set
                        allowed_m = cm_map.get((ck, cid), set())
                        for h in self.chat_md5s.get((ck, cid), ()):
                            refs = md5_chats.get(h, set())
                            sc = len(refs)
                            uniq = sc == 1
                            for e in self.by_md5.get(h, ()):
                                if not is_whole_c and (e["month"] or "未分月") not in allowed_m:
                                    continue
                                rel = e["rel"]
                                if rel in seen_rel:
                                    continue
                                seen_rel.add(rel)
                                yield e, sc, uniq
                elif kind == "orphan":
                    for e in self.orphan_files:
                        yield e, 0, True
                elif kind == "legacy_unmatched":
                    want_bucket = chat_id if chat_id and chat_id != "all" else ""
                    for e in self.legacy_unmatched_files:
                        if want_bucket and e.get("legacy_bucket") != want_bucket:
                            continue
                        yield e, 0, True
                else:
                    chat_key = (kind, chat_id)
                    hashes = self.chat_md5s.get(chat_key, set())
                    for h in hashes:
                        refs = md5_chats.get(h, set())
                        sc = len(refs)
                        uniq = sc == 1
                        for e in self.by_md5.get(h, ()):
                            yield e, sc, uniq

            # Single lightweight pass with zero per-file dict copies
            for e, sc, uniq in iter_candidates():
                mk = e["month"] or "未分月"
                folder = e["folder"]
                b = e["bytes"]

                if not selected_months or mk in selected_months:
                    fc = folder_counts[folder]
                    fc["files"] += 1
                    fc["bytes"] += b

                if allowed_folders is not None and folder not in allowed_folders:
                    continue

                ms = m_acc[mk]
                ms["month"] = mk
                ms["bytes"] += b
                ms["files"] += 1

                if selected_months and mk not in selected_months:
                    continue

                if variant_filter == "ori" and e["variant"] != "ori":
                    continue
                if variant_filter == "thumb" and not e["variant"].startswith("thumb"):
                    continue

                if sc is None:
                    refs = md5_chats.get(e["md5"]) if (chat_ready and e["md5"]) else None
                    sc = (len(refs) if refs else 0) if chat_ready else 1
                    uniq = (sc <= 1) if chat_ready else True

                if variant_filter == "unique" and not uniq:
                    continue
                if variant_filter == "shared" and uniq:
                    continue

                filtered_raw.append((e, sc, uniq))

            month_stats = sorted(m_acc.values(), key=lambda x: (x["month"] != "未分月", x["month"]), reverse=True)

            if sort_by == "newest":
                filtered_raw.sort(key=lambda t: (-t[0]["mtime"], -t[0]["bytes"]))
            elif sort_by == "oldest":
                filtered_raw.sort(key=lambda t: (t[0]["mtime"], -t[0]["bytes"]))
            else:
                filtered_raw.sort(key=lambda t: (-t[0]["bytes"], -t[0]["mtime"]))

            raw_total = len(filtered_raw)
            total_bytes = sum(t[0]["bytes"] for t in filtered_raw)
            unique_bytes = sum(t[0]["bytes"] for t in filtered_raw if t[2])

            collapsed_meta: list[tuple[dict, int, bool, list[str], int, bool]] = []
            if collapse_dups:
                group_order: list[tuple] = []
                group_map: dict[tuple, list[tuple[dict, int, bool]]] = {}
                for tup in filtered_raw:
                    e = tup[0]
                    if e.get("inode_key"):
                        ckey: tuple = ("ino", e["inode_key"])
                    elif e["md5"] and e["bytes"] > 0:
                        ckey = ("md5", e["md5"], e["bytes"])
                    else:
                        ckey = ("rel", e["rel"])
                    if ckey not in group_map:
                        group_map[ckey] = [tup]
                        group_order.append(ckey)
                    else:
                        group_map[ckey].append(tup)
                for ckey in group_order:
                    grp = group_map[ckey]
                    rep_e, rep_sc, rep_uniq = grp[0]
                    rels = [x[0]["rel"] for x in grp[:100]]
                    is_hl = bool(
                        len(grp) > 1
                        and rep_e.get("inode_key")
                        and all(x[0].get("inode_key") == rep_e.get("inode_key") for x in grp)
                    )
                    collapsed_meta.append((rep_e, rep_sc, rep_uniq, rels, len(grp), is_hl))
            else:
                for rep_e, rep_sc, rep_uniq in filtered_raw:
                    collapsed_meta.append((rep_e, rep_sc, rep_uniq, [rep_e["rel"]], 1, False))

            total = len(collapsed_meta)
            page_raw = collapsed_meta[offset : offset + limit]

            page = []
            for e, sc, uniq, c_rels, c_cnt, c_hl in page_raw:
                item = dict(e)
                item["shared_count"] = sc
                item["is_unique"] = uniq
                item["collapsed_count"] = c_cnt
                item["collapsed_rels"] = c_rels
                item["collapsed_hardlinked"] = c_hl
                if e["media_kind"] == "image":
                    try:
                        img_path, _, _ = self.resolve_rel_path(e["rel"], strict=False)
                        real_ext, is_anim = sniff_image_format(img_path)
                    except Exception:
                        real_ext, is_anim = "", False
                    item["real_ext"] = real_ext or e["ext"]
                    item["is_animated"] = is_anim
                else:
                    item["real_ext"] = e["ext"]
                    item["is_animated"] = False
                sources, sources_total = self._resolve_sources_unlocked(e["md5"])
                item["sources"] = sources
                item["sources_total"] = sources_total
                page.append(item)

        return {
            "items": page,
            "total": total,
            "raw_total": raw_total,
            "collapsed_hidden": max(0, raw_total - total),
            "total_bytes": total_bytes,
            "unique_bytes": unique_bytes,
            "offset": offset,
            "limit": limit,
            "months": [m["month"] for m in month_stats],
            "month_stats": month_stats,
            "folder_counts": dict(folder_counts),
        }

    def start_analyze(self, key: str, hmac: str = "HMAC_SHA1") -> dict:
        with self.lock:
            if self.analyze_job["running"]:
                return {"ok": False, "error": "分析任务正在运行中，请稍候。"}
            if len(key) != 16 or "\x00" in key:
                return {"ok": False, "error": "请输入准确的 16 位 QQNT 数据库密钥。"}
            if check_qq_running():
                return {"ok": False, "error": "检测到 QQ 正在运行，请先右键托盘彻底退出 QQ 再进行分析。"}
            self.analyze_job = {
                "running": True,
                "status": "running",
                "logs": ["正在验证并解密导出 nt_msg.db、group_info.db、profile_info.db（只读复制，不改动原库）..."],
                "error": None,
                "started_at": time.time(),
                "finished_at": None,
            }

        def worker():
            try:
                if not self.sqlcipher.is_file():
                    found_sc = _discover_sqlcipher(self.sqlcipher)
                    if found_sc is not None:
                        self.sqlcipher = found_sc
                        with self.lock:
                            self.analyze_job["logs"].append(f"已检测到本机 SQLCipher CLI：{self.sqlcipher}")
                if not self.sqlcipher.is_file():
                    dest_dir = self.sqlcipher.parent.parent if self.sqlcipher.parent.name.lower() == "bin" else self.sqlcipher.parent
                    dest_dir.mkdir(parents=True, exist_ok=True)
                    with self.lock:
                        self.analyze_job["logs"].append(f"本机未检测到 sqlcipher.exe，正在从 MSYS2 自动下载到持久化目录 {dest_dir} ...")
                    fproc = subprocess.Popen(
                        _fetch_sqlcipher_cmd(dest_dir),
                        stdout=subprocess.PIPE,
                        stderr=subprocess.STDOUT,
                        text=True,
                        encoding="utf-8",
                        errors="replace",
                        env=_utf8_env(),
                    )
                    assert fproc.stdout is not None
                    for line in fproc.stdout:
                        clean = line.rstrip("\r\n")
                        if clean:
                            with self.lock:
                                self.analyze_job["logs"].append(f"[sqlcipher] {clean}")
                    frc = fproc.wait()
                    if frc != 0 or not self.sqlcipher.is_file():
                        with self.lock:
                            self.analyze_job["running"] = False
                            self.analyze_job["status"] = "failed"
                            self.analyze_job["error"] = "自动下载 SQLCipher CLI 失败（如网络受限请设置 HTTPS_PROXY 后重试）。"
                            self.analyze_job["finished_at"] = time.time()
                        return
                    with self.lock:
                        self.analyze_job["logs"].append("SQLCipher CLI 已就绪，开始只读解密导出...")

                cmd = _plan_cmd_prefix() + [
                    "--ntqq",
                    str(self.ntqq),
                    "--work",
                    str(self.work),
                    "--sqlcipher",
                    str(self.sqlcipher),
                    "analyze",
                    "--hmac",
                    hmac,
                ]
                proc = subprocess.Popen(
                    cmd,
                    stdin=subprocess.PIPE,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.STDOUT,
                    text=True,
                    encoding="utf-8",
                    errors="replace",
                    env=_utf8_env(),
                )
                assert proc.stdin is not None and proc.stdout is not None
                proc.stdin.write(key + "\n")
                proc.stdin.flush()
                proc.stdin.close()
                for line in proc.stdout:
                    clean = line.rstrip("\r\n")
                    if clean:
                        with self.lock:
                            self.analyze_job["logs"].append(clean)
                rc = proc.wait()
                if rc != 0:
                    with self.lock:
                        self.analyze_job["running"] = False
                        self.analyze_job["status"] = "failed"
                        logs = self.analyze_job["logs"]
                        err_line = next(
                            (x for x in reversed(logs) if x.startswith("Error:") or "失败" in x or "错误" in x),
                            logs[-1] if logs else "Analyze failed",
                        )
                        self.analyze_job["error"] = err_line
                        self.analyze_job["finished_at"] = time.time()
                    return
                with self.lock:
                    self.analyze_job["logs"].append("导出完成，正在建立内存会话对齐索引...")
                self.invalidate()
                self.ensure_chat_index()
                with self.lock:
                    self.analyze_job["logs"].append("索引构建完成！")
                    self.analyze_job["running"] = False
                    self.analyze_job["status"] = "done"
                    self.analyze_job["finished_at"] = time.time()
            except Exception as exc:
                with self.lock:
                    self.analyze_job["running"] = False
                    self.analyze_job["status"] = "failed"
                    self.analyze_job["error"] = str(exc)
                    self.analyze_job["finished_at"] = time.time()

        threading.Thread(target=worker, daemon=True).start()
        return {"ok": True}

    def generate_plan_and_dryrun(self, groups: list[str], friends: list[str], folders: list[str]) -> dict:
        if check_qq_running():
            raise ValueError("检测到 QQ 正在运行，生成安全清理计划前请先退出 QQ。")
        valid_folders = [f for f in folders if f in ALL_FOLDERS]
        if not valid_folders:
            raise ValueError("请至少勾选一个媒体类型（Pic / Video / Emoji / Ptt / File）。")
        if not groups and not friends:
            raise ValueError("请至少选择一个群聊或好友。")

        base_cmd = _plan_cmd_prefix() + [
            "--ntqq",
            str(self.ntqq),
            "--work",
            str(self.work),
        ]
        plan_cmd = base_cmd + ["plan", "--folders", ",".join(valid_folders)]
        for g in groups:
            plan_cmd.append(f"--group={g}")
        for f in friends:
            plan_cmd.append(f"--friend={f}")

        p1 = subprocess.run(plan_cmd, capture_output=True, text=True, encoding="utf-8", errors="replace")
        if p1.returncode != 0:
            raise ValueError((p1.stderr or p1.stdout).strip())

        dry_cmd = base_cmd + ["delete", "--dry-run"]
        p2 = subprocess.run(dry_cmd, capture_output=True, text=True, encoding="utf-8", errors="replace")
        if p2.returncode != 0:
            raise ValueError((p2.stderr or p2.stdout).strip())

        # Parse protected count from plan stdout
        protected_md5s = 0
        m = re.search(r"Protected\s+(\d+)\s+shared", p1.stdout)
        if m:
            protected_md5s = int(m.group(1))

        csv_path = self.work / "cleanup-plan.csv"
        raw_csv = csv_path.read_text(encoding="utf-8-sig")
        rows = list(csv.DictReader(io.StringIO(raw_csv, newline="")))
        nt_data = self.ntqq / "nt_data"
        total_bytes = 0
        by_folder = defaultdict(lambda: {"files": 0, "bytes": 0})
        sample = []
        for idx, row in enumerate(rows):
            b = int(row["bytes"])
            total_bytes += b
            p = Path(row["path"])
            try:
                rel = p.relative_to(nt_data).as_posix()
                folder = rel.split("/")[0]
            except Exception:
                rel = row["path"]
                folder = "Other"
            by_folder[folder]["files"] += 1
            by_folder[folder]["bytes"] += b
            if idx < 80:
                sample.append({
                    "rel": rel,
                    "path": row["path"],
                    "name": p.name,
                    "folder": folder,
                    "bytes": b,
                    "md5": row["md5"],
                    "is_image": p.suffix.lower() in IMAGE_EXTS,
                })

        return {
            "ok": True,
            "file_count": len(rows),
            "total_bytes": total_bytes,
            "protected_shared_md5s": protected_md5s,
            "by_folder": dict(by_folder),
            "sample": sample,
            "csv_path": str(csv_path),
            "plan_output": p1.stdout.strip(),
            "dryrun_output": p2.stdout.strip(),
        }

    @staticmethod
    def _unified_plan_needs_chat(items: list[dict]) -> bool:
        return any(it.get("type") in ("chat", "orphans", "month_chat") for it in items)

    def _resolve_unified_candidates(
        self,
        items: list[dict],
        exclude_rels: list[str] | None = None,
        protected_chats: list[str] | None = None,
    ) -> tuple[list[dict], set[tuple[str, str]], dict]:
        """Resolve the selection against the current indexes while the caller holds self.lock."""
        global_excluded: set[str] = {str(r) for r in (exclude_rels or []) if r}
        all_selected_chats: set[tuple[str, str]] = set()
        for it in items:
            if it.get("type") in ("chat", "month_chat") and it.get("kind") in ("group", "friend") and it.get("id"):
                all_selected_chats.add((str(it["kind"]), str(it["id"])))

        def match_variant(file_variant: str, wanted: str) -> bool:
            if wanted == "ori":
                return file_variant == "ori"
            if wanted == "thumb":
                return file_variant.startswith("thumb")
            return True

        protected_chat_keys: set[tuple[str, str]] = set()
        for token in protected_chats or []:
            kind, _, chat_id = token.partition(":")
            if kind in ("group", "friend") and chat_id:
                protected_chat_keys.add((kind, chat_id))
        shielded_entries: list[tuple[dict, set[tuple[str, str]]]] = []
        seen_rel: set[str] = set()
        protected_set: set[str] = set()
        forced_shared_md5s: set[str] = set()
        forced_shared_files = 0
        forced_shared_bytes = 0
        excluded_hits: set[str] = set()
        manual_shared_count = 0
        candidates: list[dict] = []
        has_orphans = False

        def add_candidate(entry: dict) -> bool:
            rel = entry["rel"]
            if rel in seen_rel:
                return False
            seen_rel.add(rel)
            if protected_chat_keys and self.chat_ready and entry["md5"]:
                refs = self.md5_chats.get(entry["md5"], set()) & protected_chat_keys
                if refs:
                    shielded_entries.append((entry, refs))
                    return False
            candidates.append(entry)
            return True

        by_rel: dict[str, dict] | None = None
        if any(it.get("type") == "files" for it in items):
            by_rel = {e["rel"]: e for e in self.all_files}

        for it in items:
            rtype = it.get("type")
            item_excluded = global_excluded | {str(r) for r in (it.get("exclude_rels") or []) if r}

            if rtype == "files":
                assert by_rel is not None
                for rel_raw in it.get("rels") or []:
                    rel = str(rel_raw)
                    e = by_rel.get(rel)
                    if not e or not add_candidate(e):
                        continue
                    if self.chat_ready and e["md5"] and len(self.md5_chats.get(e["md5"], ())) > 1:
                        manual_shared_count += 1
                continue

            folders = {f for f in (it.get("folders") or ALL_FOLDERS) if f in ALL_FOLDERS}
            if not folders:
                continue
            variant = str(it.get("variant") or "all")
            months = {str(m) for m in (it.get("months") or []) if m and m != "All"}

            ck, cid = str(it.get("kind", "")), str(it.get("id", ""))
            if rtype == "chat" or (rtype == "month_chat" and ck in ("group", "friend")):
                if ck not in ("group", "friend") or not cid:
                    continue
                if rtype == "month_chat":
                    m_target = str(it.get("month") or "")
                    if not m_target:
                        continue
                    months = {m_target}
                include_shared = bool(it.get("include_shared", False))
                hashes = self.chat_md5s.get((ck, cid), set())
                for h in hashes:
                    refs = self.md5_chats.get(h, set())
                    entries = [
                        e for e in self.by_md5.get(h, ())
                        if e["folder"] in folders
                        and (not months or (e["month"] or "未分月") in months)
                        and match_variant(e["variant"], variant)
                    ]
                    if not entries:
                        continue
                    cross_chat_shared = not (refs <= all_selected_chats)
                    if cross_chat_shared and not include_shared:
                        protected_set.add(h)
                        continue
                    for e in entries:
                        if e["rel"] in item_excluded:
                            excluded_hits.add(e["rel"])
                            continue
                        if add_candidate(e) and cross_chat_shared:
                            forced_shared_md5s.add(h)
                            forced_shared_files += 1
                            forced_shared_bytes += e["bytes"]

            elif rtype == "month":
                m_target = str(it.get("month") or "")
                if not m_target:
                    continue
                for e in self.all_files:
                    if (e["month"] or "未分月") != m_target:
                        continue
                    if e["folder"] not in folders or not match_variant(e["variant"], variant):
                        continue
                    if e["rel"] in item_excluded:
                        excluded_hits.add(e["rel"])
                        continue
                    add_candidate(e)

            elif rtype == "month_chat":
                m_target = str(it.get("month") or "")
                if not m_target:
                    continue
                if ck == "orphan":
                    has_orphans = True
                    for e in self.orphan_files:
                        if (e["month"] or "未分月") != m_target:
                            continue
                        if e["folder"] not in folders or not match_variant(e["variant"], variant):
                            continue
                        if e["rel"] in item_excluded:
                            excluded_hits.add(e["rel"])
                            continue
                        add_candidate(e)
                elif ck == "legacy_unmatched":
                    for e in self.legacy_unmatched_files:
                        if (e["month"] or "未分月") != m_target:
                            continue
                        if e["folder"] not in folders or not match_variant(e["variant"], variant):
                            continue
                        if e["rel"] in item_excluded:
                            excluded_hits.add(e["rel"])
                            continue
                        add_candidate(e)

            elif rtype == "orphans":
                has_orphans = True
                for e in self.orphan_files:
                    if e["folder"] not in folders or not match_variant(e["variant"], variant):
                        continue
                    if months and (e["month"] or "未分月") not in months:
                        continue
                    if e["rel"] in item_excluded:
                        excluded_hits.add(e["rel"])
                        continue
                    add_candidate(e)

            elif rtype == "legacy_unmatched":
                want_bucket = str(it.get("bucket") or "all")
                for e in self.legacy_unmatched_files:
                    if want_bucket and want_bucket != "all" and e.get("legacy_bucket") != want_bucket:
                        continue
                    if e["folder"] not in folders or not match_variant(e["variant"], variant):
                        continue
                    if months and (e["month"] or "未分月") not in months:
                        continue
                    if e["rel"] in item_excluded:
                        excluded_hits.add(e["rel"])
                        continue
                    add_candidate(e)

        return candidates, all_selected_chats, {
            "protected_shared_md5s": len(protected_set - forced_shared_md5s),
            "forced_shared_md5s": len(forced_shared_md5s),
            "forced_shared_files": forced_shared_files,
            "forced_shared_bytes": forced_shared_bytes,
            "excluded_count": len(excluded_hits),
            "manual_shared_count": manual_shared_count,
            "has_orphans": has_orphans,
            "shielded_files": len(shielded_entries),
            "shielded_bytes": sum(entry["bytes"] for entry, _ in shielded_entries),
            "shielded_md5s": len({entry["md5"] for entry, _ in shielded_entries}),
            "shielded_entries": shielded_entries,
        }

    def compute_plan_impact(
        self,
        items: list[dict],
        exclude_rels: list[str] | None = None,
        sidebar_folders: set[str] | None = None,
        protected_chats: list[str] | None = None,
    ) -> dict:
        """Summarize the plan using only the current in-memory indexes."""
        impact = {
            "ok": True,
            "total_files": 0,
            "total_bytes": 0,
            "unique_bytes": 0,
            "shared_bytes": 0,
            "forced_shared_md5s": 0,
            "forced_shared_files": 0,
            "forced_shared_bytes": 0,
            "protected_shared_md5s": 0,
            "by_chat": {},
            "shielded_files": 0,
            "shielded_bytes": 0,
            "shielded_md5s": 0,
            "shielded_by_chat": {},
        }
        if not items:
            return impact

        with self.lock:
            if not self.chat_ready and (protected_chats or self._unified_plan_needs_chat(items)):
                return impact

            candidates, direct_chats, stats = self._resolve_unified_candidates(items, exclude_rels, protected_chats)
            impact["total_files"] = len(candidates)
            for key in (
                "forced_shared_md5s", "forced_shared_files", "forced_shared_bytes", "protected_shared_md5s",
                "shielded_files", "shielded_bytes", "shielded_md5s",
            ):
                impact[key] = stats[key]
            shielded_by_chat = impact["shielded_by_chat"]
            for entry, refs in stats["shielded_entries"]:
                if sidebar_folders and entry["folder"] not in sidebar_folders:
                    continue
                for kind, chat_id in sorted(refs):
                    chat = shielded_by_chat.setdefault(f"{kind}:{chat_id}", {"files": 0, "bytes": 0})
                    chat["files"] += 1
                    chat["bytes"] += entry["bytes"]
            by_chat = impact["by_chat"]

            for entry in candidates:
                refs = self.md5_chats.get(entry["md5"], ()) if self.chat_ready and entry["md5"] else ()
                size = entry["bytes"]
                shared = len(refs) > 1
                impact["total_bytes"] += size
                impact["shared_bytes" if shared else "unique_bytes"] += size

                if sidebar_folders and entry["folder"] not in sidebar_folders:
                    continue
                for kind, chat_id in refs:
                    if kind not in ("group", "friend"):
                        continue
                    chat_key = f"{kind}:{chat_id}"
                    if chat_key not in by_chat:
                        by_chat[chat_key] = {
                            "unique_del_bytes": 0,
                            "shared_del_bytes": 0,
                            "total_del_bytes": 0,
                            "del_files": 0,
                            "is_direct": (kind, chat_id) in direct_chats,
                            "has_forced_shared": False,
                        }
                    chat = by_chat[chat_key]
                    chat["shared_del_bytes" if shared else "unique_del_bytes"] += size
                    chat["total_del_bytes"] += size
                    chat["del_files"] += 1
                    chat["has_forced_shared"] |= shared

        return impact

    def generate_unified_plan(
        self,
        items: list[dict],
        exclude_rels: list[str] | None = None,
        protected_chats: list[str] | None = None,
    ) -> dict:
        if check_qq_running():
            raise ValueError("检测到 QQ 正在运行，生成安全清理计划前请先退出 QQ。")
        if not items:
            raise ValueError("清理计划为空，请先添加至少一项。")

        self.ensure_disk_index()
        needs_chat = bool(protected_chats) or self._unified_plan_needs_chat(items)
        has_legacy_rule = any(it.get("type") == "legacy_unmatched" for it in items)
        if needs_chat:
            self.ensure_chat_index()
            if not self.chat_ready:
                raise ValueError("计划包含会话或孤儿项，请先解锁数据库快照。")
        elif has_legacy_rule and self.get_snapshot_info()["has_snapshot"]:
            self.ensure_chat_index()

        skipped_info: list[str] = []
        with self.lock:
            if protected_chats and not self.chat_ready:
                raise ValueError("保护会话需要先解锁聊天数据库快照。")
            candidates, _, stats = self._resolve_unified_candidates(items, exclude_rels, protected_chats)
            if stats["has_orphans"]:
                snap_file = self.work / "snapshot.json"
                if snap_file.is_file():
                    try:
                        manifest = json.loads(snap_file.read_bytes())
                        for gid in manifest.get("skipped_groups") or []:
                            gname = self.group_meta.get(str(gid), "")
                            skipped_info.append(f"{gname}({gid})" if gname else str(gid))
                    except Exception:
                        pass

        candidates.sort(key=lambda x: (-x["bytes"], -x["mtime"]))
        rows = []
        by_folder = defaultdict(lambda: {"files": 0, "bytes": 0})
        sample = []
        total_bytes = 0
        legacy_count = 0

        for item in candidates:
            try:
                full, _, is_leg = self.resolve_rel_path(item["rel"], strict=False)
            except ValueError:
                continue
            try:
                info = full.lstat()
            except OSError:
                continue
            if is_reparse(info) or not stat.S_ISREG(info.st_mode):
                continue
            size, mtime_ns, dev, ino = file_version(info)
            rows.append((str(full), size, item["md5"] or "", mtime_ns, dev, ino))
            total_bytes += size
            if is_leg:
                legacy_count += 1
            by_folder[item["folder"]]["files"] += 1
            by_folder[item["folder"]]["bytes"] += size
            if len(sample) < 80:
                sample.append({
                    "rel": item["rel"],
                    "path": str(full),
                    "name": item["name"],
                    "folder": item["folder"],
                    "source": item.get("source", "nt"),
                    "bytes": size,
                    "md5": item["md5"] or "",
                    "is_image": item["media_kind"] == "image",
                })

        self.work.mkdir(parents=True, exist_ok=True)
        contents = csv_bytes(PLAN_HEADER, rows)
        csv_path = self.work / "cleanup-plan.csv"
        write_atomic(csv_path, contents)
        permit = {
            "mode": "media-filter",
            "filter_mode": "unified",
            "digest": hashlib.sha256(contents).hexdigest(),
            "ntqq": str(self.ntqq),
            "previewed": True,
        }
        write_atomic(self.work / "cleanup-plan.json", json.dumps(permit).encode("utf-8"))

        protected_cnt = stats["protected_shared_md5s"]
        excluded_count = stats["excluded_count"]
        manual_shared_count = stats["manual_shared_count"]
        forced_shared_md5s = stats["forced_shared_md5s"]
        forced_shared_files = stats["forced_shared_files"]
        forced_shared_bytes = stats["forced_shared_bytes"]
        banner = f"统一清理计划预览：合并了 {len(items)} 条计划项（已自动去重）。"
        if protected_cnt > 0:
            banner += f" 已自动保护 {protected_cnt:,} 个被未选中会话共用的 MD5 文件。"
        if stats["shielded_files"]:
            banner += (
                f' 已按「保护会话」锁定保留 {stats["shielded_files"]:,} 个关联文件'
                f'（涉及 {stats["shielded_md5s"]:,} 个 MD5）。'
            )
        if excluded_count:
            banner += f" 已按单张微调排除保留 {excluded_count:,} 个文件。"
        if legacy_count > 0:
            banner += f" 包含 {legacy_count:,} 个老 QQ 9.x 历史媒体文件（仅清理 Image/Video/Audio，不触碰 Msg3.0.db）。"
        if manual_shared_count > 0:
            banner += f" ⚠️ 注意：你单独勾选的文件中有 {manual_shared_count} 个被多个会话共用，确认删除将一并移除。"
        if forced_shared_files > 0:
            banner += (
                f" ⚠️ 本次计划包含金色强制项，将删除 {forced_shared_files:,} 个跨会话共用文件"
                f"（{forced_shared_bytes:,} 字节，涉及 {forced_shared_md5s:,} 个 MD5）。"
                "删除后其他引用会话中将无法加载这些媒体！"
            )
        banner += " 绝不修改聊天文字数据库。"
        if skipped_info:
            banner += f" ⚠️ 孤儿提醒：原库有 {len(skipped_info)} 个群因坏页未导出（{', '.join(skipped_info)}），请确认不需要该群图片后再删除孤儿项。"

        return {
            "ok": True,
            "plan_kind": "unified",
            "file_count": len(rows),
            "total_bytes": total_bytes,
            "protected_shared_md5s": protected_cnt,
            "forced_shared_md5s": forced_shared_md5s,
            "forced_shared_files": forced_shared_files,
            "forced_shared_bytes": forced_shared_bytes,
            "shielded_files": stats["shielded_files"],
            "shielded_bytes": stats["shielded_bytes"],
            "shielded_md5s": stats["shielded_md5s"],
            "excluded_count": excluded_count,
            "skipped_groups": skipped_info,
            "banner": banner,
            "by_folder": dict(by_folder),
            "sample": sample,
            "csv_path": str(csv_path),
        }

    def generate_media_filter_plan(
        self,
        mode: str,
        months: list[str],
        folders: list[str],
        variant: str = "all",
        month_chats: list[str] | None = None,
        chat_kind: str = "",
        chat_id: str = "",
    ) -> dict:
        if check_qq_running():
            raise ValueError("检测到 QQ 正在运行，生成安全清理计划前请先退出 QQ。")
        if mode not in ("orphans", "months", "chat_months"):
            raise ValueError(f"Unsupported filter mode: {mode}")
        valid_folders = {f for f in folders if f in ALL_FOLDERS}
        if not valid_folders:
            raise ValueError("请至少勾选一个媒体类型（Pic / Video / Emoji / Ptt / File）。")

        self.ensure_disk_index()
        skipped_info = []
        protected_shared_md5s = 0
        month_chats = month_chats or []
        month_set = {m for m in months if m and m != "All"}

        if mode in ("orphans", "chat_months") or month_chats:
            self.ensure_chat_index()
            if not self.chat_ready:
                raise ValueError("请先解锁解密快照，才能执行按会话或孤儿清理。")

        candidates = []
        if mode == "orphans":
            snap_file = self.work / "snapshot.json"
            if snap_file.is_file():
                try:
                    manifest = json.loads(snap_file.read_bytes())
                    for gid in manifest.get("skipped_groups") or []:
                        gname = self.group_meta.get(str(gid), "")
                        skipped_info.append(f"{gname}({gid})" if gname else str(gid))
                except Exception:
                    pass
            for item in self.orphan_files:
                if item["folder"] not in valid_folders:
                    continue
                if month_set and (item["month"] or "未分月") not in month_set:
                    continue
                if variant == "ori" and item["variant"] != "ori":
                    continue
                if variant == "thumb" and not item["variant"].startswith("thumb"):
                    continue
                candidates.append(item)
        elif mode == "chat_months":
            if chat_kind not in ("group", "friend") or not chat_id:
                raise ValueError("缺少会话标识。")
            chat_key = (chat_kind, chat_id)
            with self.lock:
                hashes = self.chat_md5s.get(chat_key, set())
                for h in hashes:
                    refs = self.md5_chats.get(h, set())
                    entries = [
                        e for e in self.by_md5.get(h, ())
                        if e["folder"] in valid_folders
                        and (not month_set or (e["month"] or "未分月") in month_set)
                        and (variant != "ori" or e["variant"] == "ori")
                        and (variant != "thumb" or e["variant"].startswith("thumb"))
                    ]
                    if not entries:
                        continue
                    if len(refs) > 1:
                        protected_shared_md5s += 1
                        continue
                    candidates.extend(entries)
        else:
            if not month_set and not month_chats:
                raise ValueError("请至少选择一个月份或月内会话。")
            mc_by_month: dict[str, set[tuple[str, str]]] = defaultdict(set)
            selected_chats_all: set[tuple[str, str]] = set()
            for tok in month_chats:
                if "|" not in tok:
                    continue
                mp, cp = tok.split("|", 1)
                if ":" not in cp:
                    continue
                ck, cid = cp.split(":", 1)
                mc_by_month[mp].add((ck, cid))
                if ck in ("group", "friend"):
                    selected_chats_all.add((ck, cid))

            seen_rel = set()
            protected_set = set()
            with self.lock:
                for item in self.all_files:
                    if item["folder"] not in valid_folders:
                        continue
                    if variant == "ori" and item["variant"] != "ori":
                        continue
                    if variant == "thumb" and not item["variant"].startswith("thumb"):
                        continue
                    mk = item["month"] or "未分月"
                    include = False
                    if mk in month_set:
                        include = True
                    elif mk in mc_by_month:
                        md5 = item["md5"]
                        refs = self.md5_chats.get(md5) if md5 else None
                        chosen = mc_by_month[mk]
                        if ("orphan", "all") in chosen and not refs:
                            include = True
                        elif refs and (refs & chosen):
                            # Protect MD5 if referenced by any chat outside selected chats in that month
                            if refs <= chosen or refs <= selected_chats_all:
                                include = True
                            else:
                                protected_set.add(md5)
                    if include and item["rel"] not in seen_rel:
                        seen_rel.add(item["rel"])
                        candidates.append(item)
            protected_shared_md5s = len(protected_set)

        rows = []
        by_folder = defaultdict(lambda: {"files": 0, "bytes": 0})
        sample = []
        total_bytes = 0

        candidates.sort(key=lambda x: (-x["bytes"], -x["mtime"]))

        for item in candidates:
            try:
                full, _, _ = self.resolve_rel_path(item["rel"], strict=False)
            except ValueError:
                continue
            try:
                info = full.lstat()
            except OSError:
                continue
            if is_reparse(info) or not stat.S_ISREG(info.st_mode):
                continue
            size, mtime_ns, dev, ino = file_version(info)
            rows.append((str(full), size, item["md5"] or "", mtime_ns, dev, ino))
            total_bytes += size
            by_folder[item["folder"]]["files"] += 1
            by_folder[item["folder"]]["bytes"] += size
            if len(sample) < 80:
                sample.append({
                    "rel": item["rel"],
                    "path": str(full),
                    "name": item["name"],
                    "folder": item["folder"],
                    "bytes": size,
                    "md5": item["md5"] or "",
                    "is_image": item["media_kind"] == "image",
                })

        self.work.mkdir(parents=True, exist_ok=True)
        contents = csv_bytes(PLAN_HEADER, rows)
        csv_path = self.work / "cleanup-plan.csv"
        write_atomic(csv_path, contents)
        permit = {
            "mode": "media-filter",
            "filter_mode": mode,
            "digest": hashlib.sha256(contents).hexdigest(),
            "ntqq": str(self.ntqq),
            "previewed": True,
        }
        write_atomic(self.work / "cleanup-plan.json", json.dumps(permit).encode("utf-8"))

        v_label = {"all": "全部(原图+缩略图)", "ori": "仅原图 Ori", "thumb": "仅缩略图 Thumb"}.get(variant, variant)
        if mode == "orphans":
            banner = "孤儿文件清理预览：以下文件均未被已导出的现存聊天记录引用，删除不会改动聊天文字数据库。"
            if skipped_info:
                banner += f" ⚠️ 注意：原库中有 {len(skipped_info)} 个群因坏页未能导出（{', '.join(skipped_info)}），若你仍需保留该群历史图片，请谨慎确认。"
        elif mode == "chat_months":
            m_label = "、".join(sorted(month_set, reverse=True)[:6]) + (f" 等 {len(month_set)} 个月" if len(month_set) > 6 else "") if month_set else "全部月份"
            banner = f"按会话+月份清理预览：月份 [{m_label}] · 类型 [{', '.join(sorted(valid_folders))}] · [{v_label}]。已自动跳过 {protected_shared_md5s} 个被其他会话共用的 MD5 文件。"
        else:
            parts_desc = []
            if month_set:
                parts_desc.append(f"整月 {len(month_set)} 个")
            if month_chats:
                parts_desc.append(f"月内子会话 {len(month_chats)} 个")
            extra = f" 已自动保护 {protected_shared_md5s} 个跨会话共用 MD5。" if protected_shared_md5s else ""
            banner = f"按月媒体清理预览：{' + '.join(parts_desc)} · 目录 [{', '.join(sorted(valid_folders))}] · [{v_label}]。{extra}只删除磁盘缓存文件，不触碰文字数据库。"

        return {
            "ok": True,
            "plan_kind": mode,
            "file_count": len(rows),
            "total_bytes": total_bytes,
            "protected_shared_md5s": protected_shared_md5s,
            "skipped_groups": skipped_info,
            "banner": banner,
            "by_folder": dict(by_folder),
            "sample": sample,
            "csv_path": str(csv_path),
        }

    def _refresh_after_delete(self, deleted_rels: set[str]) -> bool:
        try:
            if self.apply_subtractive_delete(deleted_rels):
                return True
        except Exception:
            pass
        self.invalidate()
        return False

    def apply_plan_delete(self) -> dict:
        with self._disk_build_lock, self._chat_build_lock, self.lock:
            with self._dedup_lock:
                if self.dedup_job["phase"] == "applying":
                    raise ValueError("硬链接合并正在进行，请完成后再执行删除。")
            return self._apply_plan_delete_locked()

    def _apply_plan_delete_locked(self) -> dict:
        if check_qq_running():
            raise ValueError("检测到 QQ 正在运行，执行物理删除前必须先彻底退出 QQ。")
        meta_path = self.work / "cleanup-plan.json"
        plan_path = self.work / "cleanup-plan.csv"
        if not meta_path.is_file() or not plan_path.is_file():
            raise ValueError("未找到待执行的清理计划，请先生成预览。")
        permit = json.loads(meta_path.read_bytes())

        if permit.get("mode") == "media-filter":
            raw_plan = plan_path.read_bytes()
            if permit.get("ntqq") != str(self.ntqq) or permit.get("digest") != hashlib.sha256(raw_plan).hexdigest():
                raise ValueError("清理计划文件已被修改或目录不匹配，请重新生成预览。")
            if not permit.get("previewed"):
                raise ValueError("请先完成 Dry-Run 预览。")
            rows = list(csv.DictReader(io.StringIO(raw_plan.decode("utf-8-sig"), newline="")))
            nt_root = (self.ntqq / "nt_data").resolve()
            legacy_root = self.legacy_root
            targets = []
            for row in rows:
                p = Path(row["path"])
                base_root = None
                parts = ()
                try:
                    parts = p.relative_to(nt_root).parts
                    if len(parts) >= 2 and ".." not in parts and parts[0] in ALL_FOLDERS:
                        base_root = nt_root
                except ValueError:
                    pass
                if base_root is None:
                    try:
                        parts = p.relative_to(legacy_root).parts
                        if len(parts) >= 2 and ".." not in parts and parts[0] in LEGACY_FOLDER_MAP:
                            base_root = legacy_root
                    except ValueError:
                        pass
                if base_root is None:
                    raise ValueError(f"非法删除路径: {p}")
                for d in (base_root, *reversed(p.parents[: len(parts) - 1])):
                    if is_reparse(d.lstat()):
                        raise ValueError(f"检测到符号链接/重解析点: {d}")
                info = p.lstat()
                ver = [int(row[k]) for k in ("bytes", "mtime_ns", "device", "inode")]
                if is_reparse(info) or not stat.S_ISREG(info.st_mode) or file_version(info) != ver:
                    raise ValueError(f"文件自预览后发生变化，已中止: {p}")
                rel = Path(*parts).as_posix()
                if base_root == legacy_root:
                    rel = LEGACY_PREFIX + rel
                targets.append((p, ver, rel))

            log_path = self.work / "deleted.csv"
            deleted_files = 0
            deleted_bytes = 0
            deleted_rels: set[str] = set()
            meta_path.unlink()
            try:
                with log_path.open("w", encoding="utf-8-sig", newline="") as out:
                    writer = csv.writer(out)
                    writer.writerow(("path", "bytes"))
                    for p, ver, rel in targets:
                        info = p.lstat()
                        if is_reparse(info) or not stat.S_ISREG(info.st_mode) or file_version(info) != ver:
                            raise ValueError(f"文件状态变化，已中止: {p}")
                        p.unlink()
                        deleted_rels.add(rel)
                        writer.writerow((str(p), ver[0]))
                        out.flush()
                        deleted_files += 1
                        deleted_bytes += ver[0]
            finally:
                incremental_updated = self._refresh_after_delete(deleted_rels) if deleted_rels else False
            return {
                "ok": True,
                "deleted_files": deleted_files,
                "deleted_bytes": deleted_bytes,
                "log_path": str(log_path),
                "output": f"Deleted {deleted_files} files.",
                "incremental_updated": incremental_updated,
            }

        cmd = _plan_cmd_prefix() + [
            "--ntqq",
            str(self.ntqq),
            "--work",
            str(self.work),
            "delete",
            "--apply",
        ]
        res = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", errors="replace")
        meta_path.unlink(missing_ok=True)
        if res.returncode != 0:
            # The subprocess may have removed files before reporting an error.
            self._refresh_after_delete(set())
            raise ValueError((res.stderr or res.stdout).strip())

        log_path = self.work / "deleted.csv"
        deleted_files = deleted_bytes = 0
        deleted_rels = set()
        nt_root = (self.ntqq / "nt_data").resolve()
        try:
            with log_path.open("r", encoding="utf-8-sig", newline="") as f:
                for row in csv.DictReader(f):
                    deleted_files += 1
                    deleted_bytes += int(row["bytes"])
                    path = Path(row["path"])
                    try:
                        if path.is_relative_to(nt_root):
                            rel = path.relative_to(nt_root).as_posix()
                        else:
                            rel = LEGACY_PREFIX + path.relative_to(self.legacy_root).as_posix()
                        self.resolve_rel_path(rel)
                        deleted_rels.add(rel)
                    except ValueError:
                        continue
        except (OSError, ValueError, KeyError, csv.Error):
            self._refresh_after_delete(set())
            raise
        incremental_updated = False
        if deleted_files:
            incremental_updated = self._refresh_after_delete(
                deleted_rels if len(deleted_rels) == deleted_files else set()
            )
        return {
            "ok": True,
            "deleted_files": deleted_files,
            "deleted_bytes": deleted_bytes,
            "log_path": str(log_path),
            "output": res.stdout.strip(),
            "incremental_updated": incremental_updated,
        }

    def _set_dedup_progress(self, **kwargs):
        with self._dedup_lock:
            self.dedup_job.update(kwargs)
            started = self.dedup_job.get("started_at") or 0.0
            if started > 0:
                self.dedup_job["elapsed_sec"] = round(max(0.0, time.time() - started), 1)

    def get_dedup_status(self) -> dict:
        with self._dedup_lock:
            out = dict(self.dedup_job)
            started = out.get("started_at") or 0.0
            if out["phase"] in ("scanning", "applying") and started > 0:
                out["elapsed_sec"] = round(max(0.0, time.time() - started), 1)
            return out

    def start_dedup_scan(self, scope: str = "all", folders: list[str] | None = None, min_bytes: int = 4096) -> dict:
        with self._dedup_lock:
            if self.dedup_job.get("phase") in ("scanning", "applying"):
                return {"ok": False, "error": "去重扫描或合并任务正在运行中，请稍候。"}
            self.dedup_plan = None
            self.dedup_job = {
                "phase": "scanning",
                "percent": 1.0,
                "stage_label": "阶段 1/3 · 正在按文件大小筛选重复候选...",
                "detail": "正在准备磁盘媒体索引...",
                "error": None,
                "summary": None,
                "sample_groups": [],
                "plan_digest": "",
                "result": None,
                "started_at": time.time(),
                "elapsed_sec": 0.0,
            }

        valid_folders = {f for f in (folders or ALL_FOLDERS) if f in ALL_FOLDERS} or set(ALL_FOLDERS)
        scope_clean = "nt" if scope == "nt" else "all"
        min_b = max(1, int(min_bytes or 4096))

        def _worker():
            try:
                self.ensure_disk_index()
                with self.lock:
                    indexed_files = self.all_files
                    snapshot_files = list(indexed_files)
                    already_saved = int(self.disk_summary.get("hardlink_saved_bytes", 0))
                    already_merged = int(self.disk_summary.get("hardlink_merged_files", 0))

                # 1. Group by exact file size first, then resolve real Windows lstat (dev, ino, mtime_ns)
                by_sz_raw: dict[int, list[dict]] = defaultdict(list)
                considered_files = 0
                for e in snapshot_files:
                    if scope_clean == "nt" and e.get("source", "nt") != "nt":
                        continue
                    if e["folder"] not in valid_folders:
                        continue
                    sz = e["bytes"]
                    if sz < min_b:
                        continue
                    considered_files += 1
                    by_sz_raw[sz].append(e)

                # Resolve real lstat() only on size-colliding groups so we get accurate Windows (st_dev, st_ino)
                by_dev_size: dict[tuple[int, int], list[tuple[dict, Path, os.stat_result]]] = defaultdict(list)
                already_saved_live = 0
                already_merged_live = 0
                raw_colliding_files = sum(len(v) for v in by_sz_raw.values() if len(v) >= 2)
                stat_done = 0
                for sz, items in by_sz_raw.items():
                    if len(items) < 2:
                        continue
                    seen_ino_sz: set[tuple[int, int]] = set()
                    for e in items:
                        stat_done += 1
                        try:
                            full, _, _ = self.resolve_rel_path(e["rel"], strict=False)
                            lst = full.lstat()
                            if is_reparse(lst) or not stat.S_ISREG(lst.st_mode) or lst.st_size != sz or not lst.st_ino:
                                continue
                            key_di = (lst.st_dev, lst.st_ino)
                            if key_di in seen_ino_sz:
                                already_saved_live += sz
                                already_merged_live += 1
                            else:
                                seen_ino_sz.add(key_di)
                            by_dev_size[(lst.st_dev, sz)].append((e, full, lst))
                        except (OSError, ValueError):
                            continue
                        if stat_done % 1000 == 0 and raw_colliding_files > 0:
                            pct = 1.0 + 7.0 * (stat_done / raw_colliding_files)
                            self._set_dedup_progress(
                                percent=round(min(8.0, pct), 1),
                                detail=f"读取文件元数据 {stat_done:,} / {raw_colliding_files:,}...",
                            )

                already_saved = max(already_saved, already_saved_live)
                already_merged = max(already_merged, already_merged_live)

                size_candidates: list[tuple[int, int, list[tuple[dict, Path, os.stat_result]]]] = []
                total_quick_files = 0
                for (dev, sz), entries in by_dev_size.items():
                    if len({x[2].st_ino for x in entries}) >= 2:
                        size_candidates.append((dev, sz, entries))
                        total_quick_files += len(entries)

                self._set_dedup_progress(
                    percent=8.0,
                    stage_label="阶段 2/3 · 头尾 8KB 快速哈希预筛...",
                    detail=f"共 {considered_files:,} 个文件，筛选出 {len(size_candidates):,} 组同大小候选（{total_quick_files:,} 个文件）",
                )

                # 2. Quick 8KB head+tail blake2b hash
                by_quick: dict[tuple[int, int, bytes], list[tuple[dict, Path, os.stat_result]]] = defaultdict(list)
                done_quick = 0
                total_quick_safe = max(1, total_quick_files)
                for dev, sz, entries in size_candidates:
                    inode_quick: dict[int, bytes | None] = {}
                    for e, full, lst in entries:
                        done_quick += 1
                        ino = lst.st_ino
                        if ino in inode_quick:
                            qh = inode_quick[ino]
                        else:
                            try:
                                with full.open("rb") as f:
                                    head = f.read(8192)
                                    tail = b""
                                    if sz > 16384:
                                        f.seek(sz - 8192)
                                        tail = f.read(8192)
                                qh = hashlib.blake2b(head + tail, digest_size=16).digest()
                            except OSError:
                                qh = None
                            inode_quick[ino] = qh
                        if qh is not None:
                            by_quick[(dev, sz, qh)].append((e, full, lst))
                        if done_quick % 600 == 0:
                            pct = 8.0 + 38.0 * (done_quick / total_quick_safe)
                            self._set_dedup_progress(
                                percent=round(min(46.0, pct), 1),
                                detail=f"快速预筛 {done_quick:,} / {total_quick_files:,} 个候选文件...",
                            )

                quick_candidates: list[tuple[int, int, list[tuple[dict, Path, os.stat_result]]]] = []
                total_sha_files = 0
                for (dev, sz, _qh), entries in by_quick.items():
                    if len({x[2].st_ino for x in entries}) >= 2:
                        quick_candidates.append((dev, sz, entries))
                        total_sha_files += len(entries)

                self._set_dedup_progress(
                    percent=48.0,
                    stage_label="阶段 3/3 · 全文件 SHA-256 逐字节精确校验...",
                    detail=f"共有 {len(quick_candidates):,} 组（{total_sha_files:,} 个文件）通过预筛，正在逐字节校验 SHA-256...",
                )

                # 3. Full SHA-256 verification (100% byte-identical guarantee!)
                by_sha: dict[tuple[int, int, str], list[tuple[dict, Path, os.stat_result]]] = defaultdict(list)
                done_sha = 0
                hashed_bytes = 0
                total_sha_safe = max(1, total_sha_files)
                for dev, sz, entries in quick_candidates:
                    inode_sha: dict[int, str | None] = {}
                    for e, full, lst in entries:
                        done_sha += 1
                        ino = lst.st_ino
                        if ino in inode_sha:
                            dig = inode_sha[ino]
                        else:
                            try:
                                h = hashlib.sha256()
                                with full.open("rb") as f:
                                    while True:
                                        chunk = f.read(262144)
                                        if not chunk:
                                            break
                                        h.update(chunk)
                                dig = h.hexdigest()
                                hashed_bytes += sz
                            except OSError:
                                dig = None
                            inode_sha[ino] = dig
                        if dig is not None:
                            by_sha[(dev, sz, dig)].append((e, full, lst))
                        if done_sha % 200 == 0:
                            pct = 48.0 + 47.0 * (done_sha / total_sha_safe)
                            self._set_dedup_progress(
                                percent=round(min(95.0, pct), 1),
                                detail=f"SHA-256 校验 {done_sha:,} / {total_sha_files:,} 个文件（已读 {hashed_bytes / (1024**3):.2f} GB）...",
                            )

                # 4. Build verified hardlink plan (respecting NTFS 1,023 links/inode limit)
                plan_pairs: list[dict] = []
                group_records: list[dict] = []
                by_folder_waste = defaultdict(lambda: {"copies": 0, "bytes": 0})
                total_waste_bytes = 0
                total_redundant_copies = 0
                total_groups = 0

                def _keep_priority(item_t: tuple[dict, Path, os.stat_result]) -> tuple:
                    e = item_t[0]
                    return (
                        0 if e.get("source", "nt") == "nt" else 1,
                        0 if e.get("variant") in ("ori", "video", "emoji", "file", "ptt") else 1,
                        e["mtime"],
                        e["rel"],
                    )

                for (dev, sz, dig), entries in by_sha.items():
                    by_ino: dict[int, list[tuple[dict, Path, os.stat_result]]] = defaultdict(list)
                    for ent in entries:
                        by_ino[ent[2].st_ino].append(ent)
                    if len(by_ino) < 2:
                        continue

                    ino_clusters = sorted(
                        by_ino.values(),
                        key=lambda cl: (-len(cl), min(_keep_priority(p) for p in cl)),
                    )
                    keep_cluster = ino_clusters[0]
                    keep_e, keep_path, keep_lst = min(keep_cluster, key=_keep_priority)
                    keep_ver = file_version(keep_lst)

                    dup_clusters = ino_clusters[1:]
                    group_dups: list[dict] = []
                    cur_keep_e, cur_keep_path, cur_keep_ver = keep_e, keep_path, keep_ver
                    cur_links = len(keep_cluster)

                    for cl in dup_clusters:
                        if cur_links + len(cl) > 900:
                            cur_keep_e, cur_keep_path, cur_keep_lst = min(cl, key=_keep_priority)
                            cur_keep_ver = file_version(cur_keep_lst)
                            cur_links = len(cl)
                            continue
                        cur_links += len(cl)
                        total_waste_bytes += sz
                        first_e = cl[0][0]
                        by_folder_waste[first_e["folder"]]["bytes"] += sz
                        for dup_e, dup_path, dup_lst in cl:
                            total_redundant_copies += 1
                            by_folder_waste[dup_e["folder"]]["copies"] += 1
                            rec = {
                                "dup_rel": dup_e["rel"],
                                "dup_path": str(dup_path),
                                "dup_ver": file_version(dup_lst),
                                "keep_rel": cur_keep_e["rel"],
                                "keep_path": str(cur_keep_path),
                                "keep_ver": cur_keep_ver,
                                "bytes": sz,
                                "sha256": dig,
                                "folder": dup_e["folder"],
                            }
                            plan_pairs.append(rec)
                            group_dups.append(dup_e)

                    if group_dups:
                        total_groups += 1
                        wasted_here = sz * (len(ino_clusters) - 1)
                        group_records.append({
                            "sha256": dig[:12],
                            "bytes": sz,
                            "copies": len(entries),
                            "distinct_inodes": len(ino_clusters),
                            "redundant_copies": len(group_dups),
                            "wasted_bytes": wasted_here,
                            "keep_rel": keep_e["rel"],
                            "folder": keep_e["folder"],
                            "media_kind": keep_e["media_kind"],
                            "is_image": keep_e["media_kind"] == "image",
                            "sample_dups": [d["rel"] for d in group_dups[:6]],
                        })

                group_records.sort(key=lambda g: (-g["wasted_bytes"], -g["copies"]))
                digest_src = "\n".join(
                    f"{p['dup_rel']}|{p['keep_rel']}|{p['bytes']}|{p['sha256']}"
                    for p in plan_pairs
                )
                plan_digest = hashlib.sha256(digest_src.encode("utf-8")).hexdigest()

                summary = {
                    "scope": scope_clean,
                    "folders": sorted(valid_folders),
                    "min_bytes": min_b,
                    "groups_count": total_groups,
                    "redundant_copies": total_redundant_copies,
                    "saveable_bytes": total_waste_bytes,
                    "already_saved_bytes": already_saved,
                    "already_merged_files": already_merged,
                    "by_folder": dict(by_folder_waste),
                }

                with self.lock, self._dedup_lock:
                    if self.all_files is not indexed_files:
                        raise ValueError("媒体索引已更新，请重新扫描重复文件。")
                    self.dedup_plan = {
                        "digest": plan_digest,
                        "pairs": plan_pairs,
                        "summary": summary,
                    }
                    self._set_dedup_progress(
                        phase="ready",
                        percent=100.0,
                        stage_label="SHA-256 精确校验完成",
                        detail=f"发现 {total_groups:,} 组完全相同文件（{total_redundant_copies:,} 份冗余副本），可无损释放 {total_waste_bytes / (1024**3):.2f} GB",
                        summary=summary,
                        sample_groups=group_records[:60],
                        plan_digest=plan_digest,
                        error=None,
                    )
            except Exception as exc:
                self._set_dedup_progress(
                    phase="error",
                    stage_label="重复文件扫描失败",
                    error=str(exc),
                )

        threading.Thread(target=_worker, daemon=True).start()
        return {"ok": True}

    def start_dedup_apply(self, plan_digest: str) -> dict:
        if check_qq_running():
            return {"ok": False, "error": "检测到 QQ 正在运行，执行 NTFS 硬链接无损合并前请先从托盘彻底退出 QQ。"}
        with self.lock, self._dedup_lock:
            if self.dedup_job.get("phase") in ("scanning", "applying"):
                return {"ok": False, "error": "已有去重任务正在运行中，请稍候。"}
            plan = self.dedup_plan
            if not plan or not plan.get("pairs"):
                return {"ok": False, "error": "未找到待执行的去重预览计划，请先扫描。"}
            if not plan_digest or plan.get("digest") != plan_digest:
                return {"ok": False, "error": "去重计划已过期或不匹配，请重新扫描预览。"}
            pairs = list(plan["pairs"])
            self.dedup_job.update({
                "phase": "applying",
                "percent": 1.0,
                "stage_label": "正在执行 NTFS 硬链接无损合并...",
                "detail": f"准备合并 {len(pairs):,} 份冗余副本（原子替换，零数据丢失风险）...",
                "error": None,
                "result": None,
                "started_at": time.time(),
                "elapsed_sec": 0.0,
            })

        def _apply_worker():
            merged_files = 0
            freed_bytes = 0
            skipped_changed = 0
            skipped_locked = 0
            merged_inodes: set[tuple[int, int]] = set()
            log_path = self.work / "dedup-hardlink.csv"
            total_pairs = max(1, len(pairs))
            try:
                self.work.mkdir(parents=True, exist_ok=True)
                with log_path.open("w", encoding="utf-8-sig", newline="") as out_f:
                    writer = csv.writer(out_f)
                    writer.writerow(("status", "dup_path", "keep_path", "bytes", "sha256"))

                    for idx, rec in enumerate(pairs, 1):
                        if idx % 200 == 0 or idx == len(pairs):
                            pct = round(1.0 + 96.0 * (idx / total_pairs), 1)
                            self._set_dedup_progress(
                                percent=min(97.0, pct),
                                detail=f"已无损合并 {merged_files:,} / {len(pairs):,} 份 · 释放 {freed_bytes / (1024**3):.2f} GB",
                            )

                        try:
                            keep_p, keep_root, _ = self.resolve_rel_path(rec["keep_rel"], strict=True)
                            dup_p, dup_root, _ = self.resolve_rel_path(rec["dup_rel"], strict=True)
                        except (ValueError, FileNotFoundError):
                            skipped_changed += 1
                            continue

                        # Reparse-point safety check on full path chain
                        try:
                            keep_parts = keep_p.relative_to(keep_root).parts
                            dup_parts = dup_p.relative_to(dup_root).parts
                            if any(is_reparse(d.lstat()) for d in (keep_root, *reversed(keep_p.parents[: len(keep_parts) - 1]))):
                                skipped_changed += 1
                                continue
                            if any(is_reparse(d.lstat()) for d in (dup_root, *reversed(dup_p.parents[: len(dup_parts) - 1]))):
                                skipped_changed += 1
                                continue
                            keep_st = keep_p.lstat()
                            dup_st = dup_p.lstat()
                        except OSError:
                            skipped_changed += 1
                            continue

                        if (
                            is_reparse(keep_st) or not stat.S_ISREG(keep_st.st_mode)
                            or is_reparse(dup_st) or not stat.S_ISREG(dup_st.st_mode)
                        ):
                            skipped_changed += 1
                            continue
                        if file_version(keep_st) != rec["keep_ver"] or file_version(dup_st) != rec["dup_ver"]:
                            skipped_changed += 1
                            continue
                        if keep_st.st_dev != dup_st.st_dev or keep_st.st_ino == dup_st.st_ino:
                            skipped_changed += 1
                            continue

                        tmp_link = dup_p.parent / f".qqnt_hl_{secrets.token_hex(6)}.tmp"
                        try:
                            os.link(keep_p, tmp_link)
                        except OSError as exc:
                            tmp_link.unlink(missing_ok=True)
                            # On first failure, check if filesystem doesn't support hardlinks (FAT32/exFAT)
                            winerr = getattr(exc, "winerror", None)
                            if merged_files == 0 and winerr in (1, 50, 1142, 17):
                                raise ValueError(f"当前磁盘分区不支持 NTFS 硬链接（错误码 {winerr}），未改动任何文件。") from exc
                            skipped_locked += 1
                            writer.writerow(("skip_link_err", str(dup_p), str(keep_p), rec["bytes"], rec["sha256"]))
                            continue

                        try:
                            os.replace(tmp_link, dup_p)
                        except OSError:
                            tmp_link.unlink(missing_ok=True)
                            skipped_locked += 1
                            writer.writerow(("skip_replace_err", str(dup_p), str(keep_p), rec["bytes"], rec["sha256"]))
                            continue

                        merged_files += 1
                        old_ino_key = (dup_st.st_dev, dup_st.st_ino)
                        if old_ino_key not in merged_inodes:
                            merged_inodes.add(old_ino_key)
                            freed_bytes += rec["bytes"]
                        writer.writerow(("linked", str(dup_p), str(keep_p), rec["bytes"], rec["sha256"]))

                with self._dedup_lock:
                    self.dedup_plan = None
                self.invalidate()
                self.start_warmup_async()

                res = {
                    "ok": True,
                    "merged_files": merged_files,
                    "freed_bytes": freed_bytes,
                    "skipped_changed": skipped_changed,
                    "skipped_locked": skipped_locked,
                    "log_path": str(log_path),
                }
                self._set_dedup_progress(
                    phase="done",
                    percent=100.0,
                    stage_label="NTFS 硬链接无损合并完成",
                    detail=f"成功合并 {merged_files:,} 份副本，无损释放 {freed_bytes / (1024**3):.2f} GB（跳过变化 {skipped_changed} / 占用 {skipped_locked}）",
                    result=res,
                    error=None,
                )
            except Exception as exc:
                self._set_dedup_progress(
                    phase="error",
                    stage_label="硬链接合并中止",
                    error=str(exc),
                )

        threading.Thread(target=_apply_worker, daemon=True).start()
        return {"ok": True}

    def get_storage_audit(self, force: bool = False) -> dict:
        """Audit the full QQ account directory and explain differences vs Web UI managed totals."""
        self.ensure_disk_index()
        with self.lock:
            if self.storage_audit_cache is not None and not force:
                return dict(self.storage_audit_cache)
            indexed_files = self.all_files
            include_legacy = self.include_legacy
            managed_logical = int(self.disk_summary.get("total_bytes", 0))
            managed_physical = int(self.disk_summary.get("physical_bytes", managed_logical))
            hardlink_saved = int(self.disk_summary.get("hardlink_saved_bytes", 0))
            hardlink_merged = int(self.disk_summary.get("hardlink_merged_files", 0))
            account_root = self.ntqq.parent

        raw_unmanaged: list[tuple[str, Path, int, int, bool]] = []
        explorer_total_bytes = 0
        explorer_total_files = 0
        managed_scan_bytes = 0

        try:
            with os.scandir(str(account_root)) as top_it:
                for entry in top_it:
                    p = Path(entry.path)
                    try:
                        st = entry.stat(follow_symlinks=False)
                    except OSError:
                        continue
                    if is_reparse(st):
                        continue
                    name = entry.name
                    if stat.S_ISREG(st.st_mode):
                        explorer_total_bytes += st.st_size
                        explorer_total_files += 1
                        raw_unmanaged.append((name, p, st.st_size, 1, False))
                        continue
                    if not stat.S_ISDIR(st.st_mode):
                        continue
                    if name.lower() == "nt_qq":
                        with os.scandir(str(p)) as nt_it:
                            for sub in nt_it:
                                sp = Path(sub.path)
                                if sub.name.lower() == "nt_data" and sub.is_dir(follow_symlinks=False):
                                    with os.scandir(str(sp)) as nd_it:
                                        for nd in nd_it:
                                            np = Path(nd.path)
                                            nb, nf = _dir_walk_sum(np)
                                            explorer_total_bytes += nb
                                            explorer_total_files += nf
                                            if nd.name in ALL_FOLDERS:
                                                managed_scan_bytes += nb
                                            else:
                                                raw_unmanaged.append((f"nt_qq/nt_data/{nd.name}", np, nb, nf, nd.is_dir(follow_symlinks=False)))
                                else:
                                    sb, sf = _dir_walk_sum(sp)
                                    explorer_total_bytes += sb
                                    explorer_total_files += sf
                                    raw_unmanaged.append((f"nt_qq/{sub.name}", sp, sb, sf, sub.is_dir(follow_symlinks=False)))
                    else:
                        b, f = _dir_walk_sum(p)
                        explorer_total_bytes += b
                        explorer_total_files += f
                        if include_legacy and name in LEGACY_FOLDER_MAP:
                            managed_scan_bytes += b
                        else:
                            raw_unmanaged.append((name, p, b, f, True))
        except OSError:
            pass

        items = []
        small_bytes = 0
        small_files = 0
        raw_unmanaged.sort(key=lambda x: -x[2])
        for rel_k, full_p, b, f_cnt, is_d in raw_unmanaged:
            if b <= 0:
                continue
            if b < 2 * 1024 * 1024 and len(items) >= 12:
                small_bytes += b
                small_files += f_cnt
                continue
            label, desc, risk, risk_label = _classify_unmanaged_entry(rel_k, is_d, include_legacy)
            items.append({
                "path": rel_k,
                "full_path": str(full_p),
                "bytes": b,
                "files": f_cnt,
                "label": label,
                "desc": desc,
                "risk": risk,
                "risk_label": risk_label,
            })

        if small_bytes > 0:
            items.append({
                "path": "(其他小文件与子目录)",
                "full_path": str(account_root),
                "bytes": small_bytes,
                "files": small_files,
                "label": "零散小文件 / 辅助配置",
                "desc": "多个体积小于 2 MB 的小目录、配置与索引文件汇总",
                "risk": "optional",
                "risk_label": "🟢 无需专门处理",
            })

        unmanaged_bytes = sum(x["bytes"] for x in items)
        ui_display_bytes = managed_physical if hardlink_saved > 0 else managed_logical
        explorer_physical_approx = max(0, explorer_total_bytes - hardlink_saved)

        reasons: list[str] = []
        if unmanaged_bytes > 0:
            reasons.append(
                f"有 {unmanaged_bytes / (1024**3):.2f} GB 属于非聊天媒体目录（如核心数据库 nt_db、手动接收的 FileRecv、临时缓存 nt_temp、日志 log 等），工具为防误删默认不纳入媒体清理范围。"
            )
        if not include_legacy and any(x["risk"] == "toggle" for x in items):
            leg_off_b = sum(x["bytes"] for x in items if x["risk"] == "toggle")
            reasons.append(
                f"其中 {leg_off_b / (1024**3):.2f} GB 是老 QQ 9.x 的 Image/Video/Audio，当前顶部「含老 QQ 9.x」开关已关闭，打开后即可纳入管理。"
            )
        if hardlink_saved > 0:
            reasons.append(
                f"你已执行过 NTFS 硬链接无损去重，共省下 {hardlink_saved / (1024**3):.2f} GB 物理空间。本页面顶部显示的是真实物理占盘大小，而 Windows 资源管理器「属性 → 大小」仍按逻辑副本累加（重复计算了这 {hardlink_saved / (1024**3):.2f} GB），请以磁盘可用空间变化或属性页「占用空间」为准。"
            )
        if not reasons:
            reasons.append("当前账号目录中的绝大部分空间均已纳入本工具管理。")

        result = {
            "account_root": str(account_root),
            "explorer_logical_bytes": explorer_total_bytes,
            "explorer_physical_bytes": explorer_physical_approx,
            "explorer_total_files": explorer_total_files,
            "ui_display_bytes": ui_display_bytes,
            "managed_logical_bytes": managed_logical,
            "managed_physical_bytes": managed_physical,
            "hardlink_saved_bytes": hardlink_saved,
            "hardlink_merged_files": hardlink_merged,
            "unmanaged_bytes": unmanaged_bytes,
            "diff_vs_explorer_bytes": max(0, explorer_total_bytes - ui_display_bytes),
            "include_legacy": include_legacy,
            "reasons": reasons,
            "items": items,
        }
        with self.lock:
            if self.all_files is indexed_files:
                self.storage_audit_cache = result
        return dict(result)

    def _load_user_config(self) -> dict:
        cfg_p = _user_app_data_dir() / "config.json"
        if cfg_p.is_file():
            try:
                data = json.loads(cfg_p.read_text(encoding="utf-8-sig"))
                if isinstance(data, dict):
                    return data
            except Exception:
                pass
        return {}

    def _save_user_config(self, cfg: dict):
        cfg_p = _user_app_data_dir() / "config.json"
        cfg_p.parent.mkdir(parents=True, exist_ok=True)
        write_atomic(cfg_p, json.dumps(cfg, ensure_ascii=False, indent=2).encode("utf-8"))

    @staticmethod
    def _safe_disk_free(path: Path) -> int:
        cur = path
        for _ in range(16):
            try:
                if cur.exists():
                    return int(shutil.disk_usage(str(cur)).free)
            except OSError:
                pass
            if cur.parent == cur:
                break
            cur = cur.parent
        return 0

    def _estimate_snapshot_bytes(self) -> int:
        nt_db = self.ntqq / "nt_db"
        total = 0
        for base in ("nt_msg.db", "group_info.db", "profile_info.db"):
            for suf in ("", "-wal", "-journal"):
                p = nt_db / f"{base}{suf}"
                try:
                    if p.is_file():
                        total += p.stat().st_size
                except OSError:
                    pass
        # Decrypted SQLite export is typically ~0.85x-1.05x of encrypted db+wal size; provide conservative ~1.0x estimate
        return total

    def _validate_work_dir(self, cand: Path) -> Path:
        if not cand.is_absolute():
            raise ValueError(r"工作目录必须是绝对路径（例如 D:\QQNT-Work）。")
        resolved = cand.resolve()
        if resolved == Path(resolved.anchor):
            raise ValueError("请选择专用子文件夹，不能直接使用磁盘根目录。")
        acct_root = self.ntqq.parent.resolve()
        if resolved.is_relative_to(acct_root) or acct_root.is_relative_to(resolved):
            raise ValueError("工作目录不能位于 QQ 账号数据目录内，也不能包含该目录。")
        if os.name == "nt":
            win_dir = Path(os.environ.get("WINDIR", r"C:\Windows")).resolve()
            if resolved.is_relative_to(win_dir) or win_dir.is_relative_to(resolved):
                raise ValueError("不能使用 Windows 系统目录。")
        return resolved

    def get_work_info(self) -> dict:
        cfg = self._load_user_config()
        acct_key = _account_work_key(self.ntqq)
        user_data = _user_app_data_dir()
        default_user_work = (user_data / "work" / acct_key).resolve()
        exe_dir_work = (APP_DIR / "work" / acct_key).resolve()
        cur_work = self.work.resolve()
        active_snap_name = _snapshot_name(cur_work)

        snapshot_bytes = stale_snapshot_bytes = snapshot_dirs_count = stale_snapshot_count = 0
        plan_cache_bytes = audit_logs_bytes = current_work_bytes = 0
        for path, info in _work_entries(cur_work):
            is_dir = stat.S_ISDIR(info.st_mode)
            size = _dir_walk_sum(path)[0] if is_dir else info.st_size
            current_work_bytes += size
            name = path.name.lower()
            if is_dir and name.startswith("snapshot-"):
                snapshot_bytes += size
                snapshot_dirs_count += 1
                if os.path.normcase(path.name) != active_snap_name:
                    stale_snapshot_bytes += size
                    stale_snapshot_count += 1
            elif stat.S_ISREG(info.st_mode) and name in WORK_PLAN_FILES:
                plan_cache_bytes += size
            elif stat.S_ISREG(info.st_mode) and name in WORK_AUDIT_FILES:
                audit_logs_bytes += size

        est_snap = self._estimate_snapshot_bytes()
        work_configured = bool(cfg.get("work_dir_confirmed"))

        return {
            "work": str(cur_work),
            "account_name": self.ntqq.parent.name or self.ntqq.name,
            "work_configured": work_configured,
            "default_user_work": str(default_user_work),
            "exe_dir_work": str(exe_dir_work),
            "is_default_user": cur_work == default_user_work,
            "is_exe_dir": cur_work == exe_dir_work,
            "estimated_snapshot_bytes": est_snap,
            "current_work_bytes": current_work_bytes,
            "snapshot_bytes": snapshot_bytes,
            "stale_snapshot_bytes": stale_snapshot_bytes,
            "active_snapshot_bytes": snapshot_bytes - stale_snapshot_bytes,
            "snapshot_dirs_count": snapshot_dirs_count,
            "stale_snapshot_count": stale_snapshot_count,
            "plan_cache_bytes": plan_cache_bytes,
            "audit_logs_bytes": audit_logs_bytes,
            "active_snapshot_dir": active_snap_name,
            "free_bytes_current": self._safe_disk_free(cur_work),
            "free_bytes_default": self._safe_disk_free(default_user_work),
            "free_bytes_exe": self._safe_disk_free(exe_dir_work),
        }

    def _check_work_idle(self):
        if self.analyze_job.get("running"):
            raise ValueError("数据库分析正在运行，请等待完成后再操作工作目录。")
        if self.dedup_job.get("phase") in ("scanning", "applying"):
            raise ValueError("无损去重正在运行，请等待完成后再操作工作目录。")

    @contextmanager
    def _lock_chat_for_work_change(self):
        if not self._chat_build_lock.acquire(timeout=0.5):
            raise ValueError("后台正在对齐聊天数据库，请稍等片刻后重试。")
        try:
            yield
        finally:
            self._chat_build_lock.release()

    def _prepare_work_config(self, target: Path) -> dict:
        target.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryFile(dir=target):
            pass
        cfg = self._load_user_config()
        accounts = cfg.get("accounts") if isinstance(cfg.get("accounts"), dict) else {}
        accounts[str(self.ntqq)] = {"work": str(target)}
        cfg.update(ntqq=str(self.ntqq), work=str(target), accounts=accounts, work_dir_confirmed=True)
        cfg.setdefault("sqlcipher", str(self.sqlcipher))
        return cfg

    def _with_work_info(self, result: dict, work: Path) -> dict:
        result["work"] = str(work)
        try:
            result["work_info"] = self.get_work_info()
        except OSError:
            result["work_info"] = None
        return result

    def set_work_dir(self, path_str: str, migrate: bool = True) -> dict:
        raw = path_str.strip()
        if len(raw) >= 2 and raw[0] == raw[-1] and raw[0] in ('"', "'"):
            raw = raw[1:-1]
        target = self._validate_work_dir(Path(raw))
        with self.lock, self._dedup_lock:
            same_work = self.work.resolve() == target
            if same_work:
                self._check_work_idle()
                target = self._validate_work_dir(target)
                self._save_user_config(self._prepare_work_config(target))

        result = {"ok": True, "changed": False, "migrated_bytes": 0, "failed_items": []}
        if not same_work:
            result = self._change_work_dir(target, migrate, result)
        return self._with_work_info(result, target)

    def _change_work_dir(self, target: Path, migrate: bool, result: dict) -> dict:
        with self._lock_chat_for_work_change(), self.lock, self._dedup_lock:
            self._check_work_idle()
            target = self._validate_work_dir(target)
            old_work = self.work.resolve()
            if old_work == target:
                self._save_user_config(self._prepare_work_config(target))
                return result
            if target.is_relative_to(old_work) or old_work.is_relative_to(target):
                raise ValueError("新旧工作目录不能互相包含。")
            cfg = self._prepare_work_config(target)

            entries = []
            if migrate:
                for src, info in _work_entries(old_work):
                    name = src.name.lower()
                    if stat.S_ISDIR(info.st_mode) and name.startswith("snapshot-"):
                        entries.append((src, True, _dir_walk_sum(src)[0]))
                    elif stat.S_ISREG(info.st_mode) and name in (*WORK_PLAN_FILES, *WORK_AUDIT_FILES):
                        entries.append((src, False, info.st_size))

            for src, _, _ in entries:
                dst = target / src.name
                if os.path.lexists(dst):
                    raise ValueError(f"目标目录已存在 {src.name}，请选择其他目录或取消迁移。")
            if entries and any(name.lower() in WORK_PLAN_FILES or name.lower().startswith("snapshot-")
                               for name in os.listdir(target)):
                raise ValueError("目标目录已有快照或计划缓存，请选择其他目录或取消迁移。")

            copied = []
            try:
                if entries:
                    with tempfile.TemporaryDirectory(prefix=".work-migration-", dir=target) as staging:
                        for src, directory, _ in entries:
                            staged = Path(staging) / src.name
                            if directory:
                                shutil.copytree(src, staged, ignore=lambda folder, names: [
                                    name for name in names if is_reparse((Path(folder) / name).lstat())
                                ])
                            else:
                                shutil.copy2(src, staged)
                            dst = target / src.name
                            if os.path.lexists(dst):
                                raise ValueError(f"目标目录已存在 {src.name}。")
                            staged.rename(dst)
                            copied.append((dst, directory))

                if _snapshot_name(old_work) and (target / "snapshot.json").is_file() and entries:
                    try:
                        folder, manifest = snapshot(argparse.Namespace(ntqq=self.ntqq, work=old_work))
                    except (OSError, ValueError, KeyError):
                        pass
                    else:
                        new_folder = target / folder.name
                        updated = {**manifest, "plaintext": {
                            name: file_version((new_folder / f"{name}.plain.db").stat())
                            for name in plan_by_chat.DATABASES
                        }}
                        write_atomic(target / "snapshot.json", json.dumps(updated).encode("utf-8"))
                        permit_path = target / "cleanup-plan.json"
                        if permit_path.is_file():
                            try:
                                permit = json.loads(permit_path.read_bytes())
                            except ValueError:
                                permit = None
                            if isinstance(permit, dict) and permit.get("snapshot") == manifest:
                                permit["snapshot"] = updated
                                write_atomic(permit_path, json.dumps(permit).encode("utf-8"))
                self._save_user_config(cfg)
            except BaseException:
                for dst, directory in reversed(copied):
                    if directory:
                        shutil.rmtree(dst, ignore_errors=True)
                    else:
                        dst.unlink(missing_ok=True)
                raise

            failed_items = []
            for src, directory, _ in entries:
                try:
                    shutil.rmtree(src) if directory else src.unlink()
                except OSError:
                    failed_items.append(src.name)

            self.work = target
            self.invalidate_chat_index()
            self.dedup_plan = None
            self.dedup_job.update({"phase": "idle", "percent": 0.0, "summary": None,
                                   "sample_groups": [], "plan_digest": "", "result": None, "error": None})
            result.update(changed=True, migrated_bytes=sum(size for _, _, size in entries), failed_items=failed_items)
            return result

    def clean_work_dir(self, mode: str = "snapshots") -> dict:
        if mode not in ("stale_only", "snapshots", "all"):
            raise ValueError("无效的清理模式。")

        chat_lock = nullcontext() if mode == "stale_only" else self._lock_chat_for_work_change()
        with chat_lock, self.lock, self._dedup_lock:
            self._check_work_idle()
            cur_work = self._validate_work_dir(self.work)
            active_snap_name = _snapshot_name(cur_work)
            candidates = []
            for path, info in _work_entries(cur_work):
                name = path.name.lower()
                if stat.S_ISDIR(info.st_mode) and name.startswith("snapshot-"):
                    if mode != "stale_only" or os.path.normcase(path.name) != active_snap_name:
                        candidates.append((path, True, _dir_walk_sum(path)[0]))
                elif stat.S_ISREG(info.st_mode) and mode != "stale_only":
                    if name in WORK_PLAN_FILES or (mode == "all" and name in WORK_AUDIT_FILES):
                        candidates.append((path, False, info.st_size))

            freed_bytes = removed_items = 0
            cleared_active_snapshot = False
            failed_items = []
            for path, directory, size in candidates:
                try:
                    shutil.rmtree(path) if directory else path.unlink()
                except OSError:
                    failed_items.append(path.name)
                    if directory:
                        freed_bytes += max(0, size - _dir_walk_sum(path)[0])
                else:
                    freed_bytes += size
                    removed_items += 1
                    if path.name.lower() == "snapshot.json" or os.path.normcase(path.name) == active_snap_name:
                        cleared_active_snapshot = True

            if mode != "stale_only":
                self.invalidate_chat_index()

            result = {
                "ok": True,
                "mode": mode,
                "freed_bytes": freed_bytes,
                "removed_items": removed_items,
                "failed_items": failed_items,
                "cleared_active_snapshot": cleared_active_snapshot,
            }
        return self._with_work_info(result, cur_work)

    def open_work_dir(self) -> dict:
        cur_work = self.work.resolve()
        cur_work.mkdir(parents=True, exist_ok=True)
        if os.name == "nt":
            os.startfile(str(cur_work))
        return {"ok": True, "work": str(cur_work)}

    def list_accounts(self) -> list[dict]:
        """Discover all available QQNT accounts on this machine (siblings, standard dirs, and saved custom paths)."""
        cfg = self._load_user_config()
        saved_accounts = cfg.get("accounts") if isinstance(cfg.get("accounts"), dict) else {}
        extra_roots: list[Path] = []
        try:
            # Sibling accounts next to the current account (e.g. Tencent Files\*)
            extra_roots.append(self.ntqq.parent.parent)
        except Exception:
            pass

        found = _discover_ntqq_dirs(extra_roots=extra_roots)
        seen = {str(p).lower(): p for p in found}
        # Include current active account and any saved custom account paths
        for raw_p in [str(self.ntqq), *saved_accounts.keys()]:
            try:
                p = Path(raw_p).resolve()
                if (p / "nt_data").is_dir():
                    seen.setdefault(str(p).lower(), p)
            except OSError:
                continue

        cur_key = str(self.ntqq.resolve()).lower()
        user_data = _user_app_data_dir()
        rows = []
        for k, nt_p in sorted(seen.items(), key=lambda kv: (kv[0] != cur_key, kv[1].parent.name)):
            acct_name = nt_p.parent.name or nt_p.name
            if k == cur_key:
                wk = self.work
            else:
                saved_info = saved_accounts.get(str(nt_p)) or saved_accounts.get(k) or {}
                if isinstance(saved_info, dict) and saved_info.get("work"):
                    wk = Path(saved_info["work"])
                elif cfg.get("ntqq") and str(Path(cfg["ntqq"]).resolve()).lower() == k and cfg.get("work"):
                    wk = Path(cfg["work"])
                else:
                    wk = user_data / "work" / _account_work_key(nt_p)

            has_snap = False
            try:
                snap_p = wk / "snapshot.json"
                if snap_p.is_file():
                    m = json.loads(snap_p.read_bytes())
                    has_snap = str(Path(m.get("ntqq", "")).resolve()).lower() == k
            except Exception:
                has_snap = False

            has_legacy = False
            for ld in LEGACY_FOLDER_MAP:
                if (nt_p.parent / ld).is_dir():
                    has_legacy = True
                    break

            rows.append({
                "account": acct_name,
                "ntqq": str(nt_p),
                "work": str(wk),
                "is_active": k == cur_key,
                "has_snapshot": has_snap,
                "has_legacy": has_legacy,
            })
        return rows

    def switch_account(self, ntqq_str: str) -> dict:
        raw = str(ntqq_str or "").strip().strip('"').strip("'")
        if not raw:
            raise ValueError("请提供有效的 nt_qq 目录路径。")
        cand = Path(raw)
        # Allow user to paste either ...\Tencent Files\<QQ> OR ...\Tencent Files\<QQ>\nt_qq
        if (cand / "nt_qq" / "nt_data").is_dir():
            cand = cand / "nt_qq"
        if not (cand / "nt_data").is_dir():
            raise ValueError(f"目录无效（未找到 nt_data 子目录）：{cand}")
        cand = cand.resolve()

        with self.lock, self._dedup_lock:
            if self.analyze_job.get("running"):
                raise ValueError("当前有数据库解密分析任务正在运行，请等待完成后再切换账号。")
            if self.dedup_job.get("phase") in ("scanning", "applying"):
                raise ValueError("当前有无损去重任务正在运行，请等待完成后再切换账号。")

            cfg = self._load_user_config()
            saved_accounts = cfg.get("accounts") if isinstance(cfg.get("accounts"), dict) else {}
            # Remember current account's work directory before switching
            saved_accounts[str(self.ntqq)] = {"work": str(self.work)}

            cand_str = str(cand)
            cand_lower = cand_str.lower()
            target_work: Path | None = None
            for sk, sval in saved_accounts.items():
                if str(sk).lower() == cand_lower and isinstance(sval, dict) and sval.get("work"):
                    target_work = Path(sval["work"])
                    break
            if target_work is None:
                # Also check repo local.config.json if it matches the target account
                for lc in (APP_DIR / "local.config.json", APP_DIR.parent / "local.config.json"):
                    if lc.is_file():
                        try:
                            ldata = json.loads(lc.read_text(encoding="utf-8-sig"))
                            if ldata.get("ntqq") and str(Path(ldata["ntqq"]).resolve()).lower() == cand_lower and ldata.get("work"):
                                target_work = Path(ldata["work"])
                                break
                        except Exception:
                            pass
            if target_work is None:
                target_work = _user_app_data_dir() / "work" / _account_work_key(cand)

            target_work = target_work.resolve()
            saved_accounts[cand_str] = {"work": str(target_work)}
            cfg["ntqq"] = cand_str
            cfg["work"] = str(target_work)
            cfg["accounts"] = saved_accounts
            self._save_user_config(cfg)

            self.ntqq = cand
            self.legacy_root = cand.parent.resolve()
            self.work = target_work
            self.dedup_plan = None
            self.dedup_job.update({
                "phase": "idle",
                "percent": 0.0,
                "stage_label": "",
                "detail": "",
                "error": None,
                "summary": None,
                "sample_groups": [],
                "plan_digest": "",
                "result": None,
            })
            self.invalidate()
        return {
            "ok": True,
            "account": cand.parent.name or cand.name,
            "ntqq": str(cand),
            "work": str(target_work),
        }


class _ThumbCache:
    """Bounded thread-safe LRU cache for thumbnails and decoded audio."""

    def __init__(self, max_items: int = 800, max_bytes: int = 48 * 1024 * 1024, max_item_bytes: int | None = None):
        self.max_items = max_items
        self.max_bytes = max_bytes
        self.max_item_bytes = max_item_bytes if max_item_bytes is not None else max_bytes // 4
        self._lock = threading.Lock()
        self._data: OrderedDict[tuple, tuple] = OrderedDict()
        self._total_bytes = 0

    def get(self, key: tuple):
        with self._lock:
            val = self._data.get(key)
            if val is not None:
                self._data.move_to_end(key)
            return val

    def put(self, key: tuple, value: tuple):
        size = len(value[1])
        if size > self.max_item_bytes:
            return
        with self._lock:
            old = self._data.pop(key, None)
            if old is not None:
                self._total_bytes -= len(old[1])
            self._data[key] = value
            self._total_bytes += size
            while len(self._data) > self.max_items or self._total_bytes > self.max_bytes:
                _, evicted = self._data.popitem(last=False)
                self._total_bytes -= len(evicted[1])


def _encode_pil_jpeg(im, max_dim: int = 360, quality: int = 80) -> bytes:
    if im.mode in ("RGBA", "LA") or (im.mode == "P" and "transparency" in im.info):
        rgba = im.convert("RGBA")
        bg = Image.new("RGB", rgba.size, (28, 28, 32))
        bg.paste(rgba, mask=rgba.split()[-1])
        im = bg
    elif im.mode != "RGB":
        im = im.convert("RGB")
    resample = getattr(getattr(Image, "Resampling", Image), "LANCZOS", Image.BICUBIC)
    im.thumbnail((max_dim, max_dim), resample)
    buf = io.BytesIO()
    im.save(buf, format="JPEG", quality=quality, optimize=True)
    return buf.getvalue()


def build_image_thumbnail(candidate: Path, info: os.stat_result, cache: _ThumbCache) -> tuple[str, bytes] | None:
    """Return (content_type, jpeg_bytes) for large/animated images, or None to serve raw."""
    if not HAS_PIL:
        return None
    ext = candidate.suffix.lower()
    if ext not in IMAGE_EXTS:
        real_ext, _ = sniff_image_format(candidate)
        if not real_ext:
            return None
        ext = real_ext
    # Small static images are already fast to serve directly
    if ext != ".gif" and info.st_size <= 140 * 1024:
        return None

    key = ("img", str(candidate), info.st_size, info.st_mtime_ns)
    cached = cache.get(key)
    if cached is not None:
        return cached

    try:
        with Image.open(candidate) as im:
            if getattr(im, "is_animated", False):
                im.seek(0)
            im.load()
            try:
                im = ImageOps.exif_transpose(im)
            except Exception:
                pass
            if im.width <= 380 and im.height <= 380 and ext != ".gif" and info.st_size <= 220 * 1024:
                return None
            out = ("image/jpeg", _encode_pil_jpeg(im, 360, 80))
            cache.put(key, out)
            return out
    except Exception:
        return None


def _find_video_sibling_thumb(candidate: Path, allowed_root: Path) -> Path | None:
    """Locate pre-generated video cover in QQNT (Video/<month>/Thumb/<md5>_0.png) or QQ9 (Video/<MD5>.png)."""
    stem = candidate.stem
    search_dirs = []
    thumb_dir = candidate.parent.parent / "Thumb"
    if thumb_dir.is_dir():
        search_dirs.append(thumb_dir)
    if candidate.parent.is_dir():
        search_dirs.append(candidate.parent)
    for d in search_dirs:
        for name in (f"{stem}_0.png", f"{stem}_0.jpg", f"{stem}.png", f"{stem}.jpg", f"{stem}_0.webp", f"{stem}.webp"):
            p = d / name
            try:
                resolved = p.resolve(strict=True)
                if resolved == candidate or not resolved.is_relative_to(allowed_root):
                    continue
                st = resolved.lstat()
                if not is_reparse(st) and stat.S_ISREG(st.st_mode) and st.st_size > 0:
                    return resolved
            except OSError:
                continue
    return None


def build_video_thumbnail(
    candidate: Path,
    nt_data_root: Path,
    info: os.stat_result,
    cache: _ThumbCache,
) -> tuple[str, bytes] | None:
    """Return (content_type, jpeg_bytes) cover image for a video file."""
    key = ("vid", str(candidate), info.st_size, info.st_mtime_ns)
    cached = cache.get(key)
    if cached is not None:
        return cached

    # 1. Fast path: QQNT already stores Video/<month>/Thumb/<md5>_0.png next to Ori/<md5>.mp4
    sibling = _find_video_sibling_thumb(candidate, nt_data_root)
    if sibling is not None:
        try:
            if HAS_PIL:
                with Image.open(sibling) as im:
                    im.load()
                    out = ("image/jpeg", _encode_pil_jpeg(im, 420, 82))
            else:
                ctype = mimetypes.guess_type(sibling.name)[0] or "image/png"
                out = (ctype, sibling.read_bytes())
            cache.put(key, out)
            return out
        except Exception:
            pass

    # 2. Fallback: extract first frame with OpenCV
    if HAS_CV2:
        cap = None
        try:
            cap = cv2.VideoCapture(str(candidate))
            if cap.isOpened():
                total_frames = cap.get(cv2.CAP_PROP_FRAME_COUNT)
                if total_frames and total_frames > 15:
                    cap.set(cv2.CAP_PROP_POS_FRAMES, min(10, int(total_frames * 0.1)))
                ok, frame = cap.read()
                if not ok or frame is None:
                    cap.set(cv2.CAP_PROP_POS_FRAMES, 0)
                    ok, frame = cap.read()
                if ok and frame is not None:
                    h, w = frame.shape[:2]
                    scale = min(1.0, 420.0 / max(w, h, 1))
                    if scale < 1.0:
                        frame = cv2.resize(frame, (max(1, int(w * scale)), max(1, int(h * scale))), interpolation=cv2.INTER_AREA)
                    enc_ok, buf = cv2.imencode(".jpg", frame, [int(cv2.IMWRITE_JPEG_QUALITY), 82])
                    if enc_ok:
                        out = ("image/jpeg", buf.tobytes())
                        cache.put(key, out)
                        return out
        except Exception:
            pass
        finally:
            if cap is not None:
                try:
                    cap.release()
                except Exception:
                    pass

    # 3. Fallback: extract first frame with ffmpeg
    if FFMPEG_BIN:
        try:
            res = subprocess.run(
                [
                    FFMPEG_BIN,
                    "-hide_banner",
                    "-loglevel",
                    "error",
                    "-ss",
                    "00:00:00.2",
                    "-i",
                    str(candidate),
                    "-frames:v",
                    "1",
                    "-vf",
                    "scale='min(420,iw)':-2",
                    "-f",
                    "image2pipe",
                    "-vcodec",
                    "mjpeg",
                    "-",
                ],
                capture_output=True,
                timeout=6,
            )
            if res.returncode == 0 and res.stdout:
                out = ("image/jpeg", res.stdout)
                cache.put(key, out)
                return out
        except Exception:
            pass

    return None


def transcode_audio_for_browser(
    candidate: Path,
    info: os.stat_result,
    cache: _ThumbCache,
) -> tuple[str, bytes, str, str]:
    """Decode QQNT SILK v3 / AMR / disguised audio into browser-playable bytes.

    Returns (content_type, data_bytes, format_label, download_ext).
    """
    if info.st_size == 0:
        raise ValueError("该音频文件为空（0 字节），无法播放。")

    key = ("aud", str(candidate), info.st_size, info.st_mtime_ns)
    cached = cache.get(key)
    if cached is not None:
        return cached

    raw = candidate.read_bytes()
    head = raw[:32]

    # 1. Tencent SILK v3 (handles \x02#!SILK_V3, \x03#!SILK_V3, or bare #!SILK_V3)
    silk_idx = head.find(b"#!SILK_V3")
    if 0 <= silk_idx <= 4:
        if not HAS_PYSILK:
            raise ValueError("缺少 SILK v3 解码库（pysilk-mod），无法在浏览器中解码该 QQ 语音。")
        silk_payload = b"\x02" + raw[silk_idx:]
        try:
            wav_bytes = pysilk.decode(silk_payload, to_wav=True, sample_rate=24000)
        except Exception as exc:
            raise ValueError(f"SILK v3 语音解码失败：{exc}") from exc
        out = ("audio/wav", wav_bytes, "SILK v3 → WAV", ".wav")
        cache.put(key, out)
        return out

    # 2. Native browser audio formats (even when stored with .amr extension by QQ)
    if head.startswith(b"RIFF") and head[8:12] == b"WAVE":
        out = ("audio/wav", raw, "WAV", ".wav")
        cache.put(key, out)
        return out
    if head.startswith(b"ID3") or (len(head) >= 2 and head[0] == 0xFF and (head[1] & 0xE0) == 0xE0):
        out = ("audio/mpeg", raw, "MP3", ".mp3")
        cache.put(key, out)
        return out
    if head.startswith(b"OggS"):
        out = ("audio/ogg", raw, "OGG", ".ogg")
        cache.put(key, out)
        return out
    if len(head) >= 8 and head[4:8] == b"ftyp":
        out = ("audio/mp4", raw, "M4A", ".m4a")
        cache.put(key, out)
        return out
    if head.startswith(b"fLaC"):
        out = ("audio/flac", raw, "FLAC", ".flac")
        cache.put(key, out)
        return out

    # 3. Standard AMR-NB / AMR-WB or other formats -> transcode to WAV via ffmpeg
    if FFMPEG_BIN:
        try:
            res = subprocess.run(
                [
                    FFMPEG_BIN,
                    "-hide_banner",
                    "-loglevel",
                    "error",
                    "-i",
                    str(candidate),
                    "-f",
                    "wav",
                    "-ac",
                    "1",
                    "-ar",
                    "24000",
                    "pipe:1",
                ],
                capture_output=True,
                timeout=15,
            )
            if res.returncode == 0 and res.stdout:
                label = "AMR → WAV" if head.startswith(b"#!AMR") else "转码 → WAV"
                out = ("audio/wav", res.stdout, label, ".wav")
                cache.put(key, out)
                return out
        except Exception:
            pass

    ext = candidate.suffix.lower()
    ctype = mimetypes.guess_type(candidate.name)[0] or "application/octet-stream"
    if ext in (".mp3", ".wav", ".ogg", ".m4a", ".flac", ".aac", ".opus"):
        return (ctype, raw, ext.lstrip(".").upper(), ext)
    raise ValueError("不支持或已损坏的音频编码格式，无法在浏览器中直接播放。")


class _ThreadedHTTPServer(http.server.ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True


def _safe_is_reparse(path: Path) -> bool:
    try:
        return is_reparse(path.lstat())
    except OSError:
        return True


def _classify_unmanaged_entry(rel_key: str, is_dir: bool, include_legacy: bool) -> tuple[str, str, str, str]:
    """Return (label, description, risk_code, risk_label) for unmanaged QQ account items."""
    k = rel_key.replace("\\", "/").lower()
    name = k.rsplit("/", 1)[-1]

    if k == "nt_qq/nt_db":
        return (
            "QQNT 核心数据库",
            "现役 QQNT 的聊天文字、群成员、好友关系与索引库，删除会导致聊天记录丢失",
            "forbidden",
            "❌ 绝对不可删",
        )
    if k == "filerecv":
        return (
            "手动接收的文件 (FileRecv)",
            "你在 QQ 里接收并保存的文档、压缩包、安装包等个人文件，工具刻意不碰",
            "manual",
            "🟡 按需手动整理",
        )
    if k == "nt_qq/nt_temp":
        return (
            "QQNT 临时缓存 (nt_temp)",
            "下载中转、预览碎片等临时文件，退出 QQ 后可直接清理",
            "safe",
            "✅ 退出 QQ 后可安全清理",
        )
    if k == "nt_qq/nt_data/log":
        return (
            "QQNT 运行日志 (log)",
            "客户端运行与崩溃调试日志，删除不影响任何数据与功能",
            "safe",
            "✅ 退出 QQ 后可安全清理",
        )
    if k in ("nt_qq/nt_data/avatar", "nt_qq/nt_data/avatars"):
        return (
            "群与好友头像缓存",
            "本地头像缩略图缓存，删除后打开 QQ 会自动重新拉取",
            "optional",
            "🟢 自动重建缓存",
        )
    if k in ("nt_qq/nt_data/qzone", "qqguild", "nt_qq/nt_data/guild"):
        return (
            "空间 / 频道本地缓存",
            "QQ 空间或频道浏览产生的本地缓存文件",
            "optional",
            "🟢 可选缓存",
        )
    if not include_legacy and rel_key in LEGACY_FOLDER_MAP:
        return (
            f"老 QQ 9.x 媒体 ({rel_key})",
            "旧版 QQ 9.x 历史图片/视频/语音；打开顶部「含老 QQ 9.x」开关即可纳入本工具管理",
            "toggle",
            "🟣 开启顶部开关可纳管",
        )
    if name in ("msg3.0.db", "msg3.0index.db", "msg2.0.db") or name.startswith("msg3.0"):
        return (
            "老 QQ 9.x 聊天文字数据库",
            "升级 QQNT 前的旧版聊天数据库（历史消息通常已迁移至 QQNT），确认不再使用旧版 QQ 后可备份移除",
            "manual",
            "🟡 旧版历史库（慎删）",
        )
    if name in ("facestore.db", "customface.db", "customface.dbc", "misc.db", "mischead.db", "info.db", "thumbnails.db", "registry.db"):
        return (
            "老 QQ 9.x 辅助数据库",
            "旧版 QQ 9.x 的表情索引、头像映射或本地配置数据库",
            "manual",
            "🟡 旧版辅助数据",
        )
    if name in ("customface", "customfacerecv"):
        return (
            "老 QQ 9.x 自定义表情目录",
            "旧版 QQ 9.x 收藏与接收的自定义表情缓存",
            "manual",
            "🟡 旧版遗留表情",
        )
    if name.endswith((".db", ".db-wal", ".db-shm", ".dbc")):
        return (
            "QQ 本地数据库文件",
            "客户端状态、索引或配置数据库，建议不要随意手动删除",
            "manual",
            "🟡 数据库文件（慎删）",
        )
    if any(tok in k for tok in ("temp", "tmp", "log", "crash", "dump")):
        return (
            "临时文件 / 日志缓存",
            "客户端运行产生的临时数据或日志目录",
            "safe",
            "✅ 可安全清理",
        )
    if "cache" in k or "webcache" in k:
        return (
            "内置网页 / 组件缓存",
            "QQ 内嵌浏览器或小程序缓存，清理后会自动重新生成",
            "optional",
            "🟢 可选缓存",
        )
    return (
        "其他 QQ 数据目录" if is_dir else "其他 QQ 数据文件",
        "非标准聊天媒体缓存文件或扩展组件数据，建议确认后再手动处理",
        "optional",
        "🟢 建议手动核对",
    )


def make_handler(state: MediaState, csrf_token: str):
    thumb_cache = _ThumbCache(max_items=900, max_bytes=48 * 1024 * 1024)
    audio_cache = _ThumbCache(max_items=60, max_bytes=64 * 1024 * 1024, max_item_bytes=32 * 1024 * 1024)

    class Handler(http.server.BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"
        timeout = 15

        def setup(self):
            super().setup()
            try:
                self.connection.settimeout(15.0)
            except Exception:
                pass

        def handle_one_request(self):
            try:
                super().handle_one_request()
            except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, TimeoutError, OSError):
                self.close_connection = True

        def log_message(self, fmt, *args):
            pass

        def _write_safe(self, data: bytes) -> bool:
            try:
                self.wfile.write(data)
                return True
            except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, TimeoutError, OSError):
                self.close_connection = True
                return False

        def _send_json(self, code: int, payload: dict):
            body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            self.send_response(code)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self._write_safe(body)

        def _send_bytes(self, code: int, content_type: str, body: bytes, cache: str = "no-store"):
            self.send_response(code)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", cache)
            self.end_headers()
            self._write_safe(body)

        def _verify_csrf(self) -> bool:
            token = self.headers.get("X-CSRF-Token", "")
            origin = self.headers.get("Origin", "")
            if origin and not (origin.startswith("http://127.0.0.1:") or origin.startswith("http://localhost:")):
                return False
            return secrets.compare_digest(token, csrf_token)

        def _read_json(self) -> dict:
            length = int(self.headers.get("Content-Length", "0"))
            if length <= 0 or length > 2 * 1024 * 1024:
                return {}
            raw = self.rfile.read(length)
            return json.loads(raw.decode("utf-8"))

        def do_GET(self):
            parsed = urllib.parse.urlparse(self.path)
            path = parsed.path
            qs = urllib.parse.parse_qs(parsed.query)

            if path == "/" or path == "/index.html":
                html = (WEB_DIR / "index.html").read_text(encoding="utf-8")
                html = html.replace("__CSRF_TOKEN__", csrf_token)
                self._send_bytes(200, "text/html; charset=utf-8", html.encode("utf-8"))
                return

            if path in ("/assets/style.css", "/assets/app.js"):
                fname = path.split("/")[-1]
                ctype = "text/css; charset=utf-8" if fname.endswith(".css") else "application/javascript; charset=utf-8"
                data = (WEB_DIR / fname).read_bytes()
                self._send_bytes(200, ctype, data, cache="no-cache")
                return

            if path == "/api/index-progress":
                prog = state.get_progress()
                if prog["phase"] == "idle":
                    state.start_warmup_async()
                    prog = state.get_progress()
                self._send_json(200, prog)
                return

            if path == "/api/dedup/status":
                out = state.get_dedup_status()
                out["qq_running"] = check_qq_running()
                self._send_json(200, out)
                return

            if path == "/api/accounts":
                self._send_json(200, {
                    "accounts": state.list_accounts(),
                    "active_ntqq": str(state.ntqq),
                    "active_account": state.ntqq.parent.name or state.ntqq.name,
                })
                return

            if path == "/api/storage-audit":
                try:
                    force = qs.get("refresh", ["0"])[0] == "1"
                    res = state.get_storage_audit(force=force)
                    self._send_json(200, res)
                except Exception as exc:
                    self._send_json(500, {"error": str(exc)})
                return

            if path == "/api/work-info":
                try:
                    self._send_json(200, state.get_work_info())
                except Exception as exc:
                    self._send_json(500, {"error": str(exc)})
                return

            if path == "/api/status":
                snap = state.get_snapshot_info()
                with state.lock:
                    job = dict(state.analyze_job)
                    job["logs"] = list(state.analyze_job["logs"][-40:])
                self._send_json(200, {
                    "qq_running": check_qq_running(),
                    "ntqq": str(state.ntqq),
                    "work": str(state.work),
                    "disk_ready": state.disk_ready,
                    "chat_ready": state.chat_ready,
                    "snapshot": snap,
                    "analyze_job": job,
                    "index_progress": state.get_progress(),
                    "capabilities": {
                        "pil": HAS_PIL,
                        "cv2": HAS_CV2,
                        "pysilk": HAS_PYSILK,
                        "ffmpeg": bool(FFMPEG_BIN),
                    },
                })
                return

            if path == "/api/overview":
                try:
                    data = state.get_overview()
                    data["qq_running"] = check_qq_running()
                    self._send_json(200, data)
                except Exception as exc:
                    self._send_json(500, {"error": str(exc)})
                return

            if path == "/api/chats":
                mode = qs.get("mode", ["groups"])[0]
                folders_raw = qs.get("folders", [",".join(ALL_FOLDERS)])[0]
                folders = {x.strip() for x in folders_raw.split(",") if x.strip() in ALL_FOLDERS} or set(ALL_FOLDERS)
                query = qs.get("q", [""])[0]
                sort_by = qs.get("sort", ["bytes"])[0]
                rows = state.get_chats(mode, folders, query, sort_by)
                self._send_json(200, {"chats": rows, "total": len(rows)})
                return

            if path == "/api/month-chats":
                month = qs.get("month", [""])[0]
                folders_raw = qs.get("folders", [",".join(ALL_FOLDERS)])[0]
                folders = {x.strip() for x in folders_raw.split(",") if x.strip() in ALL_FOLDERS} or set(ALL_FOLDERS)
                rows = state.get_month_chats(month, folders)
                self._send_json(200, {"month": month, "chats": rows, "total": len(rows)})
                return

            if path == "/api/chat-months":
                kind = qs.get("kind", ["group"])[0]
                chat_id = qs.get("id", [""])[0]
                folders_raw = qs.get("folders", [",".join(ALL_FOLDERS)])[0]
                folders = {x.strip() for x in folders_raw.split(",") if x.strip() in ALL_FOLDERS} or set(ALL_FOLDERS)
                rows = state.get_chat_months(kind, chat_id, folders)
                self._send_json(200, {"kind": kind, "id": chat_id, "months": rows, "total": len(rows)})
                return

            if path == "/api/chat-media":
                kind = qs.get("kind", ["disk"])[0]
                chat_id = qs.get("id", [""])[0]
                folder_filter = qs.get("folder", ["All"])[0]
                month_filter = qs.get("month", ["All"])[0]
                month_chats = qs.get("month_chats", [""])[0]
                chats_param = qs.get("chats", [""])[0]
                chat_months_param = qs.get("chat_months", [""])[0]
                variant_filter = qs.get("variant", ["all"])[0]
                sort_by = qs.get("sort", ["size"])[0]
                offset = max(0, int(qs.get("offset", ["0"])[0]))
                limit = min(200, max(1, int(qs.get("limit", ["60"])[0])))
                collapse_dups = qs.get("collapse", ["0"])[0] == "1"
                res = state.get_media(
                    kind, chat_id, folder_filter, month_filter, variant_filter, sort_by, offset, limit,
                    month_chats=month_chats, chats=chats_param, chat_months=chat_months_param,
                    collapse_dups=collapse_dups,
                )
                self._send_json(200, res)
                return

            if path == "/api/media":
                rel = qs.get("rel", [""])[0]
                want_thumb = qs.get("thumb", ["0"])[0] == "1"
                self._serve_media(rel, thumb=want_thumb)
                return

            if path == "/api/audio":
                rel = qs.get("rel", [""])[0]
                download = qs.get("download", ["0"])[0] == "1"
                self._serve_audio(rel, download=download)
                return

            self._send_json(404, {"error": "Not found"})

        def do_POST(self):
            if not self._verify_csrf():
                self._send_json(403, {"error": "Invalid CSRF token or Origin"})
                return
            parsed = urllib.parse.urlparse(self.path)
            path = parsed.path
            try:
                body = self._read_json()
            except Exception as exc:
                self._send_json(400, {"error": f"Invalid JSON: {exc}"})
                return

            if path == "/api/dedup/scan":
                scope = str(body.get("scope", "all"))
                folders = [str(x) for x in (body.get("folders") or list(ALL_FOLDERS))]
                min_bytes = int(body.get("min_bytes", 4096) or 4096)
                res = state.start_dedup_scan(scope=scope, folders=folders, min_bytes=min_bytes)
                self._send_json(200 if res.get("ok") else 400, res)
                return

            if path == "/api/dedup/apply":
                if body.get("confirm") is not True:
                    self._send_json(400, {"ok": False, "error": "Missing explicit confirmation."})
                    return
                plan_digest = str(body.get("plan_digest", ""))
                res = state.start_dedup_apply(plan_digest)
                self._send_json(200 if res.get("ok") else 400, res)
                return

            if path == "/api/switch-account":
                try:
                    ntqq_raw = str(body.get("ntqq", ""))
                    res = state.switch_account(ntqq_raw)
                    if body.get("async", True):
                        state.start_warmup_async()
                        res["index_progress"] = state.get_progress()
                        self._send_json(200, res)
                        return
                    ov = state.get_overview()
                    ov["qq_running"] = check_qq_running()
                    res["overview"] = ov
                    self._send_json(200, res)
                except Exception as exc:
                    self._send_json(400, {"ok": False, "error": str(exc)})
                return

            if path == "/api/work-dir":
                try:
                    new_path = str(body.get("path", ""))
                    migrate = bool(body.get("migrate", True))
                    res = state.set_work_dir(new_path, migrate=migrate)
                    if res.get("changed"):
                        state.start_warmup_async()
                        res["index_progress"] = state.get_progress()
                    self._send_json(200, res)
                except Exception as exc:
                    self._send_json(400, {"ok": False, "error": str(exc)})
                return

            if path == "/api/work-clean":
                try:
                    mode = str(body.get("mode", "snapshots"))
                    res = state.clean_work_dir(mode=mode)
                    self._send_json(200, res)
                except Exception as exc:
                    self._send_json(400, {"ok": False, "error": str(exc)})
                return

            if path == "/api/open-work-dir":
                try:
                    res = state.open_work_dir()
                    self._send_json(200, res)
                except Exception as exc:
                    self._send_json(400, {"ok": False, "error": str(exc)})
                return

            if path == "/api/toggle-legacy":
                enabled = bool(body.get("enabled", True))
                state.set_include_legacy(enabled)
                if body.get("async"):
                    state.start_warmup_async()
                    self._send_json(200, {"ok": True, "include_legacy": state.include_legacy, "index_progress": state.get_progress()})
                    return
                data = state.get_overview()
                data["qq_running"] = check_qq_running()
                self._send_json(200, data)
                return

            if path == "/api/refresh":
                state.invalidate()
                if body.get("async"):
                    state.start_warmup_async()
                    self._send_json(200, {"ok": True, "index_progress": state.get_progress()})
                    return
                data = state.get_overview()
                data["qq_running"] = check_qq_running()
                self._send_json(200, data)
                return

            if path == "/api/analyze":
                key = str(body.get("key", "")).strip()
                hmac = str(body.get("hmac", "AUTO"))
                if hmac not in ("AUTO", "HMAC_SHA1", "HMAC_SHA256", "HMAC_SHA512"):
                    hmac = "AUTO"
                res = state.start_analyze(key, hmac)
                self._send_json(200 if res.get("ok") else 400, res)
                return

            if path == "/api/plan":
                try:
                    groups = [str(x) for x in body.get("groups", [])]
                    friends = [str(x) for x in body.get("friends", [])]
                    folders = [str(x) for x in body.get("folders", list(ALL_FOLDERS))]
                    res = state.generate_plan_and_dryrun(groups, friends, folders)
                    self._send_json(200, res)
                except Exception as exc:
                    self._send_json(400, {"ok": False, "error": str(exc)})
                return

            if path == "/api/plan-impact":
                try:
                    items = body.get("items", [])
                    exclude_rels = body.get("exclude_rels", [])
                    folders = body.get("folders")
                    protected_chats = body.get("protected_chats", [])
                    if not isinstance(protected_chats, list) or not all(isinstance(chat, str) for chat in protected_chats):
                        raise ValueError("protected_chats must be a list of strings")
                    if not isinstance(items, list):
                        raise ValueError("items must be a list")
                    sidebar_folders = None
                    if isinstance(folders, list):
                        sidebar_folders = {f for f in folders if isinstance(f, str) and f in ALL_FOLDERS}
                    res = state.compute_plan_impact(
                        items,
                        exclude_rels=exclude_rels if isinstance(exclude_rels, list) else [],
                        sidebar_folders=sidebar_folders,
                        protected_chats=protected_chats,
                    )
                    self._send_json(200, res)
                except Exception as exc:
                    self._send_json(400, {"ok": False, "error": str(exc)})
                return

            if path == "/api/plan-unified":
                try:
                    items = body.get("items", [])
                    exclude_rels = body.get("exclude_rels", [])
                    protected_chats = body.get("protected_chats", [])
                    if not isinstance(protected_chats, list) or not all(isinstance(chat, str) for chat in protected_chats):
                        raise ValueError("protected_chats must be a list of strings")
                    if not isinstance(items, list):
                        raise ValueError("items must be a list")
                    res = state.generate_unified_plan(
                        items,
                        exclude_rels=exclude_rels if isinstance(exclude_rels, list) else [],
                        protected_chats=protected_chats,
                    )
                    self._send_json(200, res)
                except Exception as exc:
                    self._send_json(400, {"ok": False, "error": str(exc)})
                return

            if path == "/api/plan-media":
                try:
                    mode = str(body.get("mode", ""))
                    months = [str(x) for x in body.get("months", [])]
                    month_chats = [str(x) for x in body.get("month_chats", [])]
                    folders = [str(x) for x in body.get("folders", list(ALL_FOLDERS))]
                    variant = str(body.get("variant", "all"))
                    chat_kind = str(body.get("chat_kind", ""))
                    chat_id = str(body.get("chat_id", ""))
                    res = state.generate_media_filter_plan(
                        mode, months, folders, variant,
                        month_chats=month_chats, chat_kind=chat_kind, chat_id=chat_id,
                    )
                    self._send_json(200, res)
                except Exception as exc:
                    self._send_json(400, {"ok": False, "error": str(exc)})
                return

            if path == "/api/delete":
                if body.get("confirm") is not True:
                    self._send_json(400, {"ok": False, "error": "Missing explicit confirmation."})
                    return
                try:
                    res = state.apply_plan_delete()
                    self._send_json(200, res)
                except Exception as exc:
                    self._send_json(400, {"ok": False, "error": str(exc)})
                return

            self._send_json(404, {"error": "Not found"})

        def _resolve_media_file(self, rel: str) -> tuple[Path, os.stat_result, Path] | None:
            try:
                candidate, allowed_root, _ = state.resolve_rel_path(rel, strict=True)
            except FileNotFoundError:
                self._send_json(404, {"error": "File not found"})
                return None
            except ValueError as exc:
                self._send_json(403, {"error": str(exc)})
                return None
            try:
                info = candidate.lstat()
            except OSError:
                self._send_json(404, {"error": "Unavailable"})
                return None
            if is_reparse(info) or not stat.S_ISREG(info.st_mode):
                self._send_json(403, {"error": "Not a regular file"})
                return None
            return candidate, info, allowed_root

        def _parse_range(self, range_header: str, total_size: int, max_open_chunk: int | None = None) -> tuple[int, int] | None:
            spec = range_header[6:].split(",")[0].strip()
            start_s, _, end_s = spec.partition("-")
            try:
                if not start_s and end_s:
                    suffix = int(end_s)
                    if suffix <= 0:
                        return None
                    start = max(0, total_size - suffix)
                    end = total_size - 1
                else:
                    start = int(start_s) if start_s else 0
                    if end_s:
                        end = min(int(end_s), total_size - 1)
                    elif max_open_chunk and total_size - start > max_open_chunk:
                        end = start + max_open_chunk - 1
                    else:
                        end = total_size - 1
            except ValueError:
                return None
            if start < 0 or start > end or start >= total_size:
                return None
            return start, end

        def _serve_audio(self, rel: str, download: bool = False):
            resolved = self._resolve_media_file(rel)
            if resolved is None:
                return
            candidate, info, _allowed_root = resolved
            try:
                ctype, audio_bytes, fmt_label, dl_ext = transcode_audio_for_browser(candidate, info, audio_cache)
            except ValueError as exc:
                self._send_json(422, {"error": str(exc)})
                return
            except Exception as exc:
                self._send_json(500, {"error": f"音频解码失败：{exc}"})
                return

            total_size = len(audio_bytes)
            range_header = self.headers.get("Range")
            extra_headers = [
                ("X-Audio-Format", fmt_label.encode("ascii", "ignore").decode("ascii") or "WAV"),
                ("Accept-Ranges", "bytes"),
            ]
            if download:
                dl_name = f"{candidate.stem}{dl_ext}"
                extra_headers.append(("Content-Disposition", f'attachment; filename="{dl_name}"'))

            if range_header and range_header.startswith("bytes="):
                rng = self._parse_range(range_header, total_size)
                if rng is None:
                    self.send_response(416)
                    self.send_header("Content-Range", f"bytes */{total_size}")
                    self.send_header("Connection", "close")
                    self.close_connection = True
                    self.end_headers()
                    return
                start, end = rng
                chunk = audio_bytes[start : end + 1]
                self.send_response(206)
                self.send_header("Content-Type", ctype)
                for hk, hv in extra_headers:
                    self.send_header(hk, hv)
                self.send_header("Content-Range", f"bytes {start}-{end}/{total_size}")
                self.send_header("Content-Length", str(len(chunk)))
                self.send_header("Cache-Control", "private, max-age=3600")
                self.end_headers()
                self._write_safe(chunk)
                return

            self.send_response(200)
            self.send_header("Content-Type", ctype)
            for hk, hv in extra_headers:
                self.send_header(hk, hv)
            self.send_header("Content-Length", str(total_size))
            self.send_header("Cache-Control", "private, max-age=3600")
            self.end_headers()
            self._write_safe(audio_bytes)

        def _serve_media(self, rel: str, thumb: bool = False):
            resolved = self._resolve_media_file(rel)
            if resolved is None:
                return
            candidate, info, allowed_root = resolved

            if thumb:
                ext = candidate.suffix.lower()
                if ext in VIDEO_EXTS:
                    thumb_res = build_video_thumbnail(candidate, allowed_root, info, thumb_cache)
                    if thumb_res is not None:
                        t_ctype, t_bytes = thumb_res
                        self.send_response(200)
                        self.send_header("Content-Type", t_ctype)
                        self.send_header("Content-Length", str(len(t_bytes)))
                        self.send_header("Cache-Control", "private, max-age=86400")
                        self.end_headers()
                        self._write_safe(t_bytes)
                        return
                    self._send_json(404, {"error": "Video thumbnail unavailable"})
                    return

                thumb_res = build_image_thumbnail(candidate, info, thumb_cache)
                if thumb_res is not None:
                    t_ctype, t_bytes = thumb_res
                    self.send_response(200)
                    self.send_header("Content-Type", t_ctype)
                    self.send_header("Content-Length", str(len(t_bytes)))
                    self.send_header("Cache-Control", "private, max-age=86400")
                    self.end_headers()
                    self._write_safe(t_bytes)
                    return

            ctype = mimetypes.guess_type(candidate.name)[0] or "application/octet-stream"
            if candidate.suffix.lower() in IMAGE_EXTS or candidate.suffix.lower() in (".null", ""):
                real_ext, _ = sniff_image_format(candidate)
                if real_ext:
                    ctype = mimetypes.guess_type("x" + real_ext)[0] or ctype
            file_size = info.st_size
            range_header = self.headers.get("Range")

            if range_header and range_header.startswith("bytes="):
                # Cap open-ended Range chunks to 2 MB so video requests finish fast and never starve the HTTP/1.1 pool
                rng = self._parse_range(range_header, file_size, max_open_chunk=2 * 1024 * 1024)
                if rng is None:
                    self.send_response(416)
                    self.send_header("Content-Range", f"bytes */{file_size}")
                    self.send_header("Connection", "close")
                    self.close_connection = True
                    self.end_headers()
                    return
                start, end = rng
                length = end - start + 1
                self.send_response(206)
                self.send_header("Content-Type", ctype)
                self.send_header("Accept-Ranges", "bytes")
                self.send_header("Content-Range", f"bytes {start}-{end}/{file_size}")
                self.send_header("Content-Length", str(length))
                self.send_header("Cache-Control", "private, max-age=3600")
                self.send_header("Connection", "close")
                self.close_connection = True
                self.end_headers()
                with candidate.open("rb") as f:
                    f.seek(start)
                    remaining = length
                    while remaining > 0:
                        chunk = f.read(min(256 * 1024, remaining))
                        if not chunk:
                            break
                        if not self._write_safe(chunk):
                            break
                        remaining -= len(chunk)
                return

            close_after = file_size > 512 * 1024
            self.send_response(200)
            self.send_header("Content-Type", ctype)
            self.send_header("Accept-Ranges", "bytes")
            self.send_header("Content-Length", str(file_size))
            self.send_header("Cache-Control", "private, max-age=86400")
            if close_after:
                self.send_header("Connection", "close")
                self.close_connection = True
            self.end_headers()
            with candidate.open("rb") as f:
                while True:
                    chunk = f.read(256 * 1024)
                    if not chunk:
                        break
                    if not self._write_safe(chunk):
                        break

    return Handler


def _discover_ntqq_dirs(extra_roots: list[Path] | None = None) -> list[Path]:
    found: list[Path] = []
    seen: set[str] = set()
    roots: list[Path] = []
    if extra_roots:
        roots.extend(extra_roots)
    home = Path.home()
    roots.append(home / "Documents" / "Tencent Files")
    for drive in ("C", "D", "E", "F", "G"):
        roots.append(Path(f"{drive}:\\Tencent Files"))
        roots.append(Path(f"{drive}:\\QQ\\Tencent Files"))
    for r in roots:
        if not r.is_dir():
            continue
        try:
            for child in sorted(r.iterdir()):
                if not child.is_dir():
                    continue
                nt = child / "nt_qq"
                if (nt / "nt_data").is_dir():
                    key = str(nt.resolve()).lower()
                    if key not in seen:
                        seen.add(key)
                        found.append(nt.resolve())
        except OSError:
            continue
    return found


def _user_app_data_dir() -> Path:
    """Persistent per-user data directory shared across all EXE versions and launch locations."""
    if os.name == "nt":
        base = os.environ.get("LOCALAPPDATA")
        root = Path(base) if base else (Path.home() / "AppData" / "Local")
        return root / "QQNT-Media-Studio"
    return Path.home() / ".qqnt-media-studio"


def _account_work_key(ntqq: Path) -> str:
    raw = ntqq.resolve().parent.name or "default"
    safe = re.sub(r"[^A-Za-z0-9._-]+", "_", raw).strip("._-")
    return safe or "default"


def _discover_sqlcipher(preferred: Path | None = None) -> Path | None:
    """Locate an existing sqlcipher.exe on the machine before falling back to auto-download."""
    user_data = _user_app_data_dir()
    candidates: list[Path] = []
    if preferred is not None:
        candidates.append(preferred)
    candidates.extend([
        user_data / "sqlcipher" / "bin" / "sqlcipher.exe",
        user_data / "sqlcipher" / "sqlcipher.exe",
        APP_DIR / "sqlcipher" / "bin" / "sqlcipher.exe",
        APP_DIR / "sqlcipher.exe",
        APP_DIR.parent / "sqlcipher" / "bin" / "sqlcipher.exe",
        APP_DIR.parent.parent / "sqlcipher" / "bin" / "sqlcipher.exe",
    ])
    for name in ("sqlcipher", "sqlcipher.exe"):
        found = shutil.which(name)
        if found:
            candidates.append(Path(found))
    candidates.extend([
        Path(r"C:\tools\sqlcipher\bin\sqlcipher.exe"),
        Path(r"D:\tools\sqlcipher\bin\sqlcipher.exe"),
        Path(r"C:\msys64\mingw64\bin\sqlcipher.exe"),
        Path(r"C:\msys64\ucrt64\bin\sqlcipher.exe"),
        Path.home() / "scoop" / "shims" / "sqlcipher.exe",
    ])
    seen: set[str] = set()
    for p in candidates:
        try:
            key = str(p).lower()
            if key in seen:
                continue
            seen.add(key)
            if p.is_file():
                return p.resolve()
        except OSError:
            continue
    return None


def _resolve_runtime_paths(args) -> tuple[Path, Path, Path]:
    user_data = _user_app_data_dir()
    user_cfg_path = user_data / "config.json"
    cfg_candidates: list[Path] = []
    # If the user explicitly confirmed/customized paths in Web UI, prefer user_data/config.json first.
    if user_cfg_path.is_file():
        try:
            u_cfg = json.loads(user_cfg_path.read_text(encoding="utf-8-sig"))
            if isinstance(u_cfg, dict) and u_cfg.get("work_dir_confirmed"):
                cfg_candidates.append(user_cfg_path)
        except Exception:
            pass
    cfg_candidates.append(APP_DIR / "local.config.json")
    app_parts_lower = {p.lower() for p in APP_DIR.parts[-2:]}
    if "dist" in app_parts_lower or "build" in app_parts_lower:
        cfg_candidates.append(APP_DIR.parent / "local.config.json")
        cfg_candidates.append(APP_DIR.parent.parent / "local.config.json")
    if user_cfg_path not in cfg_candidates:
        cfg_candidates.append(user_cfg_path)

    cfg_path: Path | None = None
    cfg: dict = {}
    for cand in cfg_candidates:
        if cand.is_file():
            try:
                data = json.loads(cand.read_text(encoding="utf-8-sig"))
                if isinstance(data, dict):
                    cfg = data
                    cfg_path = cand
                    break
            except (OSError, ValueError):
                pass

    ntqq: Path | None = args.ntqq
    if ntqq is None and cfg.get("ntqq") and Path(cfg["ntqq"]).is_dir():
        ntqq = Path(cfg["ntqq"])

    discovered_fresh = False
    if ntqq is None:
        cands = _discover_ntqq_dirs()
        if len(cands) == 1:
            ntqq = cands[0]
            print(f"已自动定位 QQNT 数据目录: {ntqq}", flush=True)
        elif len(cands) > 1:
            print("检测到多个本机 QQNT 数据目录，请输入序号选择：", flush=True)
            for idx, p in enumerate(cands, 1):
                print(f"  [{idx}] {p}", flush=True)
            raw = input("输入序号（默认 1）: ").strip()
            pick = int(raw) if raw.isdigit() and 1 <= int(raw) <= len(cands) else 1
            ntqq = cands[pick - 1]
        else:
            print("未自动扫描到 QQNT 数据目录（nt_qq）。", flush=True)
            print(r"请将你的 nt_qq 文件夹拖入窗口或粘贴路径（例如 D:\Tencent Files\<QQ号>\nt_qq）：", flush=True)
            raw = input("nt_qq 路径: ").strip().strip('"').strip("'")
            if not raw:
                raise SystemExit("未输入 QQNT 数据目录，已退出。")
            ntqq = Path(raw)
        discovered_fresh = True

    if not (ntqq / "nt_data").is_dir():
        raise SystemExit(f"目录无效（未找到 nt_data 子目录）: {ntqq}")
    ntqq = ntqq.resolve()

    accounts = cfg.get("accounts")
    saved_work = None
    if isinstance(accounts, dict):
        saved_work = next(
            (entry["work"] for account, entry in accounts.items()
             if Path(account) == ntqq and isinstance(entry, dict) and entry.get("work")),
            None,
        )
    if args.work is not None:
        work = args.work
    elif cfg.get("work_dir_confirmed") and saved_work:
        work = Path(saved_work)
    elif cfg.get("work") and (not cfg.get("ntqq") or Path(cfg["ntqq"]).resolve() == ntqq):
        work = Path(cfg["work"])
    elif (APP_DIR / "work" / "snapshot.json").is_file():
        work = APP_DIR / "work"
    else:
        work = user_data / "work" / _account_work_key(ntqq)

    if args.sqlcipher is not None:
        sqlcipher = args.sqlcipher
    else:
        cfg_sc = Path(cfg["sqlcipher"]) if cfg.get("sqlcipher") else None
        detected_sc = _discover_sqlcipher(cfg_sc)
        sqlcipher = detected_sc if detected_sc is not None else (user_data / "sqlcipher" / "bin" / "sqlcipher.exe")

    if discovered_fresh and cfg_path is None:
        try:
            save_cfg = user_data / "config.json"
            save_cfg.parent.mkdir(parents=True, exist_ok=True)
            save_cfg.write_text(
                json.dumps({"ntqq": str(ntqq), "work": str(work.resolve())}, ensure_ascii=False, indent=2),
                encoding="utf-8",
            )
        except OSError:
            pass

    return ntqq, work.resolve(), sqlcipher.resolve()


def main():
    for _stream in (sys.stdout, sys.stderr):
        if _stream is not None and hasattr(_stream, "reconfigure"):
            try:
                _stream.reconfigure(encoding="utf-8", errors="replace")
            except Exception:
                pass
    if len(sys.argv) >= 2 and sys.argv[1] == "--internal-plan":
        sys.argv = ["plan_by_chat.py"] + sys.argv[2:]
        plan_by_chat.main()
        return
    if len(sys.argv) >= 2 and sys.argv[1] == "--internal-fetch-sqlcipher":
        sys.argv = ["fetch_sqlcipher.py"] + sys.argv[2:]
        fetch_sqlcipher.main()
        return

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--ntqq", type=Path, default=None)
    parser.add_argument("--work", type=Path, default=None)
    parser.add_argument("--sqlcipher", type=Path, default=None)
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8765)
    parser.add_argument("--no-browser", action="store_true")
    args = parser.parse_args()

    if args.host not in ("127.0.0.1", "localhost"):
        raise SystemExit("For safety, web_ui only binds to 127.0.0.1.")

    ntqq, work, sqlcipher = _resolve_runtime_paths(args)
    state = MediaState(ntqq, work, sqlcipher)
    csrf_token = secrets.token_urlsafe(24)
    handler_cls = make_handler(state, csrf_token)

    server = None
    for candidate_port in (list(range(args.port, args.port + 20)) if args.port > 0 else [0]) + [0]:
        try:
            server = _ThreadedHTTPServer((args.host, candidate_port), handler_cls)
            break
        except OSError:
            continue
    if server is None:
        raise SystemExit("无法绑定本地监听端口。")

    actual_port = server.server_address[1]
    url = f"http://{args.host}:{actual_port}/"
    print(f"QQNT Media Studio listening on {url}", flush=True)
    print(f"NTQQ data : {state.ntqq}", flush=True)
    print(f"Work dir  : {state.work}", flush=True)
    print(f"SQLCipher : {state.sqlcipher} ({'已就绪' if state.sqlcipher.is_file() else '首次解锁时自动下载'})", flush=True)
    print("Press Ctrl+C to stop (or close this window).", flush=True)

    # Warm disk + chat index in background with live progress reporting
    state.start_warmup_async()

    if not args.no_browser:
        threading.Timer(0.6, lambda: webbrowser.open(url)).start()

    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nShutting down...")
    finally:
        server.server_close()


if __name__ == "__main__":
    _is_internal = len(sys.argv) >= 2 and sys.argv[1] in ("--internal-plan", "--internal-fetch-sqlcipher")
    _can_pause = IS_FROZEN and not _is_internal and bool(sys.stdin and sys.stdin.isatty())
    try:
        main()
    except SystemExit as exc:
        if _can_pause and exc.code not in (0, None):
            print(exc, flush=True)
            try:
                input("\n按回车键退出...")
            except Exception:
                pass
        raise
    except Exception as exc:
        if _can_pause:
            print(f"\n启动失败: {exc}", flush=True)
            try:
                input("\n按回车键退出...")
            except Exception:
                pass
        raise
