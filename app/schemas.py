"""Esquemas de validación estricta con Pydantic v2 para MediaVault DL."""

from __future__ import annotations

import ipaddress
from datetime import datetime
from enum import Enum
from typing import Literal
from urllib.parse import urlparse

from pydantic import BaseModel, ConfigDict, Field, HttpUrl, field_validator


class BrowserType(str, Enum):
    """Navegadores locales soportados para extracción de cookies."""

    NONE = "none"
    CHROME = "chrome"
    EDGE = "edge"
    FIREFOX = "firefox"
    BRAVE = "brave"
    OPERA = "opera"


class DownloadMode(str, Enum):
    """Modos de descarga soportados por el motor dual."""

    VIDEO = "video"
    AUDIO = "audio"
    GALLERY = "gallery"


class DownloadStatus(str, Enum):
    """Estados del ciclo de vida de una tarea de descarga."""

    QUEUED = "queued"
    RUNNING = "running"
    COMPLETED = "completed"
    FAILED = "failed"


class EngineType(str, Enum):
    """Motores de extracción disponibles."""

    YT_DLP = "yt-dlp"
    GALLERY_DL = "gallery-dl"


class QualityOption(str, Enum):
    """Calidades máximas disponibles para descarga de video."""

    BEST = "best"
    P1080 = "1080"
    P720 = "720"
    P480 = "480"


class DownloadRequest(BaseModel):
    """Payload de solicitud para iniciar una descarga multimedia."""

    model_config = ConfigDict(str_strip_whitespace=True, extra="forbid")

    url: HttpUrl = Field(
        ...,
        description="URL pública HTTP/HTTPS de la publicación o medio a descargar.",
    )
    mode: DownloadMode = Field(
        default=DownloadMode.VIDEO,
        description="Modo de descarga: video (MP4), audio (MP3) o gallery (imágenes/carrusel).",
    )
    browser: BrowserType = Field(
        default=BrowserType.NONE,
        description="Navegador local desde el cual extraer cookies de sesión.",
    )
    quality: QualityOption = Field(
        default=QualityOption.BEST,
        description="Resolución máxima deseada para descargas de video.",
    )

    @field_validator("url")
    @classmethod
    def validate_public_url(cls, value: HttpUrl) -> HttpUrl:
        """Valida que la URL no apunte a direcciones internas o de loopback (prevención SSRF)."""
        parsed = urlparse(str(value))
        hostname = (parsed.hostname or "").strip().lower()

        if not hostname:
            raise ValueError("La URL debe contener un nombre de host válido.")

        if hostname in {"localhost", "localhost.localdomain"} or hostname.endswith(".local"):
            raise ValueError("No se permiten URLs que apunten a hosts locales.")

        try:
            ip_obj = ipaddress.ip_address(hostname)
            if (
                ip_obj.is_private
                or ip_obj.is_loopback
                or ip_obj.is_link_local
                or ip_obj.is_multicast
                or ip_obj.is_reserved
                or ip_obj.is_unspecified
            ):
                raise ValueError("No se permiten direcciones IP privadas o reservadas.")
        except ValueError as exc:
            # Si no es una IP literal sino un dominio, verificamos que no sea el error que acabamos de lanzar
            if "No se permiten" in str(exc):
                raise

        return value


class DownloadedFileInfo(BaseModel):
    """Metadatos de un archivo multimedia descargado."""

    model_config = ConfigDict(extra="forbid")

    filename: str
    relative_path: str
    size_bytes: int = Field(ge=0)
    media_type: Literal["video", "audio", "image", "other"]
    download_url: str


class DownloadJobResponse(BaseModel):
    """Estado completo y resultado de un trabajo de descarga."""

    model_config = ConfigDict(extra="forbid")

    job_id: str
    url: str
    mode: DownloadMode
    browser: BrowserType
    quality: QualityOption
    status: DownloadStatus
    engine: EngineType | None = None
    fallback_used: bool = False
    progress_percent: float = Field(default=0.0, ge=0.0, le=100.0)
    status_message: str
    created_at: datetime
    completed_at: datetime | None = None
    files: list[DownloadedFileInfo] = Field(default_factory=list)
    error_detail: str | None = None
    cookie_warning: str | None = None


class HistoryResponse(BaseModel):
    """Lista del historial reciente de descargas."""

    model_config = ConfigDict(extra="forbid")

    items: list[DownloadJobResponse]
    downloads_dir: str


class OpenFolderRequest(BaseModel):
    """Solicitud opcional para abrir una subcarpeta específica dentro de downloads."""

    model_config = ConfigDict(str_strip_whitespace=True, extra="forbid")

    job_id: str | None = Field(
        default=None,
        pattern=r"^[a-f0-9-]{8,64}$",
        description="Identificador opcional del trabajo para abrir su subcarpeta directa.",
    )


class OpenFolderResponse(BaseModel):
    """Respuesta tras intentar abrir la carpeta local en el explorador del sistema."""

    model_config = ConfigDict(extra="forbid")

    success: bool
    path: str
    message: str


class HealthResponse(BaseModel):
    """Diagnóstico del entorno local y binarios disponibles."""

    model_config = ConfigDict(extra="forbid")

    status: Literal["ok"]
    platform: str
    ffmpeg_available: bool
    yt_dlp_available: bool
    gallery_dl_available: bool
    downloads_dir: str
