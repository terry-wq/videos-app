import { spawn } from 'node:child_process';
import dns from 'node:dns/promises';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import crypto from 'node:crypto';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import vm from 'node:vm';
import express, { type Request, type Response } from 'express';
import { createServer as createViteServer } from 'vite';

const PORT = 3000;
const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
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

function extractInputUrl(rawInput: string): string {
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

function normalizePornhubUrl(parsed: URL): URL {
  const host = parsed.hostname.toLowerCase();
  if (!host.includes('pornhub.')) {
    return parsed;
  }

  const embedMatch = parsed.pathname.match(/\/embed\/([a-zA-Z0-9]+)/i);
  const viewkeyParam = parsed.searchParams.get('viewkey');
  const viewkey = embedMatch?.[1] || viewkeyParam;

  if (viewkey) {
    const cleanHost =
      host.startsWith('m.') || host.endsWith('.org') || host.endsWith('.net') || embedMatch
        ? 'www.pornhub.com'
        : host;
    return new URL(`https://${cleanHost}/view_video.php?viewkey=${encodeURIComponent(viewkey)}`);
  }

  if (host.startsWith('m.') || host.endsWith('.org') || host.endsWith('.net')) {
    const rewritten = new URL(parsed.toString());
    rewritten.hostname = 'www.pornhub.com';
    rewritten.protocol = 'https:';
    return rewritten;
  }

  return parsed;
}

function solvePornhubRnkeyChallenge(html: string): string | null {
  if (!html.includes('RNKEY') || !html.includes('document.cookie')) {
    return null;
  }
  const scriptMatch = html.match(/<script[^>]*>([\s\S]*?)<\/script>/i);
  if (!scriptMatch?.[1]) return null;
  try {
    const doc = { cookie: '' };
    const sandbox = {
      document: doc,
      location: { reload: () => undefined },
      setTimeout: () => 0,
      window: {},
    };
    vm.runInNewContext(`${scriptMatch[1]}; if (typeof go === 'function') go();`, sandbox, {
      timeout: 250,
    });
    const rnMatch = doc.cookie.match(/RNKEY=[^;]+/);
    return rnMatch ? rnMatch[0] : null;
  } catch {
    return null;
  }
}

async function assertSafePublicUrl(rawUrl: string): Promise<URL> {
  const extracted = extractInputUrl(rawUrl);
  let parsed: URL;
  try {
    parsed = new URL(extracted);
  } catch {
    throw new Error('El enlace no tiene un formato válido. Asegúrate de incluir https://');
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Solo se admiten enlaces web HTTP o HTTPS.');
  }

  parsed = normalizePornhubUrl(parsed);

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
  try {
    const host = new URL(extractInputUrl(urlStr)).hostname.toLowerCase();
    if (host.includes('youtube.com') || host.includes('youtu.be')) return 'YouTube';
    if (
      host.includes('twitter.com') ||
      host.includes('x.com') ||
      host.includes('fxtwitter.com') ||
      host.includes('vxtwitter.com') ||
      host.includes('fixupx.com')
    ) {
      return 'X (Twitter)';
    }
    if (host.includes('instagram.com') || host.includes('ddinstagram.com')) return 'Instagram';
    if (host.includes('facebook.com') || host.includes('fb.watch') || host.includes('fb.com')) {
      return 'Facebook';
    }
    if (host.includes('tiktok.com')) return 'TikTok';
    if (host.includes('reddit.com') || host.includes('redd.it')) return 'Reddit';
    if (host.includes('twitch.tv')) return 'Twitch';
    if (host.includes('pornhub.')) return 'Pornhub';
    return host.replace(/^www\./, '') || 'Web';
  } catch {
    return 'Web';
  }
}

function toProxyUrl(remoteUrl: string | null | undefined, referer?: string): string | null {
  if (!remoteUrl || (!remoteUrl.startsWith('http://') && !remoteUrl.startsWith('https://'))) {
    return null;
  }
  const refParam = referer ? `&ref=${encodeURIComponent(referer)}` : '';
  return `/api/preview-proxy?url=${encodeURIComponent(remoteUrl)}${refParam}`;
}

function toHlsPreviewUrl(hlsUrl: string, referer: string): string {
  return `/api/hls-proxy?url=${encodeURIComponent(hlsUrl)}&ref=${encodeURIComponent(referer)}`;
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

const CRAWLER_UA = 'facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)';
const ANDROID_VR_UA =
  'com.google.android.apps.youtube.vr.oculus/1.56.21 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip';

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#x27;|&#039;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&#(\d+);/g, (_m, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_m, h) => String.fromCharCode(parseInt(h, 16)));
}

function unescapeEmbeddedUrl(raw: string): string {
  return decodeHtmlEntities(
    raw
      .replace(/\\\//g, '/')
      .replace(/\\u0025/gi, '%')
      .replace(/\\u0026/gi, '&')
      .replace(/\\u003d/gi, '=')
      .replace(/\\u003f/gi, '?')
  ).trim();
}

interface DirectDownloadItem {
  url: string;
  mediaType: 'video' | 'audio' | 'image';
  ext: string;
  kind?: 'direct' | 'hls' | 'av-merge';
  referer?: string;
  userAgent?: string;
  audioUrl?: string;
  qualityVariants?: Array<{ quality: number; url: string; audioUrl?: string }>;
}

function extractBalancedJsonObject(text: string, startIndex: number): string | null {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = startIndex; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        return text.slice(startIndex, i + 1);
      }
    }
  }
  return null;
}

async function inspectUrlPreview(rawUrl: string): Promise<{
  preview: PreviewResult;
  directItems: DirectDownloadItem[];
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

  // 2. X / Twitter (fxtwitter, vxtwitter y syndication)
  const xMatch = urlStr.match(
    /(?:twitter\.com|x\.com|fxtwitter\.com|vxtwitter\.com|fixupx\.com)\/(?:i\/web|([^/]+))\/status\/(\d+)/i
  );
  if (xMatch) {
    const screenName = xMatch[1] || 'i';
    const tweetId = xMatch[2];
    const xApiUrls = [
      `https://api.fxtwitter.com/${screenName}/status/${tweetId}`,
      `https://api.vxtwitter.com/${screenName}/status/${tweetId}`,
    ];

    for (const endpoint of xApiUrls) {
      try {
        const apiRes = await fetch(endpoint, {
          headers: { 'User-Agent': BROWSER_UA, Accept: 'application/json' },
          signal: AbortSignal.timeout(10000),
        });
        if (!apiRes.ok) continue;
        const ct = (apiRes.headers.get('content-type') || '').toLowerCase();
        if (!ct.includes('json')) continue;
        const data = (await apiRes.json()) as any;
        const tweet = data?.tweet;
        if (tweet) {
          const items: PreviewMediaItem[] = [];
          const directItems: DirectDownloadItem[] = [];

          const mediaSource =
            (tweet.media?.videos?.length || tweet.media?.photos?.length)
              ? tweet.media
              : tweet.quote?.media;
          const videos = mediaSource?.videos || [];
          const photos = mediaSource?.photos || [];

          for (const v of videos) {
            if (v?.url) {
              const variants = Array.isArray(v.variants)
                ? v.variants
                    .filter((vr: any) => vr?.content_type === 'video/mp4' && typeof vr.url === 'string')
                    .map((vr: any) => ({
                      quality: Math.round(Number(vr.bitrate || 0) / 1000),
                      url: String(vr.url),
                    }))
                    .sort((a: any, b: any) => b.quality - a.quality)
                : undefined;
              items.push({
                media_type: 'video',
                thumbnail_url: toProxyUrl(v.thumbnail_url),
                preview_stream_url: toProxyUrl(v.url),
              });
              directItems.push({
                url: v.url,
                mediaType: 'video',
                ext: '.mp4',
                kind: 'direct',
                qualityVariants: variants?.length ? variants : undefined,
              });
            }
          }
          for (const p of photos) {
            if (p?.url) {
              items.push({
                media_type: 'image',
                thumbnail_url: toProxyUrl(p.url),
              });
              directItems.push({ url: p.url, mediaType: 'image', ext: '.jpg', kind: 'direct' });
            }
          }

          if (items.length > 0) {
            const firstVideo = items.find((i) => i.media_type === 'video');
            const firstThumb = items.find((i) => i.thumbnail_url)?.thumbnail_url || null;
            return {
              preview: {
                url: urlStr,
                platform: 'X (Twitter)',
                title: (tweet.text || `Publicación de @${tweet.author?.screen_name || screenName}`).slice(0, 140),
                uploader: tweet.author?.name
                  ? `${tweet.author.name} (@${tweet.author.screen_name})`
                  : `@${screenName}`,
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

          if (tweet.text) {
            throw new Error(
              'Esta publicación de X es solo texto y no contiene videos ni imágenes descargables.'
            );
          }
        } else if (Array.isArray(data?.media_extended) && data.media_extended.length > 0) {
          const items: PreviewMediaItem[] = [];
          const directItems: DirectDownloadItem[] = [];
          for (const m of data.media_extended) {
            if ((m?.type === 'video' || m?.type === 'gif') && m.url) {
              items.push({
                media_type: 'video',
                thumbnail_url: toProxyUrl(m.thumbnail_url),
                preview_stream_url: toProxyUrl(m.url),
              });
              directItems.push({ url: m.url, mediaType: 'video', ext: '.mp4', kind: 'direct' });
            } else if (m?.type === 'image' && m.url) {
              items.push({ media_type: 'image', thumbnail_url: toProxyUrl(m.url) });
              directItems.push({ url: m.url, mediaType: 'image', ext: '.jpg', kind: 'direct' });
            }
          }
          if (items.length > 0) {
            const firstVideo = items.find((i) => i.media_type === 'video');
            const firstThumb = items.find((i) => i.thumbnail_url)?.thumbnail_url || null;
            return {
              preview: {
                url: urlStr,
                platform: 'X (Twitter)',
                title: String(data.text || `Publicación de @${data.user_screen_name || screenName}`).slice(0, 140),
                uploader: data.user_name ? `${data.user_name} (@${data.user_screen_name})` : `@${screenName}`,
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
      } catch (err) {
        if (err instanceof Error && err.message.includes('solo texto')) {
          throw err;
        }
      }
    }

    // Respaldo oficial de embed syndication de X
    try {
      const synRes = await fetch(
        `https://cdn.syndication.twimg.com/tweet-result?id=${tweetId}&token=42`,
        {
          headers: { 'User-Agent': BROWSER_UA, Accept: 'application/json' },
          signal: AbortSignal.timeout(10000),
        }
      );
      if (synRes.ok) {
        const syn = (await synRes.json()) as any;
        const details: any[] = Array.isArray(syn?.mediaDetails) ? syn.mediaDetails : [];
        const items: PreviewMediaItem[] = [];
        const directItems: DirectDownloadItem[] = [];
        for (const m of details) {
          const variants: any[] = Array.isArray(m?.video_info?.variants)
            ? m.video_info.variants
                .filter((v: any) => v?.content_type === 'video/mp4' && typeof v.url === 'string')
                .sort((a: any, b: any) => (Number(b.bitrate) || 0) - (Number(a.bitrate) || 0))
            : [];
          if (variants.length > 0) {
            items.push({
              media_type: 'video',
              thumbnail_url: toProxyUrl(m.media_url_https),
              preview_stream_url: toProxyUrl(variants[0].url),
            });
            directItems.push({
              url: variants[0].url,
              mediaType: 'video',
              ext: '.mp4',
              kind: 'direct',
            });
          } else if (m?.media_url_https) {
            items.push({ media_type: 'image', thumbnail_url: toProxyUrl(m.media_url_https) });
            directItems.push({ url: m.media_url_https, mediaType: 'image', ext: '.jpg', kind: 'direct' });
          }
        }
        if (items.length > 0) {
          const firstVideo = items.find((i) => i.media_type === 'video');
          const firstThumb = items.find((i) => i.thumbnail_url)?.thumbnail_url || null;
          return {
            preview: {
              url: urlStr,
              platform: 'X (Twitter)',
              title: String(syn.text || `Publicación de @${syn.user?.screen_name || screenName}`).slice(0, 140),
              uploader: syn.user?.name ? `${syn.user.name} (@${syn.user.screen_name})` : `@${screenName}`,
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
    } catch {
      // Continúa
    }

    throw new Error(
      'No se pudo obtener la publicación de X. Verifica que el enlace sea correcto, público y no haya sido eliminado.'
    );
  }

  // 3. YouTube (oEmbed + cliente Android VR para vista previa y descarga MP4/MP3)
  if (platform === 'YouTube') {
    const ytIdMatch =
      urlStr.match(/[?&]v=([a-zA-Z0-9_-]{11})/) ||
      urlStr.match(/(?:youtu\.be|youtube\.com\/(?:shorts|embed|live))\/([a-zA-Z0-9_-]{11})/);
    const videoId = ytIdMatch?.[1] || null;
    const canonicalUrl = videoId ? `https://www.youtube.com/watch?v=${videoId}` : urlStr;

    const [oembedResult, playerResult] = await Promise.allSettled([
      fetch(`https://www.youtube.com/oembed?url=${encodeURIComponent(canonicalUrl)}&format=json`, {
        signal: AbortSignal.timeout(10000),
      }).then((r) => (r.ok ? r.json() : null)),
      videoId
        ? fetch('https://www.youtube.com/youtubei/v1/player?prettyPrint=false', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'User-Agent': ANDROID_VR_UA,
            },
            body: JSON.stringify({
              videoId,
              context: {
                client: {
                  clientName: 'ANDROID_VR',
                  clientVersion: '1.56.21',
                  androidSdkVersion: 32,
                  hl: 'es',
                  gl: 'US',
                },
              },
            }),
            signal: AbortSignal.timeout(10000),
          }).then((r) => (r.ok ? r.json() : null))
        : Promise.resolve(null),
    ]);

    const ytOembed = oembedResult.status === 'fulfilled' ? (oembedResult.value as any) : null;
    const ytPlayer = playerResult.status === 'fulfilled' ? (playerResult.value as any) : null;
    const playerOk = ytPlayer?.playabilityStatus?.status === 'OK';

    const progFormats: any[] = playerOk && Array.isArray(ytPlayer?.streamingData?.formats)
      ? ytPlayer.streamingData.formats.filter((f: any) => typeof f?.url === 'string')
      : [];
    const adaptiveFormats: any[] = playerOk && Array.isArray(ytPlayer?.streamingData?.adaptiveFormats)
      ? ytPlayer.streamingData.adaptiveFormats.filter((f: any) => typeof f?.url === 'string')
      : [];

    const bestProgressive =
      progFormats.find((f) => Number(f.itag) === 22) ||
      progFormats.find((f) => Number(f.itag) === 18) ||
      progFormats[0];

    const mp4VideoAdapters = adaptiveFormats
      .filter((f) => String(f.mimeType || '').startsWith('video/mp4') && Number(f.height) > 0)
      .sort((a, b) => Number(b.height) - Number(a.height));
    const bestAudioAdapter =
      adaptiveFormats
        .filter((f) => String(f.mimeType || '').startsWith('audio/mp4'))
        .sort((a, b) => Number(b.bitrate || 0) - Number(a.bitrate || 0))[0] ||
      adaptiveFormats
        .filter((f) => String(f.mimeType || '').startsWith('audio/'))
        .sort((a, b) => Number(b.bitrate || 0) - Number(a.bitrate || 0))[0];

    const thumbRaw =
      ytOembed?.thumbnail_url ||
      (videoId ? `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg` : null);
    const thumb = toProxyUrl(thumbRaw);
    const title = String(ytPlayer?.videoDetails?.title || ytOembed?.title || 'Video de YouTube');
    const uploader = String(ytPlayer?.videoDetails?.author || ytOembed?.author_name || 'Canal de YouTube');
    const durationSec = Number(ytPlayer?.videoDetails?.lengthSeconds) || null;

    if (ytOembed || playerOk) {
      const previewVideoUrl = bestProgressive?.url ? toProxyUrl(bestProgressive.url) : null;
      const directItems: DirectDownloadItem[] = [];

      if (mp4VideoAdapters.length > 0 && bestAudioAdapter?.url) {
        const qualityVariants = mp4VideoAdapters.map((v) => ({
          quality: Number(v.height) || 0,
          url: String(v.url),
          audioUrl: String(bestAudioAdapter.url),
        }));
        directItems.push({
          url: qualityVariants[0].url,
          audioUrl: String(bestAudioAdapter.url),
          mediaType: 'video',
          ext: '.mp4',
          kind: 'av-merge',
          qualityVariants,
        });
      } else if (bestProgressive?.url) {
        directItems.push({
          url: String(bestProgressive.url),
          mediaType: 'video',
          ext: '.mp4',
          kind: 'direct',
        });
      }

      return {
        preview: {
          url: canonicalUrl,
          platform: 'YouTube',
          title,
          uploader,
          duration_seconds: durationSec,
          suggested_mode: 'video',
          thumbnail_url: thumb,
          preview_video_url: previewVideoUrl,
          items_count: 1,
          items: [
            {
              title,
              media_type: 'video',
              thumbnail_url: thumb,
              preview_stream_url: previewVideoUrl,
            },
          ],
        },
        directItems,
      };
    }

    throw new Error('No se encontró el video de YouTube o es privado.');
  }

  // 4. TikTok (videos sin marca de agua, audio y carruseles de fotos)
  if (platform === 'TikTok') {
    try {
      const tikRes = await fetch(
        `https://www.tikwm.com/api/?url=${encodeURIComponent(urlStr)}&hd=1`,
        {
          headers: { 'User-Agent': BROWSER_UA, Accept: 'application/json' },
          signal: AbortSignal.timeout(12000),
        }
      );
      if (tikRes.ok) {
        const tikJson = (await tikRes.json()) as any;
        const d = tikJson?.data;
        if (tikJson?.code === 0 && d) {
          const title = String(d.title || 'Publicación de TikTok').slice(0, 160);
          const uploader = d.author?.nickname
            ? `${d.author.nickname}${d.author.unique_id ? ` (@${d.author.unique_id})` : ''}`
            : 'Creador de TikTok';
          const thumb = toProxyUrl(d.cover || d.origin_cover);

          if (Array.isArray(d.images) && d.images.length > 0) {
            const directItems: DirectDownloadItem[] = d.images
              .filter((u: unknown) => typeof u === 'string' && u.startsWith('http'))
              .map((u: string) => ({ url: u, mediaType: 'image' as const, ext: '.jpg', kind: 'direct' as const }));
            const items: PreviewMediaItem[] = directItems.map((di) => ({
              media_type: 'image',
              thumbnail_url: toProxyUrl(di.url),
            }));
            if (items.length > 0) {
              return {
                preview: {
                  url: urlStr,
                  platform: 'TikTok',
                  title,
                  uploader,
                  duration_seconds: Number(d.duration) || null,
                  suggested_mode: 'gallery',
                  thumbnail_url: thumb || items[0].thumbnail_url || null,
                  preview_video_url: null,
                  items_count: items.length,
                  items,
                },
                directItems,
              };
            }
          }

          const playUrl = typeof d.play === 'string' && d.play.startsWith('http') ? d.play : null;
          const hdUrl = typeof d.hdplay === 'string' && d.hdplay.startsWith('http') ? d.hdplay : null;
          const audioUrl = typeof d.music === 'string' && d.music.startsWith('http') ? d.music : null;
          const primaryVideo = hdUrl || playUrl;

          if (primaryVideo) {
            const qualityVariants: Array<{ quality: number; url: string }> = [];
            if (hdUrl) qualityVariants.push({ quality: 1080, url: hdUrl });
            if (playUrl && playUrl !== hdUrl) qualityVariants.push({ quality: 720, url: playUrl });

            const previewStream = toProxyUrl(playUrl || primaryVideo);
            return {
              preview: {
                url: urlStr,
                platform: 'TikTok',
                title,
                uploader,
                duration_seconds: Number(d.duration) || null,
                suggested_mode: 'video',
                thumbnail_url: thumb,
                preview_video_url: previewStream,
                items_count: 1,
                items: [
                  {
                    title,
                    media_type: 'video',
                    thumbnail_url: thumb,
                    preview_stream_url: previewStream,
                  },
                ],
              },
              directItems: [
                {
                  url: primaryVideo,
                  mediaType: 'video',
                  ext: '.mp4',
                  kind: 'direct',
                  audioUrl: audioUrl || undefined,
                  qualityVariants: qualityVariants.length ? qualityVariants : undefined,
                },
              ],
            };
          }
        }
      }
    } catch {
      // Respaldo oEmbed
    }

    try {
      const ttRes = await fetch(
        `https://www.tiktok.com/oembed?url=${encodeURIComponent(urlStr)}`,
        { headers: { 'User-Agent': BROWSER_UA }, signal: AbortSignal.timeout(10000) }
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

  // 5. Reddit (api.reddit.com para videos con audio HLS, galerías e imágenes)
  if (platform === 'Reddit') {
    try {
      let resolvedRedditUrl = urlStr;
      if (/redd\.it\/|\/s\//i.test(urlStr)) {
        const redirRes = await fetch(urlStr, {
          headers: { 'User-Agent': 'Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)' },
          redirect: 'follow',
          signal: AbortSignal.timeout(10000),
        });
        if (redirRes.url) resolvedRedditUrl = redirRes.url;
      }

      const idMatch =
        resolvedRedditUrl.match(/\/comments\/([a-z0-9]+)/i) ||
        resolvedRedditUrl.match(/redd\.it\/([a-z0-9]+)/i);
      const postId = idMatch?.[1];
      const apiUrls = postId
        ? [
            `https://api.reddit.com/comments/${postId}?raw_json=1`,
            `https://api.reddit.com/api/info/?id=t3_${postId}&raw_json=1`,
          ]
        : [urlStr.replace(/\/?(\?.*)?$/, '.json$1')];

      for (const apiUrl of apiUrls) {
        const rRes = await fetch(apiUrl, {
          headers: { 'User-Agent': 'Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)' },
          signal: AbortSignal.timeout(10000),
        });
        if (!rRes.ok) continue;
        const rJson = (await rRes.json()) as any;
        const listing = Array.isArray(rJson) ? rJson[0] : rJson;
        const rawPost = listing?.data?.children?.[0]?.data;
        const post = rawPost?.crosspost_parent_list?.[0] || rawPost;
        if (!post) continue;

        const directItems: DirectDownloadItem[] = [];
        const items: PreviewMediaItem[] = [];

        const redditVid = post.secure_media?.reddit_video || post.media?.reddit_video;
        const fallbackVid = redditVid?.fallback_url;
        const hlsUrl = redditVid?.hls_url;
        const previewThumb = (
          post.preview?.images?.[0]?.source?.url ||
          (typeof post.thumbnail === 'string' && post.thumbnail.startsWith('http') ? post.thumbnail : null)
        )?.replace(/&amp;/g, '&');

        if (fallbackVid || hlsUrl) {
          const previewVid = toProxyUrl(fallbackVid || hlsUrl);
          items.push({
            media_type: 'video',
            thumbnail_url: toProxyUrl(previewThumb),
            preview_stream_url: hlsUrl && !fallbackVid ? toHlsPreviewUrl(hlsUrl, 'https://www.reddit.com/') : previewVid,
          });
          directItems.push(
            hlsUrl
              ? { url: hlsUrl, mediaType: 'video', ext: '.mp4', kind: 'hls', referer: 'https://www.reddit.com/' }
              : { url: fallbackVid, mediaType: 'video', ext: '.mp4', kind: 'direct' }
          );
        } else if (post.is_gallery && post.media_metadata && Array.isArray(post.gallery_data?.items)) {
          for (const gItem of post.gallery_data.items) {
            const meta = post.media_metadata[gItem.media_id];
            const imgUrl = (meta?.s?.u || meta?.s?.gif)?.replace(/&amp;/g, '&');
            if (imgUrl && imgUrl.startsWith('http')) {
              const isGif = imgUrl.includes('.gif');
              items.push({ media_type: 'image', thumbnail_url: toProxyUrl(imgUrl) });
              directItems.push({ url: imgUrl, mediaType: 'image', ext: isGif ? '.gif' : '.jpg', kind: 'direct' });
            }
          }
        } else if (post.url && /\.(jpg|jpeg|png|gif|webp)(\?.*)?$/i.test(post.url)) {
          const cleanImg = post.url.replace(/&amp;/g, '&');
          directItems.push({
            url: cleanImg,
            mediaType: 'image',
            ext: path.extname(new URL(cleanImg).pathname) || '.jpg',
            kind: 'direct',
          });
          items.push({ media_type: 'image', thumbnail_url: toProxyUrl(cleanImg) });
        } else if (previewThumb) {
          directItems.push({ url: previewThumb, mediaType: 'image', ext: '.jpg', kind: 'direct' });
          items.push({ media_type: 'image', thumbnail_url: toProxyUrl(previewThumb) });
        }

        if (items.length > 0) {
          const firstVid = items.find((i) => i.media_type === 'video');
          return {
            preview: {
              url: urlStr,
              platform: 'Reddit',
              title: rawPost.title || post.title || 'Publicación de Reddit',
              uploader: rawPost.author ? `u/${rawPost.author}` : 'Reddit',
              duration_seconds: redditVid?.duration ? Number(redditVid.duration) : null,
              suggested_mode: firstVid ? 'video' : 'gallery',
              thumbnail_url: toProxyUrl(previewThumb || post.url),
              preview_video_url: firstVid?.preview_stream_url || null,
              items_count: items.length,
              items,
            },
            directItems,
          };
        }
      }
    } catch {
      // Continúa a OpenGraph
    }
  }

  // 5b. Instagram (crawler OpenGraph + oEmbed + embed/captioned para reels, fotos y carruseles)
  if (platform === 'Instagram') {
    const scMatch = urlStr.match(/instagram\.com\/(?:[^/]+\/)?(?:p|reel|reels|tv)\/([A-Za-z0-9_-]+)/i);
    const shortcode = scMatch?.[1];
    const normalizedIgUrl = shortcode ? `https://www.instagram.com/p/${shortcode}/` : urlStr;

    const [ogHtmlRes, oembedRes, embedHtmlRes] = await Promise.allSettled([
      fetch(urlStr, {
        headers: { 'User-Agent': CRAWLER_UA, 'Accept-Language': 'en-US,en;q=0.9' },
        redirect: 'follow',
        signal: AbortSignal.timeout(10000),
      }).then((r) => (r.ok ? r.text() : '')),
      fetch(`https://www.instagram.com/api/v1/oembed/?url=${encodeURIComponent(normalizedIgUrl)}`, {
        headers: { 'User-Agent': CRAWLER_UA },
        signal: AbortSignal.timeout(10000),
      }).then((r) => (r.ok ? r.json() : null)),
      shortcode
        ? fetch(`https://www.instagram.com/p/${shortcode}/embed/captioned/`, {
            headers: { 'User-Agent': CRAWLER_UA, 'Accept-Language': 'en-US,en;q=0.9' },
            signal: AbortSignal.timeout(10000),
          }).then((r) => (r.ok ? r.text() : ''))
        : Promise.resolve(''),
    ]);

    const ogHtml = ogHtmlRes.status === 'fulfilled' ? ogHtmlRes.value : '';
    const igOembed = oembedRes.status === 'fulfilled' ? (oembedRes.value as any) : null;
    const embedHtml = embedHtmlRes.status === 'fulfilled' ? embedHtmlRes.value : '';

    const ogTitle = extractMetaTag(ogHtml, 'og:title');
    const ogImage = extractMetaTag(ogHtml, 'og:image');
    const ogVideo =
      extractMetaTag(ogHtml, 'og:video:secure_url') || extractMetaTag(ogHtml, 'og:video');

    const embedMainImgMatch = embedHtml.match(
      /<img[^>]+class=["'][^"']*EmbeddedMediaImage[^"']*["'][^>]+src=["']([^"']+)["']|<img[^>]+src=["']([^"']+)["'][^>]+class=["'][^"']*EmbeddedMediaImage[^"']*["']/i
    );
    const embedMainImg = embedMainImgMatch?.[1] || embedMainImgMatch?.[2]
      ? decodeHtmlEntities(embedMainImgMatch[1] || embedMainImgMatch[2])
      : null;

    const embedVideoMatch =
      embedHtml.match(/<video[^>]+src=["']([^"']+)["']/i) ||
      embedHtml.match(/"video_url"\s*:\s*"([^"]+)"/i);
    const embedVideo = embedVideoMatch?.[1] ? unescapeEmbeddedUrl(embedVideoMatch[1]) : null;

    const videoCandidate = [ogVideo, embedVideo].find((u) => u && u.startsWith('http')) || null;
    const imageCandidate =
      [embedMainImg, ogImage, igOembed?.thumbnail_url].find((u) => u && u.startsWith('http')) || null;

    const cleanTitle = decodeHtmlEntities(
      String(igOembed?.title || ogTitle || 'Publicación de Instagram')
    ).slice(0, 150);
    const uploader = igOembed?.author_name
      ? `@${igOembed.author_name}`
      : ogTitle?.match(/^(.+?)\s+on Instagram:/i)?.[1] || 'Instagram';

    if (videoCandidate || imageCandidate) {
      const directItems: DirectDownloadItem[] = [];
      const items: PreviewMediaItem[] = [];
      const thumbProxy = toProxyUrl(imageCandidate, 'https://www.instagram.com/');

      if (videoCandidate) {
        const vidProxy = toProxyUrl(videoCandidate, 'https://www.instagram.com/');
        directItems.push({
          url: videoCandidate,
          mediaType: 'video',
          ext: '.mp4',
          kind: 'direct',
          referer: 'https://www.instagram.com/',
        });
        items.push({
          title: cleanTitle,
          media_type: 'video',
          thumbnail_url: thumbProxy,
          preview_stream_url: vidProxy,
        });
      } else if (imageCandidate) {
        directItems.push({
          url: imageCandidate,
          mediaType: 'image',
          ext: '.jpg',
          kind: 'direct',
          referer: 'https://www.instagram.com/',
        });
        items.push({
          title: cleanTitle,
          media_type: 'image',
          thumbnail_url: thumbProxy,
        });
      }

      return {
        preview: {
          url: normalizedIgUrl,
          platform: 'Instagram',
          title: cleanTitle,
          uploader,
          suggested_mode: videoCandidate ? 'video' : 'gallery',
          thumbnail_url: thumbProxy,
          preview_video_url: items[0]?.preview_stream_url || null,
          items_count: items.length,
          items,
        },
        directItems,
      };
    }

    throw new Error(
      'Esta publicación de Instagram es privada, fue eliminada o requiere sesión iniciada para consultarla.'
    );
  }

  // 5c. Facebook (videos Watch/Reels/Share en HD/SD e imágenes públicas)
  if (platform === 'Facebook') {
    const [browserRes, crawlerRes] = await Promise.allSettled([
      fetch(urlStr, {
        headers: {
          'User-Agent': BROWSER_UA,
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Accept-Language': 'en-US,en;q=0.9,es;q=0.8',
          'Sec-Fetch-Site': 'none',
          'Sec-Fetch-Mode': 'navigate',
        },
        redirect: 'follow',
        signal: AbortSignal.timeout(12000),
      }).then(async (r) => ({ ok: r.ok, url: r.url || urlStr, html: r.ok ? (await r.text()).slice(0, 2_500_000) : '' })),
      fetch(urlStr, {
        headers: { 'User-Agent': CRAWLER_UA, 'Accept-Language': 'en-US,en;q=0.9' },
        redirect: 'follow',
        signal: AbortSignal.timeout(10000),
      }).then(async (r) => ({ ok: r.ok, url: r.url || urlStr, html: r.ok ? (await r.text()).slice(0, 1_500_000) : '' })),
    ]);

    const fbBrowserHtml = browserRes.status === 'fulfilled' ? browserRes.value.html : '';
    const fbCrawlerHtml = crawlerRes.status === 'fulfilled' ? crawlerRes.value.html : '';
    const effectiveFbUrl =
      (browserRes.status === 'fulfilled' && browserRes.value.url) ||
      (crawlerRes.status === 'fulfilled' && crawlerRes.value.url) ||
      urlStr;

    const extractFbField = (htmlText: string, field: string): string | null => {
      const m = htmlText.match(new RegExp(`"${field}"\\s*:\\s*"(https?:[^"]+)"`, 'i'));
      return m?.[1] ? unescapeEmbeddedUrl(m[1]) : null;
    };

    const hdUrl =
      extractFbField(fbBrowserHtml, 'browser_native_hd_url') ||
      extractFbField(fbBrowserHtml, 'playable_url_quality_hd') ||
      extractFbField(fbBrowserHtml, 'hd_src_no_ratelimit') ||
      extractFbField(fbBrowserHtml, 'hd_src');

    const sdUrl =
      extractFbField(fbBrowserHtml, 'browser_native_sd_url') ||
      extractFbField(fbBrowserHtml, 'playable_url') ||
      extractFbField(fbBrowserHtml, 'sd_src_no_ratelimit') ||
      extractFbField(fbBrowserHtml, 'sd_src') ||
      extractMetaTag(fbCrawlerHtml, 'og:video:secure_url') ||
      extractMetaTag(fbCrawlerHtml, 'og:video');

    const scontentImgs = [...fbBrowserHtml.matchAll(/https?:\\\/\\\/scontent[^"'\s]+/gi)]
      .map((m) => unescapeEmbeddedUrl(m[0]))
      .filter((u) => !/(?:p50x50|p32x32|s40x40|s60x60|static\.xx\.fbcdn)/i.test(u));

    const fbThumbRaw =
      extractMetaTag(fbCrawlerHtml, 'og:image') ||
      extractMetaTag(fbBrowserHtml, 'og:image') ||
      scontentImgs[0] ||
      null;

    const rawFbTitle =
      extractMetaTag(fbCrawlerHtml, 'og:title') ||
      extractMetaTag(fbBrowserHtml, 'og:title') ||
      fbBrowserHtml.match(/<title[^>]*>([^<]+)<\/title>/i)?.[1] ||
      'Publicación de Facebook';
    const cleanFbTitle = decodeHtmlEntities(rawFbTitle)
      .replace(/\s*\|\s*Facebook\s*$/i, '')
      .trim()
      .slice(0, 150);

    if (/^(?:Log in or sign up to view|Iniciar sesión|Facebook)$/i.test(cleanFbTitle) && !hdUrl && !sdUrl && !fbThumbRaw) {
      throw new Error(
        'Esta publicación de Facebook es privada o requiere sesión iniciada para consultarla.'
      );
    }

    const bestVideo = hdUrl || sdUrl;
    if (bestVideo || fbThumbRaw) {
      const fbRef = 'https://www.facebook.com/';
      const thumbProxy = toProxyUrl(fbThumbRaw, fbRef);

      if (bestVideo) {
        const variants: Array<{ quality: number; url: string }> = [];
        if (hdUrl) variants.push({ quality: 1080, url: hdUrl });
        if (sdUrl && sdUrl !== hdUrl) variants.push({ quality: 480, url: sdUrl });
        const previewStream = toProxyUrl(sdUrl || bestVideo, fbRef);

        return {
          preview: {
            url: effectiveFbUrl,
            platform: 'Facebook',
            title: cleanFbTitle,
            uploader: 'Facebook',
            suggested_mode: 'video',
            thumbnail_url: thumbProxy,
            preview_video_url: previewStream,
            items_count: 1,
            items: [
              {
                title: cleanFbTitle,
                media_type: 'video',
                thumbnail_url: thumbProxy,
                preview_stream_url: previewStream,
              },
            ],
          },
          directItems: [
            {
              url: bestVideo,
              mediaType: 'video',
              ext: '.mp4',
              kind: 'direct',
              referer: fbRef,
              qualityVariants: variants.length ? variants : undefined,
            },
          ],
        };
      }

      return {
        preview: {
          url: effectiveFbUrl,
          platform: 'Facebook',
          title: cleanFbTitle,
          uploader: 'Facebook',
          suggested_mode: 'gallery',
          thumbnail_url: thumbProxy,
          preview_video_url: null,
          items_count: 1,
          items: [{ title: cleanFbTitle, media_type: 'image', thumbnail_url: thumbProxy }],
        },
        directItems: [
          {
            url: fbThumbRaw!,
            mediaType: 'image',
            ext: '.jpg',
            kind: 'direct',
            referer: fbRef,
          },
        ],
      };
    }

    throw new Error(
      'No encontramos video ni imagen pública en este enlace de Facebook. Si pertenece a un grupo o perfil privado, usa la versión local con sesión.'
    );
  }

  // 6. Pornhub (videos públicos, embeds, subdominios regionales y streams HLS)
  if (platform === 'Pornhub') {
    const normalizedParsed = normalizePornhubUrl(parsed);
    const normalizedUrl = normalizedParsed.toString();
    const viewkeyParam = normalizedParsed.searchParams.get('viewkey');
    const baseCookies =
      'accessAgeDisclaimerPH=1; accessAgeDisclaimerUK=1; accessPH=1; age_verified=1; platform=pc; cookieConsent=1; cookiesBanner=1';

    const fetchPhPage = async (target: string, extraCookie?: string | null) => {
      const targetOrigin = new URL(target).origin;
      const cookieHeader = extraCookie ? `${baseCookies}; ${extraCookie}` : baseCookies;
      return fetch(target, {
        headers: {
          'User-Agent': BROWSER_UA,
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Accept-Language': 'en-US,en;q=0.9,es;q=0.8',
          Cookie: cookieHeader,
          Referer: `${targetOrigin}/`,
        },
        redirect: 'follow',
        signal: AbortSignal.timeout(15000),
      });
    };

    let phRes = await fetchPhPage(normalizedUrl);
    if (!phRes.ok && viewkeyParam && normalizedParsed.hostname !== 'www.pornhub.com') {
      phRes = await fetchPhPage(
        `https://www.pornhub.com/view_video.php?viewkey=${encodeURIComponent(viewkeyParam)}`
      );
    }

    if (!phRes.ok) {
      throw new Error(
        phRes.status === 404
          ? 'El video no existe o fue eliminado de la plataforma.'
          : 'La plataforma bloqueó temporalmente la consulta desde este servidor.'
      );
    }

    let html = (await phRes.text()).slice(0, 2_500_000);
    let effectiveUrl = phRes.url || normalizedUrl;

    // Resolver desafío anti-bot RNKEY si la plataforma lo devuelve
    const rnkeyCookie = solvePornhubRnkeyChallenge(html);
    if (rnkeyCookie) {
      const challengedRes = await fetchPhPage(effectiveUrl, rnkeyCookie);
      if (challengedRes.ok) {
        html = (await challengedRes.text()).slice(0, 2_500_000);
        effectiveUrl = challengedRes.url || effectiveUrl;
      }
    }

    // Si la URL era de /shorties/ o similar y contiene un viewkey canónico en HTML, cargamos el video principal
    if (!/flashvars_\d+/.test(html) && !html.includes('mediaDefinitions')) {
      const canonicalVk =
        html.match(/view_video\.php\?viewkey=([a-zA-Z0-9]+)/i)?.[1] || viewkeyParam;
      if (canonicalVk && !effectiveUrl.includes('view_video.php')) {
        const retryUrl = `https://www.pornhub.com/view_video.php?viewkey=${encodeURIComponent(canonicalVk)}`;
        const retryRes = await fetchPhPage(retryUrl, rnkeyCookie);
        if (retryRes.ok) {
          html = (await retryRes.text()).slice(0, 2_500_000);
          effectiveUrl = retryRes.url || retryUrl;
        }
      }
    }

    const effectivePath = (() => {
      try {
        return new URL(effectiveUrl).pathname;
      } catch {
        return '';
      }
    })();

    if (
      effectivePath === '/' &&
      !/flashvars_\d+/.test(html) &&
      !html.includes('mediaDefinitions')
    ) {
      throw new Error(
        'Pornhub redirigió la petición porque este servidor en la nube se ejecuta desde Carolina del Sur (EE. UU.), región con bloqueo legal de contenido adulto. Para descargar enlaces de Pornhub, ejecuta el servidor local FastAPI incluido en tu propia computadora o red.'
      );
    }

    if (
      /This video has been removed|video is unavailable|Error 404|video_unavailable\s*:\s*true/i.test(
        html
      ) &&
      !html.includes('mediaDefinitions')
    ) {
      throw new Error('Este video fue eliminado o no está disponible en tu región.');
    }

    const fvMarker =
      html.match(/(?:var|window\.)\s*flashvars_\d+\s*=\s*\{/) ||
      html.match(/flashvars_\d+\s*=\s*\{/);
    let fv: any = null;

    if (fvMarker && fvMarker.index !== undefined) {
      const braceStart = html.indexOf('{', fvMarker.index);
      const rawJson = braceStart >= 0 ? extractBalancedJsonObject(html, braceStart) : null;
      if (rawJson) {
        try {
          fv = JSON.parse(rawJson);
        } catch {
          try {
            fv = vm.runInNewContext(`(${rawJson})`, {}, { timeout: 150 });
          } catch {
            fv = null;
          }
        }
      }
    }

    if (!fv) {
      const mediaIdx = html.indexOf('"mediaDefinitions"');
      if (mediaIdx !== -1) {
        const arrStart = html.indexOf('[', mediaIdx);
        const arrEnd = arrStart >= 0 ? html.indexOf('];', arrStart) : -1;
        if (arrStart >= 0 && arrEnd > arrStart) {
          try {
            fv = { mediaDefinitions: JSON.parse(html.slice(arrStart, arrEnd + 1)) };
          } catch {
            fv = null;
          }
        }
      }
    }

    if (!fv) {
      const qiMatch = html.match(/qualityItems_\d+\s*=\s*(\[[\s\S]*?\]);/);
      if (qiMatch?.[1]) {
        try {
          const items = JSON.parse(qiMatch[1]) as any[];
          fv = {
            mediaDefinitions: items.map((q) => ({
              format: String(q.url || '').includes('.m3u8') ? 'hls' : 'mp4',
              videoUrl: q.url,
              quality: String(q.text || '').replace(/\D+/g, '') || '0',
            })),
          };
        } catch {
          fv = null;
        }
      }
    }

    if (!fv) {
      throw new Error(
        'No encontramos el reproductor de video en este enlace o la región del servidor bloqueó el contenido.'
      );
    }

    const isFlagTrue = (val: unknown) => val === true || val === 'true' || val === 1 || val === '1';
    if (isFlagTrue(fv.video_unavailable) || isFlagTrue(fv.video_unavailable_country)) {
      throw new Error('Este video está restringido en la región actual o fue retirado.');
    }

    const mediaDefs: any[] = Array.isArray(fv.mediaDefinitions) ? fv.mediaDefinitions : [];
    const hlsVariants: Array<{ quality: number; url: string }> = [];
    const directMp4Variants: Array<{ quality: number; url: string }> = [];
    const remoteMp4Endpoints: string[] = [];

    const resolveMediaUrl = (raw: string): string =>
      raw.startsWith('//') ? `https:${raw}` : raw;

    for (const def of mediaDefs) {
      if (!def || typeof def.videoUrl !== 'string') continue;
      const resolvedVideoUrl = resolveMediaUrl(def.videoUrl.trim());
      if (!resolvedVideoUrl.startsWith('http')) continue;
      const qNum = Number(Array.isArray(def.quality) ? def.quality[0] : def.quality) || 0;
      if (def.format === 'hls') {
        hlsVariants.push({ quality: qNum, url: resolvedVideoUrl });
      } else if (def.format === 'mp4' && !def.remote) {
        directMp4Variants.push({ quality: qNum, url: resolvedVideoUrl });
      } else if (def.format === 'mp4' && def.remote) {
        remoteMp4Endpoints.push(resolvedVideoUrl);
      }
    }

    // Respaldo: si no vinieron HLS directos, consultar el endpoint remoto get_media
    if (hlsVariants.length === 0 && directMp4Variants.length === 0 && remoteMp4Endpoints.length > 0) {
      for (const endpoint of remoteMp4Endpoints) {
        try {
          const safeEndpoint = await assertSafePublicUrl(endpoint);
          const gmRes = await fetch(safeEndpoint.toString(), {
            headers: {
              'User-Agent': BROWSER_UA,
              Accept: 'application/json, text/plain, */*',
              Cookie:
                'accessAgeDisclaimerPH=1; age_verified=1; platform=pc; cookieConsent=1; cookiesBanner=1',
              Referer: effectiveUrl,
            },
            signal: AbortSignal.timeout(10000),
          });
          const ct = (gmRes.headers.get('content-type') || '').toLowerCase();
          if (gmRes.ok && ct.includes('json')) {
            const list = (await gmRes.json()) as any[];
            if (Array.isArray(list)) {
              for (const item of list) {
                if (item && typeof item.videoUrl === 'string') {
                  const u = resolveMediaUrl(item.videoUrl.trim());
                  const q = Number(item.quality) || 0;
                  if (u.startsWith('http')) {
                    if (item.format === 'hls' || u.includes('.m3u8')) {
                      hlsVariants.push({ quality: q, url: u });
                    } else {
                      directMp4Variants.push({ quality: q, url: u });
                    }
                  }
                }
              }
            }
          }
        } catch {
          // Intentar siguiente endpoint
        }
      }
    }

    hlsVariants.sort((a, b) => b.quality - a.quality);
    directMp4Variants.sort((a, b) => b.quality - a.quality);

    if (hlsVariants.length === 0 && directMp4Variants.length === 0) {
      throw new Error(
        'El video es privado o requiere una cuenta con sesión iniciada para acceder a sus flujos.'
      );
    }

    const referer = `${new URL(effectiveUrl).origin}/`;
    const title = String(fv.video_title || extractMetaTag(html, 'og:title') || 'Video de Pornhub');
    const authorMatch = html.match(/class=["'][^"']*usernameWrap[^"']*["'][\s\S]*?<a[^>]*>([^<]+)<\/a>/i);
    const uploader = authorMatch?.[1]?.trim() || 'Pornhub';
    const durationSec = Number(fv.video_duration) || null;
    const rawThumb = fv.image_url || extractMetaTag(html, 'og:image');
    const thumb = toProxyUrl(rawThumb ? resolveMediaUrl(String(rawThumb)) : null, referer);

    // Usar calidad media (480p/720p) para vista previa rápida en navegador y máxima para descarga
    const previewHls =
      hlsVariants.find((v) => v.quality === 480) ||
      hlsVariants.find((v) => v.quality === 720) ||
      hlsVariants[hlsVariants.length - 1];

    const previewStream = directMp4Variants[0]
      ? toProxyUrl(directMp4Variants[0].url, referer)
      : previewHls
      ? toHlsPreviewUrl(previewHls.url, referer)
      : null;

    const primaryDownload = directMp4Variants[0]
      ? {
          url: directMp4Variants[0].url,
          mediaType: 'video' as const,
          ext: '.mp4',
          kind: 'direct' as const,
          referer,
          qualityVariants: directMp4Variants,
        }
      : {
          url: hlsVariants[0].url,
          mediaType: 'video' as const,
          ext: '.mp4',
          kind: 'hls' as const,
          referer,
          qualityVariants: hlsVariants,
        };

    return {
      preview: {
        url: effectiveUrl,
        platform: 'Pornhub',
        title,
        uploader,
        duration_seconds: durationSec,
        suggested_mode: 'video',
        thumbnail_url: thumb,
        preview_video_url: previewStream,
        items_count: 1,
        items: [
          {
            title,
            media_type: 'video',
            thumbnail_url: thumb,
            preview_stream_url: previewStream,
          },
        ],
      },
      directItems: [primaryDownload],
    };
  }

  // 7. Respaldo general OpenGraph
  const htmlRes = await fetch(urlStr, {
    headers: {
      'User-Agent': BROWSER_UA,
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'en-US,en;q=0.9,es;q=0.8',
    },
    signal: AbortSignal.timeout(12000),
  });

  if (!htmlRes.ok) {
    throw new Error(
      htmlRes.status === 404
        ? 'La publicación no existe o fue eliminada (no encontrada).'
        : 'La plataforma impidió consultar este enlace sin una sesión iniciada.'
    );
  }

  const html = (await htmlRes.text()).slice(0, 2_500_000);
  const ogTitle =
    extractMetaTag(html, 'og:title') ||
    html.match(/<title[^>]*>([^<]+)<\/title>/i)?.[1]?.trim() ||
    `Contenido de ${platform}`;
  const ogImage = extractMetaTag(html, 'og:image');
  let ogVideo = extractMetaTag(html, 'og:video:secure_url') || extractMetaTag(html, 'og:video');

  if (!ogVideo) {
    const sourceMatch = html.match(/<(?:video|source)[^>]+src=["'](https?:\/\/[^"']+\.(?:mp4|webm|m3u8)[^"']*)["']/i);
    if (sourceMatch?.[1]) {
      ogVideo = sourceMatch[1];
    }
  }

  const directItems: DirectDownloadItem[] = [];
  if (ogVideo && /^https?:\/\//i.test(ogVideo)) {
    const isHls = /\.m3u8(\?|$)/i.test(ogVideo);
    directItems.push({
      url: ogVideo,
      mediaType: 'video',
      ext: '.mp4',
      kind: isHls ? 'hls' : 'direct',
      referer: urlStr,
    });
  } else if (ogImage && /^https?:\/\//i.test(ogImage)) {
    directItems.push({ url: ogImage, mediaType: 'image', ext: '.jpg', kind: 'direct' });
  }

  if (!ogImage && !ogVideo) {
    throw new Error(
      'No pudimos detectar video ni miniaturas públicas en este enlace. Prueba usar sesión del navegador si la publicación es privada.'
    );
  }

  const previewStreamUrl =
    ogVideo && /\.m3u8(\?|$)/i.test(ogVideo)
      ? toHlsPreviewUrl(ogVideo, urlStr)
      : toProxyUrl(ogVideo, urlStr);

  return {
    preview: {
      url: urlStr,
      platform,
      title: ogTitle,
      uploader: platform,
      suggested_mode: ogVideo ? 'video' : 'gallery',
      thumbnail_url: toProxyUrl(ogImage, urlStr),
      preview_video_url: previewStreamUrl,
      items_count: 1,
      items: [
        {
          title: ogTitle,
          media_type: ogVideo ? 'video' : 'image',
          thumbnail_url: toProxyUrl(ogImage, urlStr),
          preview_stream_url: previewStreamUrl,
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
    const rawRef = typeof req.query.ref === 'string' ? req.query.ref : '';
    try {
      const safeUrl = await assertSafePublicUrl(rawUrl);
      const headers: Record<string, string> = { 'User-Agent': BROWSER_UA };
      if (rawRef) {
        const safeRef = await assertSafePublicUrl(rawRef);
        headers.Referer = safeRef.toString();
      }
      if (typeof req.headers.range === 'string') {
        headers.Range = req.headers.range;
      }

      const upstream = await fetch(safeUrl.toString(), {
        headers,
        signal: AbortSignal.timeout(30000),
      });
      const contentType = (upstream.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
      const isMediaMime =
        contentType.startsWith('image/') ||
        contentType.startsWith('video/') ||
        contentType.startsWith('audio/') ||
        contentType === 'application/octet-stream';

      if ((!upstream.ok && upstream.status !== 206) || !isMediaMime || !upstream.body) {
        res.status(415).json({ detail: 'Contenido no compatible para vista previa.' });
        return;
      }

      res.status(upstream.status);
      res.setHeader(
        'Content-Type',
        contentType === 'application/octet-stream' ? 'video/mp4' : contentType
      );
      const contentLength = upstream.headers.get('content-length');
      if (contentLength) res.setHeader('Content-Length', contentLength);
      const contentRange = upstream.headers.get('content-range');
      if (contentRange) res.setHeader('Content-Range', contentRange);
      const acceptRanges = upstream.headers.get('accept-ranges');
      if (acceptRanges) {
        res.setHeader('Accept-Ranges', acceptRanges);
      } else if (contentType.startsWith('video/') || contentType.startsWith('audio/')) {
        res.setHeader('Accept-Ranges', 'bytes');
      }
      res.setHeader('Cache-Control', 'public, max-age=600');
      res.setHeader('X-Content-Type-Options', 'nosniff');

      const nodeStream = Readable.fromWeb(upstream.body as any);
      res.on('close', () => {
        if (!res.writableFinished) {
          nodeStream.destroy();
        }
      });
      await pipeline(nodeStream, res).catch(() => undefined);
    } catch {
      if (!res.headersSent) {
        res.status(502).json({ detail: 'No se pudo cargar la vista previa.' });
      }
    }
  });

  app.get('/api/hls-proxy', async (req: Request, res: Response) => {
    const rawUrl = String(req.query.url || '');
    const rawRef = typeof req.query.ref === 'string' ? req.query.ref : '';
    try {
      const safeUrl = await assertSafePublicUrl(rawUrl);
      const headers: Record<string, string> = {
        'User-Agent': BROWSER_UA,
        'Accept-Language': 'en-US,en;q=0.9,es;q=0.8',
      };
      let refStr = '';
      if (rawRef) {
        const safeRef = await assertSafePublicUrl(rawRef);
        refStr = safeRef.toString();
        headers.Referer = `${safeRef.origin}/`;
        headers.Origin = safeRef.origin;
      }
      if (typeof req.headers.range === 'string') {
        headers.Range = req.headers.range;
      }

      const upstream = await fetch(safeUrl.toString(), {
        headers,
        signal: AbortSignal.timeout(20000),
      });

      if (!upstream.ok && upstream.status !== 206) {
        res.status(upstream.status).json({ detail: 'No se pudo cargar el flujo HLS.' });
        return;
      }

      const contentType = (upstream.headers.get('content-type') || '').toLowerCase();
      if (contentType.includes('text/html')) {
        res.status(502).json({ detail: 'El servidor de video rechazó la lectura del segmento.' });
        return;
      }
      const isPlaylist =
        contentType.includes('mpegurl') || safeUrl.pathname.toLowerCase().endsWith('.m3u8');

      if (isPlaylist) {
        const text = await upstream.text();
        const basePlaylistUrl = upstream.url || safeUrl.toString();
        const wrapUri = (rawLineOrUri: string) => {
          const abs = new URL(rawLineOrUri, basePlaylistUrl).toString();
          const refParam = refStr ? `&ref=${encodeURIComponent(refStr)}` : '';
          return `/api/hls-proxy?url=${encodeURIComponent(abs)}${refParam}`;
        };

        const rewritten = text
          .split(/\r?\n/)
          .map((line) => {
            const trimmed = line.trim();
            if (!trimmed) return line;
            if (trimmed.startsWith('#')) {
              return line.replace(/URI="([^"]+)"/gi, (_m, uri) => {
                try {
                  return `URI="${wrapUri(uri)}"`;
                } catch {
                  return `URI="${uri}"`;
                }
              });
            }
            try {
              return wrapUri(trimmed);
            } catch {
              return line;
            }
          })
          .join('\n');

        res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.send(rewritten);
        return;
      }

      const buffer = Buffer.from(await upstream.arrayBuffer());
      if (buffer.length > 35 * 1024 * 1024) {
        res.status(413).json({ detail: 'Segmento demasiado grande.' });
        return;
      }

      res.status(upstream.status);
      res.setHeader('Content-Type', contentType || 'video/mp2t');
      const acceptRanges = upstream.headers.get('accept-ranges');
      if (acceptRanges) res.setHeader('Accept-Ranges', acceptRanges);
      const contentRange = upstream.headers.get('content-range');
      if (contentRange) res.setHeader('Content-Range', contentRange);
      res.setHeader('Cache-Control', 'public, max-age=120');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.send(buffer);
    } catch {
      if (!res.headersSent) {
        res.status(502).json({ detail: 'No se pudo cargar el flujo de vista previa.' });
      }
    }
  });

  app.get('/api/hls-preview', async (req: Request, res: Response) => {
    const rawUrl = String(req.query.url || '');
    const rawRef = typeof req.query.ref === 'string' ? req.query.ref : '';
    try {
      const safeUrl = await assertSafePublicUrl(rawUrl);
      let headerLines = '';
      if (rawRef) {
        const safeRef = await assertSafePublicUrl(rawRef);
        headerLines = `Referer: ${safeRef.origin}/\r\nOrigin: ${safeRef.origin}\r\n`;
      }

      res.setHeader('Content-Type', 'video/mp4');
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-Content-Type-Options', 'nosniff');

      const args = [
        '-loglevel',
        'error',
        '-reconnect',
        '1',
        '-reconnect_streamed',
        '1',
        '-reconnect_delay_max',
        '2',
        '-user_agent',
        BROWSER_UA,
        ...(headerLines ? ['-headers', headerLines] : []),
        '-i',
        safeUrl.toString(),
        '-t',
        '180',
        '-c',
        'copy',
        '-f',
        'mp4',
        '-movflags',
        'frag_keyframe+empty_moov+default_base_moof',
        'pipe:1',
      ];

      const ff = spawn('ffmpeg', args, { shell: false });
      ff.stdout.pipe(res);

      const cleanup = () => {
        if (!ff.killed) ff.kill('SIGKILL');
      };
      res.on('close', () => {
        if (!res.writableFinished) cleanup();
      });
      ff.on('error', () => {
        if (!res.headersSent) res.status(500).end();
      });
    } catch {
      res.status(400).json({ detail: 'Enlace de vista previa no válido.' });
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
          const baseTitle = sanitizeFilename(preview.title || 'media');
          const stem = path.parse(baseTitle).name || 'media';

          if (item.kind === 'hls' || item.kind === 'av-merge') {
            const targetQualityNum = quality === 'best' ? 9999 : Number(quality) || 9999;
            const variants = item.qualityVariants?.length
              ? item.qualityVariants
              : [{ quality: 0, url: item.url, audioUrl: item.audioUrl }];
            const chosen =
              variants.find((v) => v.quality <= targetQualityNum) || variants[variants.length - 1];

            const safeRemote = await assertSafePublicUrl(chosen.url);
            const chosenAudioUrl = chosen.audioUrl || item.audioUrl;
            const safeAudio = chosenAudioUrl ? await assertSafePublicUrl(chosenAudioUrl) : null;

            const isAudio = mode === 'audio';
            const outExt = isAudio ? '.mp3' : '.mp4';
            const filename = `${stem}_${i + 1}${outExt}`;
            const targetFile = resolveSafeDownloadFile(jobId, filename);

            let headerLines = '';
            if (item.referer) {
              const safeRef = await assertSafePublicUrl(item.referer);
              headerLines = `Referer: ${safeRef.origin}/\r\nOrigin: ${safeRef.origin}\r\n`;
            }
            const ua = item.userAgent || (item.kind === 'av-merge' ? ANDROID_VR_UA : BROWSER_UA);

            updateJob({
              progress_percent: 15,
              status_message: isAudio
                ? 'Extrayendo pista de audio...'
                : item.kind === 'av-merge'
                ? 'Combinando video y audio en alta calidad...'
                : 'Descargando flujo de video...',
            });

            await new Promise<void>((resolve, reject) => {
              const commonNetArgs = [
                '-y',
                '-reconnect',
                '1',
                '-reconnect_streamed',
                '1',
                '-reconnect_delay_max',
                '3',
                '-user_agent',
                ua,
                ...(headerLines ? ['-headers', headerLines] : []),
              ];

              let ffArgs: string[];
              if (isAudio) {
                const audioInput = safeAudio ? safeAudio.toString() : safeRemote.toString();
                ffArgs = [...commonNetArgs, '-i', audioInput, '-vn', '-c:a', 'libmp3lame', '-q:a', '2', targetFile];
              } else if (item.kind === 'av-merge' && safeAudio) {
                ffArgs = [
                  ...commonNetArgs,
                  '-i',
                  safeRemote.toString(),
                  ...commonNetArgs.slice(1),
                  '-i',
                  safeAudio.toString(),
                  '-map',
                  '0:v:0',
                  '-map',
                  '1:a:0',
                  '-c',
                  'copy',
                  '-movflags',
                  '+faststart',
                  targetFile,
                ];
              } else {
                ffArgs = [
                  ...commonNetArgs,
                  '-i',
                  safeRemote.toString(),
                  '-c',
                  'copy',
                  '-movflags',
                  '+faststart',
                  targetFile,
                ];
              }

              const ff = spawn('ffmpeg', ffArgs, { shell: false });
              let stderrTail = '';

              ff.stderr.on('data', (chunk: Buffer) => {
                const text = chunk.toString('utf-8');
                stderrTail = (stderrTail + text).slice(-1500);
                const tMatch = text.match(/time=(\d+):(\d+):(\d+(?:\.\d+)?)/);
                if (tMatch && preview.duration_seconds && preview.duration_seconds > 0) {
                  const secs =
                    Number(tMatch[1]) * 3600 + Number(tMatch[2]) * 60 + Number(tMatch[3]);
                  const pct = Math.min(96, Math.max(15, Math.round((secs / preview.duration_seconds) * 95)));
                  updateJob({
                    progress_percent: pct,
                    status_message: `Procesando video (${pct}%)...`,
                  });
                }
              });

              ff.on('error', (err) => reject(err));
              ff.on('close', (code) => {
                if (code === 0 && fs.existsSync(targetFile) && fs.statSync(targetFile).size > 0) {
                  resolve();
                } else {
                  reject(new Error(`No se pudo completar la conversión del flujo (${stderrTail.slice(-180)})`));
                }
              });
            });

            const statSize = fs.statSync(targetFile).size;
            const relPath = `${jobId}/${filename}`;
            const encPath = `${encodeURIComponent(jobId)}/${encodeURIComponent(filename)}`;
            savedFiles.push({
              filename,
              relative_path: relPath,
              size_bytes: statSize,
              media_type: isAudio ? 'audio' : 'video',
              stream_url: `/api/media/${encPath}`,
              download_url: `/api/files/${encPath}`,
            });
            continue;
          }

          const pct = Math.round(30 + ((i + 1) / directItems.length) * 65);
          updateJob({
            progress_percent: pct,
            status_message: `Guardando archivo ${i + 1} de ${directItems.length}...`,
          });

          const targetQualityNum = quality === 'best' ? 9999 : Number(quality) || 9999;
          const variants = item.qualityVariants?.length ? item.qualityVariants : null;
          const chosenDirect = variants
            ? variants.find((v) => v.quality <= targetQualityNum) || variants[variants.length - 1]
            : null;
          const chosenDirectUrl =
            mode === 'audio' && item.audioUrl
              ? item.audioUrl
              : chosenDirect?.url || item.url;

          const safeRemote = await assertSafePublicUrl(chosenDirectUrl);
          if (mode === 'audio' && item.mediaType === 'video') {
            const filename = `${stem}_${i + 1}.mp3`;
            const targetFile = resolveSafeDownloadFile(jobId, filename);
            let headerLines = '';
            if (item.referer) {
              const safeRef = await assertSafePublicUrl(item.referer);
              headerLines = `Referer: ${safeRef.origin}/\r\nOrigin: ${safeRef.origin}\r\n`;
            }
            await new Promise<void>((resolve, reject) => {
              const ff = spawn(
                'ffmpeg',
                [
                  '-y',
                  '-user_agent',
                  BROWSER_UA,
                  ...(headerLines ? ['-headers', headerLines] : []),
                  '-i',
                  safeRemote.toString(),
                  '-vn',
                  '-c:a',
                  'libmp3lame',
                  '-q:a',
                  '2',
                  targetFile,
                ],
                { shell: false }
              );
              ff.on('error', reject);
              ff.on('close', (code) =>
                code === 0 && fs.existsSync(targetFile) && fs.statSync(targetFile).size > 0
                  ? resolve()
                  : reject(new Error('No se pudo extraer el audio MP3.'))
              );
            });
            const statSize = fs.statSync(targetFile).size;
            const relPath = `${jobId}/${filename}`;
            const encPath = `${encodeURIComponent(jobId)}/${encodeURIComponent(filename)}`;
            savedFiles.push({
              filename,
              relative_path: relPath,
              size_bytes: statSize,
              media_type: 'audio',
              stream_url: `/api/media/${encPath}`,
              download_url: `/api/files/${encPath}`,
            });
            continue;
          }

          const headers: Record<string, string> = { 'User-Agent': BROWSER_UA };
          if (item.referer) {
            const safeRef = await assertSafePublicUrl(item.referer);
            headers.Referer = safeRef.toString();
          }
          const resp = await fetch(safeRemote.toString(), {
            headers,
            signal: AbortSignal.timeout(45000),
          });
          if (!resp.ok) continue;
          const bytes = Buffer.from(await resp.arrayBuffer());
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
      server: { middlewareMode: true, hmr: false, ws: false },
      appType: 'spa',
      plugins: [
        {
          name: 'disable-hmr-client-ws',
          transform(code: string, id: string) {
            if (id.replace(/\\/g, '/').includes('vite/dist/client/client.mjs')) {
              return code
                .replace(
                  'transport.connect(createHMRHandler(handleMessage));',
                  '/* HMR WebSocket disabled in middleware mode */'
                )
                .replace(
                  'ws.send(JSON.stringify(data));',
                  'ws?.send(JSON.stringify(data));'
                );
            }
          },
        },
      ],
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
