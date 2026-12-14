"""Punto de entrada principal de la aplicación FastAPI MediaVault DL."""

from __future__ import annotations

from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI, Request
from fastapi.responses import HTMLResponse
from fastapi.staticfiles import StaticFiles
from fastapi.templating import Jinja2Templates

from app.routers.api import router as api_router
from app.services.downloader import BASE_DIR, downloader_service

TEMPLATES_DIR = BASE_DIR / "templates"
STATIC_DIR = BASE_DIR / "static"


@asynccontextmanager
async def lifespan(_: FastAPI) -> AsyncIterator[None]:
    """Inicializa directorios e historial persistido al arrancar el servidor."""
    downloader_service.initialize()
    yield


app = FastAPI(
    title="MediaVault DL",
    description=(
        "Aplicación web local para descarga multimedia con motor dual "
        "yt-dlp y gallery-dl sobre FastAPI."
    ),
    version="1.0.0",
    lifespan=lifespan,
)

STATIC_DIR.mkdir(parents=True, exist_ok=True)
TEMPLATES_DIR.mkdir(parents=True, exist_ok=True)

app.mount("/static", StaticFiles(directory=str(STATIC_DIR)), name="static")
templates = Jinja2Templates(directory=str(TEMPLATES_DIR))

app.include_router(api_router)


@app.get("/", response_class=HTMLResponse, include_in_schema=False)
async def index(request: Request) -> HTMLResponse:
    """Renderiza la interfaz principal de usuario."""
    return templates.TemplateResponse(request=request, name="index.html")
