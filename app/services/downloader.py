"""Servicios de descarga, vista previa, colecciones, errores humanos y registro de actividad."""

from __future__ import annotations

import html as html_lib
import json
import os
import re
import shutil
import subprocess
import sys
import threading
import time
import uuid
from abc import ABC, abstractmethod
from collections.abc import Callable
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Literal
from urllib.parse import quote, urlparse
import urllib.request

from starlette.concurrency import run_in_threadpool

from app.schemas import (
    ActivityLogEntry,
    BrowserType,
    CollectionItem,
    DownloadedFileInfo,
    DownloadJobResponse,
    DownloadMode,
    DownloadRequest,
    DownloadStatus,
    HumanErrorInfo,
    LogLevel,
    PreviewMediaItem,
    PreviewRequest,
    PreviewResponse,
    QualityOption,
)

BASE_DIR = Path(__file__).resolve().parent.parent.parent
DOWNLOADS_DIR = (BASE_DIR / "downloads").resolve()
HISTORY_FILE = DOWNLOADS_DIR / ".history.json"
COLLECTIONS_FILE = DOWNLOADS_DIR / ".collections.json"
ACTIVITY_LOG_FILE = DOWNLOADS_DIR / ".activity_log.json"

MAX_HISTORY_ITEMS = 80
MAX_LOG_ENTRIES = 250
IDLE_TIMEOUT_SECONDS = 180
PROCESS_TIMEOUT_SECONDS = 7200
PREVIEW_TIMEOUT_SECONDS = 45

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
    used_gallery_engine: bool = False
    stderr_log: str = ""
    stdout_log: str = ""
    cookie_warning: str | None = None
    should_fallback: bool = False
    error_info: HumanErrorInfo | None = None


def ensure_downloads_dir() -> Path:
    """Garantiza que el directorio raíz de descargas exista."""
    DOWNLOADS_DIR.mkdir(parents=True, exist_ok=True)
    return DOWNLOADS_DIR


def detect_platform_name(url: str) -> str:
    """Identifica el nombre amigable de la plataforma a partir de la URL."""
    host = (urlparse(url).hostname or "").lower()
    if "youtube.com" in host or "youtu.be" in host:
        return "YouTube"
    if "twitter.com" in host or "x.com" in host:
        return "X (Twitter)"
    if any(k in host for k in ("instagram.com", "ddinstagram.com", "kkinstagram.com", "eeinstagram.com")):
        return "Instagram"
    if "facebook.com" in host or "fb.watch" in host or "fb.com" in host:
        return "Facebook"
    if "tiktok.com" in host:
        return "TikTok"
    if "reddit.com" in host or "redd.it" in host:
        return "Reddit"
    if "twitch.tv" in host:
        return "Twitch"
    if "vimeo.com" in host:
        return "Vimeo"
    if "pornhub." in host:
        return "Pornhub"
    return host.replace("www.", "") or "Web"


def sanitize_filename(filename: str, fallback_stem: str = "archivo_multimedia") -> str:
    """Limpia un nombre de archivo eliminando caracteres peligrosos o reservados."""
    raw_path = Path(filename)
    suffix = re.sub(r"[^a-zA-Z0-9.]", "", raw_path.suffix)[:16]
    stem = raw_path.stem

    cleaned = re.sub(r'[<>:"/\\|?*#%\x00-\x1f]', "_", stem)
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
        raise ValueError("Identificador de descarga inválido.")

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
    """Detecta bloqueos típicos de cookies en navegadores sobre Windows."""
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
                f"{browser.value.title()} mantiene bloqueada la sesión mientras está abierto en Windows. "
                "Cierra todas sus ventanas (incluido el ícono junto al reloj) o usa Firefox."
            )
        return (
            f"No fue posible leer la sesión de {browser.value.title()}. "
            "Comprueba que hayas iniciado sesión en esa plataforma."
        )
    return None


def _extract_diagnostic_detail(
    log_text: str,
    *,
    platform: str = "",
    stage: str = "",
    return_code: int | None = None,
    last_progress: str = "",
) -> str | None:
    """Extrae líneas clave de fallo, fase y estado técnico para el registro de errores."""
    lines = [ln.strip() for ln in log_text.splitlines() if ln.strip()]
    error_lines: list[str] = []
    markers = (
        "error:",
        "http error",
        "unable to",
        "failed",
        "timed out",
        "timeout",
        "incomplete",
        "connection",
        "reset by peer",
        "no space left",
        "permission",
        "inactividad",
        "ffmpeg",
        "exception",
        "traceback",
        "errno",
    )
    for ln in lines:
        low = ln.lower()
        if any(m in low for m in markers):
            error_lines.append(ln)

    selected = error_lines[-4:] if error_lines else lines[-4:]
    meta_parts: list[str] = []
    if platform:
        meta_parts.append(f"Plataforma: {platform}")
    if stage:
        meta_parts.append(f"Fase: {stage}")
    if last_progress:
        meta_parts.append(f"Último estado: {last_progress}")
    if return_code is not None:
        meta_parts.append(f"Código: {return_code}")

    header = " · ".join(meta_parts)
    body = " | ".join(selected)
    combined = f"{header}\n{body}".strip() if header and body else (header or body)
    return combined[:700] if combined else None


def translate_error_for_human(
    log_text: str,
    browser: BrowserType = BrowserType.NONE,
    *,
    platform: str = "",
    stage: str = "",
    return_code: int | None = None,
    last_progress: str = "",
) -> HumanErrorInfo:
    """Traduce errores técnicos a explicaciones claras incluyendo detalle real del fallo."""
    lowered = log_text.lower()
    cookie_warning = detect_cookie_lock_warning(log_text, browser)
    detail = _extract_diagnostic_detail(
        log_text,
        platform=platform,
        stage=stage,
        return_code=return_code,
        last_progress=last_progress,
    )

    if cookie_warning:
        return HumanErrorInfo(
            summary="No pudimos leer tu sesión del navegador",
            explanation=cookie_warning,
            suggestion="Cierra completamente el navegador elegido e inténtalo de nuevo, o cambia a Firefox.",
            detail=detail,
        )

    if any(k in lowered for k in ("no space left on device", "disk full", "enospc")):
        return HumanErrorInfo(
            summary="Espacio insuficiente en el disco",
            explanation="El almacenamiento local se quedó sin espacio disponible mientras se guardaba el archivo.",
            suggestion="Libera espacio en la unidad donde está la carpeta downloads y vuelve a intentarlo.",
            detail=detail,
        )

    if any(k in lowered for k in ("geo-restricted", "not available in your country", "geoblocked", "country")):
        return HumanErrorInfo(
            summary="Video bloqueado por región geográfica",
            explanation="La plataforma restringe la reproducción de este video en la ubicación actual de tu red.",
            suggestion="Verifica si puedes abrirlo directamente en tu navegador desde tu red actual.",
            detail=detail,
        )

    if any(k in lowered for k in ("sign in", "login required", "private", "members-only", "protected tweets", "confirm your age")):
        return HumanErrorInfo(
            summary="Este contenido requiere sesión iniciada",
            explanation="La publicación es privada, restringida por edad o visible solo para usuarios registrados.",
            suggestion="Selecciona el navegador donde tienes tu cuenta abierta en el apartado 'Sesión del navegador' y vuelve a intentarlo.",
            detail=detail,
        )

    if any(k in lowered for k in ("http error 403", "forbidden", "status 403", "403 forbidden")):
        return HumanErrorInfo(
            summary="La plataforma rechazó la transferencia (HTTP 403)",
            explanation="El servidor bloqueó la petición o expiró el enlace temporal firmado durante la descarga.",
            suggestion="Vuelve a generar la vista previa para refrescar el enlace o activa la sesión de tu navegador.",
            detail=detail,
        )

    if any(k in lowered for k in ("404", "not found", "has been deleted", "unavailable", "does not exist", "removed")):
        return HumanErrorInfo(
            summary="La publicación no existe o fue eliminada",
            explanation="La plataforma indica que el enlace ya no está disponible públicamente o fue borrado por su autor.",
            suggestion="Verifica que el enlace esté completo y que puedas abrirlo directamente en una pestaña.",
            detail=detail,
        )

    if any(k in lowered for k in ("429", "too many requests", "rate limit", "try again later")):
        return HumanErrorInfo(
            summary="Límite temporal de solicitudes alcanzado",
            explanation="La plataforma detectó varias consultas seguidas y pausó temporalmente el acceso.",
            suggestion="Espera unos minutos antes de reintentar o usa la sesión de tu navegador para evitar límites de invitado.",
            detail=detail,
        )

    if any(k in lowered for k in ("inactividad", "sin progreso", "tiempo de espera")):
        return HumanErrorInfo(
            summary="La transferencia se detuvo sin recibir datos",
            explanation="La conexión dejó de enviar bytes durante varios minutos (posible corte de red o bloqueo del servidor de medios).",
            suggestion="Revisa el detalle técnico e inténtalo de nuevo o prueba una resolución inferior.",
            detail=detail,
        )

    if any(
        k in lowered
        for k in (
            "timed out",
            "timeout",
            "connection",
            "name resolution",
            "network",
            "ssl",
            "reset by peer",
            "incompleteread",
            "broken pipe",
            "eof occurred",
        )
    ):
        return HumanErrorInfo(
            summary="Interrupción de conexión durante la descarga",
            explanation="El servidor cortó o dejó de responder a mitad de la transferencia del archivo.",
            suggestion="Inténtalo de nuevo (yt-dlp reanudará si el archivo es compatible) o selecciona una calidad menor.",
            detail=detail,
        )

    if any(k in lowered for k in ("ffmpeg", "postprocessing", "merger", "unable to merge", "moov atom")):
        return HumanErrorInfo(
            summary="Error al ensamblar el archivo con ffmpeg",
            explanation="Se descargaron los datos pero falló la unión o conversión final de video y audio.",
            suggestion="Revisa el detalle técnico en el registro para verificar si faltan códecs, memoria o espacio en disco.",
            detail=detail,
        )

    if any(k in lowered for k in ("unsupported url", "no video formats", "no media found", "there is no video")):
        return HumanErrorInfo(
            summary="No encontramos archivos multimedia descargables",
            explanation="La página no contiene un video, audio o galería compatible con extracción directa.",
            suggestion="Asegúrate de copiar el enlace directo de la publicación (no de la página principal ni de una búsqueda).",
            detail=detail,
        )

    return HumanErrorInfo(
        summary="No pudimos procesar este enlace",
        explanation="Ocurrió un error al descargar o procesar este recurso desde la plataforma.",
        suggestion="Abre el detalle técnico para ver el motivo exacto, actualiza yt-dlp si aplica o prueba con cookies del navegador.",
        detail=detail,
    )


_VIDEO_ONLY_HOSTS = ("pornhub.", "youtube.com", "youtu.be", "twitch.tv", "vimeo.com", "xvideos.", "xnxx.")


def _is_gallery_fallback_candidate(stderr_log: str, url: str) -> bool:
    """Determina si el fallo corresponde exclusivamente a una URL de imágenes o galería."""
    host = (urlparse(url).hostname or "").lower()
    if any(token in host for token in _VIDEO_ONLY_HOSTS):
        return False

    lowered = stderr_log.lower()
    fallback_markers = (
        "unsupported url",
        "no video formats found",
        "there is no video",
        "does not contain a video",
        "no media found",
        "unable to extract video",
    )
    return any(marker in lowered for marker in fallback_markers)


def _dir_total_bytes(watch_dir: Path | None) -> int:
    if watch_dir is None or not watch_dir.exists():
        return 0
    total = 0
    try:
        for p in watch_dir.rglob("*"):
            if p.is_file():
                try:
                    total += p.stat().st_size
                except OSError:
                    pass
    except OSError:
        pass
    return total


def _run_subprocess_streaming(
    cmd: list[str],
    on_line: Callable[[str], None] | None = None,
    timeout_seconds: int = PROCESS_TIMEOUT_SECONDS,
    idle_timeout_seconds: int = IDLE_TIMEOUT_SECONDS,
    watch_dir: Path | None = None,
) -> tuple[int, str]:
    """Ejecuta un subproceso monitorizando inactividad real (salida y bytes en disco) sin cortar descargas grandes activas."""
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
    stop_event = threading.Event()
    kill_reason: list[str] = []
    activity_lock = threading.Lock()
    start_time = time.monotonic()
    last_activity = [start_time]
    last_bytes = [_dir_total_bytes(watch_dir)]

    def _touch_activity() -> None:
        with activity_lock:
            last_activity[0] = time.monotonic()

    def _watchdog() -> None:
        while not stop_event.wait(3.0):
            now = time.monotonic()
            cur_bytes = _dir_total_bytes(watch_dir)
            with activity_lock:
                if cur_bytes > last_bytes[0]:
                    last_bytes[0] = cur_bytes
                    last_activity[0] = now
                idle_elapsed = now - last_activity[0]

            if idle_elapsed >= idle_timeout_seconds:
                kill_reason.append(
                    f"Tiempo de espera por inactividad agotado ({idle_timeout_seconds}s sin progreso ni datos nuevos en disco)."
                )
                try:
                    process.kill()
                except OSError:
                    pass
                return

            if (now - start_time) >= timeout_seconds:
                kill_reason.append(
                    f"Tiempo máximo total excedido ({timeout_seconds}s ejecutando el proceso)."
                )
                try:
                    process.kill()
                except OSError:
                    pass
                return

    watcher = threading.Thread(target=_watchdog, daemon=True)
    watcher.start()

    try:
        if process.stdout is not None:
            for raw_line in process.stdout:
                _touch_activity()
                line = raw_line.rstrip("\r\n")
                output_lines.append(line)
                if len(output_lines) > 400:
                    output_lines = output_lines[-400:]
                if on_line is not None:
                    on_line(line)
        return_code = process.wait()
    finally:
        stop_event.set()
        watcher.join(timeout=1.0)
        if process.stdout is not None:
            process.stdout.close()

    if kill_reason:
        output_lines.append(kill_reason[0])
        return -1, "\n".join(output_lines)

    return return_code, "\n".join(output_lines)


def _run_subprocess_capture(
    cmd: list[str],
    timeout_seconds: int = PREVIEW_TIMEOUT_SECONDS,
) -> tuple[int, str, str]:
    """Ejecuta un subproceso corto capturando stdout y stderr por separado."""
    env = os.environ.copy()
    env["PYTHONIOENCODING"] = "utf-8"

    try:
        completed = subprocess.run(
            cmd,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=timeout_seconds,
            shell=False,
            env=env,
        )
        return completed.returncode, completed.stdout, completed.stderr
    except subprocess.TimeoutExpired:
        return -1, "", "Tiempo de espera agotado al consultar la vista previa."


def _build_proxy_url(raw_url: str | None, referer: str | None = None) -> str | None:
    if not raw_url or not (raw_url.startswith("http://") or raw_url.startswith("https://")):
        return None
    proxy = f"/api/preview-proxy?url={quote(raw_url, safe='')}"
    if referer and (referer.startswith("http://") or referer.startswith("https://")):
        proxy += f"&ref={quote(referer, safe='')}"
    return proxy


class DownloaderStrategy(ABC):
    """Interfaz base del patrón Strategy para motores de descarga."""

    @abstractmethod
    async def execute(
        self,
        url: str,
        target_dir: Path,
        request: DownloadRequest,
        on_progress: Callable[[float, str], None],
    ) -> StrategyOutcome:
        """Ejecuta la descarga en el directorio objetivo reportando progreso."""


_BROWSER_UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"
)


_PORNHUB_AGE_COOKIES = (
    "accessAgeDisclaimerPH=1; accessAgeDisclaimerUK=1; accessPH=1; "
    "age_verified=1; platform=pc; cookieConsent=1; cookiesBanner=1"
)


def _extract_balanced_json(text: str, start_idx: int) -> str | None:
    """Extrae un objeto JSON balanceado desde el primer '{' respetando cadenas."""
    depth = 0
    in_string = False
    escaped = False
    for idx in range(start_idx, len(text)):
        ch = text[idx]
        if in_string:
            if escaped:
                escaped = False
            elif ch == "\\":
                escaped = True
            elif ch == '"':
                in_string = False
            continue
        if ch == '"':
            in_string = True
        elif ch == "{":
            depth += 1
        elif ch == "}":
            depth -= 1
            if depth == 0:
                return text[start_idx : idx + 1]
    return None


def _extract_pornhub_direct(url_str: str) -> dict[str, Any]:
    """Extractor directo de respaldo para Pornhub (flashvars, mediaDefinitions y get_media)."""
    parsed = urlparse(url_str)
    origin = f"{parsed.scheme or 'https'}://{parsed.netloc}"
    req = urllib.request.Request(
        url_str,
        headers={
            "User-Agent": _BROWSER_UA,
            "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
            "Accept-Language": "en-US,en;q=0.9,es;q=0.8",
            "Cookie": _PORNHUB_AGE_COOKIES,
            "Referer": f"{origin}/",
        },
    )
    with urllib.request.urlopen(req, timeout=15) as resp:  # noqa: S310
        effective_url = resp.geturl() or url_str
        html = resp.read(2_500_000).decode("utf-8", errors="replace")

    if urlparse(effective_url).path == "/" and "mediaDefinitions" not in html:
        raise ValueError("La región actual de red restringe el acceso directo a este video de Pornhub.")

    fv: dict[str, Any] | None = None
    fv_match = re.search(r"(?:var|window\.)?\s*flashvars_\d+\s*=\s*\{", html)
    if fv_match:
        brace_idx = html.find("{", fv_match.start())
        raw_obj = _extract_balanced_json(html, brace_idx) if brace_idx >= 0 else None
        if raw_obj:
            try:
                fv = json.loads(raw_obj)
            except Exception:
                fv = None

    if fv is None:
        m_idx = html.find('"mediaDefinitions"')
        if m_idx != -1:
            arr_start = html.find("[", m_idx)
            arr_end = html.find("];", arr_start) if arr_start >= 0 else -1
            if arr_start >= 0 and arr_end > arr_start:
                try:
                    fv = {"mediaDefinitions": json.loads(html[arr_start : arr_end + 1])}
                except Exception:
                    fv = None

    if not fv:
        raise ValueError("No se encontraron definiciones de reproducción en la página.")

    def _is_true(val: Any) -> bool:
        return val in (True, "true", 1, "1")

    if _is_true(fv.get("video_unavailable")) or _is_true(fv.get("video_unavailable_country")):
        raise ValueError("Este video está restringido por región o fue eliminado.")

    media_defs = fv.get("mediaDefinitions") or []
    hls_variants: list[tuple[int, str]] = []
    mp4_variants: list[tuple[int, str]] = []
    remote_endpoints: list[str] = []

    for item in media_defs:
        if not isinstance(item, dict):
            continue
        raw_vurl = str(item.get("videoUrl") or "").strip()
        if raw_vurl.startswith("//"):
            raw_vurl = f"https:{raw_vurl}"
        if not raw_vurl.startswith("http"):
            continue
        q_raw = item.get("quality")
        if isinstance(q_raw, list) and q_raw:
            q_raw = q_raw[0]
        try:
            q_num = int(str(q_raw or 0))
        except ValueError:
            q_num = 0
        fmt = str(item.get("format") or "").lower()
        if fmt == "hls":
            hls_variants.append((q_num, raw_vurl))
        elif fmt == "mp4" and not item.get("remote"):
            mp4_variants.append((q_num, raw_vurl))
        elif fmt == "mp4" and item.get("remote"):
            remote_endpoints.append(raw_vurl)

    if not hls_variants and not mp4_variants and remote_endpoints:
        for endpoint in remote_endpoints:
            try:
                gm_req = urllib.request.Request(
                    endpoint,
                    headers={
                        "User-Agent": _BROWSER_UA,
                        "Accept": "application/json, text/plain, */*",
                        "Cookie": _PORNHUB_AGE_COOKIES,
                        "Referer": effective_url,
                    },
                )
                with urllib.request.urlopen(gm_req, timeout=10) as gm_resp:  # noqa: S310
                    if "json" in (gm_resp.headers.get("Content-Type") or "").lower():
                        gm_items = json.loads(gm_resp.read(500_000).decode("utf-8", errors="replace"))
                        if isinstance(gm_items, list):
                            for entry in gm_items:
                                if not isinstance(entry, dict):
                                    continue
                                u = str(entry.get("videoUrl") or "").strip()
                                if u.startswith("//"):
                                    u = f"https:{u}"
                                if u.startswith("http"):
                                    try:
                                        q = int(str(entry.get("quality") or 0))
                                    except ValueError:
                                        q = 0
                                    if entry.get("format") == "hls" or ".m3u8" in u:
                                        hls_variants.append((q, u))
                                    else:
                                        mp4_variants.append((q, u))
            except Exception:
                continue

    hls_variants.sort(key=lambda x: x[0], reverse=True)
    mp4_variants.sort(key=lambda x: x[0], reverse=True)
    if not hls_variants and not mp4_variants:
        raise ValueError("No se encontraron flujos públicos reproducibles.")

    title = str(fv.get("video_title") or "Video de Pornhub").strip()
    duration = fv.get("video_duration")
    raw_thumb = str(fv.get("image_url") or "").strip()
    if raw_thumb.startswith("//"):
        raw_thumb = f"https:{raw_thumb}"
    referer = f"{urlparse(effective_url).scheme}://{urlparse(effective_url).netloc}/"

    return {
        "effective_url": effective_url,
        "title": title,
        "duration": int(duration) if isinstance(duration, (int, float)) else None,
        "thumb": raw_thumb or None,
        "referer": referer,
        "hls_variants": hls_variants,
        "mp4_variants": mp4_variants,
    }


_CRAWLER_UA = "facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)"
_DISCORD_UA = "Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)"


def _extract_instagram_direct(url: str) -> dict[str, Any]:
    """Extractor directo de respaldo para publicaciones, reels y carruseles públicos de Instagram."""
    effective_url = url
    if "/share/" in effective_url.lower():
        for ua in (_CRAWLER_UA, _BROWSER_UA):
            try:
                req = urllib.request.Request(effective_url, headers={"User-Agent": ua})
                with urllib.request.urlopen(req, timeout=10) as resp:  # noqa: S310
                    final_u = resp.geturl()
                    if re.search(r"/(?:p|reel|reels|tv)/", final_u, re.I):
                        effective_url = final_u
                        break
                    body = resp.read(300_000).decode("utf-8", errors="replace")
                    m_og = re.search(r'property=["\']og:url["\'][^>]+content=["\']([^"\']+)["\']', body, re.I)
                    if m_og and re.search(r"/(?:p|reel|reels|tv)/", m_og.group(1), re.I):
                        effective_url = html_lib.unescape(m_og.group(1))
                        break
            except Exception:
                continue

    sc_m = re.search(
        r"(?:instagram\.com|ddinstagram\.com|kkinstagram\.com|eeinstagram\.com)/(?:[^/]+/)?(p|reel|reels|tv)/([A-Za-z0-9_-]+)",
        effective_url,
        re.I,
    )
    kind = (sc_m.group(1) if sc_m else "p").lower()
    is_reel = kind in {"reel", "reels", "tv"}
    shortcode = sc_m.group(2) if sc_m else None
    norm_url = f"https://www.instagram.com/{'reel' if is_reel else 'p'}/{shortcode}/" if shortcode else effective_url

    def _fetch_text(target: str, ua: str, timeout: int = 10) -> str:
        req = urllib.request.Request(target, headers={"User-Agent": ua, "Accept-Language": "en-US,en;q=0.9"})
        with urllib.request.urlopen(req, timeout=timeout) as resp:  # noqa: S310
            return resp.read(1_800_000).decode("utf-8", errors="replace")

    def _meta(page: str, prop: str) -> str | None:
        m = re.search(
            rf'<meta[^>]+(?:property|name)=["\']{re.escape(prop)}["\'][^>]+content=["\']([^"\']+)["\']',
            page,
            re.I,
        ) or re.search(
            rf'<meta[^>]+content=["\']([^"\']+)["\'][^>]+(?:property|name)=["\']{re.escape(prop)}["\']',
            page,
            re.I,
        )
        return html_lib.unescape(m.group(1)).strip() if m else None

    slides: list[dict[str, Any]] = []
    title = "Publicación de Instagram"
    uploader = "Instagram"
    duration: int | None = None

    if shortcode:
        for embed_path in (f"https://www.instagram.com/p/{shortcode}/embed/captioned/", f"https://www.instagram.com/p/{shortcode}/embed/"):
            try:
                emb_html = _fetch_text(embed_path, _CRAWLER_UA)
                ctx_m = re.search(r'"contextJSON"\s*:\s*("(?:[^"\\]|\\.)*")', emb_html)
                if ctx_m:
                    ctx_obj = json.loads(json.loads(ctx_m.group(1)))
                    media_node = (ctx_obj.get("gql_data") or {}).get("shortcode_media") or ctx_obj.get("shortcode_media") or {}
                    owner_name = (media_node.get("owner") or {}).get("username")
                    if owner_name:
                        uploader = f"@{owner_name}"
                    cap_edges = ((media_node.get("edge_media_to_caption") or {}).get("edges") or [])
                    if cap_edges and isinstance(cap_edges[0], dict):
                        cap_text = ((cap_edges[0].get("node") or {}).get("text") or "").strip()
                        if cap_text:
                            title = cap_text[:150]
                    if isinstance(media_node.get("video_duration"), (int, float)):
                        duration = int(media_node["video_duration"])
                    sidecar = ((media_node.get("edge_sidecar_to_children") or {}).get("edges") or [])
                    nodes = [e.get("node") for e in sidecar if isinstance(e, dict) and e.get("node")] if sidecar else [media_node]
                    for node in nodes:
                        if node.get("is_video") and isinstance(node.get("video_url"), str):
                            slides.append({"media_type": "video", "url": node["video_url"], "thumb": node.get("display_url")})
                        elif isinstance(node.get("display_url"), str):
                            slides.append({"media_type": "image", "url": node["display_url"], "thumb": node["display_url"]})
                    if slides:
                        break
            except Exception:
                continue

    if not slides:
        for ua in (_CRAWLER_UA, _BROWSER_UA):
            try:
                page_html = _fetch_text(norm_url, ua)
                og_title = _meta(page_html, "og:title")
                if og_title and not re.match(r"^(?:Instagram|Login)", og_title, re.I):
                    title = og_title[:150]
                og_vid = (
                    _meta(page_html, "og:video:secure_url")
                    or _meta(page_html, "og:video:url")
                    or _meta(page_html, "og:video")
                )
                og_img = _meta(page_html, "og:image")
                if og_vid and og_vid.startswith("http"):
                    slides.append({"media_type": "video", "url": og_vid, "thumb": og_img})
                    break
                if og_img and og_img.startswith("http") and not slides:
                    slides.append({"media_type": "image", "url": og_img, "thumb": og_img})
            except Exception:
                continue

    if shortcode and (not slides or all(s["media_type"] == "image" for s in slides)):
        try:
            kk_req = urllib.request.Request(
                f"https://kkinstagram.com/{'reel' if is_reel else 'p'}/{shortcode}/",
                headers={"User-Agent": _DISCORD_UA, "Range": "bytes=0-1"},
            )
            with urllib.request.urlopen(kk_req, timeout=8) as kk_resp:  # noqa: S310
                ct = (kk_resp.headers.get("Content-Type") or "").lower()
                final_u = kk_resp.geturl()
                if ct.startswith("video/") and final_u.startswith("http"):
                    thumb_existing = slides[0]["thumb"] if slides else None
                    slides = [{"media_type": "video", "url": final_u, "thumb": thumb_existing}]
                elif ct.startswith("image/") and final_u.startswith("http") and not slides:
                    slides = [{"media_type": "image", "url": final_u, "thumb": final_u}]
        except Exception:
            pass

    if not slides:
        raise ValueError("No se encontró contenido público accesible en Instagram.")

    return {
        "effective_url": norm_url,
        "title": title,
        "uploader": uploader,
        "duration": duration,
        "slides": slides,
    }


def _append_site_headers(cmd: list[str], url: str, browser: BrowserType) -> None:
    """Agrega cabeceras estándar de navegador y cookies públicas de consentimiento si aplican."""
    cmd.extend(
        [
            "--user-agent",
            _BROWSER_UA,
            "--add-header",
            "Accept-Language:en-US,en;q=0.9,es;q=0.8",
        ]
    )
    host = (urlparse(url).hostname or "").lower()
    if browser == BrowserType.NONE and "pornhub." in host:
        origin = f"{urlparse(url).scheme or 'https'}://{host}/"
        cmd.extend(
            [
                "--add-header",
                f"Cookie:{_PORNHUB_AGE_COOKIES}",
                "--add-header",
                f"Referer:{origin}",
            ]
        )


class YtDlpStrategy(DownloaderStrategy):
    """Estrategia principal de video y audio con configuración independiente por plataforma."""

    def _build_base_command(
        self, url: str, target_dir: Path, request: DownloadRequest, *, prefer_hls: bool = False
    ) -> list[str]:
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
            "--continue",
            "--restrict-filenames",
            "--concurrent-fragments",
            "6",
            "--retries",
            "15",
            "--fragment-retries",
            "15",
            "--extractor-retries",
            "5",
            "--file-access-retries",
            "5",
            "--retry-sleep",
            "http:exp=1:10",
            "--retry-sleep",
            "fragment:exp=1:10",
            "--socket-timeout",
            "45",
            "--newline",
            "--no-color",
            "--paths",
            str(target_dir),
            "-o",
            output_template,
        ]

        _append_site_headers(cmd, url, request.browser)

        if request.mode == DownloadMode.AUDIO:
            if ffmpeg_available:
                fmt = "ba[protocol*=m3u8]/ba/b" if prefer_hls else "ba/b"
                cmd.extend(["-f", fmt, "-x", "--audio-format", "mp3", "--audio-quality", "0"])
            else:
                cmd.extend(["-f", "ba[ext=m4a]/ba/b"])
        else:
            if ffmpeg_available:
                if request.quality == QualityOption.BEST:
                    fmt = (
                        "bv*[protocol*=m3u8]+ba[protocol*=m3u8]/b[protocol*=m3u8]/bv*+ba/b"
                        if prefer_hls
                        else "bv*+ba/b"
                    )
                else:
                    height = request.quality.value
                    fmt = (
                        f"bv*[height<={height}][protocol*=m3u8]+ba[protocol*=m3u8]"
                        f"/b[height<={height}][protocol*=m3u8]/bv*[height<={height}]+ba/b[height<={height}]/b"
                        if prefer_hls
                        else f"bv*[height<={height}]+ba/b[height<={height}]/b"
                    )
                cmd.extend(["-f", fmt, "-S", "vcodec:h264,res,acodec:m4a", "--merge-output-format", "mp4"])
            else:
                if request.quality == QualityOption.BEST:
                    fmt = "b[ext=mp4]/b"
                else:
                    height = request.quality.value
                    fmt = f"b[height<={height}][ext=mp4]/b[height<={height}]/b"
                cmd.extend(["-f", fmt])

        if request.browser != BrowserType.NONE:
            cmd.extend(["--cookies-from-browser", request.browser.value])

        return cmd

    def _build_youtube_command(
        self, url: str, target_dir: Path, request: DownloadRequest, *, use_client_args: bool = True
    ) -> list[str]:
        """Construye el comando específico para YouTube priorizando H.264/AAC y clientes resilientes."""
        cmd = self._build_base_command(url, target_dir, request)
        if request.mode != DownloadMode.AUDIO and shutil.which("ffmpeg") is not None:
            cmd.extend(["-S", "vcodec:h264,res,acodec:m4a"])
        if use_client_args:
            cmd.extend(["--extractor-args", "youtube:player_client=android_vr,tv,web"])
        cmd.extend(["--", url])
        return cmd

    def _build_instagram_command(self, url: str, target_dir: Path, request: DownloadRequest) -> list[str]:
        """Construye el comando clásico de Instagram (comportamiento original yt-dlp)."""
        cmd = self._build_base_command(url, target_dir, request)
        cmd.extend(["--", url])
        return cmd

    def _build_facebook_command(self, url: str, target_dir: Path, request: DownloadRequest) -> list[str]:
        """Construye el comando de Facebook manteniendo intacto su comportamiento original."""
        cmd = self._build_base_command(url, target_dir, request)
        cmd.extend(["--", url])
        return cmd

    def _build_pornhub_command(self, url: str, target_dir: Path, request: DownloadRequest) -> list[str]:
        """Construye el comando de Pornhub manteniendo intacto su comportamiento original."""
        cmd = self._build_base_command(url, target_dir, request)
        cmd.extend(["--", url])
        return cmd

    def _build_tiktok_command(self, url: str, target_dir: Path, request: DownloadRequest) -> list[str]:
        """Construye el comando específico para TikTok priorizando H.264/AAC compatible con navegadores."""
        cmd = self._build_base_command(url, target_dir, request)
        cmd.extend(["--", url])
        return cmd

    def _build_x_command(
        self, url: str, target_dir: Path, request: DownloadRequest, *, prefer_hls: bool = True
    ) -> list[str]:
        """Construye el comando específico para X priorizando segmentos HLS (.m3u8) estables en archivos grandes."""
        cmd = self._build_base_command(url, target_dir, request, prefer_hls=prefer_hls)
        cmd.extend(["--", url])
        return cmd

    def _build_reddit_command(self, url: str, target_dir: Path, request: DownloadRequest) -> list[str]:
        """Construye el comando específico para Reddit combinando audio y video DASH en H.264/AAC."""
        cmd = self._build_base_command(url, target_dir, request)
        cmd.extend(["--", url])
        return cmd

    def _build_command(
        self, url: str, target_dir: Path, request: DownloadRequest, *, prefer_hls: bool | None = None
    ) -> list[str]:
        platform = detect_platform_name(url)
        if platform == "YouTube":
            if prefer_hls is True:
                cmd = self._build_base_command(url, target_dir, request, prefer_hls=True)
                cmd.extend(["--", url])
                return cmd
            return self._build_youtube_command(url, target_dir, request)
        if platform == "Instagram":
            return self._build_instagram_command(url, target_dir, request)
        if platform == "Facebook":
            return self._build_facebook_command(url, target_dir, request)
        if platform == "Pornhub":
            return self._build_pornhub_command(url, target_dir, request)
        if platform == "TikTok":
            return self._build_tiktok_command(url, target_dir, request)
        if platform == "X (Twitter)":
            return self._build_x_command(url, target_dir, request, prefer_hls=True if prefer_hls is None else prefer_hls)
        if platform == "Reddit":
            return self._build_reddit_command(url, target_dir, request)
        cmd = self._build_base_command(url, target_dir, request, prefer_hls=bool(prefer_hls))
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
        platform = detect_platform_name(url)
        stage_state = {"stage": "Extracción / Descarga", "last_progress": ""}

        def _handle_line(line: str) -> None:
            match = _PROGRESS_REGEX.search(line)
            if match:
                pct = min(98.0, max(5.0, float(match.group(1))))
                stage_state["stage"] = "Descargando medios"
                stage_state["last_progress"] = line.strip()[:120]
                on_progress(pct, f"Descargando archivo ({pct:.0f}%)...")
            elif "[ExtractAudio]" in line or "[Merger]" in line or "[Fixup" in line:
                stage_state["stage"] = "Combinando / Convirtiendo formato"
                stage_state["last_progress"] = line.strip()[:120]
                on_progress(95.0, "Optimizando formato final...")

        on_progress(8.0, "Preparando descarga...")
        return_code, combined_log = await run_in_threadpool(
            lambda: _run_subprocess_streaming(cmd, _handle_line, watch_dir=target_dir)
        )

        # Reintento limpio para YouTube si player_client explícito no devolvió formatos
        if (
            return_code != 0
            and platform == "YouTube"
            and detect_cookie_lock_warning(combined_log, request.browser) is None
            and "requested format is not available" in combined_log.lower()
        ):
            stage_state["stage"] = "Reintento YouTube automático"
            on_progress(12.0, "Reintentando YouTube con selector automático...")
            fallback_cmd = self._build_youtube_command(
                url, target_dir, request, use_client_args=False
            )
            return_code, combined_log = await run_in_threadpool(
                lambda: _run_subprocess_streaming(fallback_cmd, _handle_line, watch_dir=target_dir)
            )

        # Si una descarga directa (no HLS) falló por timeout de lectura/conexión en archivos muy pesados,
        # limpiar .part corruptos y cambiar automáticamente a segmentos HLS (.m3u8) si la plataforma los ofrece.
        low_log = combined_log.lower()
        already_hls = any("protocol*=m3u8" in str(arg) for arg in cmd)
        network_stall = any(
            tok in low_log
            for tok in ("read timed out", "timed out", "incompleteread", "giving up after", "inactividad")
        )
        if (
            return_code != 0
            and not already_hls
            and network_stall
            and shutil.which("ffmpeg") is not None
            and detect_cookie_lock_warning(combined_log, request.browser) is None
        ):
            for leftover in target_dir.glob("*"):
                if leftover.is_file() and leftover.suffix.lower() in _TEMP_EXTS:
                    leftover.unlink(missing_ok=True)
            stage_state["stage"] = "Reintento segmentado HLS (.m3u8)"
            on_progress(15.0, "Cambiando a descarga segmentada estable (HLS)...")
            hls_cmd = self._build_command(url, target_dir, request, prefer_hls=True)
            rc_hls, log_hls = await run_in_threadpool(
                lambda: _run_subprocess_streaming(hls_cmd, _handle_line, watch_dir=target_dir)
            )
            if rc_hls == 0:
                return_code = 0
                combined_log = log_hls
            else:
                combined_log = f"{combined_log}\n--- Reintento HLS ---\n{log_hls}".strip()

        cookie_warning = detect_cookie_lock_warning(combined_log, request.browser)
        if return_code == 0:
            return StrategyOutcome(
                success=True,
                used_gallery_engine=False,
                stdout_log=combined_log,
                cookie_warning=cookie_warning,
            )

        should_fallback = cookie_warning is None and _is_gallery_fallback_candidate(combined_log, url)
        return StrategyOutcome(
            success=False,
            used_gallery_engine=False,
            stderr_log=combined_log,
            cookie_warning=cookie_warning,
            should_fallback=should_fallback,
            error_info=translate_error_for_human(
                combined_log,
                request.browser,
                platform=platform,
                stage=stage_state["stage"],
                return_code=return_code,
                last_progress=stage_state["last_progress"],
            ),
        )


class GalleryDlStrategy(DownloaderStrategy):
    """Estrategia especializada en galerías e imágenes."""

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
        platform = detect_platform_name(url)

        def _handle_line(line: str) -> None:
            nonlocal discovered_count
            if line.strip() and not line.startswith("["):
                discovered_count += 1
                pct = min(92.0, 20.0 + discovered_count * 12.0)
                on_progress(pct, f"Guardando imágenes ({discovered_count})...")

        on_progress(15.0, "Extrayendo galería de imágenes...")
        return_code, combined_log = await run_in_threadpool(
            lambda: _run_subprocess_streaming(cmd, _handle_line, watch_dir=target_dir)
        )

        cookie_warning = detect_cookie_lock_warning(combined_log, request.browser)
        if return_code == 0:
            return StrategyOutcome(
                success=True,
                used_gallery_engine=True,
                stdout_log=combined_log,
                cookie_warning=cookie_warning,
            )

        return StrategyOutcome(
            success=False,
            used_gallery_engine=True,
            stderr_log=combined_log,
            cookie_warning=cookie_warning,
            should_fallback=False,
            error_info=translate_error_for_human(
                combined_log,
                request.browser,
                platform=platform,
                stage="Galería (gallery-dl)",
                return_code=return_code,
                last_progress=f"{discovered_count} archivos" if discovered_count else "",
            ),
        )


class MediaDownloaderService:
    """Orquestador de vistas previas, descargas, colecciones y registro de actividad."""

    def __init__(self) -> None:
        self._yt_dlp = YtDlpStrategy()
        self._gallery_dl = GalleryDlStrategy()
        self._lock = threading.Lock()
        self._jobs: dict[str, DownloadJobResponse] = {}
        self._order: list[str] = []
        self._collections: dict[str, CollectionItem] = {}
        self._logs: list[ActivityLogEntry] = []

    def initialize(self) -> None:
        """Prepara el directorio raíz y carga historial, colecciones y logs."""
        ensure_downloads_dir()
        self._load_collections()
        self._load_history()
        self._load_logs()

    def _load_collections(self) -> None:
        if not COLLECTIONS_FILE.exists():
            return
        try:
            raw_data = json.loads(COLLECTIONS_FILE.read_text(encoding="utf-8"))
            if not isinstance(raw_data, list):
                return
            with self._lock:
                for item in raw_data:
                    col = CollectionItem.model_validate(item)
                    self._collections[col.collection_id] = col
        except Exception:
            pass

    def _persist_collections(self) -> None:
        ensure_downloads_dir()
        with self._lock:
            snapshot = [c.model_dump(mode="json") for c in self._collections.values()]
        tmp_file = COLLECTIONS_FILE.with_suffix(".tmp")
        tmp_file.write_text(json.dumps(snapshot, ensure_ascii=False, indent=2), encoding="utf-8")
        tmp_file.replace(COLLECTIONS_FILE)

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
                        job.status_message = "Interrumpido al cerrar la aplicación"
                        job.error_info = HumanErrorInfo(
                            summary="La descarga no alcanzó a completarse",
                            explanation="El servicio se detuvo antes de finalizar la transferencia.",
                            suggestion="Vuelve a descargar este enlace cuando lo necesites.",
                        )
                    self._jobs[job.job_id] = job
                    self._order.append(job.job_id)
        except Exception:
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
        tmp_file.write_text(json.dumps(snapshot, ensure_ascii=False, indent=2), encoding="utf-8")
        tmp_file.replace(HISTORY_FILE)

    def _load_logs(self) -> None:
        if not ACTIVITY_LOG_FILE.exists():
            return
        try:
            raw_data = json.loads(ACTIVITY_LOG_FILE.read_text(encoding="utf-8"))
            if not isinstance(raw_data, list):
                return
            with self._lock:
                self._logs = [
                    ActivityLogEntry.model_validate(item)
                    for item in raw_data[:MAX_LOG_ENTRIES]
                ]
        except Exception:
            pass

    def _persist_logs(self) -> None:
        ensure_downloads_dir()
        with self._lock:
            snapshot = [entry.model_dump(mode="json") for entry in self._logs[:MAX_LOG_ENTRIES]]
        tmp_file = ACTIVITY_LOG_FILE.with_suffix(".tmp")
        tmp_file.write_text(json.dumps(snapshot, ensure_ascii=False, indent=2), encoding="utf-8")
        tmp_file.replace(ACTIVITY_LOG_FILE)

    def record_log(
        self,
        *,
        level: LogLevel,
        action: str,
        message: str,
        url: str | None = None,
        error_info: HumanErrorInfo | None = None,
    ) -> ActivityLogEntry:
        """Agrega un evento legible al registro general de actividad."""
        entry = ActivityLogEntry(
            log_id=uuid.uuid4().hex[:10],
            timestamp=datetime.now(timezone.utc),
            level=level,
            action=action,
            message=message,
            url=url,
            error_info=error_info,
        )
        with self._lock:
            self._logs.insert(0, entry)
            self._logs = self._logs[:MAX_LOG_ENTRIES]
        self._persist_logs()
        return entry

    def list_logs(self) -> list[ActivityLogEntry]:
        """Retorna el historial completo de registros."""
        with self._lock:
            return [entry.model_copy(deep=True) for entry in self._logs]

    def clear_logs(self) -> None:
        """Limpia el registro de actividad."""
        with self._lock:
            self._logs.clear()
        self._persist_logs()

    def list_collections(self) -> list[CollectionItem]:
        """Devuelve todas las colecciones ordenadas alfabéticamente."""
        with self._lock:
            return sorted(
                (c.model_copy(deep=True) for c in self._collections.values()),
                key=lambda c: c.name.lower(),
            )

    def create_collection(self, name: str, description: str | None = None) -> CollectionItem:
        """Crea una colección nueva para organizar descargas."""
        col = CollectionItem(
            collection_id=uuid.uuid4().hex[:10],
            name=name.strip(),
            description=description.strip() if description else None,
            created_at=datetime.now(timezone.utc),
        )
        with self._lock:
            self._collections[col.collection_id] = col
        self._persist_collections()
        self.record_log(
            level=LogLevel.INFO,
            action="Colección creada",
            message=f"Se creó la colección «{col.name}».",
        )
        return col.model_copy(deep=True)

    def delete_collection(self, collection_id: str) -> bool:
        """Elimina una colección conservando los archivos descargados."""
        with self._lock:
            col = self._collections.pop(collection_id, None)
            if col is None:
                return False
            for job in self._jobs.values():
                if job.collection_id == collection_id:
                    job.collection_id = None
        self._persist_collections()
        self._persist_history()
        self.record_log(
            level=LogLevel.INFO,
            action="Colección eliminada",
            message=f"Se eliminó la colección «{col.name}». Los archivos descargados se conservaron.",
        )
        return True

    def assign_collection(self, job_id: str, collection_id: str | None) -> DownloadJobResponse | None:
        """Asigna o retira una descarga de una colección."""
        with self._lock:
            job = self._jobs.get(job_id)
            if job is None:
                return None
            if collection_id is not None and collection_id not in self._collections:
                raise KeyError("La colección indicada no existe.")
            job.collection_id = collection_id
            col_name = self._collections[collection_id].name if collection_id else "Sin colección"
            snapshot = job.model_copy(deep=True)
        self._persist_history()
        self.record_log(
            level=LogLevel.INFO,
            action="Colección actualizada",
            message=f"Elemento movido a «{col_name}».",
            url=snapshot.url,
        )
        return snapshot

    def _build_ytdlp_preview_response(
        self, url_str: str, platform: str, info: dict[str, Any]
    ) -> PreviewResponse:
        title = str(info.get("title") or "Contenido multimedia")
        uploader = info.get("uploader") or info.get("channel") or info.get("uploader_id")
        duration = info.get("duration")
        referer = str(info.get("webpage_url") or url_str)
        thumb = _build_proxy_url(info.get("thumbnail"), referer)
        direct_video = None
        if isinstance(info.get("formats"), list):
            mp4_candidates = [
                fmt
                for fmt in info["formats"]
                if (
                    isinstance(fmt, dict)
                    and fmt.get("ext") == "mp4"
                    and fmt.get("vcodec") not in {None, "none"}
                    and fmt.get("acodec") not in {None, "none"}
                    and fmt.get("protocol") in {"http", "https"}
                    and isinstance(fmt.get("url"), str)
                )
            ]
            if mp4_candidates:
                sd_candidates = [
                    fmt
                    for fmt in mp4_candidates
                    if isinstance(fmt.get("height"), (int, float)) and fmt["height"] <= 720
                ]
                if sd_candidates:
                    chosen = max(sd_candidates, key=lambda f: float(f.get("height") or 0))
                else:
                    chosen = min(
                        mp4_candidates,
                        key=lambda f: float(f.get("height") or 99999),
                    )
                direct_video = _build_proxy_url(chosen["url"], referer)
        if (
            direct_video is None
            and isinstance(info.get("url"), str)
            and info.get("ext") in {"mp4", "webm"}
            and info.get("protocol") in {None, "http", "https"}
        ):
            direct_video = _build_proxy_url(info.get("url"), referer)

        items = [
            PreviewMediaItem(
                title=title,
                media_type="video" if info.get("vcodec") != "none" else "audio",
                thumbnail_url=thumb,
                preview_stream_url=direct_video,
                width=info.get("width"),
                height=info.get("height"),
            )
        ]
        suggested = (
            DownloadMode.AUDIO
            if info.get("vcodec") == "none" and info.get("acodec") != "none"
            else DownloadMode.VIDEO
        )
        self.record_log(
            level=LogLevel.INFO,
            action="Vista previa validada",
            message=f"Se validó «{title[:80]}» desde {platform}.",
            url=url_str,
        )
        return PreviewResponse(
            url=url_str,
            platform=platform,
            title=title,
            uploader=str(uploader) if uploader else None,
            duration_seconds=int(duration) if isinstance(duration, (int, float)) else None,
            suggested_mode=suggested,
            thumbnail_url=thumb,
            preview_video_url=direct_video,
            items_count=1,
            items=items,
        )

    async def _run_ytdlp_preview_json(
        self, url_str: str, browser: BrowserType, extra_args: list[str] | None = None
    ) -> tuple[int, str, str]:
        yt_cmd: list[str] = [
            sys.executable,
            "-m",
            "yt_dlp",
            "--dump-single-json",
            "--no-playlist",
            "--no-warnings",
            "--skip-download",
            "--no-exec",
        ]
        _append_site_headers(yt_cmd, url_str, browser)
        if extra_args:
            yt_cmd.extend(extra_args)
        if browser != BrowserType.NONE:
            yt_cmd.extend(["--cookies-from-browser", browser.value])
        yt_cmd.extend(["--", url_str])
        return await run_in_threadpool(_run_subprocess_capture, yt_cmd)

    async def _inspect_youtube_preview(self, url_str: str, request: PreviewRequest) -> PreviewResponse:
        rc, stdout, stderr = await self._run_ytdlp_preview_json(
            url_str, request.browser, ["--extractor-args", "youtube:player_client=android_vr,tv,web"]
        )
        if rc != 0 or not stdout.strip():
            rc2, stdout2, stderr2 = await self._run_ytdlp_preview_json(url_str, request.browser)
            if rc2 == 0 and stdout2.strip():
                rc, stdout, stderr = rc2, stdout2, stderr2
            else:
                stderr = f"{stderr}\n{stderr2}"
        if rc == 0 and stdout.strip():
            try:
                info = json.loads(stdout.strip().splitlines()[-1])
                return self._build_ytdlp_preview_response(url_str, "YouTube", info)
            except Exception:
                pass
        err_info = translate_error_for_human(stderr, request.browser)
        self.record_log(
            level=LogLevel.WARNING,
            action="Vista previa fallida",
            message=err_info.summary,
            url=url_str,
            error_info=err_info,
        )
        raise ValueError(f"{err_info.summary}. {err_info.explanation} {err_info.suggestion}")

    async def _inspect_instagram_preview(self, url_str: str, request: PreviewRequest) -> PreviewResponse:
        rc, stdout, stderr = await self._run_ytdlp_preview_json(url_str, request.browser)
        if rc == 0 and stdout.strip():
            try:
                info = json.loads(stdout.strip().splitlines()[-1])
                return self._build_ytdlp_preview_response(url_str, "Instagram", info)
            except Exception:
                pass
        gallery_res = await self._inspect_gallery_dl_preview(url_str, "Instagram", request.browser)
        if isinstance(gallery_res, PreviewResponse):
            return gallery_res

        try:
            ig_info = await run_in_threadpool(_extract_instagram_direct, url_str)
            slides = ig_info["slides"]
            preview_items: list[PreviewMediaItem] = []
            for slide in slides:
                thumb_p = _build_proxy_url(slide.get("thumb"))
                vid_p = _build_proxy_url(slide["url"]) if slide["media_type"] == "video" else None
                preview_items.append(
                    PreviewMediaItem(
                        title=ig_info["title"],
                        media_type=slide["media_type"],
                        thumbnail_url=thumb_p,
                        preview_stream_url=vid_p,
                    )
                )
            first_video = next((it for it in preview_items if it.media_type == "video"), None)
            first_thumb = next((it.thumbnail_url for it in preview_items if it.thumbnail_url), None)
            suggested = (
                DownloadMode.GALLERY
                if len(preview_items) > 1 or first_video is None
                else DownloadMode.VIDEO
            )
            self.record_log(
                level=LogLevel.INFO,
                action="Vista previa validada",
                message=f"Se validó «{ig_info['title'][:80]}» desde Instagram.",
                url=ig_info["effective_url"],
            )
            return PreviewResponse(
                url=ig_info["effective_url"],
                platform="Instagram",
                title=ig_info["title"],
                uploader=ig_info["uploader"],
                duration_seconds=ig_info["duration"],
                suggested_mode=suggested,
                thumbnail_url=first_thumb,
                preview_video_url=first_video.preview_stream_url if first_video else None,
                items_count=len(preview_items),
                items=preview_items,
            )
        except Exception:
            pass

        combined_err = f"{stderr}\n{gallery_res}"
        err_info = translate_error_for_human(combined_err, request.browser)
        self.record_log(
            level=LogLevel.WARNING,
            action="Vista previa fallida",
            message=err_info.summary,
            url=url_str,
            error_info=err_info,
        )
        raise ValueError(f"{err_info.summary}. {err_info.explanation} {err_info.suggestion}")

    async def _inspect_pornhub_preview(self, url_str: str, request: PreviewRequest) -> PreviewResponse:
        rc, stdout, stderr = await self._run_ytdlp_preview_json(url_str, request.browser)
        if rc == 0 and stdout.strip():
            try:
                info = json.loads(stdout.strip().splitlines()[-1])
                return self._build_ytdlp_preview_response(url_str, "Pornhub", info)
            except Exception:
                pass

        try:
            ph_info = await run_in_threadpool(_extract_pornhub_direct, url_str)
            thumb_url = _build_proxy_url(ph_info.get("thumb"))
            hls_list: list[tuple[int, str]] = ph_info.get("hls_variants") or []
            mp4_list: list[tuple[int, str]] = ph_info.get("mp4_variants") or []
            preview_stream: str | None = None
            if mp4_list:
                preview_stream = _build_proxy_url(mp4_list[0][1])
            elif hls_list:
                preview_hls = next((u for q, u in hls_list if q == 480), None) or next(
                    (u for q, u in hls_list if q == 720), hls_list[-1][1]
                )
                preview_stream = (
                    f"/api/hls-proxy?url={quote(preview_hls, safe='')}"
                    f"&ref={quote(ph_info['referer'], safe='')}"
                )
            self.record_log(
                level=LogLevel.INFO,
                action="Vista previa validada",
                message=f"Se validó «{ph_info['title'][:80]}» desde Pornhub.",
                url=ph_info["effective_url"],
            )
            return PreviewResponse(
                url=ph_info["effective_url"],
                platform="Pornhub",
                title=ph_info["title"],
                uploader="Pornhub",
                duration_seconds=ph_info["duration"],
                suggested_mode=DownloadMode.VIDEO,
                thumbnail_url=thumb_url,
                preview_video_url=preview_stream,
                items_count=1,
                items=[
                    PreviewMediaItem(
                        title=ph_info["title"],
                        media_type="video",
                        thumbnail_url=thumb_url,
                        preview_stream_url=preview_stream,
                    )
                ],
            )
        except Exception as ph_exc:
            stderr = f"{stderr}\n{ph_exc}"

        err_info = translate_error_for_human(stderr, request.browser)
        self.record_log(
            level=LogLevel.WARNING,
            action="Vista previa fallida",
            message=err_info.summary,
            url=url_str,
            error_info=err_info,
        )
        raise ValueError(f"{err_info.summary}. {err_info.explanation} {err_info.suggestion}")

    async def _inspect_gallery_dl_preview(
        self, url_str: str, platform: str, browser: BrowserType
    ) -> PreviewResponse | str:
        gal_cmd: list[str] = [
            sys.executable,
            "-m",
            "gallery_dl",
            "--dump-json",
            "--range",
            "1-10",
        ]
        if browser != BrowserType.NONE:
            gal_cmd.extend(["--cookies-from-browser", browser.value])
        gal_cmd.extend(["--", url_str])

        grc, gstdout, gstderr = await run_in_threadpool(_run_subprocess_capture, gal_cmd)
        if grc == 0 and gstdout.strip():
            try:
                raw_entries = json.loads(gstdout)
                media_items: list[PreviewMediaItem] = []
                title_candidate = f"Galería en {platform}"
                uploader_candidate: str | None = None

                if isinstance(raw_entries, list):
                    for entry in raw_entries:
                        if not isinstance(entry, list) or len(entry) < 2:
                            continue
                        if entry[0] == 2 and isinstance(entry[1], dict):
                            meta = entry[1]
                            uploader_candidate = str(
                                meta.get("author") or meta.get("username") or meta.get("uploader") or ""
                            ) or uploader_candidate
                            title_candidate = str(
                                meta.get("title") or meta.get("content") or title_candidate
                            )[:120]
                        elif entry[0] == 3 and isinstance(entry[1], str):
                            media_url = entry[1]
                            ext = Path(urlparse(media_url).path).suffix.lower()
                            is_vid = ext in _VIDEO_EXTS
                            proxied = _build_proxy_url(media_url)
                            media_items.append(
                                PreviewMediaItem(
                                    media_type="video" if is_vid else "image",
                                    thumbnail_url=None if is_vid else proxied,
                                    preview_stream_url=proxied if is_vid else None,
                                )
                            )

                if media_items:
                    first_thumb = next((m.thumbnail_url for m in media_items if m.thumbnail_url), None)
                    self.record_log(
                        level=LogLevel.INFO,
                        action="Vista previa de galería",
                        message=f"Se detectaron {len(media_items)} elementos multimedia en {platform}.",
                        url=url_str,
                    )
                    return PreviewResponse(
                        url=url_str,
                        platform=platform,
                        title=title_candidate,
                        uploader=uploader_candidate,
                        suggested_mode=DownloadMode.GALLERY,
                        thumbnail_url=first_thumb,
                        items_count=len(media_items),
                        items=media_items,
                    )
            except Exception:
                pass
        return gstderr

    async def _inspect_facebook_preview(self, url_str: str, request: PreviewRequest) -> PreviewResponse:
        rc, stdout, stderr = await self._run_ytdlp_preview_json(url_str, request.browser)
        if rc == 0 and stdout.strip():
            try:
                info = json.loads(stdout.strip().splitlines()[-1])
                return self._build_ytdlp_preview_response(url_str, "Facebook", info)
            except Exception:
                pass
        gallery_res = await self._inspect_gallery_dl_preview(url_str, "Facebook", request.browser)
        if isinstance(gallery_res, PreviewResponse):
            return gallery_res
        err_info = translate_error_for_human(f"{stderr}\n{gallery_res}", request.browser)
        self.record_log(
            level=LogLevel.WARNING,
            action="Vista previa fallida",
            message=err_info.summary,
            url=url_str,
            error_info=err_info,
        )
        raise ValueError(f"{err_info.summary}. {err_info.explanation} {err_info.suggestion}")

    async def _inspect_tiktok_preview(self, url_str: str, request: PreviewRequest) -> PreviewResponse:
        rc, stdout, stderr = await self._run_ytdlp_preview_json(url_str, request.browser)
        if rc == 0 and stdout.strip():
            try:
                info = json.loads(stdout.strip().splitlines()[-1])
                return self._build_ytdlp_preview_response(url_str, "TikTok", info)
            except Exception:
                pass
        err_info = translate_error_for_human(stderr, request.browser)
        self.record_log(
            level=LogLevel.WARNING,
            action="Vista previa fallida",
            message=err_info.summary,
            url=url_str,
            error_info=err_info,
        )
        raise ValueError(f"{err_info.summary}. {err_info.explanation} {err_info.suggestion}")

    async def _inspect_x_preview(self, url_str: str, request: PreviewRequest) -> PreviewResponse:
        rc, stdout, stderr = await self._run_ytdlp_preview_json(url_str, request.browser)
        if rc == 0 and stdout.strip():
            try:
                info = json.loads(stdout.strip().splitlines()[-1])
                return self._build_ytdlp_preview_response(url_str, "X (Twitter)", info)
            except Exception:
                pass
        gallery_res = await self._inspect_gallery_dl_preview(url_str, "X (Twitter)", request.browser)
        if isinstance(gallery_res, PreviewResponse):
            return gallery_res
        err_info = translate_error_for_human(f"{stderr}\n{gallery_res}", request.browser)
        self.record_log(
            level=LogLevel.WARNING,
            action="Vista previa fallida",
            message=err_info.summary,
            url=url_str,
            error_info=err_info,
        )
        raise ValueError(f"{err_info.summary}. {err_info.explanation} {err_info.suggestion}")

    async def _inspect_reddit_preview(self, url_str: str, request: PreviewRequest) -> PreviewResponse:
        rc, stdout, stderr = await self._run_ytdlp_preview_json(url_str, request.browser)
        if rc == 0 and stdout.strip():
            try:
                info = json.loads(stdout.strip().splitlines()[-1])
                return self._build_ytdlp_preview_response(url_str, "Reddit", info)
            except Exception:
                pass
        gallery_res = await self._inspect_gallery_dl_preview(url_str, "Reddit", request.browser)
        if isinstance(gallery_res, PreviewResponse):
            return gallery_res
        err_info = translate_error_for_human(f"{stderr}\n{gallery_res}", request.browser)
        self.record_log(
            level=LogLevel.WARNING,
            action="Vista previa fallida",
            message=err_info.summary,
            url=url_str,
            error_info=err_info,
        )
        raise ValueError(f"{err_info.summary}. {err_info.explanation} {err_info.suggestion}")

    async def inspect_preview(self, request: PreviewRequest) -> PreviewResponse:
        """Obtiene metadatos y miniaturas mediante métodos independientes por plataforma."""
        url_str = str(request.url)
        platform = detect_platform_name(url_str)

        if platform == "YouTube":
            return await self._inspect_youtube_preview(url_str, request)
        if platform == "Instagram":
            return await self._inspect_instagram_preview(url_str, request)
        if platform == "Facebook":
            return await self._inspect_facebook_preview(url_str, request)
        if platform == "Pornhub":
            return await self._inspect_pornhub_preview(url_str, request)
        if platform == "TikTok":
            return await self._inspect_tiktok_preview(url_str, request)
        if platform == "X (Twitter)":
            return await self._inspect_x_preview(url_str, request)
        if platform == "Reddit":
            return await self._inspect_reddit_preview(url_str, request)

        rc, stdout, stderr = await self._run_ytdlp_preview_json(url_str, request.browser)
        if rc == 0 and stdout.strip():
            try:
                info = json.loads(stdout.strip().splitlines()[-1])
                return self._build_ytdlp_preview_response(url_str, platform, info)
            except Exception:
                pass

        host_lower = (urlparse(url_str).hostname or "").lower()
        cookie_warning = detect_cookie_lock_warning(stderr, request.browser)
        if cookie_warning is None and not any(t in host_lower for t in _VIDEO_ONLY_HOSTS):
            gallery_res = await self._inspect_gallery_dl_preview(url_str, platform, request.browser)
            if isinstance(gallery_res, PreviewResponse):
                return gallery_res
            stderr = f"{stderr}\n{gallery_res}"

        err_info = translate_error_for_human(stderr, request.browser)
        self.record_log(
            level=LogLevel.WARNING,
            action="Vista previa fallida",
            message=err_info.summary,
            url=url_str,
            error_info=err_info,
        )
        raise ValueError(f"{err_info.summary}. {err_info.explanation} {err_info.suggestion}")

    def create_job(self, request: DownloadRequest) -> DownloadJobResponse:
        """Registra un nuevo trabajo en cola y devuelve su estado inicial."""
        job_id = uuid.uuid4().hex[:12]
        url_str = str(request.url)
        platform = detect_platform_name(url_str)

        with self._lock:
            valid_collection = (
                request.collection_id
                if request.collection_id and request.collection_id in self._collections
                else None
            )

        cookie_advisory: str | None = None
        if sys.platform.startswith("win") and request.browser in {
            BrowserType.CHROME,
            BrowserType.EDGE,
        }:
            cookie_advisory = (
                f"Si {request.browser.value.title()} está abierto en Windows puede bloquear su sesión. "
                "Ciérralo por completo si aparece un error."
            )

        job = DownloadJobResponse(
            job_id=job_id,
            url=url_str,
            title=request.title_hint or f"Descarga de {platform}",
            platform=platform,
            thumbnail_url=request.thumbnail_hint,
            collection_id=valid_collection,
            mode=request.mode,
            browser=request.browser,
            quality=request.quality,
            status=DownloadStatus.QUEUED,
            progress_percent=0.0,
            status_message="Preparando en cola...",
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
        self.record_log(
            level=LogLevel.INFO,
            action="Descarga iniciada",
            message=f"Solicitud encolada para {platform}.",
            url=url_str,
        )
        return job.model_copy(deep=True)

    def _update_job(
        self,
        job_id: str,
        *,
        status: DownloadStatus | None = None,
        progress_percent: float | None = None,
        status_message: str | None = None,
        files: list[DownloadedFileInfo] | None = None,
        error_info: HumanErrorInfo | None = None,
        cookie_warning: str | None = None,
        completed_at: datetime | None = None,
        title: str | None = None,
    ) -> None:
        with self._lock:
            job = self._jobs.get(job_id)
            if job is None:
                return
            if status is not None:
                job.status = status
            if progress_percent is not None:
                job.progress_percent = round(min(100.0, max(0.0, progress_percent)), 1)
            if status_message is not None:
                job.status_message = status_message
            if files is not None:
                job.files = files
            if error_info is not None:
                job.error_info = error_info
            if cookie_warning is not None:
                job.cookie_warning = cookie_warning
            if completed_at is not None:
                job.completed_at = completed_at
            if title is not None:
                job.title = title

    def _collect_and_sanitize_files(self, job_id: str, job_dir: Path) -> list[DownloadedFileInfo]:
        """Normaliza los nombres descargados dentro de job_dir y construye rutas de streaming y descarga."""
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
                    stream_url=f"/api/media/{encoded_rel}",
                    download_url=f"/api/files/{encoded_rel}",
                )
            )

        for subdir in sorted(job_dir.rglob("*"), reverse=True):
            if subdir.is_dir():
                try:
                    subdir.rmdir()
                except OSError:
                    pass

        return collected

    async def _download_youtube_job(
        self, job_id: str, url_str: str, job_dir: Path, request: DownloadRequest, progress_cb: Callable[[float, str], None]
    ) -> StrategyOutcome:
        """Método independiente de descarga para YouTube."""
        return await self._yt_dlp.execute(url_str, job_dir, request, progress_cb)

    async def _download_instagram_job(
        self, job_id: str, url_str: str, job_dir: Path, request: DownloadRequest, progress_cb: Callable[[float, str], None]
    ) -> StrategyOutcome:
        """Método independiente de descarga para Instagram (flujo original yt-dlp + gallery-dl + respaldo directo)."""
        if request.mode == DownloadMode.GALLERY:
            outcome = await self._gallery_dl.execute(url_str, job_dir, request, progress_cb)
        else:
            outcome = await self._yt_dlp.execute(url_str, job_dir, request, progress_cb)
            preliminary_files = self._collect_and_sanitize_files(job_id, job_dir)
            if not outcome.success or not preliminary_files:
                if outcome.cookie_warning is None:
                    self._update_job(
                        job_id,
                        progress_percent=18.0,
                        status_message="Extrayendo galería o carrusel de Instagram...",
                    )
                    outcome = await self._gallery_dl.execute(url_str, job_dir, request, progress_cb)

        preliminary_files = self._collect_and_sanitize_files(job_id, job_dir)
        if outcome.success and preliminary_files:
            return outcome

        if outcome.cookie_warning is None:
            try:
                progress_cb(25.0, "Aplicando extractor directo de Instagram...")
                ig_info = await run_in_threadpool(_extract_instagram_direct, url_str)
                slides = ig_info["slides"]
                stem = Path(sanitize_filename(f"{ig_info['title']}.tmp", fallback_stem="instagram")).stem

                def _save_direct_slides() -> int:
                    saved = 0
                    for idx, slide in enumerate(slides, start=1):
                        ext = ".mp4" if slide["media_type"] == "video" else ".jpg"
                        out_path = job_dir / f"{stem}_{idx}{ext}"
                        if request.mode == DownloadMode.AUDIO and slide["media_type"] == "video" and shutil.which("ffmpeg"):
                            mp3_path = job_dir / f"{stem}_{idx}.mp3"
                            proc = subprocess.run(
                                [
                                    "ffmpeg",
                                    "-y",
                                    "-user_agent",
                                    _BROWSER_UA,
                                    "-i",
                                    slide["url"],
                                    "-vn",
                                    "-c:a",
                                    "libmp3lame",
                                    "-q:a",
                                    "2",
                                    str(mp3_path),
                                ],
                                capture_output=True,
                                timeout=120,
                            )
                            if proc.returncode == 0 and mp3_path.exists() and mp3_path.stat().st_size > 0:
                                saved += 1
                                continue
                        req = urllib.request.Request(
                            slide["url"],
                            headers={"User-Agent": _BROWSER_UA, "Referer": "https://www.instagram.com/"},
                        )
                        with urllib.request.urlopen(req, timeout=45) as resp:  # noqa: S310
                            if "text/html" not in (resp.headers.get("Content-Type") or "").lower():
                                with out_path.open("wb") as fp:
                                    written_bytes = 0
                                    while True:
                                        chunk = resp.read(65536)
                                        if not chunk:
                                            break
                                        fp.write(chunk)
                                        written_bytes += len(chunk)
                                if written_bytes > 0:
                                    saved += 1
                                elif out_path.exists():
                                    out_path.unlink(missing_ok=True)
                    return saved

                saved_count = await run_in_threadpool(_save_direct_slides)
                if saved_count > 0:
                    return StrategyOutcome(success=True, used_gallery_engine=len(slides) > 1)
            except Exception as ig_exc:
                err_log = f"{outcome.stderr_log}\nExtractor directo Instagram: {ig_exc}".strip()
                return StrategyOutcome(
                    success=False,
                    used_gallery_engine=False,
                    stderr_log=err_log,
                    cookie_warning=outcome.cookie_warning,
                    error_info=translate_error_for_human(
                        err_log,
                        request.browser,
                        platform="Instagram",
                        stage="Extractor directo de respaldo",
                    ),
                )
        return outcome

    async def _download_facebook_job(
        self, job_id: str, url_str: str, job_dir: Path, request: DownloadRequest, progress_cb: Callable[[float, str], None]
    ) -> StrategyOutcome:
        """Método independiente de descarga para Facebook (sin alterar su comportamiento original)."""
        return await self._download_generic_job(job_id, url_str, job_dir, request, progress_cb)

    async def _download_pornhub_job(
        self, job_id: str, url_str: str, job_dir: Path, request: DownloadRequest, progress_cb: Callable[[float, str], None]
    ) -> StrategyOutcome:
        """Método independiente de descarga para Pornhub (mantiene flujo yt-dlp + respaldo directo)."""
        outcome = await self._yt_dlp.execute(url_str, job_dir, request, progress_cb)
        preliminary_files = self._collect_and_sanitize_files(job_id, job_dir)
        if (not outcome.success or not preliminary_files) and shutil.which("ffmpeg"):
            try:
                progress_cb(15.0, "Aplicando extractor directo de respaldo...")
                ph_info = await run_in_threadpool(_extract_pornhub_direct, url_str)
                hls_list: list[tuple[int, str]] = ph_info.get("hls_variants") or []
                mp4_list: list[tuple[int, str]] = ph_info.get("mp4_variants") or []
                target_q = 9999 if request.quality == QualityOption.BEST else int(request.quality.value)
                chosen_url: str | None = None
                if mp4_list:
                    chosen_url = next((u for q, u in mp4_list if q <= target_q), mp4_list[-1][1])
                elif hls_list:
                    chosen_url = next((u for q, u in hls_list if q <= target_q), hls_list[-1][1])

                if chosen_url:
                    is_audio = request.mode == DownloadMode.AUDIO
                    ext = ".mp3" if is_audio else ".mp4"
                    out_name = sanitize_filename(f"{ph_info['title']}{ext}", fallback_stem="video")
                    out_path = job_dir / out_name
                    ref_origin = ph_info["referer"].rstrip("/")
                    header_str = f"Referer: {ref_origin}/\r\nOrigin: {ref_origin}\r\n"
                    ff_cmd = [
                        "ffmpeg",
                        "-y",
                        "-http_persistent",
                        "0",
                        "-reconnect",
                        "1",
                        "-reconnect_streamed",
                        "1",
                        "-reconnect_delay_max",
                        "3",
                        "-rw_timeout",
                        "30000000",
                        "-user_agent",
                        _BROWSER_UA,
                        "-headers",
                        header_str,
                        "-i",
                        chosen_url,
                    ]
                    if is_audio:
                        ff_cmd.extend(["-vn", "-c:a", "libmp3lame", "-q:a", "2", str(out_path)])
                    else:
                        ff_cmd.extend(["-c", "copy", "-movflags", "+faststart", str(out_path)])

                    ph_dur = ph_info.get("duration") if isinstance(ph_info.get("duration"), (int, float)) else None

                    def _on_ff_line(line: str) -> None:
                        tm = re.search(r"time=(\d{2}):(\d{2}):(\d{2}(?:\.\d+)?)", line)
                        if tm and ph_dur and ph_dur > 0:
                            secs = int(tm.group(1)) * 3600 + int(tm.group(2)) * 60 + float(tm.group(3))
                            pct = min(97.0, max(30.0, 30.0 + (secs / ph_dur) * 67.0))
                            progress_cb(pct, f"Descargando flujo directo ({pct:.0f}%)...")

                    progress_cb(30.0, "Descargando flujo directo...")
                    ff_rc, ff_log = await run_in_threadpool(
                        lambda: _run_subprocess_streaming(ff_cmd, _on_ff_line, watch_dir=job_dir)
                    )
                    if ff_rc == 0 and out_path.exists() and out_path.stat().st_size > 0:
                        outcome = StrategyOutcome(success=True, used_gallery_engine=False, stdout_log=ff_log)
                    else:
                        combined = f"{outcome.stderr_log}\n--- Respaldo directo ffmpeg (rc={ff_rc}) ---\n{ff_log}".strip()
                        outcome = StrategyOutcome(
                            success=False,
                            used_gallery_engine=False,
                            stderr_log=combined,
                            cookie_warning=outcome.cookie_warning,
                            error_info=translate_error_for_human(
                                combined,
                                request.browser,
                                platform="Pornhub",
                                stage="Respaldo directo ffmpeg",
                                return_code=ff_rc,
                            ),
                        )
            except Exception as ph_dl_exc:
                err_log = f"{outcome.stderr_log}\nRespaldo Pornhub: {ph_dl_exc}".strip()
                outcome = StrategyOutcome(
                    success=False,
                    used_gallery_engine=False,
                    stderr_log=err_log,
                    cookie_warning=outcome.cookie_warning,
                    error_info=translate_error_for_human(
                        err_log,
                        request.browser,
                        platform="Pornhub",
                        stage="Extractor directo de respaldo",
                    ),
                )
        return outcome

    async def _download_generic_job(
        self, job_id: str, url_str: str, job_dir: Path, request: DownloadRequest, progress_cb: Callable[[float, str], None]
    ) -> StrategyOutcome:
        """Estrategia estándar dual yt-dlp + gallery-dl para el resto de plataformas."""
        if request.mode == DownloadMode.GALLERY:
            return await self._gallery_dl.execute(url_str, job_dir, request, progress_cb)
        outcome = await self._yt_dlp.execute(url_str, job_dir, request, progress_cb)
        preliminary_files = self._collect_and_sanitize_files(job_id, job_dir)
        if (not outcome.success and outcome.should_fallback) or (
            outcome.success and not preliminary_files
        ):
            self._update_job(
                job_id,
                progress_percent=15.0,
                status_message="Cambiando a modo galería para extraer imágenes...",
            )
            outcome = await self._gallery_dl.execute(url_str, job_dir, request, progress_cb)
        return outcome

    async def _download_tiktok_job(
        self, job_id: str, url_str: str, job_dir: Path, request: DownloadRequest, progress_cb: Callable[[float, str], None]
    ) -> StrategyOutcome:
        """Método independiente de descarga para TikTok."""
        return await self._yt_dlp.execute(url_str, job_dir, request, progress_cb)

    async def _download_x_job(
        self, job_id: str, url_str: str, job_dir: Path, request: DownloadRequest, progress_cb: Callable[[float, str], None]
    ) -> StrategyOutcome:
        """Método independiente de descarga para X (Twitter) con respaldo HLS directo via fxtwitter."""
        outcome = await self._download_generic_job(job_id, url_str, job_dir, request, progress_cb)
        preliminary_files = self._collect_and_sanitize_files(job_id, job_dir)
        if (not outcome.success or not preliminary_files) and outcome.cookie_warning is None and shutil.which("ffmpeg"):
            x_match = re.search(
                r"(?:twitter\.com|x\.com|fxtwitter\.com|vxtwitter\.com|fixupx\.com)/(?:i/web|([^/]+))/status/(\d+)",
                url_str,
                re.IGNORECASE,
            )
            if x_match:
                screen = x_match.group(1) or "i"
                tid = x_match.group(2)
                try:
                    progress_cb(20.0, "Consultando flujo HLS directo de X...")
                    api_raw = await run_in_threadpool(
                        _fetch_text, f"https://api.fxtwitter.com/{screen}/status/{tid}", _BROWSER_UA, 12
                    )
                    data = json.loads(api_raw)
                    tweet = data.get("tweet") or {}
                    media_src = tweet.get("media") or (tweet.get("quote") or {}).get("media") or {}
                    videos = media_src.get("videos") or []
                    hls_url = None
                    dur = None
                    for v in videos:
                        if isinstance(v, dict):
                            dur = v.get("duration") or dur
                            for vr in v.get("variants") or []:
                                if isinstance(vr, dict) and vr.get("content_type") == "application/x-mpegURL" and vr.get("url"):
                                    hls_url = str(vr["url"])
                                    break
                        if hls_url:
                            break
                    if hls_url:
                        is_audio = request.mode == DownloadMode.AUDIO
                        ext = ".mp3" if is_audio else ".mp4"
                        title_raw = str(tweet.get("text") or f"x_video_{tid}")[:100]
                        out_name = sanitize_filename(f"{title_raw}{ext}", fallback_stem=f"x_{tid}")
                        out_path = job_dir / out_name
                        ff_cmd = [
                            "ffmpeg",
                            "-y",
                            "-reconnect",
                            "1",
                            "-reconnect_streamed",
                            "1",
                            "-reconnect_delay_max",
                            "3",
                            "-rw_timeout",
                            "30000000",
                            "-user_agent",
                            _BROWSER_UA,
                            "-i",
                            hls_url,
                        ]
                        if is_audio:
                            ff_cmd.extend(["-vn", "-c:a", "libmp3lame", "-q:a", "2", str(out_path)])
                        else:
                            ff_cmd.extend(["-c", "copy", "-movflags", "+faststart", str(out_path)])

                        def _on_xff(line: str) -> None:
                            tm = re.search(r"time=(\d{2}):(\d{2}):(\d{2}(?:\.\d+)?)", line)
                            if tm and isinstance(dur, (int, float)) and dur > 0:
                                secs = int(tm.group(1)) * 3600 + int(tm.group(2)) * 60 + float(tm.group(3))
                                pct = min(97.0, max(25.0, 25.0 + (secs / dur) * 72.0))
                                progress_cb(pct, f"Descargando segmentos HLS de X ({pct:.0f}%)...")

                        progress_cb(25.0, "Descargando segmentos HLS de X...")
                        ff_rc, ff_log = await run_in_threadpool(
                            lambda: _run_subprocess_streaming(ff_cmd, _on_xff, watch_dir=job_dir)
                        )
                        if ff_rc == 0 and out_path.exists() and out_path.stat().st_size > 0:
                            return StrategyOutcome(success=True, used_gallery_engine=False, stdout_log=ff_log)
                        combined = f"{outcome.stderr_log}\n--- Respaldo HLS X (rc={ff_rc}) ---\n{ff_log}".strip()
                        return StrategyOutcome(
                            success=False,
                            used_gallery_engine=False,
                            stderr_log=combined,
                            cookie_warning=outcome.cookie_warning,
                            error_info=translate_error_for_human(
                                combined,
                                request.browser,
                                platform="X (Twitter)",
                                stage="Respaldo HLS directo de X",
                                return_code=ff_rc,
                            ),
                        )
                except Exception as x_dl_exc:
                    err_log = f"{outcome.stderr_log}\nRespaldo HLS X: {x_dl_exc}".strip()
                    return StrategyOutcome(
                        success=False,
                        used_gallery_engine=False,
                        stderr_log=err_log,
                        cookie_warning=outcome.cookie_warning,
                        error_info=translate_error_for_human(
                            err_log,
                            request.browser,
                            platform="X (Twitter)",
                            stage="Respaldo HLS directo de X",
                        ),
                    )
        return outcome

    async def _download_reddit_job(
        self, job_id: str, url_str: str, job_dir: Path, request: DownloadRequest, progress_cb: Callable[[float, str], None]
    ) -> StrategyOutcome:
        """Método independiente de descarga para Reddit."""
        return await self._download_generic_job(job_id, url_str, job_dir, request, progress_cb)

    async def process_job(self, job_id: str, request: DownloadRequest) -> None:
        """Orquesta la descarga delegando en el método independiente de cada plataforma."""
        job_dir = ensure_downloads_dir() / job_id
        job_dir.mkdir(parents=True, exist_ok=True)

        def _progress_cb(pct: float, msg: str) -> None:
            self._update_job(job_id, progress_percent=pct, status_message=msg)

        self._update_job(
            job_id,
            status=DownloadStatus.RUNNING,
            progress_percent=3.0,
            status_message="Conectando con la plataforma...",
        )

        url_str = str(request.url)
        platform = detect_platform_name(url_str)

        if platform == "YouTube":
            outcome = await self._download_youtube_job(job_id, url_str, job_dir, request, _progress_cb)
        elif platform == "Instagram":
            outcome = await self._download_instagram_job(job_id, url_str, job_dir, request, _progress_cb)
        elif platform == "Facebook":
            outcome = await self._download_facebook_job(job_id, url_str, job_dir, request, _progress_cb)
        elif platform == "Pornhub":
            outcome = await self._download_pornhub_job(job_id, url_str, job_dir, request, _progress_cb)
        elif platform == "TikTok":
            outcome = await self._download_tiktok_job(job_id, url_str, job_dir, request, _progress_cb)
        elif platform == "X (Twitter)":
            outcome = await self._download_x_job(job_id, url_str, job_dir, request, _progress_cb)
        elif platform == "Reddit":
            outcome = await self._download_reddit_job(job_id, url_str, job_dir, request, _progress_cb)
        else:
            outcome = await self._download_generic_job(job_id, url_str, job_dir, request, _progress_cb)

        files = self._collect_and_sanitize_files(job_id, job_dir)
        now = datetime.now(timezone.utc)

        if outcome.success and files:
            inferred_title = Path(files[0].filename).stem if not request.title_hint else None
            self._update_job(
                job_id,
                status=DownloadStatus.COMPLETED,
                progress_percent=100.0,
                status_message=f"Listo · {len(files)} archivo{'s' if len(files) != 1 else ''}",
                files=files,
                cookie_warning=outcome.cookie_warning,
                completed_at=now,
                title=inferred_title,
            )
            self.record_log(
                level=LogLevel.SUCCESS,
                action="Descarga completada",
                message=f"Se guardaron {len(files)} archivo(s) correctamente.",
                url=url_str,
            )
        else:
            if not files:
                shutil.rmtree(job_dir, ignore_errors=True)
            fallback_detail = _extract_diagnostic_detail(
                outcome.stderr_log or outcome.stdout_log or "",
                platform=platform,
                stage="Recolección de archivos" if outcome.success else "Ejecución de descarga",
            )
            err_info = outcome.error_info or HumanErrorInfo(
                summary="No se obtuvieron archivos del enlace",
                explanation="La plataforma no devolvió contenido multimedia compatible.",
                suggestion="Verifica el enlace con 'Vista previa' o selecciona la sesión de tu navegador.",
                detail=fallback_detail,
            )
            if err_info.detail is None and fallback_detail:
                err_info = err_info.model_copy(update={"detail": fallback_detail})
            print(
                f"[MediaVault ERROR] job={job_id} platform={platform} summary={err_info.summary!r} detail={err_info.detail!r}",
                file=sys.stderr,
                flush=True,
            )
            self._update_job(
                job_id,
                status=DownloadStatus.FAILED,
                progress_percent=0.0,
                status_message=err_info.summary,
                error_info=err_info,
                cookie_warning=outcome.cookie_warning,
                completed_at=now,
            )
            log_msg = err_info.summary
            if err_info.detail:
                log_msg = f"{err_info.summary} ({err_info.detail.splitlines()[-1][:140]})"
            self.record_log(
                level=LogLevel.ERROR,
                action="Error en descarga",
                message=log_msg,
                url=url_str,
                error_info=err_info,
            )

        self._persist_history()

    def get_job(self, job_id: str) -> DownloadJobResponse | None:
        with self._lock:
            job = self._jobs.get(job_id)
            return job.model_copy(deep=True) if job is not None else None

    def list_history(self) -> list[DownloadJobResponse]:
        with self._lock:
            return [
                self._jobs[jid].model_copy(deep=True)
                for jid in self._order
                if jid in self._jobs
            ]

    def delete_job(self, job_id: str) -> bool:
        with self._lock:
            job = self._jobs.pop(job_id, None)
            if job_id in self._order:
                self._order.remove(job_id)

        if job is None:
            return False

        try:
            safe_dir = resolve_safe_job_dir(job_id)
            if safe_dir != DOWNLOADS_DIR and safe_dir.exists():
                shutil.rmtree(safe_dir, ignore_errors=True)
        except (ValueError, PermissionError):
            pass

        self._persist_history()
        self.record_log(
            level=LogLevel.INFO,
            action="Registro eliminado",
            message=f"Se eliminó «{job.title or job.url}» de la biblioteca.",
            url=job.url,
        )
        return True

    def open_local_folder(self, job_id: str | None = None) -> Path:
        target = resolve_safe_job_dir(job_id)
        if sys.platform.startswith("win"):
            os.startfile(str(target))  # type: ignore[attr-defined]
        elif sys.platform == "darwin":
            subprocess.Popen(["open", str(target)], shell=False)
        else:
            if not os.environ.get("DISPLAY") and not os.environ.get("WAYLAND_DISPLAY"):
                raise RuntimeError(
                    "No hay entorno de escritorio gráfico en este servidor. Usa la descarga directa al dispositivo."
                )
            subprocess.Popen(["xdg-open", str(target)], shell=False)
        return target


downloader_service = MediaDownloaderService()
