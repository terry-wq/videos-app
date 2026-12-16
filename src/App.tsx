/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Hls from 'hls.js';
import {
  AlertTriangle,
  Clipboard,
  Download,
  Eye,
  FolderPlus,
  History,
  Image as ImageIcon,
  Layers,
  Link2,
  Music,
  Play,
  Trash2,
  Video,
  X,
} from 'lucide-react';

type AppView = 'library' | 'collections' | 'logs';
type DownloadMode = 'video' | 'audio' | 'gallery';
type BrowserOption = 'none' | 'firefox' | 'chrome' | 'edge' | 'brave' | 'opera';
type QualityOption = 'best' | '1080' | '720' | '480';
type StatusFilter = 'all' | 'completed' | 'failed';
type LogLevelFilter = 'all' | 'success' | 'warning' | 'error';

interface HumanErrorInfo {
  summary: string;
  explanation: string;
  suggestion: string;
  detail?: string | null;
}

interface PreviewMediaItem {
  title?: string | null;
  media_type: 'video' | 'audio' | 'image';
  thumbnail_url?: string | null;
  preview_stream_url?: string | null;
}

interface PreviewData {
  url: string;
  platform: string;
  title: string;
  uploader?: string | null;
  duration_seconds?: number | null;
  suggested_mode: DownloadMode;
  thumbnail_url?: string | null;
  preview_video_url?: string | null;
  notice?: string | null;
  items_count: number;
  items: PreviewMediaItem[];
}

interface DownloadedFileInfo {
  filename: string;
  relative_path: string;
  size_bytes: number;
  media_type: 'video' | 'audio' | 'image' | 'other';
  stream_url: string;
  download_url: string;
}

interface DownloadJob {
  job_id: string;
  url: string;
  title: string | null;
  platform: string | null;
  thumbnail_url: string | null;
  collection_id: string | null;
  mode: DownloadMode;
  browser: BrowserOption;
  quality: string;
  status: 'queued' | 'running' | 'completed' | 'failed';
  progress_percent: number;
  status_message: string;
  created_at: string;
  completed_at: string | null;
  files: DownloadedFileInfo[];
  error_info: HumanErrorInfo | null;
  cookie_warning: string | null;
}

interface CollectionItem {
  collection_id: string;
  name: string;
  description: string | null;
  created_at: string;
}

interface ActivityLogEntry {
  log_id: string;
  timestamp: string;
  level: 'info' | 'success' | 'warning' | 'error';
  action: string;
  message: string;
  url: string | null;
  error_info: HumanErrorInfo | null;
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  const exp = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  return `${(bytes / 1024 ** exp).toFixed(exp === 0 ? 0 : 1)} ${units[exp]}`;
}

function formatDate(iso: string): string {
  try {
    return new Intl.DateTimeFormat('es-ES', {
      day: '2-digit',
      month: 'short',
      hour: '2-digit',
      minute: '2-digit',
    }).format(new Date(iso));
  } catch {
    return iso;
  }
}

function formatDuration(seconds: number | null | undefined): string {
  if (!seconds || seconds <= 0) return '';
  const mins = Math.floor(seconds / 60);
  const secs = Math.floor(seconds % 60);
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

function extractCleanUrl(rawInput: string): string {
  const trimmed = rawInput.trim();
  if (!trimmed) return '';

  const iframeMatch = trimmed.match(/src=["'](https?:\/\/[^"']+)["']/i);
  if (iframeMatch?.[1]) {
    return iframeMatch[1].trim();
  }

  const urlMatch = trimmed.match(/https?:\/\/[^\s"'<>]+/i);
  if (urlMatch?.[0]) {
    return urlMatch[0].replace(/[),.;]+$/, '');
  }

  if (/^(?:[a-z0-9-]+\.)+[a-z]{2,}(?:\/|\?|$)/i.test(trimmed)) {
    return `https://${trimmed}`;
  }

  return trimmed;
}

function detectPlatform(rawUrl: string): string {
  const lower = extractCleanUrl(rawUrl).toLowerCase();
  if (!lower) return 'Videos, audios e imágenes';
  if (lower.includes('youtube.com') || lower.includes('youtu.be')) return 'YouTube';
  if (
    lower.includes('twitter.com') ||
    lower.includes('x.com') ||
    lower.includes('fxtwitter.com') ||
    lower.includes('vxtwitter.com') ||
    lower.includes('fixupx.com')
  ) {
    return 'X (Twitter)';
  }
  if (
    lower.includes('instagram.com') ||
    lower.includes('ddinstagram.com') ||
    lower.includes('kkinstagram.com') ||
    lower.includes('eeinstagram.com')
  ) {
    return 'Instagram';
  }
  if (lower.includes('facebook.com') || lower.includes('fb.watch') || lower.includes('fb.com')) {
    return 'Facebook';
  }
  if (lower.includes('tiktok.com')) return 'TikTok';
  if (lower.includes('reddit.com') || lower.includes('redd.it')) return 'Reddit';
  if (lower.includes('twitch.tv')) return 'Twitch';
  if (lower.includes('pornhub.')) return 'Pornhub';
  return 'Enlace web';
}

function HlsVideoPlayer({
  src,
  poster,
  className,
}: {
  src: string;
  poster?: string;
  className?: string;
}) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [failed, setFailed] = useState(false);
  const [buffering, setBuffering] = useState(true);

  useEffect(() => {
    setFailed(false);
    setBuffering(true);
    const video = videoRef.current;
    if (!video || !src) return;

    const markReady = () => setBuffering(false);
    const markWaiting = () => setBuffering(true);
    video.addEventListener('loadeddata', markReady);
    video.addEventListener('canplay', markReady);
    video.addEventListener('playing', markReady);
    video.addEventListener('waiting', markWaiting);

    const isHls = src.includes('/api/hls-proxy') || /\.m3u8(\?|$)/i.test(src);
    if (!isHls) {
      video.preload = 'metadata';
      video.src = src;
      const handleDirectErr = () => {
        setBuffering(false);
        setFailed(true);
      };
      video.addEventListener('error', handleDirectErr);
      return () => {
        video.removeEventListener('loadeddata', markReady);
        video.removeEventListener('canplay', markReady);
        video.removeEventListener('playing', markReady);
        video.removeEventListener('waiting', markWaiting);
        video.removeEventListener('error', handleDirectErr);
      };
    }

    const mp4FallbackUrl = src.replace('/api/hls-proxy?', '/api/hls-preview?');
    let fallbackActive = false;
    let hlsInstance: Hls | null = null;
    let mediaRecoverAttempts = 0;
    let networkRecoverAttempts = 0;

    const activateMp4Fallback = () => {
      if (fallbackActive) return;
      fallbackActive = true;
      if (hlsInstance) {
        hlsInstance.destroy();
        hlsInstance = null;
      }
      video.preload = 'auto';
      video.src = mp4FallbackUrl;
      video.load();
    };

    const onVideoError = () => {
      if (!fallbackActive) {
        activateMp4Fallback();
      } else {
        setBuffering(false);
        setFailed(true);
      }
    };
    video.addEventListener('error', onVideoError);

    if (Hls.isSupported()) {
      const hls = new Hls({
        enableWorker: false,
        lowLatencyMode: false,
        maxBufferLength: 30,
        backBufferLength: 30,
      });
      hlsInstance = hls;

      hls.on(Hls.Events.ERROR, (_event, data) => {
        if (!data.fatal) return;
        if (data.type === Hls.ErrorTypes.NETWORK_ERROR && networkRecoverAttempts < 2) {
          networkRecoverAttempts += 1;
          hls.startLoad();
          return;
        }
        if (data.type === Hls.ErrorTypes.MEDIA_ERROR && mediaRecoverAttempts < 1) {
          mediaRecoverAttempts += 1;
          hls.recoverMediaError();
          return;
        }
        activateMp4Fallback();
      });

      hls.loadSource(src);
      hls.attachMedia(video);

      return () => {
        video.removeEventListener('loadeddata', markReady);
        video.removeEventListener('canplay', markReady);
        video.removeEventListener('playing', markReady);
        video.removeEventListener('waiting', markWaiting);
        video.removeEventListener('error', onVideoError);
        if (hlsInstance) {
          hlsInstance.destroy();
          hlsInstance = null;
        }
      };
    }

    if (video.canPlayType('application/vnd.apple.mpegurl')) {
      video.src = src;
      return () => {
        video.removeEventListener('loadeddata', markReady);
        video.removeEventListener('canplay', markReady);
        video.removeEventListener('playing', markReady);
        video.removeEventListener('waiting', markWaiting);
        video.removeEventListener('error', onVideoError);
      };
    }

    activateMp4Fallback();
    return () => {
      video.removeEventListener('loadeddata', markReady);
      video.removeEventListener('canplay', markReady);
      video.removeEventListener('playing', markReady);
      video.removeEventListener('waiting', markWaiting);
      video.removeEventListener('error', onVideoError);
    };
  }, [src]);

  if (failed) {
    if (poster) {
      return (
        <div className="relative h-full w-full">
          <img src={poster} alt="Miniatura de vista previa" className="h-full w-full object-cover" />
          <span className="absolute bottom-1.5 left-1.5 right-1.5 rounded-md bg-slate-950/85 px-2 py-1 text-[10px] text-slate-200 text-center">
            Vista previa interactiva no disponible en el navegador; aún puedes descargarlo.
          </span>
        </div>
      );
    }
    return (
      <div className="flex h-full w-full items-center justify-center p-3 text-center text-xs text-slate-400">
        No se pudo reproducir la vista previa directamente, pero puedes intentar descargarlo.
      </div>
    );
  }

  return (
    <div className="relative h-full w-full">
      <video
        ref={videoRef}
        poster={poster}
        controls
        playsInline
        preload="metadata"
        className={className}
      />
      {buffering && (
        <span className="pointer-events-none absolute top-2 left-2 rounded-md bg-slate-950/80 px-2 py-0.5 text-[10px] font-medium text-slate-200">
          Cargando vista previa...
        </span>
      )}
    </div>
  );
}

async function apiRequest<T>(url: string, options: RequestInit = {}): Promise<T> {
  const response = await fetch(url, {
    cache: 'no-store',
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
    ...options,
  });

  if (response.status === 204) return null as T;

  let data: any = null;
  try {
    data = await response.json();
  } catch {
    data = null;
  }

  if (!response.ok) {
    const detail =
      typeof data?.detail === 'string'
        ? data.detail
        : Array.isArray(data?.detail) && data.detail[0]?.msg
        ? String(data.detail[0].msg)
        : 'Ocurrió un problema inesperado al procesar tu solicitud.';
    throw new Error(detail);
  }

  return data as T;
}

export default function App() {
  const [view, setView] = useState<AppView>('library');

  // Formulario y vista previa
  const [url, setUrl] = useState<string>('');
  const [mode, setMode] = useState<DownloadMode>('video');
  const [quality, setQuality] = useState<QualityOption>('best');
  const [browser, setBrowser] = useState<BrowserOption>('none');
  const [selectedCollectionId, setSelectedCollectionId] = useState<string>('');

  const [previewLoading, setPreviewLoading] = useState<boolean>(false);
  const [previewData, setPreviewData] = useState<PreviewData | null>(null);
  const [submitting, setSubmitting] = useState<boolean>(false);
  const [activeJob, setActiveJob] = useState<DownloadJob | null>(null);

  // Biblioteca, colecciones y registro
  const [historyItems, setHistoryItems] = useState<DownloadJob[]>([]);
  const [collections, setCollections] = useState<CollectionItem[]>([]);
  const [logs, setLogs] = useState<ActivityLogEntry[]>([]);

  const [searchQuery, setSearchQuery] = useState<string>('');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [collectionFilter, setCollectionFilter] = useState<string>('all');
  const [logSearch, setLogSearch] = useState<string>('');
  const [logLevelFilter, setLogLevelFilter] = useState<LogLevelFilter>('all');

  // Formulario nueva colección
  const [newColName, setNewColName] = useState<string>('');
  const [newColDesc, setNewColDesc] = useState<string>('');

  // Reproductor multimedia en tiempo real
  const [playerFile, setPlayerFile] = useState<DownloadedFileInfo | null>(null);
  const [playerError, setPlayerError] = useState<string | null>(null);

  useEffect(() => {
    setPlayerError(null);
  }, [playerFile]);

  // Toast y sincronización de estado en vivo
  const [toast, setToast] = useState<{ msg: string; tone: 'info' | 'success' | 'warning' | 'error' } | null>(null);
  const activeJobIdRef = useRef<string | null>(null);
  const prevJobStatusesRef = useRef<Map<string, DownloadJob['status']>>(new Map());
  const previewReqIdRef = useRef<number>(0);

  useEffect(() => {
    activeJobIdRef.current = activeJob?.job_id ?? null;
  }, [activeJob]);

  const showToast = useCallback(
    (msg: string, tone: 'info' | 'success' | 'warning' | 'error' = 'info') => {
      setToast({ msg, tone });
      window.setTimeout(() => {
        setToast((prev) => (prev?.msg === msg ? null : prev));
      }, 4000);
    },
    []
  );

  const syncJobsFromServer = useCallback(
    async (notifyTransitions: boolean) => {
      try {
        const data = await apiRequest<{ items: DownloadJob[]; collections: CollectionItem[] }>('/api/history');
        const items = Array.isArray(data.items) ? data.items : [];
        const cols = Array.isArray(data.collections) ? data.collections : [];

        if (notifyTransitions) {
          for (const item of items) {
            const prevStatus = prevJobStatusesRef.current.get(item.job_id);
            if (prevStatus === 'queued' || prevStatus === 'running') {
              if (item.status === 'completed') {
                showToast('Contenido listo para ver aquí o descargar a tu dispositivo.', 'success');
              } else if (item.status === 'failed' && item.error_info) {
                showToast(item.error_info.summary, 'error');
              }
            }
          }
        }

        const nextStatusMap = new Map<string, DownloadJob['status']>();
        for (const item of items) {
          nextStatusMap.set(item.job_id, item.status);
        }
        prevJobStatusesRef.current = nextStatusMap;

        setHistoryItems(items);
        setCollections(cols);

        const pinnedId = activeJobIdRef.current;
        const pinnedMatch = pinnedId ? items.find((it) => it.job_id === pinnedId) || null : null;
        const firstRunning = items.find((it) => it.status === 'queued' || it.status === 'running') || null;
        if (pinnedMatch) {
          setActiveJob(pinnedMatch);
        } else if (firstRunning) {
          setActiveJob(firstRunning);
        }
      } catch {
        // Silencio ante error transitorio de red durante sondeo
      }
    },
    [showToast]
  );

  const loadHistory = useCallback(async () => {
    await syncJobsFromServer(false);
  }, [syncJobsFromServer]);

  const loadLogs = useCallback(async () => {
    try {
      const data = await apiRequest<{ entries: ActivityLogEntry[] }>('/api/logs');
      setLogs(Array.isArray(data.entries) ? data.entries : []);
    } catch {
      showToast('No pudimos cargar el registro de actividad.', 'error');
    }
  }, [showToast]);

  useEffect(() => {
    void loadHistory();
  }, [loadHistory]);

  const hasActiveJobs = useMemo(
    () =>
      historyItems.some((it) => it.status === 'queued' || it.status === 'running') ||
      (activeJob !== null && (activeJob.status === 'queued' || activeJob.status === 'running')),
    [historyItems, activeJob]
  );

  useEffect(() => {
    if (!hasActiveJobs) return;
    const timer = window.setInterval(() => {
      void syncJobsFromServer(true);
    }, 850);
    return () => {
      window.clearInterval(timer);
    };
  }, [hasActiveJobs, syncJobsFromServer]);

  useEffect(() => {
    if (view === 'logs') {
      void loadLogs();
    }
  }, [view, loadLogs]);

  const handleInspectPreview = async () => {
    const cleanUrl = extractCleanUrl(url);
    if (!cleanUrl) {
      showToast('Pega primero el enlace que quieres validar.', 'warning');
      return;
    }
    if (cleanUrl !== url) {
      setUrl(cleanUrl);
    }

    const reqId = previewReqIdRef.current + 1;
    previewReqIdRef.current = reqId;
    setPreviewLoading(true);
    try {
      const preview = await apiRequest<PreviewData>('/api/preview', {
        method: 'POST',
        body: JSON.stringify({ url: cleanUrl, browser }),
      });
      if (previewReqIdRef.current !== reqId) return;
      setPreviewData(preview);
      if (preview.suggested_mode) {
        setMode(preview.suggested_mode);
      }
      showToast('Vista previa cargada. Verifica el contenido antes de guardar.', 'success');
    } catch (err) {
      if (previewReqIdRef.current !== reqId) return;
      setPreviewData(null);
      showToast(
        err instanceof Error ? err.message : 'No pudimos obtener la vista previa del enlace.',
        'error'
      );
    } finally {
      if (previewReqIdRef.current === reqId) {
        setPreviewLoading(false);
      }
    }
  };

  const handleStartDownload = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    const cleanUrl = extractCleanUrl(url);
    if (!cleanUrl) {
      showToast('Introduce un enlace válido para descargar.', 'warning');
      return;
    }
    if (cleanUrl !== url) {
      setUrl(cleanUrl);
    }

    setSubmitting(true);
    try {
      const job = await apiRequest<DownloadJob>('/api/downloads', {
        method: 'POST',
        body: JSON.stringify({
          url: cleanUrl,
          mode,
          quality,
          browser,
          collection_id: selectedCollectionId || null,
          title_hint: previewData?.title || null,
          thumbnail_hint: previewData?.thumbnail_url || null,
        }),
      });
      prevJobStatusesRef.current.set(job.job_id, job.status);
      setActiveJob(job);
      setHistoryItems((prev) => [job, ...prev.filter((it) => it.job_id !== job.job_id)]);
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'No se pudo iniciar la descarga.', 'error');
    } finally {
      setSubmitting(false);
    }
  };

  const handlePasteClipboard = async () => {
    if (!navigator.clipboard?.readText) {
      showToast('Tu navegador bloquea el pegado automático. Usa Ctrl+V o mantén pulsado.', 'warning');
      return;
    }
    try {
      const text = await navigator.clipboard.readText();
      const cleaned = extractCleanUrl(text);
      if (cleaned) {
        setUrl(cleaned);
      }
    } catch {
      showToast('Pega manualmente el enlace en el campo.', 'warning');
    }
  };

  const handleAssignCollection = async (jobId: string, collectionId: string | null) => {
    try {
      const updated = await apiRequest<DownloadJob>(`/api/history/${encodeURIComponent(jobId)}/collection`, {
        method: 'PATCH',
        body: JSON.stringify({ collection_id: collectionId }),
      });
      setHistoryItems((prev) => prev.map((it) => (it.job_id === jobId ? updated : it)));
      showToast('Colección actualizada.', 'success');
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'No se pudo mover el elemento.', 'error');
    }
  };

  const handleDeleteJob = async (jobId: string) => {
    try {
      await apiRequest(`/api/history/${encodeURIComponent(jobId)}`, { method: 'DELETE' });
      prevJobStatusesRef.current.delete(jobId);
      setHistoryItems((prev) => prev.filter((it) => it.job_id !== jobId));
      setActiveJob((prev) => (prev?.job_id === jobId ? null : prev));
      showToast('Elemento eliminado.', 'info');
    } catch {
      showToast('No se pudo eliminar el elemento.', 'error');
    }
  };

  const handleCreateCollection = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newColName.trim()) return;
    try {
      await apiRequest('/api/collections', {
        method: 'POST',
        body: JSON.stringify({
          name: newColName.trim(),
          description: newColDesc.trim() || null,
        }),
      });
      setNewColName('');
      setNewColDesc('');
      await loadHistory();
      showToast('Colección creada.', 'success');
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'No se pudo crear la colección.', 'error');
    }
  };

  const handleDeleteCollection = async (collectionId: string) => {
    try {
      await apiRequest(`/api/collections/${encodeURIComponent(collectionId)}`, { method: 'DELETE' });
      if (collectionFilter === collectionId) setCollectionFilter('all');
      if (selectedCollectionId === collectionId) setSelectedCollectionId('');
      await loadHistory();
      showToast('Colección eliminada. Tus descargas siguen disponibles.', 'info');
    } catch {
      showToast('No se pudo eliminar la colección.', 'error');
    }
  };

  const handleClearLogs = async () => {
    try {
      await apiRequest('/api/logs', { method: 'DELETE' });
      setLogs([]);
      showToast('Registro limpiado.', 'info');
    } catch {
      showToast('No se pudo limpiar el registro.', 'error');
    }
  };

  const filteredHistory = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return historyItems.filter((item) => {
      if (statusFilter !== 'all' && item.status !== statusFilter) return false;
      if (collectionFilter === 'none' && item.collection_id) return false;
      if (
        collectionFilter !== 'all' &&
        collectionFilter !== 'none' &&
        item.collection_id !== collectionFilter
      ) {
        return false;
      }
      if (!q) return true;
      return (
        (item.title || '').toLowerCase().includes(q) ||
        item.url.toLowerCase().includes(q) ||
        item.files.some((f) => f.filename.toLowerCase().includes(q))
      );
    });
  }, [historyItems, statusFilter, collectionFilter, searchQuery]);

  const filteredLogs = useMemo(() => {
    const q = logSearch.trim().toLowerCase();
    return logs.filter((entry) => {
      if (logLevelFilter !== 'all' && entry.level !== logLevelFilter) return false;
      if (!q) return true;
      return (
        entry.action.toLowerCase().includes(q) ||
        entry.message.toLowerCase().includes(q) ||
        (entry.url || '').toLowerCase().includes(q)
      );
    });
  }, [logs, logLevelFilter, logSearch]);

  const isChromiumBrowser =
    browser === 'chrome' || browser === 'edge' || browser === 'brave' || browser === 'opera';

  return (
    <div className="min-h-screen text-slate-100 overflow-x-hidden">
      {/* Cabecera compacta de 3 zonas */}
      <header className="sticky top-0 z-30 border-b border-slate-800/80 bg-slate-950/85 backdrop-blur-md">
        <div className="mx-auto flex max-w-6xl items-center justify-between gap-4 px-4 py-3 sm:px-6">
          <button
            type="button"
            onClick={() => setView('library')}
            className="whitespace-nowrap shrink-0 text-base sm:text-lg font-bold tracking-tight text-white"
          >
            MediaVault
          </button>

          <nav aria-label="Navegación principal" className="hidden md:flex items-center gap-6 text-sm font-medium">
            <button
              type="button"
              onClick={() => setView('library')}
              className={`whitespace-nowrap shrink-0 transition-colors ${
                view === 'library' ? 'text-white' : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              Descargas
            </button>
            <button
              type="button"
              onClick={() => setView('collections')}
              className={`whitespace-nowrap shrink-0 transition-colors ${
                view === 'collections' ? 'text-white' : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              Colecciones
            </button>
            <button
              type="button"
              onClick={() => setView('logs')}
              className={`whitespace-nowrap shrink-0 transition-colors ${
                view === 'logs' ? 'text-white' : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              Registro
            </button>
          </nav>

          <button
            type="button"
            onClick={() => setView('collections')}
            className="inline-flex min-h-[40px] items-center gap-2 whitespace-nowrap shrink-0 rounded-lg border border-slate-700/80 bg-slate-900 px-3 sm:px-4 py-2 text-xs font-semibold text-slate-100 transition-colors hover:border-slate-600 hover:bg-slate-800"
          >
            <FolderPlus className="h-4 w-4 text-indigo-400 shrink-0" aria-hidden="true" />
            <span className="hidden sm:inline">Nueva colección</span>
            <span className="sm:hidden">Colecciones</span>
          </button>
        </div>
      </header>

      <main className="mx-auto max-w-6xl px-4 py-5 sm:px-6 sm:py-9 space-y-7">
        {/* Navegación móvil adaptable (evita que se rompa en pantallas pequeñas) */}
        <div
          role="tablist"
          aria-label="Secciones"
          className="grid grid-cols-3 gap-1 rounded-xl border border-slate-800 bg-slate-900/70 p-1 md:hidden"
        >
          <button
            type="button"
            onClick={() => setView('library')}
            className={`min-h-[40px] whitespace-nowrap rounded-lg px-2 text-xs font-semibold transition-colors ${
              view === 'library' ? 'bg-indigo-600 text-white' : 'text-slate-400'
            }`}
          >
            Descargas
          </button>
          <button
            type="button"
            onClick={() => setView('collections')}
            className={`min-h-[40px] whitespace-nowrap rounded-lg px-2 text-xs font-semibold transition-colors ${
              view === 'collections' ? 'bg-indigo-600 text-white' : 'text-slate-400'
            }`}
          >
            Colecciones
          </button>
          <button
            type="button"
            onClick={() => setView('logs')}
            className={`min-h-[40px] whitespace-nowrap rounded-lg px-2 text-xs font-semibold transition-colors ${
              view === 'logs' ? 'bg-indigo-600 text-white' : 'text-slate-400'
            }`}
          >
            Registro
          </button>
        </div>

        {/* VISTA 1: BIBLIOTECA Y DESCARGADOR */}
        {view === 'library' && (
          <div className="space-y-8">
            <section className="space-y-5">
              <div className="max-w-2xl space-y-1.5">
                <h1
                  className="text-xl font-bold tracking-tight text-white sm:text-3xl"
                  style={{ textWrap: 'balance' }}
                >
                  Guarda y reproduce tu contenido multimedia
                </h1>
                <p className="text-sm leading-relaxed text-slate-400">
                  Valida el enlace con una vista previa antes de guardarlo, organízalo en
                  colecciones y reprodúcelo directamente desde tu navegador.
                </p>
              </div>

              <div className="rounded-2xl border border-slate-800/80 bg-slate-900/70 p-4 sm:p-6 backdrop-blur-md space-y-5">
                <form onSubmit={handleStartDownload} className="space-y-5" noValidate>
                  <div className="space-y-2">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <label htmlFor="url-field" className="text-sm font-medium text-slate-200">
                        Enlace de la publicación
                      </label>
                      <span className="text-xs font-medium text-slate-400 truncate max-w-[200px]">
                        {detectPlatform(url)}
                      </span>
                    </div>

                    <div className="flex flex-col gap-2.5 lg:flex-row">
                      <div className="relative min-w-0 flex-1">
                        <div className="pointer-events-none absolute inset-y-0 left-0 flex items-center pl-3.5 text-slate-500">
                          <Link2 className="h-4 w-4" aria-hidden="true" />
                        </div>
                        <input
                          id="url-field"
                          type="url"
                          value={url}
                          onChange={(e) => setUrl(e.target.value)}
                          placeholder="https://x.com/... o https://youtube.com/watch?v=..."
                          className="min-h-[46px] w-full rounded-xl border border-slate-700/80 bg-slate-950/70 pl-10 pr-24 text-sm text-white placeholder-slate-500 focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-500/30"
                        />
                        <div className="absolute inset-y-0 right-1.5 flex items-center gap-1">
                          {url && (
                            <button
                              type="button"
                              onClick={() => {
                                setUrl('');
                                setPreviewData(null);
                              }}
                              className="min-h-[34px] rounded-lg px-2 text-xs font-medium text-slate-400 hover:bg-slate-800 hover:text-white"
                            >
                              Limpiar
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => void handlePasteClipboard()}
                            className="inline-flex min-h-[34px] items-center gap-1 rounded-lg border border-slate-700/70 bg-slate-800/80 px-2.5 text-xs font-medium text-slate-200 hover:bg-slate-700"
                          >
                            <Clipboard className="h-3.5 w-3.5 sm:hidden" aria-hidden="true" />
                            <span className="hidden sm:inline">Pegar</span>
                          </button>
                        </div>
                      </div>

                      <div className="grid grid-cols-2 gap-2.5 sm:flex sm:shrink-0">
                        <button
                          type="button"
                          disabled={previewLoading}
                          onClick={() => void handleInspectPreview()}
                          className="inline-flex min-h-[46px] items-center justify-center gap-2 whitespace-nowrap rounded-xl border border-slate-700 bg-slate-900 px-4 py-2.5 text-sm font-semibold text-slate-100 transition-colors hover:border-slate-600 hover:bg-slate-800 disabled:opacity-60"
                        >
                          <Eye className="h-4 w-4 text-sky-400 shrink-0" aria-hidden="true" />
                          <span>{previewLoading ? 'Analizando...' : 'Vista previa'}</span>
                        </button>

                        <button
                          type="submit"
                          disabled={submitting}
                          className="inline-flex min-h-[46px] items-center justify-center gap-2 whitespace-nowrap rounded-xl bg-indigo-600 px-5 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-indigo-500 disabled:opacity-60"
                        >
                          <Download className="h-4 w-4 shrink-0" aria-hidden="true" />
                          <span>{submitting ? 'Iniciando...' : 'Descargar'}</span>
                        </button>
                      </div>
                    </div>
                  </div>

                  {/* Tarjeta de Vista Previa para validar antes de descargar */}
                  {previewData && (
                    <div
                      className="rounded-2xl border border-indigo-500/35 bg-slate-950/75 p-4 space-y-4"
                      aria-live="polite"
                    >
                      <div className="flex flex-col gap-4 md:flex-row">
                        <div className="relative aspect-video w-full md:w-64 shrink-0 overflow-hidden rounded-xl border border-slate-800 bg-slate-900 flex items-center justify-center">
                          {previewData.preview_video_url ? (
                            <HlsVideoPlayer
                              key={previewData.preview_video_url}
                              src={previewData.preview_video_url}
                              poster={previewData.thumbnail_url || undefined}
                              className="h-full w-full object-contain bg-black"
                            />
                          ) : previewData.thumbnail_url ? (
                            <img
                              src={previewData.thumbnail_url}
                              alt={previewData.title}
                              className="h-full w-full object-cover"
                            />
                          ) : (
                            <span className="text-xs text-slate-400 px-3 text-center">
                              Sin miniatura disponible
                            </span>
                          )}
                        </div>

                        <div className="min-w-0 flex-1 flex flex-col justify-between gap-3">
                          <div className="space-y-1.5">
                            <div className="flex flex-wrap items-center gap-2 text-xs text-slate-400">
                              <span className="font-semibold text-indigo-300">
                                {previewData.platform}
                              </span>
                              <span aria-hidden="true">·</span>
                              <span className="truncate max-w-[180px]">
                                {previewData.uploader || 'Creador'}
                              </span>
                              {formatDuration(previewData.duration_seconds) && (
                                <>
                                  <span aria-hidden="true">·</span>
                                  <span className="font-mono-tabular">
                                    {formatDuration(previewData.duration_seconds)}
                                  </span>
                                </>
                              )}
                            </div>
                            <h2 className="text-base font-semibold text-white line-clamp-2">
                              {previewData.title}
                            </h2>
                            <p className="text-xs text-slate-400">
                              {previewData.items_count > 1
                                ? `Se detectaron ${previewData.items_count} archivos multimedia en esta publicación.`
                                : 'Contenido validado y listo para guardar o reproducir.'}
                            </p>
                            {previewData.notice && (
                              <p className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-2.5 py-1.5 text-xs text-amber-200 leading-relaxed">
                                {previewData.notice}
                              </p>
                            )}
                          </div>

                          {previewData.items.length > 1 && (
                            <div className="flex gap-2 overflow-x-auto pb-1">
                              {previewData.items.map((m, idx) =>
                                m.thumbnail_url ? (
                                  <img
                                    key={idx}
                                    src={m.thumbnail_url}
                                    alt={`Elemento ${idx + 1}`}
                                    className="h-14 w-14 shrink-0 rounded-lg border border-slate-800 object-cover"
                                  />
                                ) : null
                              )}
                            </div>
                          )}

                          <div className="flex flex-wrap items-center gap-2 pt-1">
                            <button
                              type="button"
                              disabled={submitting}
                              onClick={() => void handleStartDownload()}
                              className="inline-flex min-h-[40px] items-center justify-center whitespace-nowrap rounded-xl bg-emerald-600 px-4 text-xs font-semibold text-white hover:bg-emerald-500 disabled:opacity-60"
                            >
                              Confirmar y descargar
                            </button>
                            <button
                              type="button"
                              onClick={() => setPreviewData(null)}
                              className="inline-flex min-h-[40px] items-center justify-center whitespace-nowrap rounded-xl border border-slate-800 bg-slate-900 px-3.5 text-xs font-medium text-slate-300 hover:text-white"
                            >
                              Cerrar vista previa
                            </button>
                          </div>
                        </div>
                      </div>
                    </div>
                  )}

                  {/* Controles de tipo, calidad, colección y sesión */}
                  <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
                    <div className="space-y-1.5 sm:col-span-2 lg:col-span-1">
                      <span className="block text-xs font-medium text-slate-300">
                        Tipo de archivo
                      </span>
                      <div className="grid grid-cols-3 gap-1 rounded-xl border border-slate-800 bg-slate-950/70 p-1">
                        {(
                          [
                            { id: 'video', label: 'Video' },
                            { id: 'audio', label: 'Audio' },
                            { id: 'gallery', label: 'Imágenes' },
                          ] as const
                        ).map((opt) => (
                          <button
                            key={opt.id}
                            type="button"
                            onClick={() => setMode(opt.id)}
                            className={`min-h-[40px] whitespace-nowrap rounded-lg px-2 text-xs font-semibold transition-colors ${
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

                    <div className="space-y-1.5">
                      <label htmlFor="quality-field" className="block text-xs font-medium text-slate-300">
                        Calidad de video
                      </label>
                      <select
                        id="quality-field"
                        value={quality}
                        disabled={mode !== 'video'}
                        onChange={(e) => setQuality(e.target.value as QualityOption)}
                        className="min-h-[44px] w-full rounded-xl border border-slate-800 bg-slate-950/70 px-3 text-sm text-slate-100 focus:border-indigo-500 focus:outline-none disabled:opacity-50"
                      >
                        <option value="best">Máxima disponible</option>
                        <option value="1080">Full HD (1080p)</option>
                        <option value="720">HD (720p)</option>
                        <option value="480">Estándar (480p)</option>
                      </select>
                    </div>

                    <div className="space-y-1.5">
                      <label htmlFor="collection-field" className="block text-xs font-medium text-slate-300">
                        Guardar en colección
                      </label>
                      <select
                        id="collection-field"
                        value={selectedCollectionId}
                        onChange={(e) => setSelectedCollectionId(e.target.value)}
                        className="min-h-[44px] w-full rounded-xl border border-slate-800 bg-slate-950/70 px-3 text-sm text-slate-100 focus:border-indigo-500 focus:outline-none"
                      >
                        <option value="">Sin colección</option>
                        {collections.map((col) => (
                          <option key={col.collection_id} value={col.collection_id}>
                            {col.name}
                          </option>
                        ))}
                      </select>
                    </div>

                    <div className="space-y-1.5">
                      <label htmlFor="browser-field" className="block text-xs font-medium text-slate-300">
                        Sesión del navegador
                      </label>
                      <select
                        id="browser-field"
                        value={browser}
                        onChange={(e) => setBrowser(e.target.value as BrowserOption)}
                        className="min-h-[44px] w-full rounded-xl border border-slate-800 bg-slate-950/70 px-3 text-sm text-slate-100 focus:border-indigo-500 focus:outline-none"
                      >
                        <option value="none">Público (sin sesión)</option>
                        <option value="firefox">Firefox</option>
                        <option value="chrome">Google Chrome</option>
                        <option value="edge">Microsoft Edge</option>
                        <option value="brave">Brave</option>
                        <option value="opera">Opera</option>
                      </select>
                    </div>
                  </div>

                  {isChromiumBrowser && (
                    <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-3.5 text-xs leading-relaxed text-amber-200 flex items-start gap-2.5">
                      <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" aria-hidden="true" />
                      <p>
                        <strong className="font-semibold text-amber-100">Consejo de sesión en Windows:</strong>{' '}
                        Si Chrome, Edge o Brave están abiertos, bloquean el acceso a tu sesión iniciada.
                        Ciérralos por completo o utiliza Firefox.
                      </p>
                    </div>
                  )}
                </form>

                {activeJob && (
                  <div className="border-t border-slate-800/80 pt-4 space-y-3" aria-live="polite">
                    <div className="flex items-center justify-between gap-2 text-sm">
                      <span className="font-semibold text-white truncate min-w-0">
                        {activeJob.status_message}
                      </span>
                      <span className="text-xs font-mono-tabular font-semibold text-indigo-300 shrink-0">
                        {activeJob.progress_percent.toFixed(1)}%
                      </span>
                    </div>

                    <div className="h-2 w-full overflow-hidden rounded-full bg-slate-800">
                      <div
                        className={`h-full rounded-full transition-[width] duration-300 ${
                          activeJob.status === 'failed'
                            ? 'bg-rose-500'
                            : activeJob.status === 'completed'
                            ? 'bg-emerald-500'
                            : 'bg-indigo-500'
                        }`}
                        style={{ width: `${activeJob.progress_percent}%` }}
                      />
                    </div>

                    {activeJob.status === 'failed' && activeJob.error_info && (
                      <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 p-3.5 text-xs space-y-1">
                        <p className="font-semibold text-rose-100">{activeJob.error_info.summary}</p>
                        <p className="text-rose-200">{activeJob.error_info.explanation}</p>
                        <p className="text-amber-200 pt-0.5">
                          Sugerencia: {activeJob.error_info.suggestion}
                        </p>
                        {activeJob.error_info.detail && (
                          <details className="pt-1">
                            <summary className="cursor-pointer text-[11px] font-medium text-rose-300/90 hover:text-rose-200">
                              Ver detalle técnico del fallo
                            </summary>
                            <pre className="mt-1.5 whitespace-pre-wrap break-words rounded-lg border border-rose-500/20 bg-slate-950/80 p-2 font-mono text-[11px] leading-relaxed text-slate-300">
                              {activeJob.error_info.detail}
                            </pre>
                          </details>
                        )}
                      </div>
                    )}
                  </div>
                )}
              </div>
            </section>

            {/* Biblioteca multimedia */}
            <section className="space-y-4">
              <div className="flex flex-col gap-3 lg:flex-row lg:items-end lg:justify-between">
                <div>
                  <h2 className="text-lg sm:text-xl font-bold tracking-tight text-white">
                    Tu biblioteca multimedia
                  </h2>
                  <p className="mt-0.5 text-xs text-slate-400">
                    Mira miniaturas y reproduce videos en tiempo real desde el navegador o descárgalos en tu dispositivo.
                  </p>
                </div>

                <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center">
                  <input
                    type="search"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder="Buscar título o archivo..."
                    aria-label="Buscar en tu biblioteca"
                    className="min-h-[42px] w-full sm:w-48 rounded-xl border border-slate-800 bg-slate-900/70 px-3.5 text-xs text-slate-100 placeholder-slate-500 focus:border-indigo-500 focus:outline-none"
                  />

                  <select
                    value={collectionFilter}
                    onChange={(e) => setCollectionFilter(e.target.value)}
                    aria-label="Filtrar por colección"
                    className="min-h-[42px] w-full sm:w-44 rounded-xl border border-slate-800 bg-slate-900/70 px-3 text-xs text-slate-100 focus:border-indigo-500 focus:outline-none"
                  >
                    <option value="all">Todas las colecciones</option>
                    <option value="none">Sin colección</option>
                    {collections.map((col) => (
                      <option key={col.collection_id} value={col.collection_id}>
                        {col.name}
                      </option>
                    ))}
                  </select>

                  <div className="grid grid-cols-3 gap-1 rounded-xl border border-slate-800 bg-slate-900/70 p-1">
                    {(
                      [
                        { id: 'all', label: 'Todos' },
                        { id: 'completed', label: 'Listos' },
                        { id: 'failed', label: 'Con error' },
                      ] as const
                    ).map((f) => (
                      <button
                        key={f.id}
                        type="button"
                        onClick={() => setStatusFilter(f.id)}
                        className={`min-h-[34px] whitespace-nowrap rounded-lg px-2.5 text-xs font-medium ${
                          statusFilter === f.id ? 'bg-slate-800 text-white' : 'text-slate-400 hover:text-white'
                        }`}
                      >
                        {f.label}
                      </button>
                    ))}
                  </div>
                </div>
              </div>

              {filteredHistory.length === 0 ? (
                <div className="rounded-2xl border border-slate-800/80 bg-slate-900/60 p-8 text-center space-y-1.5">
                  <p className="text-sm font-semibold text-slate-200">
                    {historyItems.length === 0
                      ? 'Tu biblioteca está vacía'
                      : 'No hay elementos que coincidan con tu filtro'}
                  </p>
                  <p className="text-xs text-slate-400">
                    Pega un enlace arriba para validar su vista previa y guardarlo aquí.
                  </p>
                </div>
              ) : (
                <div className="space-y-3">
                  {filteredHistory.map((item) => {
                    const firstFile = item.files[0];
                    return (
                      <article
                        key={item.job_id}
                        className="rounded-2xl border border-slate-800/80 bg-slate-900/70 p-4 sm:p-5 space-y-3"
                      >
                        <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                          <div className="flex items-start gap-3 min-w-0 flex-1">
                            {firstFile &&
                              (firstFile.media_type === 'image' || firstFile.media_type === 'video') && (
                                <button
                                  type="button"
                                  onClick={() => setPlayerFile(firstFile)}
                                  title="Ver o reproducir en el navegador"
                                  className="relative h-16 w-24 shrink-0 overflow-hidden rounded-xl border border-slate-800 bg-slate-950 hover:border-indigo-500/60"
                                >
                                  {firstFile.media_type === 'image' ? (
                                    <img
                                      src={firstFile.stream_url}
                                      alt={firstFile.filename}
                                      className="h-full w-full object-cover"
                                    />
                                  ) : (
                                    <>
                                      <video
                                        src={firstFile.stream_url}
                                        poster={item.thumbnail_url || undefined}
                                        muted
                                        playsInline
                                        preload="metadata"
                                        className="h-full w-full object-cover"
                                      />
                                      <span className="absolute inset-0 flex items-center justify-center bg-black/35 text-white">
                                        <Play className="h-5 w-5 fill-current" aria-hidden="true" />
                                      </span>
                                    </>
                                  )}
                                </button>
                              )}

                            <div className="min-w-0 flex-1 space-y-1">
                              <p className="truncate text-sm font-semibold text-white">
                                {item.title || item.url}
                              </p>
                              <p className="truncate text-xs text-slate-400">{item.url}</p>
                              <div className="flex flex-wrap items-center gap-2 text-xs text-slate-400">
                                <span
                                  className={`font-medium ${
                                    item.status === 'completed'
                                      ? 'text-emerald-400'
                                      : item.status === 'failed'
                                      ? 'text-rose-400'
                                      : 'text-indigo-300'
                                  }`}
                                >
                                  {item.status === 'completed'
                                    ? 'Listo'
                                    : item.status === 'failed'
                                    ? 'Con error'
                                    : item.status === 'queued'
                                    ? 'En cola'
                                    : 'Descargando'}
                                </span>
                                <span aria-hidden="true">·</span>
                                <span>{item.platform || 'Web'}</span>
                                <span aria-hidden="true">·</span>
                                <span className="font-mono-tabular">{formatDate(item.created_at)}</span>
                              </div>
                            </div>
                          </div>

                          <div className="flex flex-wrap items-center gap-2 shrink-0">
                            <select
                              aria-label="Asignar colección"
                              value={item.collection_id || ''}
                              onChange={(e) =>
                                void handleAssignCollection(item.job_id, e.target.value || null)
                              }
                              className="min-h-[36px] rounded-lg border border-slate-800 bg-slate-950/70 px-2.5 text-xs text-slate-200 focus:border-indigo-500 focus:outline-none"
                            >
                              <option value="">Sin colección</option>
                              {collections.map((col) => (
                                <option key={col.collection_id} value={col.collection_id}>
                                  {col.name}
                                </option>
                              ))}
                            </select>

                            <button
                              type="button"
                              onClick={() => void handleDeleteJob(item.job_id)}
                              className="inline-flex min-h-[36px] items-center gap-1.5 rounded-lg border border-slate-800 bg-slate-950/60 px-3 text-xs font-medium text-slate-400 hover:border-rose-500/40 hover:text-rose-300"
                            >
                              <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                              <span>Eliminar</span>
                            </button>
                          </div>
                        </div>

                        {(item.status === 'queued' || item.status === 'running') && (
                          <div className="space-y-1.5 pt-1" aria-live="polite">
                            <div className="flex items-center justify-between gap-2 text-xs">
                              <span className="truncate text-slate-300">{item.status_message}</span>
                              <span className="font-mono-tabular font-semibold text-indigo-300 shrink-0">
                                {item.progress_percent.toFixed(1)}%
                              </span>
                            </div>
                            <div className="h-1.5 w-full overflow-hidden rounded-full bg-slate-800">
                              <div
                                className="h-full rounded-full bg-indigo-500 transition-[width] duration-300"
                                style={{ width: `${Math.min(100, Math.max(0, item.progress_percent))}%` }}
                              />
                            </div>
                          </div>
                        )}

                        {item.error_info && (
                          <div className="rounded-xl border border-rose-500/25 bg-rose-500/10 p-3 text-xs space-y-1">
                            <p className="font-semibold text-rose-100">{item.error_info.summary}</p>
                            <p className="text-rose-200">{item.error_info.explanation}</p>
                            <p className="text-amber-200">
                              Sugerencia: {item.error_info.suggestion}
                            </p>
                            {item.error_info.detail && (
                              <details className="pt-1">
                                <summary className="cursor-pointer text-[11px] font-medium text-rose-300/90 hover:text-rose-200">
                                  Ver detalle técnico del fallo
                                </summary>
                                <pre className="mt-1.5 whitespace-pre-wrap break-words rounded-lg border border-rose-500/20 bg-slate-950/80 p-2 font-mono text-[11px] leading-relaxed text-slate-300">
                                  {item.error_info.detail}
                                </pre>
                              </details>
                            )}
                          </div>
                        )}

                        {item.files.length > 0 && (
                          <div className="divide-y divide-slate-800/80 rounded-xl border border-slate-800/80 bg-slate-950/50">
                            {item.files.map((file) => (
                              <div
                                key={file.relative_path}
                                className="flex flex-col gap-2.5 px-3.5 py-2.5 sm:flex-row sm:items-center sm:justify-between"
                              >
                                <div className="min-w-0 flex items-center gap-2.5">
                                  {file.media_type === 'video' ? (
                                    <Video className="h-4 w-4 shrink-0 text-indigo-400" aria-hidden="true" />
                                  ) : file.media_type === 'audio' ? (
                                    <Music className="h-4 w-4 shrink-0 text-sky-400" aria-hidden="true" />
                                  ) : (
                                    <ImageIcon className="h-4 w-4 shrink-0 text-emerald-400" aria-hidden="true" />
                                  )}
                                  <span className="truncate text-xs font-medium text-slate-200">
                                    {file.filename}
                                  </span>
                                  <span className="text-xs font-mono-tabular text-slate-500 shrink-0">
                                    {formatBytes(file.size_bytes)}
                                  </span>
                                </div>

                                <div className="grid grid-cols-2 gap-2 sm:flex sm:items-center shrink-0">
                                  {(file.media_type === 'video' ||
                                    file.media_type === 'audio' ||
                                    file.media_type === 'image') && (
                                    <button
                                      type="button"
                                      onClick={() => setPlayerFile(file)}
                                      className="inline-flex min-h-[36px] items-center justify-center gap-1.5 whitespace-nowrap rounded-lg border border-slate-700 bg-slate-900 px-3 text-xs font-semibold text-slate-100 hover:bg-slate-800"
                                    >
                                      <Play className="h-3.5 w-3.5" aria-hidden="true" />
                                      <span>{file.media_type === 'image' ? 'Ver' : 'Reproducir'}</span>
                                    </button>
                                  )}

                                  <a
                                    href={file.download_url}
                                    download={file.filename}
                                    className="inline-flex min-h-[36px] items-center justify-center gap-1.5 whitespace-nowrap rounded-lg bg-indigo-600/90 px-3 text-xs font-semibold text-white hover:bg-indigo-500"
                                  >
                                    <Download className="h-3.5 w-3.5" aria-hidden="true" />
                                    <span>Descargar</span>
                                  </a>
                                </div>
                              </div>
                            ))}
                          </div>
                        )}
                      </article>
                    );
                  })}
                </div>
              )}
            </section>
          </div>
        )}

        {/* VISTA 2: COLECCIONES */}
        {view === 'collections' && (
          <div className="space-y-6">
            <div>
              <h1 className="text-xl sm:text-2xl font-bold tracking-tight text-white">
                Colecciones
              </h1>
              <p className="mt-1 text-sm text-slate-400">
                Organiza tus descargas en grupos temáticos para encontrarlas al instante.
              </p>
            </div>

            <form
              onSubmit={handleCreateCollection}
              className="rounded-2xl border border-slate-800/80 bg-slate-900/70 p-4 sm:p-5 flex flex-col gap-3 sm:flex-row sm:items-end"
            >
              <div className="flex-1 space-y-1.5">
                <label htmlFor="col-name" className="block text-xs font-medium text-slate-300">
                  Nombre de la colección
                </label>
                <input
                  id="col-name"
                  type="text"
                  required
                  maxLength={60}
                  value={newColName}
                  onChange={(e) => setNewColName(e.target.value)}
                  placeholder="Ej. Música, Tutoriales, Inspiración..."
                  className="min-h-[44px] w-full rounded-xl border border-slate-700/80 bg-slate-950/70 px-3.5 text-sm text-white placeholder-slate-500 focus:border-indigo-500 focus:outline-none"
                />
              </div>

              <div className="flex-1 space-y-1.5">
                <label htmlFor="col-desc" className="block text-xs font-medium text-slate-300">
                  Descripción (opcional)
                </label>
                <input
                  id="col-desc"
                  type="text"
                  maxLength={180}
                  value={newColDesc}
                  onChange={(e) => setNewColDesc(e.target.value)}
                  placeholder="Notas breves sobre esta colección"
                  className="min-h-[44px] w-full rounded-xl border border-slate-700/80 bg-slate-950/70 px-3.5 text-sm text-white placeholder-slate-500 focus:border-indigo-500 focus:outline-none"
                />
              </div>

              <button
                type="submit"
                className="min-h-[44px] whitespace-nowrap shrink-0 rounded-xl bg-indigo-600 px-5 text-sm font-semibold text-white hover:bg-indigo-500"
              >
                Crear colección
              </button>
            </form>

            {collections.length === 0 ? (
              <div className="rounded-2xl border border-slate-800/80 bg-slate-900/60 p-8 text-center space-y-1.5">
                <Layers className="mx-auto h-6 w-6 text-slate-500" aria-hidden="true" />
                <p className="text-sm font-semibold text-slate-200">Sin colecciones creadas</p>
                <p className="text-xs text-slate-400">
                  Crea tu primera colección arriba para empezar a clasificar descargas.
                </p>
              </div>
            ) : (
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
                {collections.map((col) => {
                  const count = historyItems.filter(
                    (it) => it.collection_id === col.collection_id
                  ).length;
                  return (
                    <article
                      key={col.collection_id}
                      className="rounded-2xl border border-slate-800/80 bg-slate-900/70 p-5 flex flex-col justify-between gap-4"
                    >
                      <div className="space-y-1.5">
                        <h3 className="text-base font-semibold text-white truncate">{col.name}</h3>
                        <p className="text-xs text-slate-400 font-mono-tabular">
                          {count} elemento{count === 1 ? '' : 's'}
                        </p>
                        {col.description && (
                          <p className="text-xs text-slate-300 leading-relaxed">{col.description}</p>
                        )}
                      </div>

                      <div className="flex items-center gap-2 pt-2 border-t border-slate-800/80">
                        <button
                          type="button"
                          onClick={() => {
                            setCollectionFilter(col.collection_id);
                            setView('library');
                          }}
                          className="flex-1 min-h-[38px] rounded-xl bg-indigo-600/90 px-3 text-xs font-semibold text-white hover:bg-indigo-500"
                        >
                          Ver elementos
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleDeleteCollection(col.collection_id)}
                          className="min-h-[38px] rounded-xl border border-slate-800 bg-slate-950/70 px-3 text-xs font-medium text-slate-400 hover:border-rose-500/40 hover:text-rose-300"
                        >
                          Eliminar
                        </button>
                      </div>
                    </article>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {/* VISTA 3: REGISTRO DE ACTIVIDAD */}
        {view === 'logs' && (
          <div className="space-y-5">
            <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
              <div>
                <h1 className="text-xl sm:text-2xl font-bold tracking-tight text-white">
                  Registro de actividad
                </h1>
                <p className="mt-1 text-sm text-slate-400">
                  Historial detallado de todas tus acciones con explicaciones claras ante cualquier inconveniente.
                </p>
              </div>
              <button
                type="button"
                onClick={() => void handleClearLogs()}
                className="min-h-[40px] self-start sm:self-auto whitespace-nowrap rounded-xl border border-slate-700 bg-slate-900 px-4 text-xs font-medium text-slate-300 hover:border-rose-500/40 hover:text-rose-200"
              >
                Limpiar registro
              </button>
            </div>

            <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
              <input
                type="search"
                value={logSearch}
                onChange={(e) => setLogSearch(e.target.value)}
                placeholder="Buscar en el registro..."
                className="min-h-[42px] w-full sm:w-64 rounded-xl border border-slate-800 bg-slate-900/70 px-3.5 text-xs text-slate-100 placeholder-slate-500 focus:border-indigo-500 focus:outline-none"
              />
              <div className="grid grid-cols-4 gap-1 rounded-xl border border-slate-800 bg-slate-900/70 p-1">
                {(
                  [
                    { id: 'all', label: 'Todos' },
                    { id: 'success', label: 'Éxitos' },
                    { id: 'warning', label: 'Avisos' },
                    { id: 'error', label: 'Errores' },
                  ] as const
                ).map((tab) => (
                  <button
                    key={tab.id}
                    type="button"
                    onClick={() => setLogLevelFilter(tab.id)}
                    className={`min-h-[34px] rounded-lg px-2.5 text-xs font-medium ${
                      logLevelFilter === tab.id ? 'bg-slate-800 text-white' : 'text-slate-400'
                    }`}
                  >
                    {tab.label}
                  </button>
                ))}
              </div>
            </div>

            {filteredLogs.length === 0 ? (
              <div className="rounded-2xl border border-slate-800/80 bg-slate-900/60 p-8 text-center space-y-1.5">
                <History className="mx-auto h-6 w-6 text-slate-500" aria-hidden="true" />
                <p className="text-xs text-slate-400">
                  No hay eventos registrados con los filtros actuales.
                </p>
              </div>
            ) : (
              <div className="space-y-2.5">
                {filteredLogs.map((entry) => (
                  <article
                    key={entry.log_id}
                    className="rounded-xl border border-slate-800/80 bg-slate-900/70 p-3.5 space-y-2"
                  >
                    <div className="flex flex-col gap-1 sm:flex-row sm:items-center sm:justify-between">
                      <div className="min-w-0 flex flex-wrap items-center gap-2 text-xs">
                        <span
                          className={`font-semibold ${
                            entry.level === 'success'
                              ? 'text-emerald-400'
                              : entry.level === 'warning'
                              ? 'text-amber-400'
                              : entry.level === 'error'
                              ? 'text-rose-400'
                              : 'text-sky-400'
                          }`}
                        >
                          {entry.action}
                        </span>
                        <span aria-hidden="true" className="text-slate-600">
                          ·
                        </span>
                        <span className="text-slate-200">{entry.message}</span>
                      </div>
                      <span className="text-[11px] font-mono-tabular text-slate-500 shrink-0">
                        {formatDate(entry.timestamp)}
                      </span>
                    </div>

                    {entry.url && (
                      <p className="truncate text-[11px] text-slate-400">{entry.url}</p>
                    )}

                    {entry.error_info && (
                      <details className="rounded-lg border border-rose-500/20 bg-rose-500/5 px-3 py-2 text-xs">
                        <summary className="cursor-pointer font-medium text-rose-200">
                          Ver explicación, detalle técnico y solución recomendada
                        </summary>
                        <div className="mt-2 space-y-1.5 text-slate-300">
                          <p>{entry.error_info.explanation}</p>
                          <p className="text-amber-200">
                            Cómo resolverlo: {entry.error_info.suggestion}
                          </p>
                          {entry.error_info.detail && (
                            <pre className="mt-1.5 whitespace-pre-wrap break-words rounded-lg border border-rose-500/20 bg-slate-950/80 p-2 font-mono text-[11px] leading-relaxed text-slate-300">
                              {entry.error_info.detail}
                            </pre>
                          )}
                        </div>
                      </details>
                    )}
                  </article>
                ))}
              </div>
            )}
          </div>
        )}
      </main>

      {/* Reproductor / Visor en tiempo real desde el navegador */}
      {playerFile && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="player-modal-title"
          onClick={(e) => {
            if (e.target === e.currentTarget) setPlayerFile(null);
          }}
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/90 p-3 sm:p-6 backdrop-blur-md"
        >
          <div className="w-full max-w-4xl rounded-2xl border border-slate-800 bg-slate-900 overflow-hidden flex flex-col max-h-[92dvh]">
            <div className="flex items-center justify-between gap-3 border-b border-slate-800 px-4 py-3">
              <div className="min-w-0">
                <p id="player-modal-title" className="truncate text-sm font-semibold text-white">
                  {playerFile.filename}
                </p>
                <p className="text-xs text-slate-400 font-mono-tabular">
                  {formatBytes(playerFile.size_bytes)}
                </p>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <a
                  href={playerFile.download_url}
                  download={playerFile.filename}
                  className="inline-flex min-h-[40px] items-center gap-1.5 whitespace-nowrap rounded-xl bg-indigo-600 px-3.5 text-xs font-semibold text-white hover:bg-indigo-500"
                >
                  <Download className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Descargar</span>
                </a>
                <button
                  type="button"
                  onClick={() => setPlayerFile(null)}
                  aria-label="Cerrar reproductor"
                  className="inline-flex min-h-[40px] min-w-[40px] items-center justify-center rounded-xl border border-slate-700 bg-slate-950 text-slate-300 hover:text-white"
                >
                  <X className="h-4 w-4" aria-hidden="true" />
                </button>
              </div>
            </div>

            <div className="flex-1 overflow-auto bg-black/75 p-3 sm:p-5 flex items-center justify-center">
              {playerError ? (
                <div className="max-w-md rounded-2xl border border-rose-500/30 bg-slate-900 p-6 text-center space-y-3">
                  <p className="text-sm font-semibold text-rose-200">{playerError}</p>
                  <p className="text-xs text-slate-400">
                    Puedes guardar el archivo directamente en tu dispositivo usando el botón «Descargar».
                  </p>
                  <a
                    href={playerFile.download_url}
                    download={playerFile.filename}
                    className="inline-flex min-h-[40px] items-center gap-1.5 rounded-xl bg-indigo-600 px-4 text-xs font-semibold text-white hover:bg-indigo-500"
                  >
                    <Download className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>Descargar archivo</span>
                  </a>
                </div>
              ) : playerFile.media_type === 'video' ? (
                <video
                  key={playerFile.stream_url}
                  src={playerFile.stream_url}
                  controls
                  autoPlay
                  playsInline
                  preload="auto"
                  onError={() =>
                    setPlayerError('No se pudo reproducir este video dentro del navegador.')
                  }
                  className="max-h-[72dvh] w-full rounded-xl bg-black"
                />
              ) : playerFile.media_type === 'audio' ? (
                <div className="w-full max-w-md rounded-2xl border border-slate-800 bg-slate-900 p-6 space-y-4 text-center">
                  <p className="text-sm font-medium text-slate-200 break-words">
                    {playerFile.filename}
                  </p>
                  <audio
                    key={playerFile.stream_url}
                    src={playerFile.stream_url}
                    controls
                    autoPlay
                    onError={() =>
                      setPlayerError('No se pudo reproducir esta pista de audio aquí.')
                    }
                    className="w-full"
                  />
                </div>
              ) : (
                <img
                  key={playerFile.stream_url}
                  src={playerFile.stream_url}
                  alt={playerFile.filename}
                  onError={() =>
                    setPlayerError('No se pudo mostrar la imagen en el visor.')
                  }
                  className="max-h-[74dvh] max-w-full rounded-xl object-contain"
                />
              )}
            </div>
          </div>
        </div>
      )}

      {toast && (
        <div
          role="status"
          aria-live="polite"
          className={`fixed bottom-4 right-4 z-50 max-w-sm rounded-xl border px-4 py-3 text-xs font-medium shadow-lg backdrop-blur-md ${
            toast.tone === 'success'
              ? 'border-emerald-500/40 bg-slate-900/95 text-emerald-200'
              : toast.tone === 'warning'
              ? 'border-amber-500/40 bg-slate-900/95 text-amber-200'
              : toast.tone === 'error'
              ? 'border-rose-500/40 bg-slate-900/95 text-rose-200'
              : 'border-slate-700 bg-slate-900/95 text-slate-100'
          }`}
        >
          {toast.msg}
        </div>
      )}
    </div>
  );
}
