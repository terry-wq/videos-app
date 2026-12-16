"""Endpoints RESTful de MediaVault DL con vista previa, colecciones, streaming y registro."""

from __future__ import annotations

import asyncio
import ipaddress
import mimetypes
import re
import shutil
import socket
import subprocess
import urllib.error
import urllib.request
from pathlib import Path
from urllib.parse import quote, urljoin, urlparse

from fastapi import APIRouter, HTTPException, Query, Request, Response, status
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
_BINARY_MEDIA_TYPES = {"", "application/octet-stream", "binary/octet-stream", "application/mp4"}
_BROWSER_UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"
)


def _infer_mime_from_url(url_str: str) -> str:
    ext = Path(urlparse(url_str).path).suffix.lower()
    mapping = {
        ".mp4": "video/mp4",
        ".m4v": "video/mp4",
        ".webm": "video/webm",
        ".mov": "video/quicktime",
        ".mp3": "audio/mpeg",
        ".m4a": "audio/mp4",
        ".ogg": "audio/ogg",
        ".jpg": "image/jpeg",
        ".jpeg": "image/jpeg",
        ".png": "image/png",
        ".webp": "image/webp",
        ".gif": "image/gif",
    }
    return mapping.get(ext, "video/mp4")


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
async def proxy_preview_media(
    request: Request,
    url: str = Query(..., max_length=2500),
    ref: str | None = Query(default=None, max_length=1000),
) -> StreamingResponse:
    """Retransmite imágenes y videos en streaming con soporte Range (206) y sin límite artificial de tamaño."""
    try:
        safe_url = await run_in_threadpool(_assert_safe_remote_url, url)
        safe_ref = await run_in_threadpool(_assert_safe_remote_url, ref) if ref else None
    except ValueError as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc

    range_header = request.headers.get("range")

    def _open_upstream():
        base_headers: dict[str, str] = {"User-Agent": _BROWSER_UA}
        if safe_ref:
            base_headers["Referer"] = safe_ref
        if range_header:
            base_headers["Range"] = range_header

        attempts: list[dict[str, str]] = [base_headers]
        if safe_ref:
            no_ref = {k: v for k, v in base_headers.items() if k != "Referer"}
            attempts.append(no_ref)

        last_exc: Exception | None = None
        for hdrs in attempts:
            req = urllib.request.Request(safe_url, headers=hdrs)
            try:
                return urllib.request.urlopen(req, timeout=25)  # noqa: S310
            except urllib.error.HTTPError as err:
                last_exc = err
                err.close()
                if err.code not in {400, 401, 403}:
                    raise
            except Exception as err:
                last_exc = err
                break

        if last_exc is not None:
            raise last_exc
        raise RuntimeError("No se pudo abrir el recurso remoto.")

    try:
        upstream = await run_in_threadpool(_open_upstream)
    except urllib.error.HTTPError as exc:
        if exc.code == 416:
            raise HTTPException(status_code=status.HTTP_416_REQUESTED_RANGE_NOT_SATISFIABLE, detail="Rango inválido.") from exc
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail="No se pudo cargar la vista previa remota.",
        ) from exc
    except Exception as exc:
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail="No se pudo cargar la miniatura o vista previa remota.",
        ) from exc

    raw_ct = (upstream.headers.get("Content-Type") or "").split(";")[0].strip().lower()
    is_supported = raw_ct != "image/x.fb.keyframes" and (
        raw_ct.startswith(_ALLOWED_PROXY_PREFIXES) or raw_ct in _BINARY_MEDIA_TYPES
    )
    if not is_supported:
        upstream.close()
        raise HTTPException(
            status_code=status.HTTP_415_UNSUPPORTED_MEDIA_TYPE,
            detail="El recurso remoto no corresponde a imagen, audio o video.",
        )

    resolved_ct = _infer_mime_from_url(safe_url) if raw_ct in _BINARY_MEDIA_TYPES else raw_ct
    upstream_status = getattr(upstream, "status", 200) or 200

    resp_headers: dict[str, str] = {
        "Cache-Control": "public, max-age=600",
        "X-Content-Type-Options": "nosniff",
    }
    content_length = upstream.headers.get("Content-Length")
    if content_length:
        resp_headers["Content-Length"] = content_length
    content_range = upstream.headers.get("Content-Range")
    if content_range:
        resp_headers["Content-Range"] = content_range
    accept_ranges = upstream.headers.get("Accept-Ranges")
    if accept_ranges:
        resp_headers["Accept-Ranges"] = accept_ranges
    elif resolved_ct.startswith(("video/", "audio/")):
        resp_headers["Accept-Ranges"] = "bytes"

    def _stream_upstream():
        try:
            while True:
                chunk = upstream.read(65536)
                if not chunk:
                    break
                yield chunk
        finally:
            try:
                upstream.close()
            except Exception:
                pass

    return StreamingResponse(
        _stream_upstream(),
        status_code=upstream_status,
        media_type=resolved_ct,
        headers=resp_headers,
    )


@router.get(
    "/hls-proxy",
    summary="Proxy seguro para reproducir vistas previas HLS (.m3u8) en el navegador",
)
async def proxy_hls_stream(
    request: Request,
    url: str = Query(..., max_length=2500),
    ref: str | None = Query(default=None, max_length=1000),
) -> Response:
    """Reescribe playlists M3U8 y retransmite segmentos en streaming con protección SSRF."""
    try:
        safe_url = await run_in_threadpool(_assert_safe_remote_url, url)
        safe_ref = await run_in_threadpool(_assert_safe_remote_url, ref) if ref else None
    except ValueError as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc

    range_header = request.headers.get("range")

    def _open_hls():
        headers: dict[str, str] = {"User-Agent": _BROWSER_UA}
        if safe_ref:
            parsed_ref = urlparse(safe_ref)
            origin = f"{parsed_ref.scheme}://{parsed_ref.netloc}"
            headers["Referer"] = f"{origin}/"
            headers["Origin"] = origin
        if range_header:
            headers["Range"] = range_header

        req = urllib.request.Request(safe_url, headers=headers)
        return urllib.request.urlopen(req, timeout=25)  # noqa: S310

    try:
        upstream = await run_in_threadpool(_open_hls)
    except Exception as exc:
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail="No se pudo cargar el flujo HLS remoto.",
        ) from exc

    content_type = (upstream.headers.get("Content-Type") or "application/octet-stream").split(";")[0].strip().lower()
    final_url = upstream.geturl() or safe_url

    if "text/html" in content_type:
        upstream.close()
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail="El servidor remoto rechazó la lectura del segmento HLS.",
        )

    is_playlist = "mpegurl" in content_type or urlparse(safe_url).path.lower().endswith(".m3u8")
    if is_playlist:
        try:
            body = await run_in_threadpool(lambda: upstream.read(10 * 1024 * 1024))
        finally:
            upstream.close()

        text = body.decode("utf-8", errors="replace")
        ref_param = f"&ref={quote(safe_ref, safe='')}" if safe_ref else ""

        def _wrap(target: str) -> str:
            abs_url = urljoin(final_url, target)
            return f"/api/hls-proxy?url={quote(abs_url, safe='')}{ref_param}"

        rewritten_lines: list[str] = []
        for line in text.splitlines():
            stripped = line.strip()
            if not stripped:
                rewritten_lines.append(line)
            elif stripped.startswith("#"):
                rewritten_lines.append(
                    re.sub(r'URI="([^"]+)"', lambda m: f'URI="{_wrap(m.group(1))}"', line, flags=re.IGNORECASE)
                )
            else:
                rewritten_lines.append(_wrap(stripped))

        return Response(
            content="\n".join(rewritten_lines),
            media_type="application/vnd.apple.mpegurl",
            headers={"Cache-Control": "no-store", "X-Content-Type-Options": "nosniff"},
        )

    upstream_status = getattr(upstream, "status", 200) or 200
    seg_headers: dict[str, str] = {
        "Cache-Control": "public, max-age=120",
        "X-Content-Type-Options": "nosniff",
    }
    if upstream.headers.get("Content-Length"):
        seg_headers["Content-Length"] = upstream.headers["Content-Length"]
    if upstream.headers.get("Content-Range"):
        seg_headers["Content-Range"] = upstream.headers["Content-Range"]
    if upstream.headers.get("Accept-Ranges"):
        seg_headers["Accept-Ranges"] = upstream.headers["Accept-Ranges"]

    def _stream_seg():
        try:
            while True:
                chunk = upstream.read(65536)
                if not chunk:
                    break
                yield chunk
        finally:
            try:
                upstream.close()
            except Exception:
                pass

    return StreamingResponse(
        _stream_seg(),
        status_code=upstream_status,
        media_type=content_type or "video/mp2t",
        headers=seg_headers,
    )


@router.get(
    "/hls-preview",
    summary="Respaldo MP4 en tiempo real para flujos HLS en navegadores sin MSE",
)
async def proxy_hls_mp4_fallback(
    url: str = Query(..., max_length=2500),
    ref: str | None = Query(default=None, max_length=1000),
) -> StreamingResponse:
    """Remuxa un flujo HLS a MP4 fragmentado para reproducir en cualquier navegador."""
    if not shutil.which("ffmpeg"):
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="ffmpeg no está disponible en el sistema.",
        )
    try:
        safe_url = await run_in_threadpool(_assert_safe_remote_url, url)
        safe_ref = await run_in_threadpool(_assert_safe_remote_url, ref) if ref else None
    except ValueError as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc

    header_lines = ""
    if safe_ref:
        parsed_ref = urlparse(safe_ref)
        origin = f"{parsed_ref.scheme}://{parsed_ref.netloc}"
        header_lines = f"Referer: {origin}/\r\nOrigin: {origin}\r\n"

    ff_cmd = [
        "ffmpeg",
        "-loglevel",
        "error",
        "-reconnect",
        "1",
        "-reconnect_streamed",
        "1",
        "-reconnect_delay_max",
        "2",
        "-user_agent",
        (
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
            "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"
        ),
        *(["-headers", header_lines] if header_lines else []),
        "-i",
        safe_url,
        "-t",
        "180",
        "-c",
        "copy",
        "-f",
        "mp4",
        "-movflags",
        "frag_keyframe+empty_moov+default_base_moof",
        "pipe:1",
    ]
    proc = subprocess.Popen(ff_cmd, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, shell=False)

    def _stream_chunks():
        try:
            if proc.stdout is not None:
                while True:
                    chunk = proc.stdout.read(65536)
                    if not chunk:
                        break
                    yield chunk
        finally:
            try:
                proc.kill()
            except OSError:
                pass
            if proc.stdout is not None:
                proc.stdout.close()

    return StreamingResponse(
        _stream_chunks(),
        media_type="video/mp4",
        headers={"Cache-Control": "no-store", "X-Content-Type-Options": "nosniff"},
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
async def get_download_status(job_id: str, response: Response) -> DownloadJobResponse:
    """Obtiene el estado en vivo de una descarga específica."""
    response.headers["Cache-Control"] = "no-store"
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
async def get_history(response: Response) -> HistoryResponse:
    """Retorna las descargas registradas, colecciones y ruta local."""
    response.headers["Cache-Control"] = "no-store"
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
