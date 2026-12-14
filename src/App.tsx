/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useMemo, useState } from 'react';
import {
  AlertTriangle,
  Check,
  Code2,
  Copy,
  Download,
  FileCode,
  FolderOpen,
  Layout,
  Link2,
  Terminal,
} from 'lucide-react';

import mainPy from '../app/main.py?raw';
import schemasPy from '../app/schemas.py?raw';
import downloaderPy from '../app/services/downloader.py?raw';
import apiPy from '../app/routers/api.py?raw';
import indexHtmlTemplate from '../templates/index.html?raw';
import appJs from '../static/js/app.js?raw';
import customCss from '../static/css/custom.css?raw';
import requirementsTxt from '../requirements.txt?raw';

type WorkspaceTab = 'preview' | 'code';
type DownloadMode = 'video' | 'audio' | 'gallery';
type BrowserOption = 'none' | 'firefox' | 'chrome' | 'edge' | 'brave' | 'opera';
type QualityOption = 'best' | '1080' | '720' | '480';

interface ProjectFile {
  path: string;
  label: string;
  language: string;
  content: string;
}

const PROJECT_FILES: ProjectFile[] = [
  { path: 'requirements.txt', label: 'Dependencias Python', language: 'text', content: requirementsTxt },
  { path: 'app/main.py', label: 'Entrada FastAPI', language: 'python', content: mainPy },
  { path: 'app/schemas.py', label: 'Validación Pydantic v2', language: 'python', content: schemasPy },
  { path: 'app/services/downloader.py', label: 'Motor Strategy Dual', language: 'python', content: downloaderPy },
  { path: 'app/routers/api.py', label: 'Rutas RESTful API', language: 'python', content: apiPy },
  { path: 'templates/index.html', label: 'Plantilla HTML5 + Tailwind CDN', language: 'html', content: indexHtmlTemplate },
  { path: 'static/js/app.js', label: 'Cliente ES6+ desacoplado', language: 'javascript', content: appJs },
  { path: 'static/css/custom.css', label: 'Estilos Glassmorphism', language: 'css', content: customCss },
];

function detectPlatform(url: string): string {
  const lower = url.toLowerCase().trim();
  if (!lower) return 'Soporta video, audio y galerías';
  if (lower.includes('youtube.com') || lower.includes('youtu.be')) return 'Detectado: YouTube';
  if (lower.includes('twitter.com') || lower.includes('x.com')) return 'Detectado: X / Twitter';
  if (lower.includes('instagram.com')) return 'Detectado: Instagram';
  if (lower.includes('tiktok.com')) return 'Detectado: TikTok';
  if (lower.includes('reddit.com') || lower.includes('redd.it')) return 'Detectado: Reddit';
  return 'Enlace web detectado';
}

export default function App() {
  const [activeTab, setActiveTab] = useState<WorkspaceTab>('preview');
  const [selectedFilePath, setSelectedFilePath] = useState<string>('app/services/downloader.py');
  const [copiedPath, setCopiedPath] = useState<string | null>(null);

  // Estado interactivo del simulador de interfaz
  const [url, setUrl] = useState<string>('');
  const [mode, setMode] = useState<DownloadMode>('video');
  const [quality, setQuality] = useState<QualityOption>('best');
  const [browser, setBrowser] = useState<BrowserOption>('none');
  const [toastMessage, setToastMessage] = useState<string | null>(null);

  const selectedFile = useMemo(
    () => PROJECT_FILES.find((f) => f.path === selectedFilePath) ?? PROJECT_FILES[0],
    [selectedFilePath]
  );

  const isChromiumBrowser =
    browser === 'chrome' || browser === 'edge' || browser === 'brave' || browser === 'opera';

  const triggerToast = (msg: string) => {
    setToastMessage(msg);
    window.setTimeout(() => {
      setToastMessage((prev) => (prev === msg ? null : prev));
    }, 3600);
  };

  const handleCopyFile = async (path: string, content: string) => {
    try {
      await navigator.clipboard.writeText(content);
      setCopiedPath(path);
      triggerToast(`Archivo ${path} copiado al portapapeles.`);
      window.setTimeout(() => {
        setCopiedPath((prev) => (prev === path ? null : prev));
      }, 2000);
    } catch {
      triggerToast('No se pudo acceder al portapapeles.');
    }
  };

  const handlePreviewSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!url.trim()) {
      triggerToast('Introduce una URL pública HTTP/HTTPS para validar la petición.');
      return;
    }
    try {
      const parsed = new URL(url.trim());
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        triggerToast('Solo se admiten esquemas HTTP o HTTPS.');
        return;
      }
      triggerToast(
        `Solicitud validada para ejecución local (${mode === 'gallery' ? 'gallery-dl' : 'yt-dlp con fallback'}).`
      );
    } catch {
      triggerToast('Formato de URL inválido. Incluye https:// al inicio.');
    }
  };

  const requestPayloadPreview = useMemo(
    () =>
      JSON.stringify(
        {
          url: url.trim() || 'https://x.com/usuario/status/1234567890',
          mode,
          quality,
          browser,
        },
        null,
        2
      ),
    [url, mode, quality, browser]
  );

  return (
    <div className="min-h-screen text-slate-100">
      {/* Barra superior (contrato de 3 zonas) */}
      <header className="sticky top-0 z-30 border-b border-slate-800/80 bg-slate-950/85 backdrop-blur-md">
        <div className="mx-auto flex max-w-6xl items-center justify-between gap-8 px-4 py-3.5 sm:px-6">
          <span className="whitespace-nowrap shrink-0 text-lg font-bold tracking-tight text-white">
            MediaVault DL
          </span>

          <nav className="flex items-center gap-6 text-sm font-medium text-slate-400">
            <button
              type="button"
              onClick={() => setActiveTab('preview')}
              className={`inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 transition-colors ${
                activeTab === 'preview' ? 'text-white' : 'hover:text-slate-200'
              }`}
            >
              <Layout className="h-4 w-4" aria-hidden="true" />
              <span>Vista UI</span>
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('code')}
              className={`inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 transition-colors ${
                activeTab === 'code' ? 'text-white' : 'hover:text-slate-200'
              }`}
            >
              <Code2 className="h-4 w-4" aria-hidden="true" />
              <span>Código FastAPI</span>
            </button>
          </nav>

          <div className="flex items-center shrink-0">
            <button
              type="button"
              onClick={() => setActiveTab('code')}
              className="inline-flex min-h-[40px] items-center gap-2 whitespace-nowrap shrink-0 rounded-lg border border-slate-700/80 bg-slate-900 px-4 py-2 text-xs font-semibold text-slate-100 transition-colors hover:border-slate-600 hover:bg-slate-800"
            >
              <Terminal className="h-4 w-4 text-indigo-400" aria-hidden="true" />
              <span>Instrucciones locales</span>
            </button>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-6xl px-4 py-8 sm:px-6 sm:py-10">
        {activeTab === 'preview' ? (
          <div className="space-y-8">
            <div className="max-w-2xl space-y-2">
              <h1
                className="text-2xl font-bold tracking-tight text-white sm:text-4xl"
                style={{ textWrap: 'balance' }}
              >
                Extracción multimedia local con motor dual automático
              </h1>
              <p className="text-sm leading-relaxed text-slate-400 sm:text-base">
                Vista previa interactiva de la interfaz HTML5 desacoplada. La ejecución real de{' '}
                <code className="font-mono-tabular text-slate-200">yt-dlp</code> y{' '}
                <code className="font-mono-tabular text-slate-200">gallery-dl</code> ocurre al
                iniciar el servidor FastAPI en tu equipo local.
              </p>
            </div>

            <section className="rounded-2xl border border-slate-800/80 bg-slate-900/70 p-5 sm:p-7 backdrop-blur-md space-y-6">
              <form onSubmit={handlePreviewSubmit} className="space-y-6" noValidate>
                <div className="space-y-2">
                  <div className="flex items-center justify-between gap-4">
                    <label htmlFor="preview-url" className="text-sm font-medium text-slate-200">
                      Enlace de la publicación o medio
                    </label>
                    <span className="text-xs font-medium text-slate-400 truncate max-w-[220px]">
                      {detectPlatform(url)}
                    </span>
                  </div>

                  <div className="flex flex-col gap-2.5 sm:flex-row">
                    <div className="relative flex-1">
                      <div className="pointer-events-none absolute inset-y-0 left-0 flex items-center pl-3.5 text-slate-500">
                        <Link2 className="h-4 w-4" aria-hidden="true" />
                      </div>
                      <input
                        id="preview-url"
                        type="url"
                        value={url}
                        onChange={(e) => setUrl(e.target.value)}
                        placeholder="https://x.com/usuario/status/... o https://youtube.com/watch?v=..."
                        className="min-h-[46px] w-full rounded-xl border border-slate-700/80 bg-slate-950/70 pl-10 pr-20 text-sm text-white placeholder-slate-500 focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-500/30"
                      />
                      {url && (
                        <button
                          type="button"
                          onClick={() => setUrl('')}
                          className="absolute inset-y-1.5 right-2 rounded-lg px-2.5 text-xs font-medium text-slate-400 hover:bg-slate-800 hover:text-white"
                        >
                          Limpiar
                        </button>
                      )}
                    </div>

                    <button
                      type="submit"
                      className="inline-flex min-h-[46px] items-center justify-center gap-2 whitespace-nowrap shrink-0 rounded-xl bg-indigo-600 px-6 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-indigo-500"
                    >
                      <Download className="h-4 w-4" aria-hidden="true" />
                      <span>Validar descarga</span>
                    </button>
                  </div>
                </div>

                <div className="grid grid-cols-1 gap-5 md:grid-cols-3">
                  <div className="space-y-2">
                    <span className="block text-xs font-medium text-slate-300">
                      Formato de salida
                    </span>
                    <div className="grid grid-cols-3 gap-1 rounded-xl border border-slate-800 bg-slate-950/70 p-1">
                      {(
                        [
                          { id: 'video', label: 'Video MP4' },
                          { id: 'audio', label: 'Solo Audio' },
                          { id: 'gallery', label: 'Galería' },
                        ] as const
                      ).map((opt) => (
                        <button
                          key={opt.id}
                          type="button"
                          onClick={() => setMode(opt.id)}
                          className={`min-h-[40px] whitespace-nowrap rounded-lg px-2.5 py-1.5 text-xs font-semibold transition-colors ${
                            mode === opt.id
                              ? 'bg-indigo-600 text-white'
                              : 'text-slate-400 hover:text-white'
                          }`}
                        >
                          {opt.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="space-y-2">
                    <label htmlFor="preview-quality" className="block text-xs font-medium text-slate-300">
                      Resolución máxima (Video)
                    </label>
                    <select
                      id="preview-quality"
                      value={quality}
                      disabled={mode !== 'video'}
                      onChange={(e) => setQuality(e.target.value as QualityOption)}
                      className="min-h-[44px] w-full rounded-xl border border-slate-800 bg-slate-950/70 px-3.5 text-sm text-slate-100 focus:border-indigo-500 focus:outline-none disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      <option value="best">Máxima disponible (MP4)</option>
                      <option value="1080">Full HD (1080p)</option>
                      <option value="720">HD (720p)</option>
                      <option value="480">SD (480p)</option>
                    </select>
                  </div>

                  <div className="space-y-2">
                    <label htmlFor="preview-browser" className="block text-xs font-medium text-slate-300">
                      Cookies de navegador
                    </label>
                    <select
                      id="preview-browser"
                      value={browser}
                      onChange={(e) => setBrowser(e.target.value as BrowserOption)}
                      className="min-h-[44px] w-full rounded-xl border border-slate-800 bg-slate-950/70 px-3.5 text-sm text-slate-100 focus:border-indigo-500 focus:outline-none"
                    >
                      <option value="none">Ninguno (contenido público)</option>
                      <option value="firefox">Firefox (recomendado en Windows)</option>
                      <option value="chrome">Google Chrome</option>
                      <option value="edge">Microsoft Edge</option>
                      <option value="brave">Brave</option>
                      <option value="opera">Opera</option>
                    </select>
                  </div>
                </div>

                {isChromiumBrowser && (
                  <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-3.5 text-xs leading-relaxed text-amber-200">
                    <div className="flex items-start gap-2.5">
                      <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" aria-hidden="true" />
                      <p>
                        <strong className="font-semibold text-amber-100">
                          Aviso sobre cookies en Windows:
                        </strong>{' '}
                        Chrome, Edge y navegadores basados en Chromium bloquean su base de cookies
                        mientras permanecen abiertos (protección DPAPI/App-Bound). Cierra el navegador
                        por completo o usa Firefox.
                      </p>
                    </div>
                  </div>
                )}
              </form>

              <div className="border-t border-slate-800/80 pt-5 grid grid-cols-1 gap-4 lg:grid-cols-2">
                <div className="rounded-xl border border-slate-800 bg-slate-950/70 p-4 space-y-2">
                  <div className="flex items-center justify-between text-xs text-slate-400">
                    <span className="font-medium text-slate-200">Payload REST · POST /api/downloads</span>
                    <span className="font-mono-tabular">Pydantic v2</span>
                  </div>
                  <pre className="font-mono-tabular text-xs text-indigo-300 overflow-x-auto">
                    {requestPayloadPreview}
                  </pre>
                </div>

                <div className="rounded-xl border border-slate-800 bg-slate-950/70 p-4 space-y-2.5">
                  <div className="flex items-center justify-between text-xs text-slate-400">
                    <span className="font-medium text-slate-200">Flujo del motor dual</span>
                    <span className="font-mono-tabular">Strategy Pattern</span>
                  </div>
                  <ol className="space-y-1.5 text-xs text-slate-300">
                    <li>
                      1.{' '}
                      {mode === 'gallery'
                        ? 'Modo Galería activo: invoca gallery-dl directamente.'
                        : `Intento principal con yt-dlp (${mode === 'audio' ? 'extracción MP3 con ffmpeg' : `fusión MP4 ${quality}`}).`}
                    </li>
                    <li>
                      2. Si yt-dlp reporta enlace sin video o galería de imágenes, activa respaldo
                      automático con <code className="font-mono-tabular text-slate-100">gallery-dl</code>.
                    </li>
                    <li>
                      3. Sanitiza nombres de archivo en <code className="font-mono-tabular text-slate-100">downloads/&lt;job_id&gt;/</code> con
                      protección contra Path Traversal.
                    </li>
                  </ol>
                </div>
              </div>
            </section>
          </div>
        ) : (
          <div className="space-y-6">
            <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
              <div>
                <h1 className="text-2xl font-bold tracking-tight text-white">
                  Código fuente FastAPI y ejecución local
                </h1>
                <p className="mt-1 text-sm text-slate-400">
                  Arquitectura modular lista para ejecutar en local con Python 3.11+ y ffmpeg.
                </p>
              </div>
              <div className="rounded-xl border border-slate-800 bg-slate-900/70 px-4 py-2.5 text-xs font-mono-tabular text-slate-200">
                uvicorn app.main:app --reload
              </div>
            </div>

            <div className="grid grid-cols-1 gap-5 lg:grid-cols-[280px_1fr]">
              <aside className="rounded-2xl border border-slate-800/80 bg-slate-900/70 p-3 space-y-1 self-start">
                <div className="flex items-center gap-2 px-2.5 py-2 text-xs font-semibold text-slate-300">
                  <FolderOpen className="h-4 w-4 text-indigo-400" aria-hidden="true" />
                  <span>Archivos del proyecto</span>
                </div>
                {PROJECT_FILES.map((file) => {
                  const active = file.path === selectedFile.path;
                  return (
                    <button
                      key={file.path}
                      type="button"
                      onClick={() => setSelectedFilePath(file.path)}
                      className={`w-full rounded-xl px-3 py-2 text-left transition-colors ${
                        active
                          ? 'bg-indigo-600/20 text-white border border-indigo-500/40'
                          : 'text-slate-400 hover:bg-slate-800/60 hover:text-slate-200 border border-transparent'
                      }`}
                    >
                      <div className="flex items-center gap-2">
                        <FileCode className="h-3.5 w-3.5 shrink-0 text-indigo-400" aria-hidden="true" />
                        <span className="truncate font-mono-tabular text-xs font-medium">
                          {file.path}
                        </span>
                      </div>
                      <p className="mt-0.5 pl-5 text-[11px] text-slate-500 truncate">{file.label}</p>
                    </button>
                  );
                })}
              </aside>

              <section className="min-w-0 rounded-2xl border border-slate-800/80 bg-slate-900/70 overflow-hidden">
                <div className="flex items-center justify-between gap-4 border-b border-slate-800/80 px-4 py-3">
                  <div className="min-w-0">
                    <p className="truncate font-mono-tabular text-xs font-semibold text-white">
                      {selectedFile.path}
                    </p>
                    <p className="text-xs text-slate-400">{selectedFile.label}</p>
                  </div>
                  <button
                    type="button"
                    onClick={() => void handleCopyFile(selectedFile.path, selectedFile.content)}
                    className="inline-flex min-h-[36px] items-center gap-1.5 whitespace-nowrap shrink-0 rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-100 transition-colors hover:bg-slate-700"
                  >
                    {copiedPath === selectedFile.path ? (
                      <>
                        <Check className="h-3.5 w-3.5 text-emerald-400" aria-hidden="true" />
                        <span>Copiado</span>
                      </>
                    ) : (
                      <>
                        <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>Copiar archivo</span>
                      </>
                    )}
                  </button>
                </div>
                <pre className="max-h-[620px] overflow-auto p-4 font-mono-tabular text-xs leading-relaxed text-slate-200">
                  <code>{selectedFile.content}</code>
                </pre>
              </section>
            </div>
          </div>
        )}
      </main>

      {toastMessage && (
        <div
          role="status"
          aria-live="polite"
          className="fixed bottom-4 right-4 z-50 max-w-sm rounded-xl border border-slate-700 bg-slate-900/95 px-4 py-3 text-xs font-medium text-slate-100 shadow-lg backdrop-blur-md"
        >
          {toastMessage}
        </div>
      )}
    </div>
  );
}
