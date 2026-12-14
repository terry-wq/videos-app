"""Servicios de descarga multimedia con patrón Strategy y gestión segura de archivos."""

from __future__ import annotations

import asyncio
import importlib.util
import json
import os
import re
import shutil
import subprocess
import sys
import threading
import uuid
from abc import ABC, abstractmethod
from collections.abc import Callable
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Literal
from urllib.parse import quote

from starlette.concurrency import run_in_threadpool

from app.schemas import (
    BrowserType,
    DownloadedFileInfo,
    DownloadJobResponse,
    DownloadMode,
    DownloadRequest,
    DownloadStatus,
    EngineType,
    QualityOption,
)

BASE_DIR = Path(__file__).resolve().parent.parent.parent
DOWNLOADS_DIR = (BASE_DIR / "downloads").resolve()
HISTORY_FILE = DOWNLOADS_DIR / ".history.json"
MAX_HISTORY_ITEMS = 50
PROCESS_TIMEOUT_SECONDS = 600

_WINDOWS_RESERVED_NAMES = frozenset(
    {
        "CON",
        "PRN",
        "AUX",
        "NUL",
        *(f"COM{i}" for i in range(1, 10)),
        *(f"LPT{i}" for i in range(1, 10)),
    }
)

_VIDEO_EXTS = frozenset({".mp4", ".mkv", ".webm", ".mov", ".avi", ".m4v"})
_AUDIO_EXTS = frozenset({".mp3", ".m4a", ".opus", ".ogg", ".wav", ".flac", ".aac"})
_IMAGE_EXTS = frozenset({".jpg", ".jpeg", ".png", ".webp", ".gif", ".bmp", ".avif"})
_TEMP_EXTS = frozenset({".part", ".ytdl", ".tmp", ".temp"})

_PROGRESS_REGEX = re.compile(r"\[download\]\s+(\d+(?:\.\d+)?)%")


@dataclass(slots=True)
class StrategyOutcome:
    """Resultado interno de la ejecución de una estrategia de descarga."""

    success: bool
    engine: EngineType
    stderr_log: str = ""
    stdout_log: str = ""
    cookie_warning: str | None = None
    should_fallback: bool = False
    error_message: str | None = None


def ensure_downloads_dir() -> Path:
    """Garantiza que el directorio raíz de descargas exista."""
    DOWNLOADS_DIR.mkdir(parents=True, exist_ok=True)
    return DOWNLOADS_DIR


def sanitize_filename(filename: str, fallback_stem: str = "media_file") -> str:
    """Limpia un nombre de archivo eliminando caracteres peligrosos o reservados."""
    raw_path = Path(filename)
    suffix = re.sub(r"[^a-zA-Z0-9.]", "", raw_path.suffix)[:16]
    stem = raw_path.stem

    cleaned = re.sub(r'[<>:"/\\|?*\x00-\x1f]', "_", stem)
    cleaned = re.sub(r"\s+", " ", cleaned).strip(" .")

    if not cleaned or cleaned.upper() in _WINDOWS_RESERVED_NAMES:
        cleaned = fallback_stem

    max_stem_len = 130
    if len(cleaned) > max_stem_len:
        cleaned = cleaned[:max_stem_len].rstrip(" .")

    return f"{cleaned}{suffix}"


def resolve_safe_download_path(relative_path: str) -> Path:
    """Resuelve una ruta relativa dentro de DOWNLOADS_DIR evitando Path Traversal."""
    ensure_downloads_dir()
    normalized_input = relative_path.strip().lstrip("/\\")
    if not normalized_input:
        raise ValueError("La ruta solicitada está vacía.")

    candidate = (DOWNLOADS_DIR / normalized_input).resolve()
    if candidate == DOWNLOADS_DIR or DOWNLOADS_DIR not in candidate.parents:
        raise PermissionError("Acceso denegado: la ruta sale del directorio permitido.")

    return candidate


def resolve_safe_job_dir(job_id: str | None) -> Path:
    """Resuelve de forma segura el directorio raíz o la subcarpeta de un trabajo."""
    ensure_downloads_dir()
    if not job_id:
        return DOWNLOADS_DIR

    if not re.fullmatch(r"[a-f0-9-]{8,64}", job_id):
        raise ValueError("Identificador de trabajo inválido.")

    candidate = (DOWNLOADS_DIR / job_id).resolve()
    if candidate == DOWNLOADS_DIR or DOWNLOADS_DIR not in candidate.parents:
        raise PermissionError("Ruta de carpeta fuera del directorio permitido.")

    return candidate if candidate.exists() and candidate.is_dir() else DOWNLOADS_DIR


def classify_media_type(path: Path) -> Literal["video", "audio", "image", "other"]:
    """Clasifica el tipo de medio según la extensión del archivo."""
    ext = path.suffix.lower()
    if ext in _VIDEO_EXTS:
        return "video"
    if ext in _AUDIO_EXTS:
        return "audio"
    if ext in _IMAGE_EXTS:
        return "image"
    return "other"


def detect_cookie_lock_warning(log_text: str, browser: BrowserType) -> str | None:
    """Detecta bloqueos típicos de cookies DPAPI/SQLite en Chrome/Edge sobre Windows."""
    if browser == BrowserType.NONE:
        return None

    lowered = log_text.lower()
    lock_indicators = (
        "could not copy chrome cookie database",
        "could not copy edge cookie database",
        "failed to decrypt",
        "dpapi",
        "app-bound",
        "database is locked",
        "permissionerror",
        "cookies.sqlite",
        "cookie database",
    )
    if any(token in lowered for token in lock_indicators):
        if browser in {BrowserType.CHROME, BrowserType.EDGE, BrowserType.BRAVE, BrowserType.OPERA}:
            return (
                f"El navegador '{browser.value}' mantiene bloqueada su base de datos de cookies "
                "(habitual en Windows por cifrado DPAPI/App-Bound mientras está abierto). "
                "Cierra todas las ventanas y procesos en segundo plano del navegador o utiliza Firefox."
            )
        return (
            f"No se pudieron leer las cookies de '{browser.value}'. "
            "Verifica que el navegador tenga sesión iniciada y esté cerrado si es necesario."
        )
    return None


def _is_gallery_fallback_candidate(stderr_log: str) -> bool:
    """Determina si el fallo de yt-dlp corresponde a una URL de imágenes o galería."""
    lowered = stderr_log.lower()
    fallback_markers = (
        "unsupported url",
        "no video formats found",
        "there is no video",
        "does not contain a video",
        "requested format is not available",
        "no media found",
        "unable to extract video",
        "http error 404",
        "image",
        "photo",
        "gallery",
    )
    return any(marker in lowered for marker in fallback_markers)


def _format_human_error(stderr_log: str, cookie_warning: str | None) -> str:
    """Extrae un mensaje de error claro y legible para el usuario."""
    if cookie_warning:
        return cookie_warning

    lines = [
        line.strip()
        for line in stderr_log.splitlines()
        if line.strip() and ("ERROR:" in line or "error:" in line.lower())
    ]
    if lines:
        last_err = lines[-1]
        return re.sub(r"^ERROR:\s*", "", last_err, flags=re.IGNORECASE)[:380]

    tail = [line.strip() for line in stderr_log.splitlines() if line.strip()]
    if tail:
        return tail[-1][:380]

    return "No fue posible extraer contenido multimedia de la URL proporcionada."


def _run_subprocess_streaming(
    cmd: list[str],
    on_line: Callable[[str], None] | None = None,
    timeout_seconds: int = PROCESS_TIMEOUT_SECONDS,
) -> tuple[int, str]:
    """Ejecuta un subproceso sin bloqueo de shell y captura salida en tiempo real."""
    env = os.environ.copy()
    env["PYTHONIOENCODING"] = "utf-8"

    process = subprocess.Popen(
        cmd,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        encoding="utf-8",
        errors="replace",
        bufsize=1,
        shell=False,
        env=env,
    )

    output_lines: list[str] = []
    timed_out = False

    def _timeout_killer() -> None:
        nonlocal timed_out
        timed_out = True
        try:
            process.kill()
        except OSError:
            pass

    timer = threading.Timer(timeout_seconds, _timeout_killer)
    timer.start()

    try:
        if process.stdout is not None:
            for raw_line in process.stdout:
                line = raw_line.rstrip("\r\n")
                output_lines.append(line)
                if on_line is not None:
                    on_line(line)
        return_code = process.wait()
    finally:
        timer.cancel()
        if process.stdout is not None:
            process.stdout.close()

    if timed_out:
        output_lines.append("ERROR: Tiempo de espera agotado al ejecutar el motor de descarga.")
        return -1, "\n".join(output_lines)

    return return_code, "\n".join(output_lines)


class DownloaderStrategy(ABC):
    """Interfaz base del patrón Strategy para motores de descarga."""

    engine_name: EngineType

    @abstractmethod
    async def execute(
        self,
        url: str,
        target_dir: Path,
        request: DownloadRequest,
        on_progress: Callable[[float, str], None],
    ) -> StrategyOutcome:
        """Ejecuta la descarga en el directorio objetivo reportando progreso."""


class YtDlpStrategy(DownloaderStrategy):
    """Estrategia principal basada en yt-dlp con soporte ffmpeg y cookies."""

    engine_name = EngineType.YT_DLP

    def _build_command(self, url: str, target_dir: Path, request: DownloadRequest) -> list[str]:
        ffmpeg_available = shutil.which("ffmpeg") is not None
        output_template = "%(title).100B [%(id)s].%(ext)s"

        cmd: list[str] = [
            sys.executable,
            "-m",
            "yt_dlp",
            "--no-playlist",
            "--no-warnings",
            "--no-exec",
            "--no-overwrites",
            "--restrict-filenames",
            "--newline",
            "--no-color",
            "--paths",
            str(target_dir),
            "-o",
            output_template,
        ]

        if request.mode == DownloadMode.AUDIO:
            if ffmpeg_available:
                cmd.extend(
                    [
                        "-f",
                        "ba/b",
                        "-x",
                        "--audio-format",
                        "mp3",
                        "--audio-quality",
                        "0",
                    ]
                )
            else:
                cmd.extend(["-f", "ba[ext=m4a]/ba/b"])
        else:
            if ffmpeg_available:
                if request.quality == QualityOption.BEST:
                    fmt = "bv*+ba/b"
                else:
                    height = request.quality.value
                    fmt = f"bv*[height<={height}]+ba/b[height<={height}]/b"
                cmd.extend(["-f", fmt, "--merge-output-format", "mp4"])
            else:
                if request.quality == QualityOption.BEST:
                    fmt = "b[ext=mp4]/b"
                else:
                    height = request.quality.value
                    fmt = f"b[height<={height}][ext=mp4]/b[height<={height}]/b"
                cmd.extend(["-f", fmt])

        if request.browser != BrowserType.NONE:
            cmd.extend(["--cookies-from-browser", request.browser.value])

        cmd.extend(["--", url])
        return cmd

    async def execute(
        self,
        url: str,
        target_dir: Path,
        request: DownloadRequest,
        on_progress: Callable[[float, str], None],
    ) -> StrategyOutcome:
        cmd = self._build_command(url, target_dir, request)

        def _handle_line(line: str) -> None:
            match = _PROGRESS_REGEX.search(line)
            if match:
                pct = min(98.0, max(5.0, float(match.group(1))))
                on_progress(pct, f"Descargando con yt-dlp ({pct:.1f}%)...")
            elif "[ExtractAudio]" in line or "[Merger]" in line:
                on_progress(95.0, "Procesando y combinando pistas con ffmpeg...")

        on_progress(8.0, "Analizando enlace con yt-dlp...")
        return_code, combined_log = await run_in_threadpool(
            _run_subprocess_streaming, cmd, _handle_line
        )

        cookie_warning = detect_cookie_lock_warning(combined_log, request.browser)
        if return_code == 0:
            return StrategyOutcome(
                success=True,
                engine=self.engine_name,
                stdout_log=combined_log,
                cookie_warning=cookie_warning,
            )

        should_fallback = cookie_warning is None and _is_gallery_fallback_candidate(combined_log)
        return StrategyOutcome(
            success=False,
            engine=self.engine_name,
            stderr_log=combined_log,
            cookie_warning=cookie_warning,
            should_fallback=should_fallback,
            error_message=_format_human_error(combined_log, cookie_warning),
        )


class GalleryDlStrategy(DownloaderStrategy):
    """Estrategia de respaldo y galerías especializada en imágenes y carruseles."""

    engine_name = EngineType.GALLERY_DL

    def _build_command(self, url: str, target_dir: Path, request: DownloadRequest) -> list[str]:
        cmd: list[str] = [
            sys.executable,
            "-m",
            "gallery_dl",
            "-D",
            str(target_dir),
            "--abort",
            "5",
            "--no-mtime",
        ]

        if request.browser != BrowserType.NONE:
            cmd.extend(["--cookies-from-browser", request.browser.value])

        cmd.extend(["--", url])
        return cmd

    async def execute(
        self,
        url: str,
        target_dir: Path,
        request: DownloadRequest,
        on_progress: Callable[[float, str], None],
    ) -> StrategyOutcome:
        cmd = self._build_command(url, target_dir, request)
        discovered_count = 0

        def _handle_line(line: str) -> None:
            nonlocal discovered_count
            if line.strip() and not line.startswith("["):
                discovered_count += 1
                pct = min(92.0, 20.0 + discovered_count * 12.0)
                on_progress(pct, f"Extrayendo elementos con gallery-dl ({discovered_count})...")

        on_progress(15.0, "Extrayendo galería o imágenes con gallery-dl...")
        return_code, combined_log = await run_in_threadpool(
            _run_subprocess_streaming, cmd, _handle_line
        )

        cookie_warning = detect_cookie_lock_warning(combined_log, request.browser)
        if return_code == 0:
            return StrategyOutcome(
                success=True,
                engine=self.engine_name,
                stdout_log=combined_log,
                cookie_warning=cookie_warning,
            )

        return StrategyOutcome(
            success=False,
            engine=self.engine_name,
            stderr_log=combined_log,
            cookie_warning=cookie_warning,
            should_fallback=False,
            error_message=_format_human_error(combined_log, cookie_warning),
        )


class MediaDownloaderService:
    """Orquestador de descargas duales, progreso en vivo, historial y archivos."""

    def __init__(self) -> None:
        self._yt_dlp = YtDlpStrategy()
        self._gallery_dl = GalleryDlStrategy()
        self._lock = threading.Lock()
        self._jobs: dict[str, DownloadJobResponse] = {}
        self._order: list[str] = []

    def initialize(self) -> None:
        """Prepara el directorio de descargas y carga el historial persistido."""
        ensure_downloads_dir()
        self._load_history()

    def _load_history(self) -> None:
        if not HISTORY_FILE.exists():
            return
        try:
            raw_data = json.loads(HISTORY_FILE.read_text(encoding="utf-8"))
            if not isinstance(raw_data, list):
                return
            with self._lock:
                for item in raw_data[:MAX_HISTORY_ITEMS]:
                    job = DownloadJobResponse.model_validate(item)
                    if job.status in {DownloadStatus.QUEUED, DownloadStatus.RUNNING}:
                        job.status = DownloadStatus.FAILED
                        job.status_message = "Interrumpido por reinicio del servidor."
                        job.error_detail = "La descarga no finalizó antes de reiniciar el servicio."
                    self._jobs[job.job_id] = job
                    self._order.append(job.job_id)
        except Exception:
            # Si el archivo de historial está dañado, continuamos con historial limpio
            pass

    def _persist_history(self) -> None:
        ensure_downloads_dir()
        with self._lock:
            snapshot = [
                self._jobs[jid].model_dump(mode="json")
                for jid in self._order[:MAX_HISTORY_ITEMS]
                if jid in self._jobs
            ]
        tmp_file = HISTORY_FILE.with_suffix(".tmp")
        tmp_file.write_text(
            json.dumps(snapshot, ensure_ascii=False, indent=2),
            encoding="utf-8",
        )
        tmp_file.replace(HISTORY_FILE)

    def create_job(self, request: DownloadRequest) -> DownloadJobResponse:
        """Registra un nuevo trabajo en cola y devuelve su estado inicial."""
        job_id = uuid.uuid4().hex[:12]
        cookie_advisory: str | None = None
        if sys.platform.startswith("win") and request.browser in {
            BrowserType.CHROME,
            BrowserType.EDGE,
        }:
            cookie_advisory = (
                f"Nota Windows: si {request.browser.value.title()} está abierto, "
                "puede bloquear su archivo de cookies. Ciérralo por completo si falla."
            )

        job = DownloadJobResponse(
            job_id=job_id,
            url=str(request.url),
            mode=request.mode,
            browser=request.browser,
            quality=request.quality,
            status=DownloadStatus.QUEUED,
            progress_percent=0.0,
            status_message="En cola para procesamiento...",
            created_at=datetime.now(timezone.utc),
            cookie_warning=cookie_advisory,
        )

        with self._lock:
            self._jobs[job_id] = job
            self._order.insert(0, job_id)
            if len(self._order) > MAX_HISTORY_ITEMS:
                removed_id = self._order.pop()
                self._jobs.pop(removed_id, None)

        self._persist_history()
        return job.model_copy(deep=True)

    def _update_job(
        self,
        job_id: str,
        *,
        status: DownloadStatus | None = None,
        engine: EngineType | None = None,
        fallback_used: bool | None = None,
        progress_percent: float | None = None,
        status_message: str | None = None,
        files: list[DownloadedFileInfo] | None = None,
        error_detail: str | None = None,
        cookie_warning: str | None = None,
        completed_at: datetime | None = None,
    ) -> None:
        with self._lock:
            job = self._jobs.get(job_id)
            if job is None:
                return
            if status is not None:
                job.status = status
            if engine is not None:
                job.engine = engine
            if fallback_used is not None:
                job.fallback_used = fallback_used
            if progress_percent is not None:
                job.progress_percent = round(min(100.0, max(0.0, progress_percent)), 1)
            if status_message is not None:
                job.status_message = status_message
            if files is not None:
                job.files = files
            if error_detail is not None:
                job.error_detail = error_detail
            if cookie_warning is not None:
                job.cookie_warning = cookie_warning
            if completed_at is not None:
                job.completed_at = completed_at

    def _collect_and_sanitize_files(self, job_id: str, job_dir: Path) -> list[DownloadedFileInfo]:
        """Normaliza los nombres descargados dentro de job_dir y construye su metadata."""
        collected: list[DownloadedFileInfo] = []
        if not job_dir.exists():
            return collected

        raw_files = sorted(
            (
                p
                for p in job_dir.rglob("*")
                if p.is_file() and p.suffix.lower() not in _TEMP_EXTS and not p.name.startswith(".")
            ),
            key=lambda p: p.name.lower(),
        )

        for idx, file_path in enumerate(raw_files, start=1):
            safe_name = sanitize_filename(file_path.name, fallback_stem=f"media_{idx}")
            target_path = job_dir / safe_name

            if file_path.resolve() != target_path.resolve():
                counter = 1
                while target_path.exists():
                    stem = Path(safe_name).stem
                    suffix = Path(safe_name).suffix
                    target_path = job_dir / f"{stem}_{counter}{suffix}"
                    counter += 1
                shutil.move(str(file_path), str(target_path))
                file_path = target_path

            relative_path = f"{job_id}/{file_path.name}"
            encoded_rel = quote(relative_path, safe="/")
            collected.append(
                DownloadedFileInfo(
                    filename=file_path.name,
                    relative_path=relative_path,
                    size_bytes=file_path.stat().st_size,
                    media_type=classify_media_type(file_path),
                    download_url=f"/api/files/{encoded_rel}",
                )
            )

        # Limpiar subdirectorios vacíos residuales
        for subdir in sorted(job_dir.rglob("*"), reverse=True):
            if subdir.is_dir():
                try:
                    subdir.rmdir()
                except OSError:
                    pass

        return collected

    async def process_job(self, job_id: str, request: DownloadRequest) -> None:
        """Orquesta la descarga con yt-dlp y respaldo automático a gallery-dl."""
        job_dir = ensure_downloads_dir() / job_id
        job_dir.mkdir(parents=True, exist_ok=True)

        def _progress_cb(pct: float, msg: str) -> None:
            self._update_job(job_id, progress_percent=pct, status_message=msg)

        self._update_job(
            job_id,
            status=DownloadStatus.RUNNING,
            progress_percent=3.0,
            status_message="Iniciando motor de descarga...",
        )

        url_str = str(request.url)
        outcome: StrategyOutcome

        if request.mode == DownloadMode.GALLERY:
            self._update_job(job_id, engine=EngineType.GALLERY_DL)
            outcome = await self._gallery_dl.execute(url_str, job_dir, request, _progress_cb)
        else:
            self._update_job(job_id, engine=EngineType.YT_DLP)
            outcome = await self._yt_dlp.execute(url_str, job_dir, request, _progress_cb)

            # Verificar si se descargaron archivos válidos aunque yt-dlp saliera con 0
            preliminary_files = self._collect_and_sanitize_files(job_id, job_dir)
            if (not outcome.success and outcome.should_fallback) or (
                outcome.success and not preliminary_files
            ):
                self._update_job(
                    job_id,
                    engine=EngineType.GALLERY_DL,
                    fallback_used=True,
                    progress_percent=15.0,
                    status_message="Sin video compatible en yt-dlp. Activando respaldo gallery-dl...",
                )
                outcome = await self._gallery_dl.execute(url_str, job_dir, request, _progress_cb)

        files = self._collect_and_sanitize_files(job_id, job_dir)
        now = datetime.now(timezone.utc)

        if outcome.success and files:
            engine_label = outcome.engine.value
            suffix_msg = " (respaldo automático)" if outcome.engine == EngineType.GALLERY_DL and request.mode != DownloadMode.GALLERY else ""
            self._update_job(
                job_id,
                status=DownloadStatus.COMPLETED,
                engine=outcome.engine,
                progress_percent=100.0,
                status_message=f"Completado con {engine_label}{suffix_msg} · {len(files)} archivo(s).",
                files=files,
                cookie_warning=outcome.cookie_warning,
                completed_at=now,
            )
        else:
            # Limpiar directorio vacío si no hubo archivos
            if not files:
                shutil.rmtree(job_dir, ignore_errors=True)
            err = outcome.error_message or (
                "El enlace no generó archivos descargables. Prueba seleccionar cookies de navegador."
            )
            self._update_job(
                job_id,
                status=DownloadStatus.FAILED,
                engine=outcome.engine,
                progress_percent=0.0,
                status_message="Descarga fallida",
                error_detail=err,
                cookie_warning=outcome.cookie_warning,
                completed_at=now,
            )

        self._persist_history()

    def get_job(self, job_id: str) -> DownloadJobResponse | None:
        """Obtiene el estado actual de un trabajo por ID."""
        with self._lock:
            job = self._jobs.get(job_id)
            return job.model_copy(deep=True) if job is not None else None

    def list_history(self) -> list[DownloadJobResponse]:
        """Devuelve la lista ordenada del historial reciente."""
        with self._lock:
            return [
                self._jobs[jid].model_copy(deep=True)
                for jid in self._order
                if jid in self._jobs
            ]

    def delete_job(self, job_id: str) -> bool:
        """Elimina un registro del historial y su carpeta asociada en disco."""
        with self._lock:
            existed = self._jobs.pop(job_id, None) is not None
            if job_id in self._order:
                self._order.remove(job_id)

        if not existed:
            return False

        try:
            safe_dir = resolve_safe_job_dir(job_id)
            if safe_dir != DOWNLOADS_DIR and safe_dir.exists():
                shutil.rmtree(safe_dir, ignore_errors=True)
        except (ValueError, PermissionError):
            pass

        self._persist_history()
        return True

    def open_local_folder(self, job_id: str | None = None) -> Path:
        """Abre la carpeta de descargas en el explorador nativo del sistema operativo."""
        target = resolve_safe_job_dir(job_id)

        if sys.platform.startswith("win"):
            os.startfile(str(target))  # type: ignore[attr-defined]
        elif sys.platform == "darwin":
            subprocess.Popen(["open", str(target)], shell=False)
        else:
            if not os.environ.get("DISPLAY") and not os.environ.get("WAYLAND_DISPLAY"):
                raise RuntimeError(
                    "Entorno sin servidor gráfico (headless). Usa la descarga directa al navegador."
                )
            subprocess.Popen(["xdg-open", str(target)], shell=False)

        return target

    @staticmethod
    def get_environment_health() -> dict[str, object]:
        """Verifica disponibilidad de ffmpeg, yt-dlp y gallery-dl."""
        return {
            "status": "ok",
            "platform": sys.platform,
            "ffmpeg_available": shutil.which("ffmpeg") is not None,
            "yt_dlp_available": importlib.util.find_spec("yt_dlp") is not None,
            "gallery_dl_available": importlib.util.find_spec("gallery_dl") is not None,
            "downloads_dir": str(ensure_downloads_dir()),
        }


downloader_service = MediaDownloaderService()
