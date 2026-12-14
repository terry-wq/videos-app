"""Endpoints RESTful de MediaVault DL con manejo centralizado de errores HTTP."""

from __future__ import annotations

import asyncio

from fastapi import APIRouter, HTTPException, status
from fastapi.responses import FileResponse

from app.schemas import (
    DownloadJobResponse,
    DownloadRequest,
    HealthResponse,
    HistoryResponse,
    OpenFolderRequest,
    OpenFolderResponse,
)
from app.services.downloader import (
    DOWNLOADS_DIR,
    downloader_service,
    resolve_safe_download_path,
)

router = APIRouter(prefix="/api", tags=["Media Downloader"])

# Referencias fuertes a tareas en segundo plano para evitar recolección prematura
_background_tasks: set[asyncio.Task[None]] = set()


@router.get(
    "/health",
    response_model=HealthResponse,
    summary="Estado del entorno y dependencias del sistema",
)
async def health_check() -> HealthResponse:
    """Devuelve disponibilidad de ffmpeg, yt-dlp y gallery-dl."""
    info = downloader_service.get_environment_health()
    return HealthResponse(**info)


@router.post(
    "/downloads",
    response_model=DownloadJobResponse,
    status_code=status.HTTP_202_ACCEPTED,
    summary="Encolar una nueva descarga multimedia",
)
async def create_download(payload: DownloadRequest) -> DownloadJobResponse:
    """Valida el enlace y ejecuta de forma no bloqueante yt-dlp con fallback gallery-dl."""
    job = downloader_service.create_job(payload)

    task = asyncio.create_task(downloader_service.process_job(job.job_id, payload))
    _background_tasks.add(task)
    task.add_done_callback(_background_tasks.discard)

    return job


@router.get(
    "/downloads/{job_id}",
    response_model=DownloadJobResponse,
    summary="Consultar progreso y estado de un trabajo",
)
async def get_download_status(job_id: str) -> DownloadJobResponse:
    """Obtiene el estado en vivo de una descarga específica."""
    job = downloader_service.get_job(job_id)
    if job is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="No se encontró el trabajo de descarga solicitado.",
        )
    return job


@router.get(
    "/history",
    response_model=HistoryResponse,
    summary="Listar historial reciente de descargas",
)
async def get_history() -> HistoryResponse:
    """Retorna los últimos trabajos procesados y la ruta local de descargas."""
    return HistoryResponse(
        items=downloader_service.list_history(),
        downloads_dir=str(DOWNLOADS_DIR),
    )


@router.delete(
    "/history/{job_id}",
    status_code=status.HTTP_204_NO_CONTENT,
    summary="Eliminar un registro del historial y sus archivos",
)
async def delete_history_item(job_id: str) -> None:
    """Elimina de forma segura el registro del historial y su subcarpeta local."""
    deleted = downloader_service.delete_job(job_id)
    if not deleted:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="El registro solicitado no existe en el historial.",
        )


@router.get(
    "/files/{relative_path:path}",
    summary="Descargar un archivo al navegador del usuario",
)
async def download_file(relative_path: str) -> FileResponse:
    """Sirve de forma segura un archivo dentro de downloads/ forzando descarga."""
    try:
        safe_path = resolve_safe_download_path(relative_path)
    except ValueError as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=str(exc),
        ) from exc
    except PermissionError as exc:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail=str(exc),
        ) from exc

    if not safe_path.exists() or not safe_path.is_file():
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="El archivo ya no se encuentra disponible en el disco local.",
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
    summary="Abrir la carpeta local de descargas en el sistema anfitrión",
)
async def open_folder(payload: OpenFolderRequest | None = None) -> OpenFolderResponse:
    """Abre el explorador de archivos en la carpeta raíz o en la subcarpeta del trabajo."""
    job_id = payload.job_id if payload is not None else None
    try:
        opened_path = downloader_service.open_local_folder(job_id)
    except (ValueError, PermissionError) as exc:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail=str(exc),
        ) from exc
    except RuntimeError as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=str(exc),
        ) from exc
    except OSError as exc:
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail=f"No se pudo abrir la carpeta local: {exc}",
        ) from exc

    return OpenFolderResponse(
        success=True,
        path=str(opened_path),
        message="Carpeta local abierta en el explorador del sistema.",
    )
