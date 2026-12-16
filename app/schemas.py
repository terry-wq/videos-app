"""Esquemas de validación estricta con Pydantic v2 para MediaVault DL."""

from __future__ import annotations

import ipaddress
import re
from datetime import datetime
from enum import Enum
from typing import Any, Literal
from urllib.parse import parse_qs, quote, urlparse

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


class QualityOption(str, Enum):
    """Calidades máximas disponibles para descarga de video."""

    BEST = "best"
    P1080 = "1080"
    P720 = "720"
    P480 = "480"


class LogLevel(str, Enum):
    """Severidad de los registros del historial de actividad."""

    INFO = "info"
    SUCCESS = "success"
    WARNING = "warning"
    ERROR = "error"


def extract_and_normalize_url(raw_value: Any) -> Any:
    """Extrae la URL limpia desde texto compartido o iframes y normaliza enlaces de Pornhub."""
    if not isinstance(raw_value, str):
        return raw_value

    text = raw_value.strip()
    if not text:
        return text

    iframe_match = re.search(r'src=["\'](https?://[^"\']+)["\']', text, re.IGNORECASE)
    if iframe_match:
        text = iframe_match.group(1).strip()
    else:
        url_match = re.search(r"https?://[^\s\"'<>]+", text, re.IGNORECASE)
        if url_match:
            text = url_match.group(0).rstrip("),.;")
        elif re.match(r"^(?:[a-z0-9-]+\.)+[a-z]{2,}(?:/|\?|$)", text, re.IGNORECASE):
            text = f"https://{text}"

    parsed = urlparse(text)
    host = (parsed.hostname or "").lower()
    if "pornhub." in host:
        embed_match = re.search(r"/embed/([a-zA-Z0-9]+)", parsed.path, re.IGNORECASE)
        viewkey = embed_match.group(1) if embed_match else parse_qs(parsed.query).get("viewkey", [None])[0]
        if viewkey:
            clean_host = (
                "www.pornhub.com"
                if (host.startswith("m.") or host.endswith(".org") or host.endswith(".net") or embed_match)
                else host
            )
            return f"https://{clean_host}/view_video.php?viewkey={quote(viewkey, safe='')}"
        if host.startswith("m.") or host.endswith(".org") or host.endswith(".net"):
            return parsed._replace(scheme="https", netloc="www.pornhub.com").geturl()

    return text


def validate_public_http_url(value: HttpUrl) -> HttpUrl:
    """Valida que la URL no apunte a direcciones internas o privadas (prevención SSRF)."""
    parsed = urlparse(str(value))
    hostname = (parsed.hostname or "").strip().lower()

    if not hostname:
        raise ValueError("El enlace debe contener un dominio o dirección válida.")

    if hostname in {"localhost", "localhost.localdomain"} or hostname.endswith(".local"):
        raise ValueError("No se admiten enlaces que apunten a direcciones locales del sistema.")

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
            raise ValueError("No se admiten direcciones de red privada o reservada.")
    except ValueError as exc:
        if "No se admiten" in str(exc):
            raise

    return value


class PreviewRequest(BaseModel):
    """Solicitud para inspeccionar y previsualizar un enlace antes de descargarlo."""

    model_config = ConfigDict(str_strip_whitespace=True, extra="forbid")

    url: HttpUrl
    browser: BrowserType = BrowserType.NONE

    @field_validator("url", mode="before")
    @classmethod
    def _preprocess_url(cls, value: Any) -> Any:
        return extract_and_normalize_url(value)

    @field_validator("url")
    @classmethod
    def _check_url(cls, value: HttpUrl) -> HttpUrl:
        return validate_public_http_url(value)


class PreviewMediaItem(BaseModel):
    """Elemento individual detectado en la vista previa previa a la descarga."""

    model_config = ConfigDict(extra="forbid")

    title: str | None = None
    media_type: Literal["video", "audio", "image"]
    thumbnail_url: str | None = None
    preview_stream_url: str | None = None
    width: int | None = None
    height: int | None = None


class HumanErrorInfo(BaseModel):
    """Explicación legible de un error con causa, detalle técnico y solución recomendada."""

    model_config = ConfigDict(extra="forbid")

    summary: str
    explanation: str
    suggestion: str
    detail: str | None = None


class PreviewResponse(BaseModel):
    """Respuesta de vista previa multimedia para validación del usuario."""

    model_config = ConfigDict(extra="forbid")

    url: str
    platform: str
    title: str
    uploader: str | None = None
    duration_seconds: int | None = None
    suggested_mode: DownloadMode
    thumbnail_url: str | None = None
    preview_video_url: str | None = None
    notice: str | None = None
    items_count: int = Field(default=1, ge=1)
    items: list[PreviewMediaItem] = Field(default_factory=list)


class DownloadRequest(BaseModel):
    """Payload de solicitud para iniciar una descarga multimedia."""

    model_config = ConfigDict(str_strip_whitespace=True, extra="forbid")

    url: HttpUrl
    mode: DownloadMode = DownloadMode.VIDEO
    browser: BrowserType = BrowserType.NONE
    quality: QualityOption = QualityOption.BEST
    collection_id: str | None = Field(default=None, max_length=64)
    title_hint: str | None = Field(default=None, max_length=200)
    thumbnail_hint: str | None = Field(default=None, max_length=1000)

    @field_validator("url", mode="before")
    @classmethod
    def _preprocess_url(cls, value: Any) -> Any:
        return extract_and_normalize_url(value)

    @field_validator("url")
    @classmethod
    def _check_url(cls, value: HttpUrl) -> HttpUrl:
        return validate_public_http_url(value)


class DownloadedFileInfo(BaseModel):
    """Metadatos de un archivo multimedia descargado."""

    model_config = ConfigDict(extra="forbid")

    filename: str
    relative_path: str
    size_bytes: int = Field(ge=0)
    media_type: Literal["video", "audio", "image", "other"]
    stream_url: str
    download_url: str


class DownloadJobResponse(BaseModel):
    """Estado completo y resultado de un trabajo de descarga."""

    model_config = ConfigDict(extra="forbid")

    job_id: str
    url: str
    title: str | None = None
    platform: str | None = None
    thumbnail_url: str | None = None
    collection_id: str | None = None
    mode: DownloadMode
    browser: BrowserType
    quality: QualityOption
    status: DownloadStatus
    progress_percent: float = Field(default=0.0, ge=0.0, le=100.0)
    status_message: str
    created_at: datetime
    completed_at: datetime | None = None
    files: list[DownloadedFileInfo] = Field(default_factory=list)
    error_info: HumanErrorInfo | None = None
    cookie_warning: str | None = None


class CollectionItem(BaseModel):
    """Colección definida por el usuario para organizar sus descargas."""

    model_config = ConfigDict(extra="forbid")

    collection_id: str
    name: str = Field(min_length=1, max_length=60)
    description: str | None = Field(default=None, max_length=180)
    created_at: datetime


class CollectionCreateRequest(BaseModel):
    """Solicitud para crear una nueva colección."""

    model_config = ConfigDict(str_strip_whitespace=True, extra="forbid")

    name: str = Field(min_length=1, max_length=60)
    description: str | None = Field(default=None, max_length=180)


class AssignCollectionRequest(BaseModel):
    """Solicitud para asignar o quitar una descarga de una colección."""

    model_config = ConfigDict(str_strip_whitespace=True, extra="forbid")

    collection_id: str | None = Field(default=None, max_length=64)


class ActivityLogEntry(BaseModel):
    """Registro cronológico legible de eventos del sistema."""

    model_config = ConfigDict(extra="forbid")

    log_id: str
    timestamp: datetime
    level: LogLevel
    action: str
    message: str
    url: str | None = None
    error_info: HumanErrorInfo | None = None


class HistoryResponse(BaseModel):
    """Lista del historial de descargas y colecciones disponibles."""

    model_config = ConfigDict(extra="forbid")

    items: list[DownloadJobResponse]
    collections: list[CollectionItem]
    downloads_dir: str


class ActivityLogResponse(BaseModel):
    """Lista completa del registro de actividad."""

    model_config = ConfigDict(extra="forbid")

    entries: list[ActivityLogEntry]


class OpenFolderRequest(BaseModel):
    """Solicitud opcional para abrir una subcarpeta específica dentro de downloads."""

    model_config = ConfigDict(str_strip_whitespace=True, extra="forbid")

    job_id: str | None = Field(
        default=None,
        pattern=r"^[a-f0-9-]{8,64}$",
    )


class OpenFolderResponse(BaseModel):
    """Respuesta tras intentar abrir la carpeta local en el explorador del sistema."""

    model_config = ConfigDict(extra="forbid")

    success: bool
    path: str
    message: str
