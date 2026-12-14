import dns from 'node:dns/promises';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import crypto from 'node:crypto';
import express, { type Request, type Response } from 'express';
import { createServer as createViteServer } from 'vite';

const PORT = 3000;
const BASE_DIR = process.cwd();
const DOWNLOADS_DIR = path.resolve(BASE_DIR, 'downloads');
const HISTORY_FILE = path.join(DOWNLOADS_DIR, '.history.json');
const COLLECTIONS_FILE = path.join(DOWNLOADS_DIR, '.collections.json');
const LOGS_FILE = path.join(DOWNLOADS_DIR, '.activity_log.json');

type MediaType = 'video' | 'audio' | 'image' | 'other';
type DownloadMode = 'video' | 'audio' | 'gallery';
type BrowserType = 'none' | 'chrome' | 'edge' | 'firefox' | 'brave' | 'opera';
type LogLevel = 'info' | 'success' | 'warning' | 'error';

interface HumanErrorInfo {
  summary: string;
  explanation: string;
  suggestion: string;
}

interface PreviewMediaItem {
  title?: string | null;
  media_type: 'video' | 'audio' | 'image';
  thumbnail_url?: string | null;
  preview_stream_url?: string | null;
  direct_download_url?: string | null;
}

interface PreviewResult {
  url: string;
  platform: string;
  title: string;
  uploader?: string | null;
  duration_seconds?: number | null;
  suggested_mode: DownloadMode;
  thumbnail_url?: string | null;
  preview_video_url?: string | null;
  items_count: number;
  items: PreviewMediaItem[];
}

interface DownloadedFileInfo {
  filename: string;
  relative_path: string;
  size_bytes: number;
  media_type: MediaType;
  stream_url: string;
  download_url: string;
}

interface DownloadJob {
  job_id: string;
  url: string;
  title: string;
  platform: string;
  thumbnail_url: string | null;
  collection_id: string | null;
  mode: DownloadMode;
  browser: BrowserType;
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
  level: LogLevel;
  action: string;
  message: string;
  url: string | null;
  error_info: HumanErrorInfo | null;
}

function ensureDownloadsDir(): void {
  fs.mkdirSync(DOWNLOADS_DIR, { recursive: true });
}

function readJsonStore<T>(filePath: string, fallback: T): T {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, 'utf-8')) as T;
  } catch {
    return fallback;
  }
}

function writeJsonStore(filePath: string, data: unknown): void {
  ensureDownloadsDir();
  const tmpPath = `${filePath}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf-8');
  fs.renameSync(tmpPath, filePath);
}

ensureDownloadsDir();
let jobsStore: DownloadJob[] = readJsonStore<DownloadJob[]>(HISTORY_FILE, []).map((job) =>
  job.status === 'queued' || job.status === 'running'
    ? {
        ...job,
        status: 'failed',
        status_message: 'Interrumpido al reiniciar',
        error_info: {
          summary: 'La descarga no alcanzó a completarse',
          explanation: 'El servicio se reinició antes de terminar la transferencia.',
          suggestion: 'Vuelve a iniciar la descarga cuando lo necesites.',
        },
      }
    : job
);
let collectionsStore: CollectionItem[] = readJsonStore<CollectionItem[]>(COLLECTIONS_FILE, []);
let logsStore: ActivityLogEntry[] = readJsonStore<ActivityLogEntry[]>(LOGS_FILE, []);

function addActivityLog(entry: Omit<ActivityLogEntry, 'log_id' | 'timestamp'>): void {
  const full: ActivityLogEntry = {
    log_id: crypto.randomUUID().slice(0, 10),
    timestamp: new Date().toISOString(),
    ...entry,
  };
  logsStore = [full, ...logsStore].slice(0, 250);
  writeJsonStore(LOGS_FILE, logsStore);
}

function isPrivateIp(ip: string): boolean {
  const normalized = ip.replace(/^::ffff:/i, '');
  if (net.isIPv4(normalized)) {
    const parts = normalized.split('.').map(Number);
    const [a, b] = parts;
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }
  if (net.isIPv6(normalized)) {
    const low = normalized.toLowerCase();
    return (
      low === '::1' ||
      low === '::' ||
      low.startsWith('fc') ||
      low.startsWith('fd') ||
      low.startsWith('fe80')
    );
  }
  return true;
}

async function assertSafePublicUrl(rawUrl: string): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error('El enlace no tiene un formato válido. Asegúrate de incluir https://');
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Solo se admiten enlaces web HTTP o HTTPS.');
  }

  const host = parsed.hostname.toLowerCase();
  if (!host || host === 'localhost' || host.endsWith('.local')) {
    throw new Error('No se permiten enlaces dirigidos a direcciones locales.');
  }

  if (net.isIP(host)) {
    if (isPrivateIp(host)) {
      throw new Error('No se permiten direcciones IP privadas o reservadas.');
    }
    return parsed;
  }

  const records = await dns.lookup(host, { all: true });
  if (!records.length || records.some((r) => isPrivateIp(r.address))) {
    throw new Error('El dominio apunta a una dirección de red no permitida.');
  }

  return parsed;
}

function detectPlatformName(urlStr: string): string {
  const host = new URL(urlStr).hostname.toLowerCase();
  if (host.includes('youtube.com') || host.includes('youtu.be')) return 'YouTube';
  if (host.includes('twitter.com') || host.includes('x.com')) return 'X (Twitter)';
  if (host.includes('instagram.com')) return 'Instagram';
  if (host.includes('tiktok.com')) return 'TikTok';
  if (host.includes('reddit.com') || host.includes('redd.it')) return 'Reddit';
  if (host.includes('twitch.tv')) return 'Twitch';
  return host.replace(/^www\./, '') || 'Web';
}

function toProxyUrl(remoteUrl: string | null | undefined): string | null {
  if (!remoteUrl || (!remoteUrl.startsWith('http://') && !remoteUrl.startsWith('https://'))) {
    return null;
  }
  return `/api/preview-proxy?url=${encodeURIComponent(remoteUrl)}`;
}

function sanitizeFilename(name: string, fallback = 'archivo_media'): string {
  const parsed = path.parse(name);
  const ext = parsed.ext.replace(/[^a-zA-Z0-9.]/g, '').slice(0, 12);
  let stem = parsed.name.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/\s+/g, ' ').trim();
  if (!stem || /^(con|prn|aux|nul|com\d|lpt\d)$/i.test(stem)) {
    stem = fallback;
  }
  return `${stem.slice(0, 110)}${ext}`;
}

function resolveSafeDownloadFile(jobId: string, filename: string): string {
  if (!/^[a-f0-9-]{8,64}$/i.test(jobId)) {
    throw new Error('Identificador inválido.');
  }
  const safeName = path.basename(filename);
  const target = path.resolve(DOWNLOADS_DIR, jobId, safeName);
  if (!target.startsWith(DOWNLOADS_DIR + path.sep)) {
    throw new Error('Acceso fuera del directorio permitido.');
  }
  return target;
}

function classifyMediaType(filename: string): MediaType {
  const ext = path.extname(filename).toLowerCase();
  if (['.mp4', '.webm', '.mov', '.m4v', '.mkv'].includes(ext)) return 'video';
  if (['.mp3', '.m4a', '.ogg', '.wav', '.opus'].includes(ext)) return 'audio';
  if (['.jpg', '.jpeg', '.png', '.webp', '.gif', '.avif'].includes(ext)) return 'image';
  return 'other';
}

function extractMetaTag(html: string, key: string): string | null {
  const regex = new RegExp(
    `<meta[^>]+(?:property|name)=["']${key}["'][^>]+content=["']([^"']+)["'][^>]*>|<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["']${key}["'][^>]*>`,
    'i'
  );
  const match = html.match(regex);
  const val = match?.[1] || match?.[2];
  return val ? val.replace(/&amp;/g, '&').trim() : null;
}

async function inspectUrlPreview(rawUrl: string): Promise<{
  preview: PreviewResult;
  directItems: Array<{ url: string; mediaType: 'video' | 'audio' | 'image'; ext: string }>;
}> {
  const parsed = await assertSafePublicUrl(rawUrl);
  const urlStr = parsed.toString();
  const platform = detectPlatformName(urlStr);
  const ext = path.extname(parsed.pathname).toLowerCase();

  // 1. Archivo multimedia directo
  if (['.mp4', '.webm', '.mov', '.mp3', '.m4a', '.jpg', '.jpeg', '.png', '.webp', '.gif'].includes(ext)) {
    const mediaType = classifyMediaType(parsed.pathname);
    const kind: 'video' | 'audio' | 'image' =
      mediaType === 'audio' ? 'audio' : mediaType === 'image' ? 'image' : 'video';
    const proxied = toProxyUrl(urlStr);
    const title = sanitizeFilename(path.basename(parsed.pathname) || 'Archivo multimedia');

    return {
      preview: {
        url: urlStr,
        platform,
        title,
        uploader: parsed.hostname,
        suggested_mode: kind === 'audio' ? 'audio' : kind === 'image' ? 'gallery' : 'video',
        thumbnail_url: kind === 'image' ? proxied : null,
        preview_video_url: kind === 'video' ? proxied : null,
        items_count: 1,
        items: [
          {
            title,
            media_type: kind,
            thumbnail_url: kind === 'image' ? proxied : null,
            preview_stream_url: kind === 'video' || kind === 'audio' ? proxied : null,
          },
        ],
      },
      directItems: [{ url: urlStr, mediaType: kind, ext }],
    };
  }

  // 2. X / Twitter mediante API pública fxtwitter
  const xMatch = urlStr.match(/(?:twitter\.com|x\.com)\/([^/]+)\/status\/(\d+)/i);
  if (xMatch) {
    try {
      const apiRes = await fetch(`https://api.fxtwitter.com/${xMatch[1]}/status/${xMatch[2]}`, {
        signal: AbortSignal.timeout(10000),
      });
      if (apiRes.ok) {
        const data = (await apiRes.json()) as any;
        const tweet = data?.tweet;
        if (tweet) {
          const items: PreviewMediaItem[] = [];
          const directItems: Array<{ url: string; mediaType: 'video' | 'audio' | 'image'; ext: string }> = [];

          const videos = tweet.media?.videos || [];
          const photos = tweet.media?.photos || [];

          for (const v of videos) {
            if (v?.url) {
              items.push({
                media_type: 'video',
                thumbnail_url: toProxyUrl(v.thumbnail_url),
                preview_stream_url: toProxyUrl(v.url),
              });
              directItems.push({ url: v.url, mediaType: 'video', ext: '.mp4' });
            }
          }
          for (const p of photos) {
            if (p?.url) {
              items.push({
                media_type: 'image',
                thumbnail_url: toProxyUrl(p.url),
              });
              directItems.push({ url: p.url, mediaType: 'image', ext: '.jpg' });
            }
          }

          if (items.length > 0) {
            const firstVideo = items.find((i) => i.media_type === 'video');
            const firstThumb = items.find((i) => i.thumbnail_url)?.thumbnail_url || null;
            return {
              preview: {
                url: urlStr,
                platform: 'X (Twitter)',
                title: (tweet.text || `Publicación de @${tweet.author?.screen_name || xMatch[1]}`).slice(0, 140),
                uploader: tweet.author?.name ? `${tweet.author.name} (@${tweet.author.screen_name})` : `@${xMatch[1]}`,
                duration_seconds: videos[0]?.duration ? Math.round(videos[0].duration) : null,
                suggested_mode: firstVideo ? 'video' : 'gallery',
                thumbnail_url: firstThumb,
                preview_video_url: firstVideo?.preview_stream_url || null,
                items_count: items.length,
                items,
              },
              directItems,
            };
          }
        }
      }
    } catch {
      // Continúa al siguiente método
    }
  }

  // 3. YouTube oEmbed
  if (platform === 'YouTube') {
    const oembedRes = await fetch(
      `https://www.youtube.com/oembed?url=${encodeURIComponent(urlStr)}&format=json`,
      { signal: AbortSignal.timeout(10000) }
    );
    if (oembedRes.ok) {
      const yt = (await oembedRes.json()) as any;
      const thumb = toProxyUrl(yt.thumbnail_url);
      return {
        preview: {
          url: urlStr,
          platform: 'YouTube',
          title: yt.title || 'Video de YouTube',
          uploader: yt.author_name || 'Canal de YouTube',
          suggested_mode: 'video',
          thumbnail_url: thumb,
          preview_video_url: null,
          items_count: 1,
          items: [{ title: yt.title, media_type: 'video', thumbnail_url: thumb }],
        },
        directItems: [],
      };
    }
  }

  // 4. TikTok oEmbed
  if (platform === 'TikTok') {
    try {
      const ttRes = await fetch(
        `https://www.tiktok.com/oembed?url=${encodeURIComponent(urlStr)}`,
        { signal: AbortSignal.timeout(10000) }
      );
      if (ttRes.ok) {
        const tt = (await ttRes.json()) as any;
        const thumb = toProxyUrl(tt.thumbnail_url);
        return {
          preview: {
            url: urlStr,
            platform: 'TikTok',
            title: tt.title || 'Video de TikTok',
            uploader: tt.author_name || 'Creador de TikTok',
            suggested_mode: 'video',
            thumbnail_url: thumb,
            preview_video_url: null,
            items_count: 1,
            items: [{ title: tt.title, media_type: 'video', thumbnail_url: thumb }],
          },
          directItems: [],
        };
      }
    } catch {
      // Continúa a OpenGraph
    }
  }

  // 5. Reddit JSON público
  if (platform === 'Reddit') {
    try {
      const jsonUrl = urlStr.replace(/\/?(\?.*)?$/, '.json$1');
      const rRes = await fetch(jsonUrl, {
        headers: { 'User-Agent': 'MediaVaultPreview/1.0' },
        signal: AbortSignal.timeout(10000),
      });
      if (rRes.ok) {
        const rJson = (await rRes.json()) as any;
        const post = rJson?.[0]?.data?.children?.[0]?.data;
        if (post) {
          const directItems: Array<{ url: string; mediaType: 'video' | 'audio' | 'image'; ext: string }> = [];
          const items: PreviewMediaItem[] = [];

          const fallbackVid = post.secure_media?.reddit_video?.fallback_url;
          const previewThumb = post.preview?.images?.[0]?.source?.url?.replace(/&amp;/g, '&');

          if (fallbackVid) {
            directItems.push({ url: fallbackVid, mediaType: 'video', ext: '.mp4' });
            items.push({
              media_type: 'video',
              thumbnail_url: toProxyUrl(previewThumb),
              preview_stream_url: toProxyUrl(fallbackVid),
            });
          } else if (post.url && /\.(jpg|jpeg|png|gif|webp)$/i.test(post.url)) {
            directItems.push({
              url: post.url,
              mediaType: 'image',
              ext: path.extname(new URL(post.url).pathname) || '.jpg',
            });
            items.push({ media_type: 'image', thumbnail_url: toProxyUrl(post.url) });
          }

          if (items.length > 0 || previewThumb) {
            return {
              preview: {
                url: urlStr,
                platform: 'Reddit',
                title: post.title || 'Publicación de Reddit',
                uploader: post.author ? `u/${post.author}` : 'Reddit',
                suggested_mode: fallbackVid ? 'video' : 'gallery',
                thumbnail_url: toProxyUrl(previewThumb || post.url),
                preview_video_url: fallbackVid ? toProxyUrl(fallbackVid) : null,
                items_count: Math.max(1, items.length),
                items: items.length
                  ? items
                  : [{ media_type: 'image', thumbnail_url: toProxyUrl(previewThumb) }],
              },
              directItems,
            };
          }
        }
      }
    } catch {
      // Continúa a OpenGraph
    }
  }

  // 6. Respaldo general OpenGraph
  const htmlRes = await fetch(urlStr, {
    headers: {
      'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
    },
    signal: AbortSignal.timeout(10000),
  });

  if (!htmlRes.ok) {
    throw new Error(
      htmlRes.status === 404
        ? 'La publicación no existe o fue eliminada (no encontrada).'
        : 'La plataforma impidió consultar este enlace sin una sesión iniciada.'
    );
  }

  const html = (await htmlRes.text()).slice(0, 500_000);
  const ogTitle =
    extractMetaTag(html, 'og:title') ||
    html.match(/<title[^>]*>([^<]+)<\/title>/i)?.[1]?.trim() ||
    `Contenido de ${platform}`;
  const ogImage = extractMetaTag(html, 'og:image');
  const ogVideo = extractMetaTag(html, 'og:video:secure_url') || extractMetaTag(html, 'og:video');

  const directItems: Array<{ url: string; mediaType: 'video' | 'audio' | 'image'; ext: string }> = [];
  if (ogVideo && /^https?:\/\//i.test(ogVideo)) {
    directItems.push({ url: ogVideo, mediaType: 'video', ext: '.mp4' });
  } else if (ogImage && /^https?:\/\//i.test(ogImage)) {
    directItems.push({ url: ogImage, mediaType: 'image', ext: '.jpg' });
  }

  if (!ogImage && !ogVideo) {
    throw new Error(
      'No pudimos detectar video ni miniaturas públicas en este enlace. Prueba usar sesión del navegador si la publicación es privada.'
    );
  }

  return {
    preview: {
      url: urlStr,
      platform,
      title: ogTitle,
      uploader: platform,
      suggested_mode: ogVideo ? 'video' : 'gallery',
      thumbnail_url: toProxyUrl(ogImage),
      preview_video_url: toProxyUrl(ogVideo),
      items_count: 1,
      items: [
        {
          title: ogTitle,
          media_type: ogVideo ? 'video' : 'image',
          thumbnail_url: toProxyUrl(ogImage),
          preview_stream_url: toProxyUrl(ogVideo),
        },
      ],
    },
    directItems,
  };
}

async function startServer() {
  const app = express();
  app.use(express.json({ limit: '1mb' }));

  app.post('/api/preview', async (req: Request, res: Response) => {
    const rawUrl = String(req.body?.url || '').trim();
    if (!rawUrl) {
      res.status(400).json({ detail: 'Introduce un enlace válido para previsualizar.' });
      return;
    }

    try {
      const { preview } = await inspectUrlPreview(rawUrl);
      addActivityLog({
        level: 'info',
        action: 'Vista previa validada',
        message: `Se validó «${preview.title.slice(0, 80)}» en ${preview.platform}.`,
        url: preview.url,
        error_info: null,
      });
      res.json(preview);
    } catch (err) {
      const message =
        err instanceof Error ? err.message : 'No se pudo obtener la vista previa del enlace.';
      const errorInfo: HumanErrorInfo = {
        summary: 'No pudimos cargar la vista previa',
        explanation: message,
        suggestion:
          'Verifica que el enlace sea público y corresponda directamente a la publicación.',
      };
      addActivityLog({
        level: 'warning',
        action: 'Vista previa fallida',
        message: errorInfo.summary,
        url: rawUrl,
        error_info: errorInfo,
      });
      res.status(422).json({ detail: `${errorInfo.summary}. ${errorInfo.explanation}` });
    }
  });

  app.get('/api/preview-proxy', async (req: Request, res: Response) => {
    const rawUrl = String(req.query.url || '');
    try {
      const safeUrl = await assertSafePublicUrl(rawUrl);
      const upstream = await fetch(safeUrl.toString(), {
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36',
        },
        signal: AbortSignal.timeout(15000),
      });
      const contentType = (upstream.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
      if (
        !upstream.ok ||
        (!contentType.startsWith('image/') &&
          !contentType.startsWith('video/') &&
          !contentType.startsWith('audio/'))
      ) {
        res.status(415).json({ detail: 'Contenido no compatible para vista previa.' });
        return;
      }

      const buffer = Buffer.from(await upstream.arrayBuffer());
      if (buffer.length > 25 * 1024 * 1024) {
        res.status(413).json({ detail: 'Archivo demasiado grande para vista previa.' });
        return;
      }

      res.setHeader('Content-Type', contentType);
      res.setHeader('Cache-Control', 'public, max-age=600');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.send(buffer);
    } catch {
      res.status(502).json({ detail: 'No se pudo cargar la miniatura.' });
    }
  });

  app.get('/api/history', (_req: Request, res: Response) => {
    res.json({
      items: jobsStore,
      collections: [...collectionsStore].sort((a, b) => a.name.localeCompare(b.name)),
      downloads_dir: DOWNLOADS_DIR,
    });
  });

  app.post('/api/downloads', async (req: Request, res: Response) => {
    const rawUrl = String(req.body?.url || '').trim();
    const mode = (req.body?.mode || 'video') as DownloadMode;
    const browser = (req.body?.browser || 'none') as BrowserType;
    const quality = String(req.body?.quality || 'best');
    const collectionId =
      typeof req.body?.collection_id === 'string' &&
      collectionsStore.some((c) => c.collection_id === req.body.collection_id)
        ? req.body.collection_id
        : null;

    try {
      await assertSafePublicUrl(rawUrl);
    } catch (err) {
      res.status(422).json({ detail: err instanceof Error ? err.message : 'Enlace inválido.' });
      return;
    }

    const jobId = crypto.randomUUID().replace(/-/g, '').slice(0, 12);
    const platform = detectPlatformName(rawUrl);
    const job: DownloadJob = {
      job_id: jobId,
      url: rawUrl,
      title: String(req.body?.title_hint || `Descarga de ${platform}`),
      platform,
      thumbnail_url: typeof req.body?.thumbnail_hint === 'string' ? req.body.thumbnail_hint : null,
      collection_id: collectionId,
      mode,
      browser,
      quality,
      status: 'queued',
      progress_percent: 5,
      status_message: 'Preparando descarga...',
      created_at: new Date().toISOString(),
      completed_at: null,
      files: [],
      error_info: null,
      cookie_warning: null,
    };

    jobsStore = [job, ...jobsStore].slice(0, 80);
    writeJsonStore(HISTORY_FILE, jobsStore);
    addActivityLog({
      level: 'info',
      action: 'Descarga iniciada',
      message: `Iniciando descarga desde ${platform}.`,
      url: rawUrl,
      error_info: null,
    });

    res.status(202).json(job);

    // Procesamiento asíncrono en segundo plano
    void (async () => {
      const updateJob = (patch: Partial<DownloadJob>) => {
        jobsStore = jobsStore.map((j) => (j.job_id === jobId ? { ...j, ...patch } : j));
        writeJsonStore(HISTORY_FILE, jobsStore);
      };

      try {
        updateJob({ status: 'running', progress_percent: 20, status_message: 'Obteniendo archivos...' });
        const { preview, directItems } = await inspectUrlPreview(rawUrl);

        if (directItems.length === 0) {
          const errInfo: HumanErrorInfo = {
            summary: 'Esta plataforma requiere el servicio local de escritorio',
            explanation: `${preview.platform} separa sus pistas de video y audio en flujos protegidos que necesitan procesamiento local para unirse en MP4.`,
            suggestion:
              'Ya pudiste validar su vista previa arriba. Ejecuta el servidor FastAPI local con ffmpeg para descargar archivos completos de esta plataforma.',
          };
          updateJob({
            status: 'failed',
            progress_percent: 0,
            status_message: errInfo.summary,
            title: preview.title,
            thumbnail_url: preview.thumbnail_url || null,
            error_info: errInfo,
            completed_at: new Date().toISOString(),
          });
          addActivityLog({
            level: 'error',
            action: 'Descarga no completada',
            message: errInfo.summary,
            url: rawUrl,
            error_info: errInfo,
          });
          return;
        }

        const jobDir = path.join(DOWNLOADS_DIR, jobId);
        fs.mkdirSync(jobDir, { recursive: true });

        const savedFiles: DownloadedFileInfo[] = [];
        for (let i = 0; i < directItems.length; i += 1) {
          const item = directItems[i];
          const pct = Math.round(30 + ((i + 1) / directItems.length) * 65);
          updateJob({
            progress_percent: pct,
            status_message: `Guardando archivo ${i + 1} de ${directItems.length}...`,
          });

          const safeRemote = await assertSafePublicUrl(item.url);
          const resp = await fetch(safeRemote.toString(), { signal: AbortSignal.timeout(30000) });
          if (!resp.ok) continue;
          const bytes = Buffer.from(await resp.arrayBuffer());
          const baseTitle = sanitizeFilename(preview.title || 'media');
          const stem = path.parse(baseTitle).name || 'media';
          const filename = `${stem}_${i + 1}${item.ext}`;
          const targetFile = resolveSafeDownloadFile(jobId, filename);
          fs.writeFileSync(targetFile, bytes);

          const relPath = `${jobId}/${filename}`;
          const encPath = `${encodeURIComponent(jobId)}/${encodeURIComponent(filename)}`;
          savedFiles.push({
            filename,
            relative_path: relPath,
            size_bytes: bytes.length,
            media_type: item.mediaType,
            stream_url: `/api/media/${encPath}`,
            download_url: `/api/files/${encPath}`,
          });
        }

        if (savedFiles.length === 0) {
          throw new Error('No se pudieron guardar los archivos multimedia.');
        }

        updateJob({
          status: 'completed',
          progress_percent: 100,
          status_message: `Listo · ${savedFiles.length} archivo${savedFiles.length === 1 ? '' : 's'}`,
          title: preview.title,
          thumbnail_url: preview.thumbnail_url || null,
          files: savedFiles,
          completed_at: new Date().toISOString(),
        });
        addActivityLog({
          level: 'success',
          action: 'Descarga completada',
          message: `Se guardaron ${savedFiles.length} archivo(s) de ${preview.platform}.`,
          url: rawUrl,
          error_info: null,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Error inesperado durante la descarga.';
        const errInfo: HumanErrorInfo = {
          summary: 'No pudimos completar la descarga',
          explanation: msg,
          suggestion: 'Comprueba que el enlace sea público e inténtalo nuevamente.',
        };
        updateJob({
          status: 'failed',
          progress_percent: 0,
          status_message: errInfo.summary,
          error_info: errInfo,
          completed_at: new Date().toISOString(),
        });
        addActivityLog({
          level: 'error',
          action: 'Error en descarga',
          message: errInfo.summary,
          url: rawUrl,
          error_info: errInfo,
        });
      }
    })();
  });

  app.get('/api/downloads/:jobId', (req: Request, res: Response) => {
    const job = jobsStore.find((j) => j.job_id === req.params.jobId);
    if (!job) {
      res.status(404).json({ detail: 'No encontramos la descarga solicitada.' });
      return;
    }
    res.json(job);
  });

  app.delete('/api/history/:jobId', (req: Request, res: Response) => {
    const jobId = String(req.params.jobId || '');
    const target = jobsStore.find((j) => j.job_id === jobId);
    if (!target) {
      res.status(404).json({ detail: 'Elemento no encontrado.' });
      return;
    }

    jobsStore = jobsStore.filter((j) => j.job_id !== jobId);
    writeJsonStore(HISTORY_FILE, jobsStore);

    if (/^[a-f0-9-]{8,64}$/i.test(jobId)) {
      const jobDir = path.resolve(DOWNLOADS_DIR, jobId);
      if (jobDir.startsWith(DOWNLOADS_DIR + path.sep) && fs.existsSync(jobDir)) {
        fs.rmSync(jobDir, { recursive: true, force: true });
      }
    }

    addActivityLog({
      level: 'info',
      action: 'Elemento eliminado',
      message: `Se eliminó «${target.title}» de la biblioteca.`,
      url: target.url,
      error_info: null,
    });
    res.status(204).end();
  });

  app.patch('/api/history/:jobId/collection', (req: Request, res: Response) => {
    const jobId = String(req.params.jobId || '');
    const collectionId = typeof req.body?.collection_id === 'string' && req.body.collection_id ? req.body.collection_id : null;

    if (collectionId && !collectionsStore.some((c) => c.collection_id === collectionId)) {
      res.status(404).json({ detail: 'La colección indicada no existe.' });
      return;
    }

    const idx = jobsStore.findIndex((j) => j.job_id === jobId);
    if (idx === -1) {
      res.status(404).json({ detail: 'No encontramos la descarga.' });
      return;
    }

    jobsStore[idx] = { ...jobsStore[idx], collection_id: collectionId };
    writeJsonStore(HISTORY_FILE, jobsStore);

    const colName = collectionId
      ? collectionsStore.find((c) => c.collection_id === collectionId)?.name || 'Colección'
      : 'Sin colección';

    addActivityLog({
      level: 'info',
      action: 'Colección actualizada',
      message: `Elemento asignado a «${colName}».`,
      url: jobsStore[idx].url,
      error_info: null,
    });

    res.json(jobsStore[idx]);
  });

  app.post('/api/collections', (req: Request, res: Response) => {
    const name = String(req.body?.name || '').trim();
    const description = typeof req.body?.description === 'string' ? req.body.description.trim() || null : null;
    if (!name) {
      res.status(400).json({ detail: 'Escribe un nombre para la colección.' });
      return;
    }

    const item: CollectionItem = {
      collection_id: crypto.randomUUID().slice(0, 10),
      name: name.slice(0, 60),
      description: description ? description.slice(0, 180) : null,
      created_at: new Date().toISOString(),
    };
    collectionsStore = [...collectionsStore, item];
    writeJsonStore(COLLECTIONS_FILE, collectionsStore);
    addActivityLog({
      level: 'info',
      action: 'Colección creada',
      message: `Se creó la colección «${item.name}».`,
      url: null,
      error_info: null,
    });
    res.status(201).json(item);
  });

  app.delete('/api/collections/:collectionId', (req: Request, res: Response) => {
    const cid = String(req.params.collectionId || '');
    const col = collectionsStore.find((c) => c.collection_id === cid);
    if (!col) {
      res.status(404).json({ detail: 'Colección no encontrada.' });
      return;
    }
    collectionsStore = collectionsStore.filter((c) => c.collection_id !== cid);
    jobsStore = jobsStore.map((j) => (j.collection_id === cid ? { ...j, collection_id: null } : j));
    writeJsonStore(COLLECTIONS_FILE, collectionsStore);
    writeJsonStore(HISTORY_FILE, jobsStore);
    addActivityLog({
      level: 'info',
      action: 'Colección eliminada',
      message: `Se eliminó «${col.name}» conservando todos los archivos.`,
      url: null,
      error_info: null,
    });
    res.status(204).end();
  });

  app.get('/api/logs', (_req: Request, res: Response) => {
    res.json({ entries: logsStore });
  });

  app.delete('/api/logs', (_req: Request, res: Response) => {
    logsStore = [];
    writeJsonStore(LOGS_FILE, logsStore);
    res.status(204).end();
  });

  app.get('/api/media/:jobId/:filename', (req: Request, res: Response) => {
    try {
      const target = resolveSafeDownloadFile(String(req.params.jobId), String(req.params.filename));
      if (!fs.existsSync(target)) {
        res.status(404).json({ detail: 'Archivo no disponible.' });
        return;
      }
      res.setHeader('Content-Disposition', 'inline');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.sendFile(target);
    } catch {
      res.status(403).json({ detail: 'Acceso denegado.' });
    }
  });

  app.get('/api/files/:jobId/:filename', (req: Request, res: Response) => {
    try {
      const target = resolveSafeDownloadFile(String(req.params.jobId), String(req.params.filename));
      if (!fs.existsSync(target)) {
        res.status(404).json({ detail: 'Archivo no disponible.' });
        return;
      }
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.download(target);
    } catch {
      res.status(403).json({ detail: 'Acceso denegado.' });
    }
  });

  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(BASE_DIR, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req: Request, res: Response) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server listening on http://0.0.0.0:${PORT}`);
  });
}

void startServer();
