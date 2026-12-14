"""Endpoints RESTful de MediaVault DL con vista previa, colecciones, streaming y registro."""

from __future__ import annotations

import asyncio
import ipaddress
import mimetypes
import socket
import urllib.request
from urllib.parse import urlparse

from fastapi import APIRouter, HTTPException, Query, status
from fastapi.responses import FileResponse, StreamingResponse
from starlette.concurrency import run_in_threadpool

from app.schemas import (
    ActivityLogResponse,
    AssignCollectionRequest,
    CollectionCreateRequest,
    CollectionItem,
    DownloadJobResponse,
    DownloadRequest,
    HistoryResponse,
    OpenFolderRequest,
    OpenFolderResponse,
    PreviewRequest,
    PreviewResponse,
)
from app.services.downloader import (
    DOWNLOADS_DIR,
    downloader_service,
    resolve_safe_download_path,
)

router = APIRouter(prefix="/api", tags=["MediaVault"])

_background_tasks: set[asyncio.Task[None]] = set()
_ALLOWED_PROXY_PREFIXES = ("image/", "video/", "audio/")
_MAX_PROXY_BYTES = 25 * 1024 * 1024  # 25 MB máximo para vistas previas


def _assert_safe_remote_url(raw_url: str) -> str:
    """Valida esquema, dominio e IPs resueltas contra SSRF antes de consultar la red."""
    parsed = urlparse(raw_url)
    if parsed.scheme not in {"http", "https"} or not parsed.hostname:
        raise ValueError("URL de vista previa inválida.")

    hostname = parsed.hostname.strip().lower()
    if hostname in {"localhost", "localhost.localdomain"} or hostname.endswith(".local"):
        raise ValueError("Acceso denegado a direcciones locales.")

    try:
        addr_infos = socket.getaddrinfo(hostname, None)
    except socket.gaierror as exc:
        raise ValueError("No se pudo resolver el dominio de la miniatura.") from exc

    for info in addr_infos:
        ip_str = str(info[4][0]).split("%")[0]
        ip_obj = ipaddress.ip_address(ip_str)
        if (
            ip_obj.is_private
            or ip_obj.is_loopback
            or ip_obj.is_link_local
            or ip_obj.is_multicast
            or ip_obj.is_reserved
            or ip_obj.is_unspecified
        ):
            raise ValueError("Acceso denegado a direcciones IP privadas.")

    return raw_url


@router.post(
    "/preview",
    response_model=PreviewResponse,
    summary="Previsualizar el contenido multimedia antes de descargar",
)
async def preview_media(payload: PreviewRequest) -> PreviewResponse:
    """Extrae título, miniatura y elementos detectados para validar el enlace."""
    try:
        return await downloader_service.inspect_preview(payload)
    except ValueError as exc:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail=str(exc),
        ) from exc


@router.get(
    "/preview-proxy",
    summary="Proxy seguro para mostrar miniaturas y clips de vista previa",
)
async def proxy_preview_media(url: str = Query(..., max_length=2000)) -> StreamingResponse:
    """Sirve miniaturas remotas evitando bloqueos CORS o Referer de plataformas."""
    try:
        safe_url = await run_in_threadpool(_assert_safe_remote_url, url)
    except ValueError as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc

    def _fetch_remote() -> tuple[bytes, str]:
        req = urllib.request.Request(
            safe_url,
            headers={
                "User-Agent": (
                    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
                    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"
                )
            },
        )
        with urllib.request.urlopen(req, timeout=12) as resp:  # noqa: S310
            content_type = (resp.headers.get("Content-Type") or "application/octet-stream").split(";")[0].strip().lower()
            if not content_type.startswith(_ALLOWED_PROXY_PREFIXES):
                raise ValueError("El recurso remoto no corresponde a imagen, audio o video.")
            data = resp.read(_MAX_PROXY_BYTES + 1)
            if len(data) > _MAX_PROXY_BYTES:
                raise ValueError("La vista previa supera el tamaño máximo permitido.")
            return data, content_type

    try:
        body, media_type = await run_in_threadpool(_fetch_remote)
    except ValueError as exc:
        raise HTTPException(status_code=status.HTTP_415_UNSUPPORTED_MEDIA_TYPE, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail="No se pudo cargar la miniatura remota.",
        ) from exc

    return StreamingResponse(
        iter([body]),
        media_type=media_type,
        headers={
            "Cache-Control": "public, max-age=600",
            "X-Content-Type-Options": "nosniff",
        },
    )


@router.post(
    "/downloads",
    response_model=DownloadJobResponse,
    status_code=status.HTTP_202_ACCEPTED,
    summary="Encolar una nueva descarga multimedia",
)
async def create_download(payload: DownloadRequest) -> DownloadJobResponse:
    """Valida el enlace y ejecuta la descarga en segundo plano."""
    job = downloader_service.create_job(payload)

    task = asyncio.create_task(downloader_service.process_job(job.job_id, payload))
    _background_tasks.add(task)
    task.add_done_callback(_background_tasks.discard)

    return job


@router.get(
    "/downloads/{job_id}",
    response_model=DownloadJobResponse,
    summary="Consultar progreso y estado de una descarga",
)
async def get_download_status(job_id: str) -> DownloadJobResponse:
    """Obtiene el estado en vivo de una descarga específica."""
    job = downloader_service.get_job(job_id)
    if job is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="No encontramos la descarga solicitada.",
        )
    return job


@router.get(
    "/history",
    response_model=HistoryResponse,
    summary="Listar biblioteca de descargas y colecciones",
)
async def get_history() -> HistoryResponse:
    """Retorna las descargas registradas, colecciones y ruta local."""
    return HistoryResponse(
        items=downloader_service.list_history(),
        collections=downloader_service.list_collections(),
        downloads_dir=str(DOWNLOADS_DIR),
    )


@router.delete(
    "/history/{job_id}",
    status_code=status.HTTP_204_NO_CONTENT,
    summary="Eliminar un registro de la biblioteca y sus archivos",
)
async def delete_history_item(job_id: str) -> None:
    """Elimina de forma segura el registro y su carpeta local."""
    deleted = downloader_service.delete_job(job_id)
    if not deleted:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="El elemento solicitado ya no existe.",
        )


@router.patch(
    "/history/{job_id}/collection",
    response_model=DownloadJobResponse,
    summary="Asignar o quitar una descarga de una colección",
)
async def assign_job_collection(
    job_id: str, payload: AssignCollectionRequest
) -> DownloadJobResponse:
    """Actualiza la colección asociada a una descarga."""
    try:
        updated = downloader_service.assign_collection(job_id, payload.collection_id)
    except KeyError as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from exc

    if updated is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="No encontramos la descarga solicitada.",
        )
    return updated


@router.post(
    "/collections",
    response_model=CollectionItem,
    status_code=status.HTTP_201_CREATED,
    summary="Crear una colección nueva",
)
async def create_collection(payload: CollectionCreateRequest) -> CollectionItem:
    """Crea una colección para organizar archivos descargados."""
    return downloader_service.create_collection(payload.name, payload.description)


@router.delete(
    "/collections/{collection_id}",
    status_code=status.HTTP_204_NO_CONTENT,
    summary="Eliminar una colección conservando los archivos",
)
async def delete_collection(collection_id: str) -> None:
    """Elimina una colección y mueve sus elementos a 'Sin colección'."""
    if not downloader_service.delete_collection(collection_id):
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="La colección no existe.",
        )


@router.get(
    "/logs",
    response_model=ActivityLogResponse,
    summary="Consultar el registro completo de actividad",
)
async def get_activity_logs() -> ActivityLogResponse:
    """Devuelve todos los eventos y detalles legibles de errores registrados."""
    return ActivityLogResponse(entries=downloader_service.list_logs())


@router.delete(
    "/logs",
    status_code=status.HTTP_204_NO_CONTENT,
    summary="Limpiar el registro de actividad",
)
async def clear_activity_logs() -> None:
    """Vacía el historial cronológico de eventos."""
    downloader_service.clear_logs()


@router.get(
    "/media/{relative_path:path}",
    summary="Reproducir o visualizar archivo en tiempo real desde el navegador",
)
async def stream_media_inline(relative_path: str) -> FileResponse:
    """Sirve el archivo multimedia en línea (inline) para reproducirlo sin descargarlo."""
    try:
        safe_path = resolve_safe_download_path(relative_path)
    except ValueError as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc
    except PermissionError as exc:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail=str(exc)) from exc

    if not safe_path.exists() or not safe_path.is_file():
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="El archivo ya no se encuentra disponible.",
        )

    guessed_type, _ = mimetypes.guess_type(str(safe_path))
    return FileResponse(
        path=safe_path,
        media_type=guessed_type or "application/octet-stream",
        headers={
            "Content-Disposition": "inline",
            "X-Content-Type-Options": "nosniff",
        },
    )


@router.get(
    "/files/{relative_path:path}",
    summary="Descargar un archivo directamente al dispositivo del usuario",
)
async def download_file(relative_path: str) -> FileResponse:
    """Sirve de forma segura un archivo dentro de downloads/ forzando descarga."""
    try:
        safe_path = resolve_safe_download_path(relative_path)
    except ValueError as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc
    except PermissionError as exc:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail=str(exc)) from exc

    if not safe_path.exists() or not safe_path.is_file():
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="El archivo ya no se encuentra disponible en este equipo.",
        )

    return FileResponse(
        path=safe_path,
        filename=safe_path.name,
        media_type="application/octet-stream",
        headers={"X-Content-Type-Options": "nosniff"},
    )


@router.post(
    "/open-folder",
    response_model=OpenFolderResponse,
    summary="Abrir la carpeta local de descargas",
)
async def open_folder(payload: OpenFolderRequest | None = None) -> OpenFolderResponse:
    """Abre el explorador de archivos en la carpeta raíz o de la descarga."""
    job_id = payload.job_id if payload is not None else None
    try:
        opened_path = downloader_service.open_local_folder(job_id)
    except (ValueError, PermissionError) as exc:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail=str(exc)) from exc
    except RuntimeError as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc
    except OSError as exc:
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail=f"No se pudo abrir la carpeta: {exc}",
        ) from exc

    return OpenFolderResponse(
        success=True,
        path=str(opened_path),
        message="Carpeta abierta en tu explorador de archivos.",
    )
