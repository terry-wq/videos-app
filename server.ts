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
  detail?: string | null;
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
  notice?: string | null;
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
    if (
      host.includes('instagram.com') ||
      host.includes('ddinstagram.com') ||
      host.includes('kkinstagram.com') ||
      host.includes('eeinstagram.com')
    ) {
      return 'Instagram';
    }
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
  let stem = parsed.name
    .replace(/[<>:"/\\|?*#%\x00-\x1f]/g, '_')
    .replace(/\s+/g, ' ')
    .trim();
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
const DISCORD_UA = 'Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)';
const ANDROID_VR_UA =
  'com.google.android.apps.youtube.vr.oculus/1.56.21 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip';
const ANDROID_VR_160_UA =
  'com.google.android.apps.youtube.vr.oculus/1.60.19 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip';
const IOS_YT_UA =
  'com.google.ios.youtube/20.10.4 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X)';
const ANDROID_YT_UA = 'com.google.android.youtube/20.10.38 (Linux; U; Android 14) gzip';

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

interface QualityVariant {
  quality: number;
  url: string;
  audioUrl?: string;
  codec?: string;
  contentLength?: number;
  audioContentLength?: number;
}

interface DirectDownloadItem {
  url: string;
  mediaType: 'video' | 'audio' | 'image';
  ext: string;
  kind?: 'direct' | 'hls' | 'av-merge';
  referer?: string;
  userAgent?: string;
  audioUrl?: string;
  contentLength?: number;
  audioContentLength?: number;
  progressiveFallbackUrl?: string;
  hlsFallbackUrl?: string;
  qualityVariants?: QualityVariant[];
}

interface InspectedMedia {
  preview: PreviewResult;
  directItems: DirectDownloadItem[];
  blockedReason?: HumanErrorInfo | null;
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

function inspectDirectMediaUrl(parsed: URL, platform: string): InspectedMedia | null {
  const urlStr = parsed.toString();
  const ext = path.extname(parsed.pathname).toLowerCase();
  if (!['.mp4', '.webm', '.mov', '.mp3', '.m4a', '.jpg', '.jpeg', '.png', '.webp', '.gif'].includes(ext)) {
    return null;
  }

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
    directItems: [{ url: urlStr, mediaType: kind, ext, kind: 'direct' }],
  };
}

async function inspectXTwitter(urlStr: string): Promise<InspectedMedia | null> {
  const xMatch = urlStr.match(
    /(?:twitter\.com|x\.com|fxtwitter\.com|vxtwitter\.com|fixupx\.com)\/(?:i\/web|([^/]+))\/status\/(\d+)/i
  );
  if (!xMatch) return null;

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
            const parseVariantHeight = (vr: any): number => {
              const urlDimMatch = String(vr?.url || '').match(/\/(\d{2,4})x(\d{2,4})\//i);
              if (urlDimMatch) {
                return Math.max(Number(urlDimMatch[1]) || 0, Number(urlDimMatch[2]) || 0) === Number(urlDimMatch[1])
                  ? Number(urlDimMatch[2]) || Number(urlDimMatch[1])
                  : Number(urlDimMatch[2]);
              }
              const kbps = Math.round(Number(vr?.bitrate || 0) / 1000);
              if (kbps >= 5000) return 1080;
              if (kbps >= 1800) return 720;
              if (kbps >= 700) return 480;
              return 360;
            };
            const variants = Array.isArray(v.variants)
              ? v.variants
                  .filter((vr: any) => vr?.content_type === 'video/mp4' && typeof vr.url === 'string')
                  .map((vr: any) => ({
                    quality: parseVariantHeight(vr),
                    bitrate: Number(vr.bitrate || 0),
                    url: String(vr.url),
                  }))
                  .sort((a: any, b: any) => {
                    if (b.quality !== a.quality) return b.quality - a.quality;
                    return b.bitrate - a.bitrate;
                  })
                  .map(({ quality: q, url: u }: any) => ({ quality: q, url: u }))
              : undefined;
            const hlsVariant = Array.isArray(v.variants)
              ? v.variants.find(
                  (vr: any) => vr?.content_type === 'application/x-mpegURL' && typeof vr.url === 'string'
                )
              : null;
            const previewVidUrl = variants?.[variants.length > 1 ? 1 : 0]?.url || v.url;
            items.push({
              media_type: 'video',
              thumbnail_url: toProxyUrl(v.thumbnail_url),
              preview_stream_url: toProxyUrl(previewVidUrl),
            });
            directItems.push({
              url: variants?.[0]?.url || v.url,
              mediaType: 'video',
              ext: '.mp4',
              kind: 'direct',
              hlsFallbackUrl: hlsVariant ? String(hlsVariant.url) : undefined,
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

function extractYouTubeVideoId(urlStr: string): string | null {
  try {
    const u = new URL(urlStr);
    const vParam = u.searchParams.get('v');
    if (vParam && /^[a-zA-Z0-9_-]{11}$/.test(vParam)) {
      return vParam;
    }
    const pathMatch = u.pathname.match(
      /^\/(?:shorts|embed|live|v|watch)\/([a-zA-Z0-9_-]{11})(?:\/|$)/i
    );
    if (pathMatch?.[1]) return pathMatch[1];
    if (u.hostname.toLowerCase().includes('youtu.be')) {
      const shortId = u.pathname.replace(/^\/+/, '').split('/')[0];
      if (/^[a-zA-Z0-9_-]{11}$/.test(shortId)) return shortId;
    }
  } catch {
    // Fallback regex
  }
  const fallbackMatch =
    urlStr.match(/[?&]v=([a-zA-Z0-9_-]{11})/) ||
    urlStr.match(/(?:youtu\.be|youtube(?:-nocookie)?\.com\/(?:shorts|embed|live|v))\/([a-zA-Z0-9_-]{11})/);
  return fallbackMatch?.[1] || null;
}

async function fetchYouTubeVisitorData(videoId: string): Promise<string | null> {
  try {
    const html = await fetch(`https://www.youtube.com/embed/${videoId}`, {
      headers: { 'User-Agent': BROWSER_UA, 'Accept-Language': 'es-ES,es;q=0.9,en;q=0.8' },
      signal: AbortSignal.timeout(6000),
    }).then((r) => (r.ok ? r.text() : ''));
    return html.match(/"visitorData"\s*:\s*"([^"]+)"/)?.[1] || null;
  } catch {
    return null;
  }
}

async function queryYouTubeInnertubePlayer(
  videoId: string,
  visitorData: string | null
): Promise<{ player: any; clientUa: string; status: string; reason: string; httpBlocked: boolean }> {
  const clients: Array<{ ua: string; client: Record<string, unknown> }> = [
    {
      ua: ANDROID_VR_160_UA,
      client: {
        clientName: 'ANDROID_VR',
        clientVersion: '1.60.19',
        deviceMake: 'Oculus',
        deviceModel: 'Quest 3',
        androidSdkVersion: 32,
        osName: 'Android',
        osVersion: '12L',
        ...(visitorData ? { visitorData } : {}),
        hl: 'es',
        gl: 'US',
      },
    },
    {
      ua: ANDROID_VR_UA,
      client: {
        clientName: 'ANDROID_VR',
        clientVersion: '1.56.21',
        androidSdkVersion: 32,
        hl: 'es',
        gl: 'US',
      },
    },
    {
      ua: IOS_YT_UA,
      client: {
        clientName: 'IOS',
        clientVersion: '20.10.4',
        deviceMake: 'Apple',
        deviceModel: 'iPhone16,2',
        osName: 'iPhone',
        osVersion: '18.3.2.22D82',
        ...(visitorData ? { visitorData } : {}),
        hl: 'es',
        gl: 'US',
      },
    },
    {
      ua: ANDROID_YT_UA,
      client: {
        clientName: 'ANDROID',
        clientVersion: '20.10.38',
        androidSdkVersion: 34,
        ...(visitorData ? { visitorData } : {}),
        hl: 'es',
        gl: 'US',
      },
    },
  ];

  let lastStatus = '';
  let lastReason = '';
  let lastPlayer: any = null;
  let httpBlocked = false;

  for (const cfg of clients) {
    try {
      const res = await fetch('https://www.youtube.com/youtubei/v1/player?prettyPrint=false', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': cfg.ua,
          ...(visitorData ? { 'X-Goog-Visitor-Id': visitorData } : {}),
        },
        body: JSON.stringify({
          videoId,
          context: { client: cfg.client },
          contentCheckOk: true,
          racyCheckOk: true,
        }),
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) {
        if (res.status === 403 || res.status === 429) {
          httpBlocked = true;
        }
        continue;
      }
      const json = (await res.json()) as any;
      const status = String(json?.playabilityStatus?.status || '');
      const reason = String(json?.playabilityStatus?.reason || '');
      const hasStreams =
        (Array.isArray(json?.streamingData?.formats) && json.streamingData.formats.length > 0) ||
        (Array.isArray(json?.streamingData?.adaptiveFormats) && json.streamingData.adaptiveFormats.length > 0);
      lastPlayer = json;
      lastStatus = status;
      lastReason = reason;
      if (status === 'OK' && hasStreams) {
        return { player: json, clientUa: cfg.ua, status, reason, httpBlocked: false };
      }
    } catch {
      // Siguiente cliente
    }
  }

  return { player: lastPlayer, clientUa: ANDROID_VR_160_UA, status: lastStatus, reason: lastReason, httpBlocked };
}

async function fetchYouTubeWatchMetadata(
  videoId: string
): Promise<{ title?: string; author?: string; lengthSeconds?: number; playabilityReason?: string } | null> {
  try {
    const res = await fetchWithHeaderTimeout(
      `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`,
      {
        headers: { 'User-Agent': BROWSER_UA, 'Accept-Language': 'es-ES,es;q=0.9,en;q=0.8' },
        redirect: 'follow',
      },
      9000
    );
    if (!res.ok) return null;
    const html = (await res.text()).slice(0, 1_500_000);
    const idx = html.indexOf('ytInitialPlayerResponse');
    if (idx !== -1) {
      const braceStart = html.indexOf('{', idx);
      const rawJson = braceStart >= 0 ? extractBalancedJsonObject(html, braceStart) : null;
      if (rawJson) {
        const parsed = JSON.parse(rawJson) as any;
        const details = parsed?.videoDetails;
        return {
          title: typeof details?.title === 'string' ? details.title : undefined,
          author: typeof details?.author === 'string' ? details.author : undefined,
          lengthSeconds: Number(details?.lengthSeconds) || undefined,
          playabilityReason: typeof parsed?.playabilityStatus?.reason === 'string' ? parsed.playabilityStatus.reason : undefined,
        };
      }
    }
  } catch {
    // Ignorar error de lectura secundaria
  }
  return null;
}

async function inspectYouTube(urlStr: string): Promise<InspectedMedia> {
  const videoId = extractYouTubeVideoId(urlStr);
  const canonicalUrl = videoId ? `https://www.youtube.com/watch?v=${videoId}` : urlStr;

  const [oembedResult, visitorData] = await Promise.all([
    fetch(`https://www.youtube.com/oembed?url=${encodeURIComponent(canonicalUrl)}&format=json`, {
      signal: AbortSignal.timeout(9000),
    })
      .then((r) => (r.ok ? r.json() : null))
      .catch(() => null),
    videoId ? fetchYouTubeVisitorData(videoId) : Promise.resolve(null),
  ]);

  const innertube = videoId
    ? await queryYouTubeInnertubePlayer(videoId, visitorData)
    : { player: null, clientUa: ANDROID_VR_160_UA, status: '', reason: '', httpBlocked: false };

  const ytOembed = oembedResult as any;
  const ytPlayer = innertube.player;
  const playerOk = innertube.status === 'OK';
  const watchMeta = !playerOk && videoId ? await fetchYouTubeWatchMetadata(videoId) : null;

  const progFormats: any[] =
    playerOk && Array.isArray(ytPlayer?.streamingData?.formats)
      ? ytPlayer.streamingData.formats.filter((f: any) => typeof f?.url === 'string')
      : [];
  const adaptiveFormats: any[] =
    playerOk && Array.isArray(ytPlayer?.streamingData?.adaptiveFormats)
      ? ytPlayer.streamingData.adaptiveFormats.filter((f: any) => typeof f?.url === 'string')
      : [];

  const bestProgressive =
    progFormats.find((f) => Number(f.itag) === 22) ||
    progFormats.find((f) => Number(f.itag) === 18) ||
    progFormats[0];

  const isAvc1 = (mime: string) => /avc1/i.test(mime);
  const mp4VideoAdapters = adaptiveFormats
    .filter((f) => String(f.mimeType || '').startsWith('video/mp4') && Number(f.height) > 0)
    .sort((a, b) => {
      const aAvc = isAvc1(String(a.mimeType || '')) ? 1 : 0;
      const bAvc = isAvc1(String(b.mimeType || '')) ? 1 : 0;
      if (aAvc !== bAvc) return bAvc - aAvc;
      return Number(b.height) - Number(a.height);
    });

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
  const title = String(
    ytPlayer?.videoDetails?.title || watchMeta?.title || ytOembed?.title || 'Video de YouTube'
  );
  const uploader = String(
    ytPlayer?.videoDetails?.author || watchMeta?.author || ytOembed?.author_name || 'Canal de YouTube'
  );
  const durationSec = Number(ytPlayer?.videoDetails?.lengthSeconds || watchMeta?.lengthSeconds) || null;

  if (ytOembed || watchMeta || playerOk) {
    const adaptivePreviewFallback =
      !bestProgressive?.url &&
      videoId &&
      mp4VideoAdapters.length > 0 &&
      bestAudioAdapter?.url
        ? `/api/yt-preview?v=${encodeURIComponent(videoId)}`
        : null;
    const previewVideoUrl = bestProgressive?.url
      ? toProxyUrl(bestProgressive.url)
      : adaptivePreviewFallback;
    const directItems: DirectDownloadItem[] = [];
    let blockedReason: HumanErrorInfo | null = null;

    if (mp4VideoAdapters.length > 0 && bestAudioAdapter?.url) {
      const audioLen = Number(bestAudioAdapter.contentLength) || undefined;
      const qualityVariants: QualityVariant[] = mp4VideoAdapters.map((v) => ({
        quality: Number(v.height) || 0,
        url: String(v.url),
        audioUrl: String(bestAudioAdapter.url),
        codec: isAvc1(String(v.mimeType || '')) ? 'avc1' : 'other',
        contentLength: Number(v.contentLength) || undefined,
        audioContentLength: audioLen,
      }));
      const defaultVariant =
        qualityVariants.find((v) => v.codec === 'avc1') || qualityVariants[0];
      directItems.push({
        url: defaultVariant.url,
        audioUrl: String(bestAudioAdapter.url),
        mediaType: 'video',
        ext: '.mp4',
        kind: 'av-merge',
        userAgent: innertube.clientUa,
        contentLength: defaultVariant.contentLength,
        audioContentLength: audioLen,
        progressiveFallbackUrl: bestProgressive?.url ? String(bestProgressive.url) : undefined,
        qualityVariants,
      });
    } else if (bestProgressive?.url) {
      directItems.push({
        url: String(bestProgressive.url),
        mediaType: 'video',
        ext: '.mp4',
        kind: 'direct',
        userAgent: innertube.clientUa,
        contentLength: Number(bestProgressive.contentLength) || undefined,
      });
    } else if (!playerOk) {
      const combinedReason = innertube.reason || watchMeta?.playabilityReason || '';
      const isBotCheck =
        innertube.httpBlocked ||
        innertube.status === 'LOGIN_REQUIRED' ||
        /bot|sign in|inicia sesi[oó]n/i.test(combinedReason);
      blockedReason = isBotCheck
        ? {
            summary: 'YouTube solicitó verificación antibot desde el servidor en la nube',
            explanation:
              'La IP de este servidor en la nube recibió un bloqueo temporal («Inicia sesión para confirmar que no eres un bot») en este video.',
            suggestion:
              'Ejecuta el servidor local FastAPI en tu propia PC con tu navegador seleccionado en «Sesión del navegador» para descargarlo sin restricciones.',
          }
        : {
            summary: 'YouTube restringió el flujo directo de este video',
            explanation:
              combinedReason || 'El video requiere verificación de edad, membresía o reproducción en aplicación local.',
            suggestion:
              'Usa la versión local FastAPI en tu computadora con sesión de navegador para procesarlo.',
          };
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
        notice: blockedReason ? `${blockedReason.summary}. ${blockedReason.suggestion}` : null,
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
      blockedReason,
    };
  }

  throw new Error('No se encontró el video de YouTube o es privado.');
}

async function inspectTikTok(urlStr: string): Promise<InspectedMedia | null> {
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
          const qualityVariants: QualityVariant[] = [];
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
  return null;
}

async function inspectReddit(urlStr: string): Promise<InspectedMedia | null> {
  try {
    let resolvedRedditUrl = urlStr;
    if (/redd\.it\/|\/s\//i.test(urlStr)) {
      const redirRes = await fetch(urlStr, {
        headers: { 'User-Agent': DISCORD_UA },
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
        headers: { 'User-Agent': DISCORD_UA },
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
        const previewStream = hlsUrl
          ? toHlsPreviewUrl(hlsUrl, 'https://www.reddit.com/')
          : toProxyUrl(fallbackVid);
        items.push({
          media_type: 'video',
          thumbnail_url: toProxyUrl(previewThumb),
          preview_stream_url: previewStream,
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
            thumbnail_url:
              toProxyUrl(previewThumb) ||
              items.find((i) => i.thumbnail_url)?.thumbnail_url ||
              null,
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
  return null;
}

async function resolveRedirectMediaAsset(rawUrl: string, ua: string): Promise<string | null> {
  try {
    const safe = await assertSafePublicUrl(rawUrl);
    const resp = await fetch(safe.toString(), {
      method: 'HEAD',
      headers: { 'User-Agent': ua },
      redirect: 'follow',
      signal: AbortSignal.timeout(7000),
    });
    if (resp.ok && resp.url) {
      await assertSafePublicUrl(resp.url);
      return resp.url;
    }
    const getResp = await fetch(safe.toString(), {
      headers: { 'User-Agent': ua, Range: 'bytes=0-1' },
      redirect: 'follow',
      signal: AbortSignal.timeout(7000),
    });
    if ((getResp.ok || getResp.status === 206) && getResp.url) {
      await assertSafePublicUrl(getResp.url);
      return getResp.url;
    }
  } catch {
    // Ignorar fallo de resolución
  }
  return null;
}

async function resolveInstagramMirror(
  mirrorUrl: string,
  ua: string
): Promise<{ videoUrl: string | null; imageUrl: string | null }> {
  try {
    const safe = await assertSafePublicUrl(mirrorUrl);
    const resp = await fetch(safe.toString(), {
      headers: { 'User-Agent': ua, Range: 'bytes=0-1' },
      redirect: 'follow',
      signal: AbortSignal.timeout(7000),
    });
    if (!resp.ok && resp.status !== 206) {
      return { videoUrl: null, imageUrl: null };
    }
    const finalUrl = resp.url || safe.toString();
    await assertSafePublicUrl(finalUrl);
    const ct = (resp.headers.get('content-type') || '').toLowerCase();
    if (ct.startsWith('video/')) {
      return { videoUrl: finalUrl, imageUrl: null };
    }
    if (ct.startsWith('image/')) {
      return { videoUrl: null, imageUrl: finalUrl };
    }
    if (!ct.includes('html')) {
      return { videoUrl: null, imageUrl: null };
    }

    const html = (await resp.text()).slice(0, 500_000);
    const resolveRel = (raw: string | null): string | null => {
      if (!raw) return null;
      try {
        return new URL(decodeHtmlEntities(raw), finalUrl).toString();
      } catch {
        return null;
      }
    };
    const rawVid = resolveRel(
      extractMetaTag(html, 'og:video:secure_url') ||
        extractMetaTag(html, 'og:video:url') ||
        extractMetaTag(html, 'og:video') ||
        extractMetaTag(html, 'twitter:player:stream')
    );
    const rawImg = resolveRel(extractMetaTag(html, 'og:image') || extractMetaTag(html, 'twitter:image'));
    const [resolvedVid, resolvedImg] = await Promise.all([
      rawVid ? resolveRedirectMediaAsset(rawVid, ua) : Promise.resolve(null),
      rawImg ? resolveRedirectMediaAsset(rawImg, ua) : Promise.resolve(null),
    ]);
    return {
      videoUrl: resolvedVid || (rawVid && /^https?:\/\//i.test(rawVid) ? rawVid : null),
      imageUrl: resolvedImg || (rawImg && /^https?:\/\//i.test(rawImg) ? rawImg : null),
    };
  } catch {
    return { videoUrl: null, imageUrl: null };
  }
}

async function inspectInstagram(urlStr: string): Promise<InspectedMedia> {
  let effectiveInputUrl = urlStr;

  // Resolver enlaces cortos tipo /share/... con ambos User-Agents antes de extraer el shortcode
  if (/instagram\.com\/share\//i.test(urlStr)) {
    for (const shareUa of [CRAWLER_UA, BROWSER_UA]) {
      try {
        const shareRes = await fetch(urlStr, {
          headers: { 'User-Agent': shareUa, 'Accept-Language': 'en-US,en;q=0.9' },
          redirect: 'follow',
          signal: AbortSignal.timeout(9000),
        });
        if (shareRes.url && /\/(?:p|reel|reels|tv)\//i.test(shareRes.url)) {
          effectiveInputUrl = shareRes.url;
          break;
        }
        if (shareRes.ok) {
          const shareHtml = await shareRes.text();
          const ogUrl =
            extractMetaTag(shareHtml, 'og:url') ||
            shareHtml.match(/<link[^>]+rel=["']canonical["'][^>]+href=["']([^"']+)["']/i)?.[1] ||
            null;
          if (ogUrl && /\/(?:p|reel|reels|tv)\//i.test(ogUrl)) {
            effectiveInputUrl = ogUrl;
            break;
          }
        }
      } catch {
        // Probar siguiente User-Agent
      }
    }
  }

  const scMatch = effectiveInputUrl.match(
    /(?:instagram\.com|ddinstagram\.com|kkinstagram\.com|eeinstagram\.com)\/(?:[^/]+\/)?(p|reel|reels|tv)\/([A-Za-z0-9_-]+)/i
  );
  const kindSlug = scMatch?.[1]?.toLowerCase() || 'p';
  const isReel = kindSlug === 'reel' || kindSlug === 'reels' || kindSlug === 'tv';
  const shortcode = scMatch?.[2] || null;
  const normalizedIgUrl = shortcode
    ? `https://www.instagram.com/${isReel ? 'reel' : 'p'}/${shortcode}/`
    : effectiveInputUrl;

  const browserHeaders = {
    'User-Agent': BROWSER_UA,
    Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'en-US,en;q=0.9,es;q=0.8',
    'Sec-Fetch-Site': 'none',
    'Sec-Fetch-Mode': 'navigate',
  };

  // Combinar la estrategia original (BROWSER_UA + CRAWLER_UA + OpenGraph + oEmbed + embed) con contextJSON y mirrors
  const [
    browserHtmlRes,
    ogHtmlRes,
    oembedRes,
    embedCrawlerRes,
    embedPlainRes,
    embedBrowserRes,
    kkMirrorRes,
    eeMirrorRes,
  ] = await Promise.allSettled([
    fetch(normalizedIgUrl, {
      headers: browserHeaders,
      redirect: 'follow',
      signal: AbortSignal.timeout(10000),
    }).then(async (r) => (r.ok ? (await r.text()).slice(0, 2_500_000) : '')),
    fetch(normalizedIgUrl, {
      headers: { 'User-Agent': CRAWLER_UA, 'Accept-Language': 'en-US,en;q=0.9' },
      redirect: 'follow',
      signal: AbortSignal.timeout(10000),
    }).then(async (r) => (r.ok ? (await r.text()).slice(0, 2_000_000) : '')),
    fetch(`https://www.instagram.com/api/v1/oembed/?url=${encodeURIComponent(normalizedIgUrl)}`, {
      headers: { 'User-Agent': CRAWLER_UA },
      signal: AbortSignal.timeout(9000),
    }).then((r) => (r.ok ? r.json() : null)),
    shortcode
      ? fetch(`https://www.instagram.com/p/${shortcode}/embed/captioned/`, {
          headers: { 'User-Agent': CRAWLER_UA, 'Accept-Language': 'en-US,en;q=0.9' },
          signal: AbortSignal.timeout(10000),
        }).then((r) => (r.ok ? r.text() : ''))
      : Promise.resolve(''),
    shortcode
      ? fetch(`https://www.instagram.com/p/${shortcode}/embed/`, {
          headers: { 'User-Agent': CRAWLER_UA, 'Accept-Language': 'en-US,en;q=0.9' },
          signal: AbortSignal.timeout(9000),
        }).then((r) => (r.ok ? r.text() : ''))
      : Promise.resolve(''),
    shortcode
      ? fetch(`https://www.instagram.com/${isReel ? 'reel' : 'p'}/${shortcode}/embed/captioned/`, {
          headers: browserHeaders,
          signal: AbortSignal.timeout(10000),
        }).then((r) => (r.ok ? r.text() : ''))
      : Promise.resolve(''),
    shortcode
      ? resolveInstagramMirror(`https://kkinstagram.com/${isReel ? 'reel' : 'p'}/${shortcode}/`, DISCORD_UA)
      : Promise.resolve({ videoUrl: null, imageUrl: null }),
    shortcode
      ? resolveInstagramMirror(`https://eeinstagram.com/${isReel ? 'reel' : 'p'}/${shortcode}/`, DISCORD_UA)
      : Promise.resolve({ videoUrl: null, imageUrl: null }),
  ]);

  const browserHtml = browserHtmlRes.status === 'fulfilled' ? browserHtmlRes.value : '';
  const ogHtml = ogHtmlRes.status === 'fulfilled' ? ogHtmlRes.value : '';
  const igOembed = oembedRes.status === 'fulfilled' ? (oembedRes.value as any) : null;
  const embedCrawlerHtml = embedCrawlerRes.status === 'fulfilled' ? embedCrawlerRes.value : '';
  const embedPlainHtml = embedPlainRes.status === 'fulfilled' ? embedPlainRes.value : '';
  const embedBrowserHtml = embedBrowserRes.status === 'fulfilled' ? embedBrowserRes.value : '';
  const combinedEmbedHtml = `${embedCrawlerHtml}\n${embedPlainHtml}\n${embedBrowserHtml}`;
  const combinedDirectHtml = `${ogHtml}\n${browserHtml}`;

  const kkMirror = kkMirrorRes.status === 'fulfilled' ? kkMirrorRes.value : { videoUrl: null, imageUrl: null };
  const eeMirror = eeMirrorRes.status === 'fulfilled' ? eeMirrorRes.value : { videoUrl: null, imageUrl: null };

  // 1. Extraer datos oficiales desde contextJSON incrustado en /embed/ (soporta Reels, fotos y carruseles)
  type ContextSlide = { mediaType: 'video' | 'image'; url: string; thumbUrl: string | null };
  const contextSlides: ContextSlide[] = [];
  let contextCaption: string | null = null;
  let contextOwner: string | null = null;
  let contextDuration: number | null = null;

  for (const htmlBlock of [embedCrawlerHtml, embedPlainHtml, embedBrowserHtml]) {
    if (!htmlBlock) continue;
    const ctxMatch = htmlBlock.match(/"contextJSON"\s*:\s*("(?:[^"\\]|\\.)*")/);
    if (!ctxMatch?.[1]) continue;
    try {
      const ctxParsed = JSON.parse(JSON.parse(ctxMatch[1]));
      const mediaNode = ctxParsed?.gql_data?.shortcode_media || ctxParsed?.shortcode_media;
      if (!mediaNode || typeof mediaNode !== 'object') continue;

      if (mediaNode.owner?.username) {
        contextOwner = `@${String(mediaNode.owner.username)}`;
      }
      const capText = mediaNode.edge_media_to_caption?.edges?.[0]?.node?.text;
      if (typeof capText === 'string' && capText.trim()) {
        contextCaption = capText.trim();
      }
      if (typeof mediaNode.video_duration === 'number' && mediaNode.video_duration > 0) {
        contextDuration = Math.round(mediaNode.video_duration);
      }

      const sidecarEdges = mediaNode.edge_sidecar_to_children?.edges;
      if (Array.isArray(sidecarEdges) && sidecarEdges.length > 0) {
        for (const edge of sidecarEdges) {
          const node = edge?.node;
          if (!node) continue;
          if (node.is_video && typeof node.video_url === 'string' && node.video_url.startsWith('http')) {
            contextSlides.push({
              mediaType: 'video',
              url: node.video_url,
              thumbUrl: typeof node.display_url === 'string' ? node.display_url : null,
            });
          } else if (typeof node.display_url === 'string' && node.display_url.startsWith('http')) {
            contextSlides.push({
              mediaType: 'image',
              url: node.display_url,
              thumbUrl: node.display_url,
            });
          }
        }
      } else if (mediaNode.is_video && typeof mediaNode.video_url === 'string' && mediaNode.video_url.startsWith('http')) {
        contextSlides.push({
          mediaType: 'video',
          url: mediaNode.video_url,
          thumbUrl: typeof mediaNode.display_url === 'string' ? mediaNode.display_url : null,
        });
      } else if (typeof mediaNode.display_url === 'string' && mediaNode.display_url.startsWith('http')) {
        contextSlides.push({
          mediaType: 'image',
          url: mediaNode.display_url,
          thumbUrl: mediaNode.display_url,
        });
      }
      if (contextSlides.length > 0) break;
    } catch {
      // Ignorar contextJSON inválido y usar los respaldos
    }
  }

  // 2. Metadatos OpenGraph + HTML directo (comportamiento clásico original de inspectGenericOpenGraph)
  const ogTitle =
    extractMetaTag(ogHtml, 'og:title') ||
    extractMetaTag(browserHtml, 'og:title') ||
    browserHtml.match(/<title[^>]*>([^<]+)<\/title>/i)?.[1]?.trim() ||
    null;
  const ogDesc = extractMetaTag(ogHtml, 'og:description') || extractMetaTag(browserHtml, 'og:description');
  const ogImage = extractMetaTag(ogHtml, 'og:image') || extractMetaTag(browserHtml, 'og:image');
  const ogVideo =
    extractMetaTag(combinedDirectHtml, 'og:video:secure_url') ||
    extractMetaTag(combinedDirectHtml, 'og:video:url') ||
    extractMetaTag(combinedDirectHtml, 'og:video') ||
    extractMetaTag(combinedDirectHtml, 'twitter:player:stream') ||
    combinedDirectHtml.match(/<(?:video|source)[^>]+src=["'](https?:\/\/[^"']+\.(?:mp4|webm|m3u8)[^"']*)["']/i)?.[1] ||
    null;

  // 3. Respaldo regex en embed/captioned y HTML directo (deduplicando por ruta del asset para no repetir la misma foto)
  const addUniqueAsset = (list: string[], seenPaths: Set<string>, candidate: string) => {
    if (!candidate.startsWith('http') || /\/t51\.2885-19\//i.test(candidate)) return;
    let assetKey = candidate;
    try {
      assetKey = path.posix.basename(new URL(candidate).pathname) || candidate;
    } catch {
      // Usar URL completa si falla parsing
    }
    if (!seenPaths.has(assetKey)) {
      seenPaths.add(assetKey);
      list.push(candidate);
    }
  };

  const embedImages: string[] = [];
  const seenImageKeys = new Set<string>();
  for (const m of combinedEmbedHtml.matchAll(
    /<img[^>]+class=["'][^"']*EmbeddedMediaImage[^"']*["'][^>]+src=["']([^"']+)["']|<img[^>]+src=["']([^"']+)["'][^>]+class=["'][^"']*EmbeddedMediaImage[^"']*["']/gi
  )) {
    addUniqueAsset(embedImages, seenImageKeys, decodeHtmlEntities(m[1] || m[2] || '').trim());
  }
  for (const m of `${combinedEmbedHtml}\n${browserHtml}`.matchAll(/\\?"display_url\\?"\s*:\s*\\?"([^"\\]+(?:\\.[^"\\]*)*)\\?"/gi)) {
    const u = unescapeEmbeddedUrl(m[1].replace(/\\\\\//g, '/').replace(/\\u0026/gi, '&'));
    addUniqueAsset(embedImages, seenImageKeys, u);
  }

  const embedVideos: string[] = [];
  const seenVideoKeys = new Set<string>();
  for (const m of `${combinedEmbedHtml}\n${browserHtml}`.matchAll(
    /<(?:video|source)[^>]+src=["']([^"']+)["']|\\?"(?:video_url|playable_url)\\?"\s*:\s*\\?"(https?:[^"\\]+(?:\\.[^"\\]*)*)\\?"/gi
  )) {
    const raw = m[1] || m[2] || '';
    const u = unescapeEmbeddedUrl(raw.replace(/\\\\\//g, '/').replace(/\\u0026/gi, '&'));
    if (/\.mpd(\?|$)|[?&]bytestart=/i.test(u)) continue;
    addUniqueAsset(embedVideos, seenVideoKeys, u);
  }

  const rawTitleClean =
    ogTitle && !/^(?:Instagram|Login\s*[•·]\s*Instagram)$/i.test(ogTitle.trim()) ? ogTitle : null;
  const cleanTitle = decodeHtmlEntities(
    String(igOembed?.title || contextCaption || rawTitleClean || ogDesc || 'Publicación de Instagram')
  )
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 150);
  const uploader = igOembed?.author_name
    ? `@${igOembed.author_name}`
    : contextOwner || ogTitle?.match(/^(.+?)\s+on Instagram:/i)?.[1] || 'Instagram';

  const directItems: DirectDownloadItem[] = [];
  const items: PreviewMediaItem[] = [];

  if (contextSlides.length > 0) {
    const primaryThumb = toProxyUrl(
      contextSlides.find((s) => s.thumbUrl)?.thumbUrl || ogImage || igOembed?.thumbnail_url || null,
      'https://www.instagram.com/'
    );
    for (const slide of contextSlides) {
      const thumbProxy = toProxyUrl(slide.thumbUrl || ogImage || null, 'https://www.instagram.com/');
      if (slide.mediaType === 'video') {
        const vidProxy = toProxyUrl(slide.url, 'https://www.instagram.com/');
        directItems.push({
          url: slide.url,
          mediaType: 'video',
          ext: '.mp4',
          kind: 'direct',
          referer: 'https://www.instagram.com/',
        });
        items.push({
          title: cleanTitle,
          media_type: 'video',
          thumbnail_url: thumbProxy || primaryThumb,
          preview_stream_url: vidProxy,
        });
      } else {
        directItems.push({
          url: slide.url,
          mediaType: 'image',
          ext: '.jpg',
          kind: 'direct',
          referer: 'https://www.instagram.com/',
        });
        items.push({
          title: cleanTitle,
          media_type: 'image',
          thumbnail_url: thumbProxy || primaryThumb,
        });
      }
    }

    const firstVideo = items.find((i) => i.media_type === 'video');
    return {
      preview: {
        url: normalizedIgUrl,
        platform: 'Instagram',
        title: cleanTitle,
        uploader,
        duration_seconds: contextDuration,
        suggested_mode: firstVideo ? (items.length > 1 ? 'gallery' : 'video') : 'gallery',
        thumbnail_url: primaryThumb || items[0]?.thumbnail_url || null,
        preview_video_url: firstVideo?.preview_stream_url || null,
        items_count: items.length,
        items,
      },
      directItems,
    };
  }

  const videoCandidates = [
    ogVideo,
    kkMirror.videoUrl,
    eeMirror.videoUrl,
    ...embedVideos,
  ].filter((u): u is string => Boolean(u && u.startsWith('http')));
  const uniqueVideos = [...new Set(videoCandidates)];

  const imageCandidates = [
    kkMirror.imageUrl,
    eeMirror.imageUrl,
    ...embedImages,
    ogImage,
    igOembed?.thumbnail_url,
  ].filter((u): u is string => Boolean(u && u.startsWith('http')));
  const uniqueImages = [...new Set(imageCandidates)];

  if (uniqueVideos.length > 0 || uniqueImages.length > 0) {
    const primaryThumb = toProxyUrl(uniqueImages[0] || null, 'https://www.instagram.com/');

    if (uniqueVideos.length > 0) {
      for (const vidUrl of uniqueVideos) {
        const vidProxy = toProxyUrl(vidUrl, 'https://www.instagram.com/');
        directItems.push({
          url: vidUrl,
          mediaType: 'video',
          ext: '.mp4',
          kind: 'direct',
          referer: 'https://www.instagram.com/',
        });
        items.push({
          title: cleanTitle,
          media_type: 'video',
          thumbnail_url: primaryThumb,
          preview_stream_url: vidProxy,
        });
      }
    } else {
      const selectedImages =
        embedImages.length > 1
          ? embedImages
          : [kkMirror.imageUrl || eeMirror.imageUrl || embedImages[0] || ogImage || igOembed?.thumbnail_url].filter(
              (u): u is string => Boolean(u && u.startsWith('http'))
            );

      for (const imgUrl of selectedImages) {
        const imgProxy = toProxyUrl(imgUrl, 'https://www.instagram.com/');
        directItems.push({
          url: imgUrl,
          mediaType: 'image',
          ext: '.jpg',
          kind: 'direct',
          referer: 'https://www.instagram.com/',
        });
        items.push({
          title: cleanTitle,
          media_type: 'image',
          thumbnail_url: imgProxy,
        });
      }
    }

    const firstVideo = items.find((i) => i.media_type === 'video');
    return {
      preview: {
        url: normalizedIgUrl,
        platform: 'Instagram',
        title: cleanTitle,
        uploader,
        duration_seconds: contextDuration,
        suggested_mode: firstVideo ? 'video' : 'gallery',
        thumbnail_url: primaryThumb || items[0]?.thumbnail_url || null,
        preview_video_url: firstVideo?.preview_stream_url || null,
        items_count: items.length,
        items,
      },
      directItems,
    };
  }

  throw new Error(
    'Esta publicación de Instagram es privada, fue eliminada o requiere sesión iniciada para consultarla (en tu PC usa el servidor local con cookies del navegador).'
  );
}

async function inspectFacebook(urlStr: string): Promise<InspectedMedia> {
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
    return m?.[1] ? unescapeEmbeddedUrl(m[1].replace(/\\+$/, '')) : null;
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

  const isFbPlaceholderAsset = (u: string | null): boolean =>
    Boolean(
      u &&
        /(?:static\.xx\.fbcdn\.net|rsrc\.php|p50x50|p32x32|s24x24|s32x32|s40x40|s60x60|\/images\/fb_icon|\.kf(?:\?|$)|keyframes)/i.test(
          u
        )
    );

  const scontentImgs = [...fbBrowserHtml.matchAll(/https?:\\\/\\\/scontent[^"'\s]+/gi)]
    .map((m) => unescapeEmbeddedUrl(m[0].replace(/\\+$/, '')))
    .filter((u) => !isFbPlaceholderAsset(u) && /\.(?:jpe?g|png|webp)(?:\?|$)/i.test(u));

  const rawCrawlerOgImg = extractMetaTag(fbCrawlerHtml, 'og:image');
  const rawBrowserOgImg = extractMetaTag(fbBrowserHtml, 'og:image');
  const fbThumbRaw =
    (!isFbPlaceholderAsset(rawCrawlerOgImg) ? rawCrawlerOgImg : null) ||
    (!isFbPlaceholderAsset(rawBrowserOgImg) ? rawBrowserOgImg : null) ||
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
      const variants: QualityVariant[] = [];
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

async function inspectPornhub(parsed: URL): Promise<InspectedMedia> {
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

  const rnkeyCookie = solvePornhubRnkeyChallenge(html);
  if (rnkeyCookie) {
    const challengedRes = await fetchPhPage(effectiveUrl, rnkeyCookie);
    if (challengedRes.ok) {
      html = (await challengedRes.text()).slice(0, 2_500_000);
      effectiveUrl = challengedRes.url || effectiveUrl;
    }
  }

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

  const previewHls =
    hlsVariants.find((v) => v.quality === 480) ||
    hlsVariants.find((v) => v.quality === 720) ||
    hlsVariants[hlsVariants.length - 1];

  const previewStream = directMp4Variants[0]
    ? toProxyUrl(directMp4Variants[0].url, referer)
    : previewHls
    ? toHlsPreviewUrl(previewHls.url, referer)
    : null;

  const primaryDownload: DirectDownloadItem = directMp4Variants[0]
    ? {
        url: directMp4Variants[0].url,
        mediaType: 'video',
        ext: '.mp4',
        kind: 'direct',
        referer,
        qualityVariants: directMp4Variants,
      }
    : {
        url: hlsVariants[0].url,
        mediaType: 'video',
        ext: '.mp4',
        kind: 'hls',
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

async function inspectGenericOpenGraph(urlStr: string, platform: string): Promise<InspectedMedia> {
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

async function inspectUrlPreview(rawUrl: string): Promise<InspectedMedia> {
  const parsed = await assertSafePublicUrl(rawUrl);
  const urlStr = parsed.toString();
  const platform = detectPlatformName(urlStr);

  const directMedia = inspectDirectMediaUrl(parsed, platform);
  if (directMedia) return directMedia;

  switch (platform) {
    case 'X (Twitter)': {
      const xResult = await inspectXTwitter(urlStr);
      if (xResult) return xResult;
      throw new Error(
        'No se pudo obtener la publicación de X. Verifica que el enlace sea público y corresponda a una publicación.'
      );
    }
    case 'YouTube':
      return inspectYouTube(urlStr);
    case 'TikTok': {
      const ttResult = await inspectTikTok(urlStr);
      if (ttResult) return ttResult;
      throw new Error(
        'No pudimos obtener la vista previa de este enlace de TikTok. Verifica que el video sea público.'
      );
    }
    case 'Reddit': {
      const rdResult = await inspectReddit(urlStr);
      if (rdResult) return rdResult;
      throw new Error(
        'No encontramos medios públicos en esta publicación de Reddit o fue eliminada.'
      );
    }
    case 'Instagram':
      return inspectInstagram(urlStr);
    case 'Facebook':
      return inspectFacebook(urlStr);
    case 'Pornhub':
      return inspectPornhub(parsed);
    default:
      return inspectGenericOpenGraph(urlStr, platform);
  }
}

interface PlatformDownloadContext {
  jobId: string;
  jobDir: string;
  item: DirectDownloadItem;
  index: number;
  total: number;
  stem: string;
  mode: DownloadMode;
  quality: string;
  durationSeconds: number | null;
  updateJob: (patch: Partial<DownloadJob>) => void;
}

type PlatformDownloadHandler = (ctx: PlatformDownloadContext) => Promise<DownloadedFileInfo | null>;

function buildSavedFileInfo(
  jobId: string,
  filename: string,
  sizeBytes: number,
  mediaType: MediaType
): DownloadedFileInfo {
  const safeName = path.basename(filename);
  const relativePath = `${jobId}/${safeName}`;
  const encodedPath = `${jobId}/${encodeURIComponent(safeName)}`;
  return {
    filename: safeName,
    relative_path: relativePath,
    size_bytes: sizeBytes,
    media_type: mediaType,
    stream_url: `/api/media/${encodedPath}`,
    download_url: `/api/files/${encodedPath}`,
  };
}

async function runLocalOrStreamFfmpeg(
  args: string[],
  targetFile: string,
  durationSeconds: number | null,
  onProgress?: (pct: number) => void
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const ff = spawn('ffmpeg', args, { shell: false });
    let stderrTail = '';
    let lastActivityMs = Date.now();
    let lastFileSize = 0;
    let idleKilled = false;

    const idleTimer = setInterval(() => {
      try {
        if (fs.existsSync(targetFile)) {
          const sz = fs.statSync(targetFile).size;
          if (sz > lastFileSize) {
            lastFileSize = sz;
            lastActivityMs = Date.now();
          }
        }
      } catch {
        // Ignorar errores transitorios de stat
      }
      if (Date.now() - lastActivityMs > 180_000) {
        idleKilled = true;
        try {
          ff.kill('SIGKILL');
        } catch {
          // Ignorar
        }
      }
    }, 5000);

    ff.stderr.on('data', (chunk: Buffer) => {
      lastActivityMs = Date.now();
      const text = chunk.toString('utf-8');
      stderrTail = (stderrTail + text).slice(-2500);
      if (onProgress) {
        if (durationSeconds && durationSeconds > 0) {
          const timeMatch = text.match(/time=(\d{2}):(\d{2}):(\d{2}(?:\.\d+)?)/);
          if (timeMatch) {
            const secs =
              Number(timeMatch[1]) * 3600 +
              Number(timeMatch[2]) * 60 +
              Number(timeMatch[3]);
            const pct = Math.min(98, Math.max(5, Math.round((secs / durationSeconds) * 100)));
            onProgress(pct);
            return;
          }
        }
        const sizeMatch = text.match(/size=\s*(\d+)(kB|KiB|MB|MiB)/i);
        if (sizeMatch) {
          onProgress(50);
        }
      }
    });

    ff.on('error', (err) => {
      clearInterval(idleTimer);
      reject(new Error(`No se pudo iniciar ffmpeg: ${err.message}`));
    });

    ff.on('close', (code) => {
      clearInterval(idleTimer);
      if (code === 0 && fs.existsSync(targetFile) && fs.statSync(targetFile).size > 0) {
        resolve();
        return;
      }
      const tailClean = stderrTail.trim().split(/\r?\n/).slice(-4).join(' | ').slice(-360);
      if (idleKilled) {
        reject(new Error(`ffmpeg se detuvo por inactividad (180s sin avance). ${tailClean}`));
        return;
      }
      reject(
        new Error(
          `Error de ffmpeg (código ${code ?? 'desconocido'}): ${tailClean || 'archivo vacío o formato incompatible'}`
        )
      );
    });
  });
}

async function fetchWithHeaderTimeout(
  url: string,
  init: RequestInit,
  headerTimeoutMs = 25000
): Promise<globalThis.Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('Tiempo de espera agotado al conectar con el servidor.')), headerTimeoutMs);
  try {
    const res = await fetch(url, {
      ...init,
      signal: controller.signal,
    });
    clearTimeout(timer);
    return res;
  } catch (err) {
    clearTimeout(timer);
    throw err;
  }
}

async function pipeResponseWithIdleTimeout(options: {
  body: ReadableStream<Uint8Array>;
  destPath: string;
  append?: boolean;
  idleTimeoutMs?: number;
  startBytes?: number;
  totalBytesHint?: number;
  onProgress?: (downloadedBytes: number, totalBytes: number) => void;
}): Promise<number> {
  const {
    body,
    destPath,
    append = false,
    idleTimeoutMs = 45000,
    startBytes = 0,
    totalBytesHint = 0,
    onProgress,
  } = options;

  const reader = body.getReader();
  const out = fs.createWriteStream(destPath, { flags: append ? 'a' : 'w' });
  let written = 0;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let abortedForIdle = false;

  const resetIdle = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      abortedForIdle = true;
      void reader.cancel(new Error('La transferencia se detuvo sin recibir datos.'));
    }, idleTimeoutMs);
  };

  try {
    resetIdle();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      resetIdle();
      if (value && value.byteLength > 0) {
        const buf = Buffer.from(value);
        await new Promise<void>((resolve, reject) => {
          if (!out.write(buf)) {
            out.once('drain', resolve);
            out.once('error', reject);
          } else {
            resolve();
          }
        });
        written += buf.byteLength;
        const totalWritten = startBytes + written;
        onProgress?.(totalWritten, Math.max(totalWritten, totalBytesHint));
      }
    }

    if (abortedForIdle) {
      throw new Error('La transferencia se detuvo por inactividad de red.');
    }

    await new Promise<void>((resolve, reject) => {
      out.once('error', reject);
      out.end(() => resolve());
    });
    return written;
  } catch (err) {
    out.destroy();
    throw err;
  } finally {
    if (idleTimer) clearTimeout(idleTimer);
    try {
      reader.releaseLock();
    } catch {
      // Ignorar si ya fue liberado
    }
  }
}

async function downloadWithHttpRangeChunks(
  remoteUrl: string,
  destPath: string,
  userAgent: string,
  totalBytesHint?: number,
  onProgress?: (done: number, total: number) => void
): Promise<number> {
  const safeRemote = (await assertSafePublicUrl(remoteUrl)).toString();
  const baseHeaders: Record<string, string> = { 'User-Agent': userAgent };

  const chunkSize = 4 * 1024 * 1024;
  let totalBytes = typeof totalBytesHint === 'number' && totalBytesHint > 0 ? totalBytesHint : 0;

  if (totalBytes <= chunkSize && totalBytes > 0) {
    return downloadStreamToFile(safeRemote, destPath, baseHeaders, 45000, onProgress);
  }

  // Primer bloque para detectar soporte Range y longitud exacta
  const firstEnd = totalBytes > 0 ? Math.min(chunkSize - 1, totalBytes - 1) : chunkSize - 1;
  const firstRes = await fetchWithHeaderTimeout(
    safeRemote,
    {
      headers: { ...baseHeaders, Range: `bytes=0-${firstEnd}` },
      redirect: 'follow',
    },
    30000
  );

  if (firstRes.status === 200 && firstRes.body) {
    const contentLen = Number(firstRes.headers.get('content-length') || 0);
    await pipeResponseWithIdleTimeout({
      body: firstRes.body,
      destPath,
      append: false,
      idleTimeoutMs: 45000,
      startBytes: 0,
      totalBytesHint: Math.max(contentLen, totalBytes),
      onProgress,
    });
    const size = fs.statSync(destPath).size;
    if (size <= 0) throw new Error('Archivo descargado vacío.');
    return size;
  }

  if (firstRes.status !== 206) {
    throw new Error(`HTTP ${firstRes.status}`);
  }

  const contentRange = firstRes.headers.get('content-range') || '';
  const crMatch = contentRange.match(/bytes\s+\d+-\d+\/(\d+)/i);
  if (crMatch) {
    totalBytes = Number(crMatch[1]);
  }

  const firstBuf = Buffer.from(await firstRes.arrayBuffer());
  const out = fs.createWriteStream(destPath);
  try {
    await new Promise<void>((resolve, reject) => {
      out.write(firstBuf, (err) => (err ? reject(err) : resolve()));
    });

    let downloaded = firstBuf.length;
    onProgress?.(downloaded, Math.max(downloaded, totalBytes));

    if (!totalBytes || downloaded >= totalBytes) {
      await new Promise<void>((resolve) => out.end(resolve));
      return downloaded;
    }

    let offset = downloaded;
    while (offset < totalBytes) {
      const end = Math.min(offset + chunkSize - 1, totalBytes - 1);
      let chunkBuf: Buffer | null = null;
      let lastErr: Error | null = null;

      for (let attempt = 0; attempt < 5; attempt += 1) {
        try {
          const r = await fetchWithHeaderTimeout(
            safeRemote,
            {
              headers: { ...baseHeaders, Range: `bytes=${offset}-${end}` },
              redirect: 'follow',
            },
            30000
          );
          if (!r.ok && r.status !== 206) {
            throw new Error(`HTTP ${r.status}`);
          }
          chunkBuf = Buffer.from(await r.arrayBuffer());
          break;
        } catch (err) {
          lastErr = err instanceof Error ? err : new Error('Fallo de fragmento HTTP');
          await new Promise((res) => setTimeout(res, 350 * (attempt + 1)));
        }
      }

      if (!chunkBuf || chunkBuf.length === 0) {
        throw lastErr || new Error('No se pudo leer el fragmento del archivo.');
      }

      await new Promise<void>((resolve, reject) => {
        if (!out.write(chunkBuf!)) {
          out.once('drain', resolve);
          out.once('error', reject);
        } else {
          resolve();
        }
      });
      offset += chunkBuf.length;
      downloaded += chunkBuf.length;
      onProgress?.(downloaded, totalBytes);
    }

    await new Promise<void>((resolve) => out.end(resolve));
    return downloaded;
  } catch (err) {
    out.destroy();
    throw err;
  }
}

async function probeMediaCodecs(
  filePath: string
): Promise<{ videoCodec: string | null; audioCodec: string | null }> {
  return new Promise((resolve) => {
    const fp = spawn(
      'ffprobe',
      ['-v', 'error', '-show_entries', 'stream=codec_type,codec_name', '-of', 'json', filePath],
      { shell: false }
    );
    let out = '';
    fp.stdout.on('data', (chunk: Buffer) => {
      out += chunk.toString('utf-8');
    });
    fp.on('error', () => resolve({ videoCodec: null, audioCodec: null }));
    fp.on('close', (code) => {
      if (code !== 0) {
        resolve({ videoCodec: null, audioCodec: null });
        return;
      }
      try {
        const parsed = JSON.parse(out) as { streams?: Array<{ codec_type?: string; codec_name?: string }> };
        const streams = Array.isArray(parsed.streams) ? parsed.streams : [];
        const v = streams.find((s) => s.codec_type === 'video')?.codec_name?.toLowerCase() || null;
        const a = streams.find((s) => s.codec_type === 'audio')?.codec_name?.toLowerCase() || null;
        resolve({ videoCodec: v, audioCodec: a });
      } catch {
        resolve({ videoCodec: null, audioCodec: null });
      }
    });
  });
}

async function ensureBrowserPlayableMp4(
  inputPath: string,
  targetPath: string,
  durationSeconds: number | null,
  onProgress?: (pct: number) => void
): Promise<void> {
  const { videoCodec, audioCodec } = await probeMediaCodecs(inputPath);
  const videoCompatible = videoCodec === 'h264';
  const audioCompatible = !audioCodec || audioCodec === 'aac' || audioCodec === 'mp3';

  if (videoCompatible && audioCompatible) {
    await runLocalOrStreamFfmpeg(
      ['-y', '-i', inputPath, '-c', 'copy', '-movflags', '+faststart', targetPath],
      targetPath,
      durationSeconds,
      onProgress
    );
    return;
  }

  const ffArgs = ['-y', '-i', inputPath];
  if (videoCompatible) {
    ffArgs.push('-c:v', 'copy');
  } else {
    ffArgs.push('-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p');
  }
  if (audioCodec) {
    if (audioCompatible) {
      ffArgs.push('-c:a', 'copy');
    } else {
      ffArgs.push('-c:a', 'aac', '-b:a', '160k');
    }
  }
  ffArgs.push('-movflags', '+faststart', targetPath);

  await runLocalOrStreamFfmpeg(ffArgs, targetPath, durationSeconds, onProgress);
}

async function downloadStreamToFile(
  remoteUrl: string,
  destPath: string,
  headers: Record<string, string>,
  idleTimeoutMs = 45000,
  onProgress?: (done: number, total: number) => void
): Promise<number> {
  const safeRemote = (await assertSafePublicUrl(remoteUrl)).toString();
  let downloaded = 0;
  let totalExpected = 0;
  let lastError: Error | null = null;
  let stalledAttempts = 0;
  const maxStalledAttempts = 12;

  while (stalledAttempts < maxStalledAttempts) {
    const startOffset = downloaded;
    try {
      const reqHeaders: Record<string, string> = { ...headers };
      if (downloaded > 0) {
        reqHeaders.Range = `bytes=${downloaded}-`;
      }

      const resp = await fetchWithHeaderTimeout(
        safeRemote,
        { headers: reqHeaders, redirect: 'follow' },
        30000
      );

      if (downloaded > 0 && resp.status === 416) {
        break;
      }

      if ((!resp.ok && resp.status !== 206) || !resp.body) {
        throw new Error(`HTTP ${resp.status} desde ${new URL(safeRemote).hostname}`);
      }

      const ct = (resp.headers.get('content-type') || '').toLowerCase();
      if (ct.includes('text/html')) {
        throw new Error('La plataforma devolvió una página web HTML en lugar del archivo multimedia.');
      }

      const isAppend = downloaded > 0 && resp.status === 206;
      if (!isAppend) {
        downloaded = 0;
        const cl = Number(resp.headers.get('content-length') || 0);
        if (cl > 0) totalExpected = cl;
      } else {
        const cr = resp.headers.get('content-range') || '';
        const crMatch = cr.match(/bytes\s+\d+-\d+\/(\d+)/i);
        if (crMatch) totalExpected = Number(crMatch[1]);
      }

      const writtenNow = await pipeResponseWithIdleTimeout({
        body: resp.body,
        destPath,
        append: isAppend,
        idleTimeoutMs,
        startBytes: downloaded,
        totalBytesHint: totalExpected,
        onProgress,
      });

      downloaded += writtenNow;
      if (!totalExpected || downloaded >= totalExpected) {
        break;
      }
      if (writtenNow >= 262_144) {
        stalledAttempts = 0;
      } else {
        stalledAttempts += 1;
      }
    } catch (err) {
      const rawErr = err instanceof Error ? err : new Error('Interrupción durante la descarga.');
      if (fs.existsSync(destPath)) {
        downloaded = fs.statSync(destPath).size;
      }
      const advancedBytes = downloaded - startOffset;
      const doneMb = (downloaded / (1024 * 1024)).toFixed(1);
      const totalSuffix = totalExpected > 0 ? ` de ${(totalExpected / (1024 * 1024)).toFixed(1)} MB` : '';
      lastError = new Error(`Error tras ${doneMb} MB${totalSuffix}: ${rawErr.message}`);
      if (/HTTP (?:400|401|403|404|410)/.test(rawErr.message) || rawErr.message.includes('HTML')) {
        throw lastError;
      }
      if (advancedBytes >= 262_144) {
        stalledAttempts = 0;
      } else {
        stalledAttempts += 1;
      }
      await new Promise((res) => setTimeout(res, Math.min(4000, 400 * stalledAttempts)));
    }
  }

  const size = fs.existsSync(destPath) ? fs.statSync(destPath).size : 0;
  if (size <= 0 || (totalExpected > 0 && size < totalExpected && lastError)) {
    throw lastError || new Error('El archivo descargado quedó incompleto o vacío.');
  }
  return size;
}

async function resolveHlsMediaPlaylist(
  masterOrMediaUrl: string,
  headers: Record<string, string>
): Promise<{
  playlistUrl: string;
  playlistText: string;
  audioPlaylistUrl?: string;
  audioPlaylistText?: string;
}> {
  const safeUrl = (await assertSafePublicUrl(masterOrMediaUrl)).toString();
  const res = await fetchWithHeaderTimeout(safeUrl, { headers }, 25000);
  if (!res.ok) {
    throw new Error(`No se pudo abrir el flujo HLS (HTTP ${res.status}).`);
  }
  const text = await res.text();
  const resolvedBase = res.url || safeUrl;

  if (text.includes('#EXT-X-STREAM-INF')) {
    const lines = text.split(/\r?\n/);
    const audioGroups = new Map<string, string>();
    let defaultAudioUrl: string | undefined;

    for (const rawLine of lines) {
      const trimmed = rawLine.trim();
      if (trimmed.startsWith('#EXT-X-MEDIA:') && /TYPE=AUDIO/i.test(trimmed)) {
        const uriMatch = trimmed.match(/URI="([^"]+)"/i);
        const groupMatch = trimmed.match(/GROUP-ID="([^"]+)"/i);
        if (uriMatch?.[1]) {
          const absAudio = new URL(uriMatch[1], resolvedBase).toString();
          if (groupMatch?.[1]) {
            audioGroups.set(groupMatch[1], absAudio);
          }
          if (!defaultAudioUrl || /DEFAULT=YES/i.test(trimmed)) {
            defaultAudioUrl = absAudio;
          }
        }
      }
    }

    let bestUrl: string | null = null;
    let bestGroupId: string | undefined;
    let bestBandwidth = -1;
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i].trim();
      if (line.startsWith('#EXT-X-STREAM-INF')) {
        const bw = Number(line.match(/BANDWIDTH=(\d+)/i)?.[1] || 0);
        const audioGroupMatch = line.match(/AUDIO="([^"]+)"/i);
        for (let j = i + 1; j < lines.length; j += 1) {
          const nextLine = lines[j].trim();
          if (nextLine && !nextLine.startsWith('#')) {
            if (bw >= bestBandwidth) {
              bestBandwidth = bw;
              bestUrl = new URL(nextLine, resolvedBase).toString();
              bestGroupId = audioGroupMatch?.[1];
            }
            break;
          }
        }
      }
    }

    if (bestUrl) {
      const resolvedVideo = await resolveHlsMediaPlaylist(bestUrl, headers);
      const selectedAudioUrl = (bestGroupId ? audioGroups.get(bestGroupId) : undefined) || defaultAudioUrl;
      if (selectedAudioUrl && selectedAudioUrl !== resolvedVideo.playlistUrl) {
        const audioRes = await resolveHlsMediaPlaylist(selectedAudioUrl, headers).catch(() => null);
        if (audioRes) {
          return {
            ...resolvedVideo,
            audioPlaylistUrl: audioRes.playlistUrl,
            audioPlaylistText: audioRes.playlistText,
          };
        }
      }
      return resolvedVideo;
    }
  }

  return { playlistUrl: resolvedBase, playlistText: text };
}

async function downloadHlsWithConcurrentSegments(options: {
  hlsUrl: string;
  targetFile: string;
  workDir: string;
  referer?: string;
  userAgent?: string;
  isAudio: boolean;
  durationSeconds: number | null;
  onProgress: (pct: number, msg: string) => void;
}): Promise<void> {
  const { hlsUrl, targetFile, workDir, referer, userAgent, isAudio, durationSeconds, onProgress } = options;
  const ua = userAgent || BROWSER_UA;
  const headers: Record<string, string> = { 'User-Agent': ua };
  if (referer) {
    const safeRef = await assertSafePublicUrl(referer);
    headers.Referer = `${safeRef.origin}/`;
    headers.Origin = safeRef.origin;
  }

  fs.mkdirSync(workDir, { recursive: true });
  try {
    const {
      playlistUrl,
      playlistText,
      audioPlaylistUrl,
      audioPlaylistText,
    } = await resolveHlsMediaPlaylist(hlsUrl, headers);

    const downloadTasks: Array<{ url: string; localName: string }> = [];

    const parseMediaPlaylist = (baseUrl: string, text: string, prefix: string): { lines: string[]; segCount: number } => {
      const localLines: string[] = [];
      let segCount = 0;
      for (const rawLine of text.split(/\r?\n/)) {
        const trimmed = rawLine.trim();
        if (!trimmed) {
          localLines.push(rawLine);
          continue;
        }
        if (trimmed.startsWith('#')) {
          if (/URI="([^"]+)"/i.test(trimmed)) {
            const rewritten = rawLine.replace(/URI="([^"]+)"/gi, (_m, rawUri) => {
              const absUri = new URL(rawUri, baseUrl).toString();
              const extMatch = new URL(absUri).pathname.match(/\.(mp4|m4s|key|bin)$/i);
              const localName = `${prefix}_aux_${downloadTasks.length}${extMatch ? extMatch[0] : '.bin'}`;
              downloadTasks.push({ url: absUri, localName });
              return `URI="${localName}"`;
            });
            localLines.push(rewritten);
          } else {
            localLines.push(rawLine);
          }
          continue;
        }
        const segAbsUrl = new URL(trimmed, baseUrl).toString();
        const segExtMatch = new URL(segAbsUrl).pathname.match(/\.(ts|m4s|mp4|aac|mp3)$/i);
        const localSegName = `${prefix}_seg_${String(segCount).padStart(5, '0')}${segExtMatch ? segExtMatch[0] : '.ts'}`;
        segCount += 1;
        downloadTasks.push({ url: segAbsUrl, localName: localSegName });
        localLines.push(localSegName);
      }
      return { lines: localLines, segCount };
    };

    const parsedVideo =
      isAudio && audioPlaylistUrl && audioPlaylistText
        ? null
        : parseMediaPlaylist(playlistUrl, playlistText, 'v');
    const parsedAudio =
      audioPlaylistUrl && audioPlaylistText
        ? parseMediaPlaylist(audioPlaylistUrl, audioPlaylistText, 'a')
        : null;

    if ((parsedVideo ? parsedVideo.segCount : 0) === 0 && (parsedAudio ? parsedAudio.segCount : 0) === 0) {
      throw new Error('La lista HLS no contiene segmentos multimedia válidos.');
    }

    const totalTasks = downloadTasks.length;
    let completedTasks = 0;
    let nextIdx = 0;
    const concurrency = Math.min(5, totalTasks);

    const downloadOne = async (task: { url: string; localName: string }) => {
      const safeSegUrl = (await assertSafePublicUrl(task.url)).toString();
      const dest = path.join(workDir, task.localName);
      let lastErr: Error | null = null;
      for (let attempt = 0; attempt < 5; attempt += 1) {
        try {
          const res = await fetchWithHeaderTimeout(safeSegUrl, { headers }, 25000);
          if (res.status === 403 || res.status === 404 || res.status === 410) {
            throw new Error(`HTTP ${res.status}`);
          }
          if (!res.ok || !res.body) {
            throw new Error(`HTTP ${res.status}`);
          }
          await pipeResponseWithIdleTimeout({
            body: res.body,
            destPath: dest,
            append: false,
            idleTimeoutMs: 35000,
          });
          return;
        } catch (err) {
          lastErr = err instanceof Error ? err : new Error('Fallo descargando segmento');
          if (/HTTP (?:403|404|410)/.test(lastErr.message)) {
            throw lastErr;
          }
          await new Promise((r) => setTimeout(r, 350 * (attempt + 1)));
        }
      }
      throw lastErr || new Error('Fallo descargando segmento HLS.');
    };

    const worker = async () => {
      while (true) {
        const current = nextIdx;
        nextIdx += 1;
        if (current >= totalTasks) return;
        await downloadOne(downloadTasks[current]);
        completedTasks += 1;
        const pct = Math.min(86, Math.max(15, Math.round(15 + (completedTasks / totalTasks) * 71)));
        onProgress(pct, `Descargando fragmentos (${completedTasks}/${totalTasks})...`);
      }
    };

    await Promise.all(Array.from({ length: concurrency }, () => worker()));

    const localVideoM3u8 = parsedVideo ? path.join(workDir, 'local_video.m3u8') : null;
    if (localVideoM3u8 && parsedVideo) {
      fs.writeFileSync(localVideoM3u8, parsedVideo.lines.join('\n'), 'utf-8');
    }

    const localAudioM3u8 = parsedAudio ? path.join(workDir, 'local_audio.m3u8') : null;
    if (localAudioM3u8 && parsedAudio) {
      fs.writeFileSync(localAudioM3u8, parsedAudio.lines.join('\n'), 'utf-8');
    }

    onProgress(88, isAudio ? 'Convirtiendo pista a MP3...' : 'Ensamblando video MP4 compatible...');

    if (isAudio) {
      const audioSrcM3u8 = localAudioM3u8 || localVideoM3u8!;
      await runLocalOrStreamFfmpeg(
        ['-y', '-allowed_extensions', 'ALL', '-i', audioSrcM3u8, '-vn', '-c:a', 'libmp3lame', '-q:a', '2', targetFile],
        targetFile,
        durationSeconds,
        (ffPct) => onProgress(Math.min(99, Math.max(88, Math.round(88 + ffPct * 0.11))), 'Convirtiendo pista a MP3...')
      );
      return;
    }

    const tmpMuxed = path.join(workDir, 'muxed.mp4');
    const muxArgs = localAudioM3u8 && localVideoM3u8
      ? [
          '-y',
          '-allowed_extensions',
          'ALL',
          '-i',
          localVideoM3u8,
          '-allowed_extensions',
          'ALL',
          '-i',
          localAudioM3u8,
          '-map',
          '0:v:0',
          '-map',
          '1:a:0',
          '-c',
          'copy',
          '-movflags',
          '+faststart',
          tmpMuxed,
        ]
      : ['-y', '-allowed_extensions', 'ALL', '-i', localVideoM3u8!, '-c', 'copy', '-movflags', '+faststart', tmpMuxed];

    await runLocalOrStreamFfmpeg(muxArgs, tmpMuxed, durationSeconds);
    await ensureBrowserPlayableMp4(tmpMuxed, targetFile, durationSeconds, (ffPct) => {
      onProgress(Math.min(99, Math.max(90, Math.round(90 + ffPct * 0.09))), 'Optimizando video compatible...');
    });
  } finally {
    if (fs.existsSync(workDir)) {
      fs.rmSync(workDir, { recursive: true, force: true });
    }
  }
}

async function downloadYouTubeJobItem(ctx: PlatformDownloadContext): Promise<DownloadedFileInfo> {
  const { jobId, jobDir, item, index, stem, mode, quality, durationSeconds, updateJob } = ctx;
  const targetQualityNum = quality === 'best' ? 9999 : Number(quality) || 9999;
  const variants = item.qualityVariants?.length
    ? item.qualityVariants
    : [{ quality: 0, url: item.url, audioUrl: item.audioUrl, contentLength: item.contentLength, audioContentLength: item.audioContentLength }];

  const chosen =
    quality === 'best'
      ? variants.find((v) => v.codec === 'avc1') || variants[0]
      : variants.find((v) => v.quality <= targetQualityNum && v.codec === 'avc1') ||
        variants.find((v) => v.quality <= targetQualityNum) ||
        variants[variants.length - 1];

  const ua = item.userAgent || ANDROID_VR_160_UA;
  const isAudio = mode === 'audio';
  const outExt = isAudio ? '.mp3' : '.mp4';
  const filename = `${stem}_${index + 1}${outExt}`;
  const targetFile = resolveSafeDownloadFile(jobId, filename);
  const tmpVideo = path.join(jobDir, `.yt_vid_${index}_${Date.now()}.mp4`);
  const tmpAudio = path.join(jobDir, `.yt_aud_${index}_${Date.now()}.m4a`);
  const tmpMux = path.join(jobDir, `.yt_mux_${index}_${Date.now()}.mp4`);

  try {
    if (isAudio) {
      const audioSrc = chosen.audioUrl || item.audioUrl || chosen.url;
      updateJob({ progress_percent: 20, status_message: 'Descargando pista de audio...' });
      await downloadWithHttpRangeChunks(
        audioSrc,
        tmpAudio,
        ua,
        chosen.audioContentLength || item.audioContentLength,
        (done, total) => {
          const pct = Math.min(78, Math.max(20, Math.round(20 + (done / total) * 58)));
          updateJob({ progress_percent: pct, status_message: `Descargando audio (${pct}%)...` });
        }
      );
      updateJob({ progress_percent: 85, status_message: 'Convirtiendo a MP3...' });
      await runLocalOrStreamFfmpeg(
        ['-y', '-i', tmpAudio, '-vn', '-c:a', 'libmp3lame', '-q:a', '2', targetFile],
        targetFile,
        null
      );
      return buildSavedFileInfo(jobId, filename, fs.statSync(targetFile).size, 'audio');
    }

    if (item.kind === 'av-merge' && (chosen.audioUrl || item.audioUrl)) {
      const audioSrc = chosen.audioUrl || item.audioUrl!;
      let vDone = 0;
      let aDone = 0;
      let vTotal = chosen.contentLength || 1;
      let aTotal = chosen.audioContentLength || 1;

      const reportCombinedProgress = () => {
        const ratio = Math.min(1, (vDone + aDone) / Math.max(1, vTotal + aTotal));
        const pct = Math.min(86, Math.max(18, Math.round(18 + ratio * 68)));
        updateJob({ progress_percent: pct, status_message: `Descargando YouTube (${pct}%)...` });
      };

      updateJob({ progress_percent: 18, status_message: 'Descargando video y audio de YouTube...' });

      try {
        await Promise.all([
          downloadWithHttpRangeChunks(chosen.url, tmpVideo, ua, chosen.contentLength, (d, t) => {
            vDone = d;
            vTotal = t;
            reportCombinedProgress();
          }),
          downloadWithHttpRangeChunks(audioSrc, tmpAudio, ua, chosen.audioContentLength || item.audioContentLength, (d, t) => {
            aDone = d;
            aTotal = t;
            reportCombinedProgress();
          }),
        ]);

        updateJob({ progress_percent: 90, status_message: 'Combinando video y audio en MP4...' });
        await runLocalOrStreamFfmpeg(
          ['-y', '-i', tmpVideo, '-i', tmpAudio, '-map', '0:v:0', '-map', '1:a:0', '-c', 'copy', '-movflags', '+faststart', tmpMux],
          tmpMux,
          null
        );
        await ensureBrowserPlayableMp4(tmpMux, targetFile, durationSeconds);
        return buildSavedFileInfo(jobId, filename, fs.statSync(targetFile).size, 'video');
      } catch (mergeErr) {
        if (!item.progressiveFallbackUrl) {
          throw mergeErr;
        }
        updateJob({ progress_percent: 45, status_message: 'Cambiando a flujo MP4 directo de respaldo...' });
        await downloadWithHttpRangeChunks(item.progressiveFallbackUrl, tmpMux, ua, undefined, (d, t) => {
          const pct = Math.min(92, Math.max(45, Math.round(45 + (d / t) * 47)));
          updateJob({ progress_percent: pct, status_message: `Descargando respaldo MP4 (${pct}%)...` });
        });
        await ensureBrowserPlayableMp4(tmpMux, targetFile, durationSeconds);
        return buildSavedFileInfo(jobId, filename, fs.statSync(targetFile).size, 'video');
      }
    }

    updateJob({ progress_percent: 25, status_message: 'Descargando video de YouTube...' });
    await downloadWithHttpRangeChunks(chosen.url, tmpMux, ua, chosen.contentLength || item.contentLength, (d, t) => {
      const pct = Math.min(90, Math.max(25, Math.round(25 + (d / t) * 65)));
      updateJob({ progress_percent: pct, status_message: `Descargando YouTube (${pct}%)...` });
    });
    await ensureBrowserPlayableMp4(tmpMux, targetFile, durationSeconds);
    return buildSavedFileInfo(jobId, filename, fs.statSync(targetFile).size, 'video');
  } finally {
    if (fs.existsSync(tmpVideo)) fs.rmSync(tmpVideo, { force: true });
    if (fs.existsSync(tmpAudio)) fs.rmSync(tmpAudio, { force: true });
    if (fs.existsSync(tmpMux)) fs.rmSync(tmpMux, { force: true });
  }
}

async function downloadInstagramJobItem(ctx: PlatformDownloadContext): Promise<DownloadedFileInfo | null> {
  const { jobId, jobDir, item, index, total, stem, mode, durationSeconds, updateJob } = ctx;
  const basePct = Math.round(18 + (index / total) * 62);
  const spanPct = Math.max(8, Math.round(62 / total));
  updateJob({
    progress_percent: basePct,
    status_message: `Descargando de Instagram (${index + 1} de ${total})...`,
  });

  const safeRemote = await assertSafePublicUrl(item.url);
  if (mode === 'audio' && item.mediaType === 'video') {
    const filename = `${stem}_${index + 1}.mp3`;
    const targetFile = resolveSafeDownloadFile(jobId, filename);
    const refOrigin = item.referer ? new URL(item.referer).origin : 'https://www.instagram.com';
    const headerLines = `Referer: ${refOrigin}/\r\nOrigin: ${refOrigin}\r\n`;
    await runLocalOrStreamFfmpeg(
      ['-y', '-user_agent', BROWSER_UA, '-headers', headerLines, '-i', safeRemote.toString(), '-vn', '-c:a', 'libmp3lame', '-q:a', '2', targetFile],
      targetFile,
      durationSeconds,
      (ffPct) => updateJob({ progress_percent: Math.min(98, Math.max(30, ffPct)), status_message: 'Convirtiendo audio a MP3...' })
    );
    return buildSavedFileInfo(jobId, filename, fs.statSync(targetFile).size, 'audio');
  }

  const filename = `${stem}_${index + 1}${item.ext}`;
  const targetFile = resolveSafeDownloadFile(jobId, filename);
  const tmpRaw = path.join(jobDir, `.ig_raw_${index}_${Date.now()}${item.ext}`);

  try {
    const headerCandidates: Array<Record<string, string>> = [
      { 'User-Agent': BROWSER_UA, Referer: item.referer || 'https://www.instagram.com/' },
      { 'User-Agent': CRAWLER_UA },
      { 'User-Agent': DISCORD_UA },
    ];

    let saved = false;
    let lastAttemptError: unknown = null;
    for (const hdrs of headerCandidates) {
      try {
        await downloadStreamToFile(safeRemote.toString(), tmpRaw, hdrs, 45000, (done, totalBytes) => {
          if (totalBytes > 0) {
            const pct = Math.min(82, Math.round(basePct + (done / totalBytes) * spanPct));
            updateJob({
              progress_percent: pct,
              status_message: `Descargando de Instagram (${index + 1} de ${total}) · ${pct}%...`,
            });
          }
        });
        saved = true;
        break;
      } catch (attemptErr) {
        lastAttemptError = attemptErr;
      }
    }
    if (!saved) {
      throw lastAttemptError instanceof Error
        ? lastAttemptError
        : new Error('Instagram rechazó la descarga directa del archivo.');
    }

    if (item.mediaType === 'video') {
      updateJob({ progress_percent: 85, status_message: 'Optimizando video compatible...' });
      await ensureBrowserPlayableMp4(tmpRaw, targetFile, durationSeconds, (ffPct) => {
        updateJob({
          progress_percent: Math.min(99, Math.max(85, Math.round(85 + ffPct * 0.14))),
          status_message: 'Optimizando video compatible...',
        });
      });
    } else {
      fs.renameSync(tmpRaw, targetFile);
    }

    return buildSavedFileInfo(jobId, filename, fs.statSync(targetFile).size, item.mediaType);
  } finally {
    if (fs.existsSync(tmpRaw)) fs.rmSync(tmpRaw, { force: true });
  }
}

async function downloadFacebookJobItem(ctx: PlatformDownloadContext): Promise<DownloadedFileInfo | null> {
  const { jobId, jobDir, item, index, stem, mode, quality, durationSeconds, updateJob } = ctx;
  const targetQualityNum = quality === 'best' ? 9999 : Number(quality) || 9999;
  const variants = item.qualityVariants?.length ? item.qualityVariants : null;
  const chosenDirect = variants
    ? variants.find((v) => v.quality <= targetQualityNum) || variants[variants.length - 1]
    : null;
  const targetUrl = chosenDirect?.url || item.url;
  const refUrl = item.referer || 'https://www.facebook.com/';

  if (mode === 'audio' && item.mediaType === 'video') {
    const filename = `${stem}_${index + 1}.mp3`;
    const targetFile = resolveSafeDownloadFile(jobId, filename);
    const headerLines = `Referer: ${refUrl}\r\nOrigin: https://www.facebook.com\r\n`;
    updateJob({ progress_percent: 35, status_message: 'Extrayendo audio de Facebook...' });
    await runLocalOrStreamFfmpeg(
      ['-y', '-user_agent', BROWSER_UA, '-headers', headerLines, '-i', targetUrl, '-vn', '-c:a', 'libmp3lame', '-q:a', '2', targetFile],
      targetFile,
      durationSeconds,
      (ffPct) => updateJob({ progress_percent: Math.min(98, Math.max(35, ffPct)), status_message: 'Extrayendo audio de Facebook...' })
    );
    return buildSavedFileInfo(jobId, filename, fs.statSync(targetFile).size, 'audio');
  }

  const filename = `${stem}_${index + 1}${item.ext}`;
  const targetFile = resolveSafeDownloadFile(jobId, filename);
  const tmpRaw = path.join(jobDir, `.fb_raw_${index}_${Date.now()}${item.ext}`);

  try {
    updateJob({
      progress_percent: 20,
      status_message: 'Descargando de Facebook...',
    });
    const headerAttempts: Array<Record<string, string>> = [
      { 'User-Agent': BROWSER_UA, Referer: refUrl },
      { 'User-Agent': BROWSER_UA },
    ];
    let fetched = false;
    let lastAttemptError: unknown = null;
    for (const hdrs of headerAttempts) {
      try {
        await downloadStreamToFile(targetUrl, tmpRaw, hdrs, 45000, (done, totalBytes) => {
          if (totalBytes > 0) {
            const pct = Math.min(82, Math.max(20, Math.round(20 + (done / totalBytes) * 62)));
            updateJob({ progress_percent: pct, status_message: `Descargando de Facebook (${pct}%)...` });
          }
        });
        fetched = true;
        break;
      } catch (attemptErr) {
        lastAttemptError = attemptErr;
      }
    }
    if (!fetched) {
      throw lastAttemptError instanceof Error
        ? lastAttemptError
        : new Error('Facebook rechazó la descarga directa del archivo.');
    }

    if (item.mediaType === 'video') {
      updateJob({ progress_percent: 85, status_message: 'Optimizando video para reproducción web...' });
      await ensureBrowserPlayableMp4(tmpRaw, targetFile, durationSeconds, (ffPct) => {
        updateJob({
          progress_percent: Math.min(99, Math.max(85, Math.round(85 + ffPct * 0.14))),
          status_message: 'Optimizando video para reproducción web...',
        });
      });
    } else {
      fs.renameSync(tmpRaw, targetFile);
    }

    return buildSavedFileInfo(jobId, filename, fs.statSync(targetFile).size, item.mediaType);
  } finally {
    if (fs.existsSync(tmpRaw)) fs.rmSync(tmpRaw, { force: true });
  }
}

async function downloadPornhubJobItem(ctx: PlatformDownloadContext): Promise<DownloadedFileInfo | null> {
  const { jobId, jobDir, item, index, stem, mode, quality, durationSeconds, updateJob } = ctx;
  const targetQualityNum = quality === 'best' ? 9999 : Number(quality) || 9999;
  const variants = item.qualityVariants?.length
    ? item.qualityVariants
    : [{ quality: 0, url: item.url }];
  const chosen =
    variants.find((v) => v.quality <= targetQualityNum) || variants[variants.length - 1];

  const isAudio = mode === 'audio';
  const filename = `${stem}_${index + 1}${isAudio ? '.mp3' : '.mp4'}`;
  const targetFile = resolveSafeDownloadFile(jobId, filename);
  const ref = item.referer || 'https://www.pornhub.com/';

  if (item.kind !== 'hls') {
    const tmpRaw = path.join(jobDir, `.ph_raw_${index}_${Date.now()}.mp4`);
    try {
      updateJob({ progress_percent: 20, status_message: 'Descargando video directo...' });
      await downloadStreamToFile(
        chosen.url,
        tmpRaw,
        { 'User-Agent': BROWSER_UA, Referer: ref },
        60000,
        (done, totalBytes) => {
          if (totalBytes > 0) {
            const pct = Math.min(82, Math.max(20, Math.round(20 + (done / totalBytes) * 62)));
            updateJob({ progress_percent: pct, status_message: `Descargando video (${pct}%)...` });
          }
        }
      );
      if (isAudio) {
        updateJob({ progress_percent: 85, status_message: 'Convirtiendo a MP3...' });
        await runLocalOrStreamFfmpeg(
          ['-y', '-i', tmpRaw, '-vn', '-c:a', 'libmp3lame', '-q:a', '2', targetFile],
          targetFile,
          durationSeconds,
          (ffPct) => updateJob({ progress_percent: Math.min(99, Math.max(85, Math.round(85 + ffPct * 0.14))), status_message: 'Convirtiendo a MP3...' })
        );
        return buildSavedFileInfo(jobId, filename, fs.statSync(targetFile).size, 'audio');
      }
      updateJob({ progress_percent: 85, status_message: 'Optimizando video compatible...' });
      await ensureBrowserPlayableMp4(tmpRaw, targetFile, durationSeconds, (ffPct) => {
        updateJob({
          progress_percent: Math.min(99, Math.max(85, Math.round(85 + ffPct * 0.14))),
          status_message: 'Optimizando video compatible...',
        });
      });
      return buildSavedFileInfo(jobId, filename, fs.statSync(targetFile).size, 'video');
    } finally {
      if (fs.existsSync(tmpRaw)) fs.rmSync(tmpRaw, { force: true });
    }
  }

  const candidateList = [chosen, ...variants.filter((v) => v.url !== chosen.url)];
  let lastError: unknown = null;

  for (let vIdx = 0; vIdx < candidateList.length; vIdx += 1) {
    const variant = candidateList[vIdx];
    const workDir = path.join(jobDir, `.ph_hls_${index}_${vIdx}_${Date.now()}`);
    try {
      await downloadHlsWithConcurrentSegments({
        hlsUrl: variant.url,
        targetFile,
        workDir,
        referer: ref,
        userAgent: BROWSER_UA,
        isAudio,
        durationSeconds,
        onProgress: (pct, msg) => updateJob({ progress_percent: pct, status_message: msg }),
      });
      return buildSavedFileInfo(jobId, filename, fs.statSync(targetFile).size, isAudio ? 'audio' : 'video');
    } catch (err) {
      lastError = err;
    }
  }

  throw lastError instanceof Error ? lastError : new Error('No se pudo completar la descarga HLS.');
}

async function downloadTikTokJobItem(ctx: PlatformDownloadContext): Promise<DownloadedFileInfo | null> {
  const { jobId, jobDir, item, index, total, stem, mode, quality, durationSeconds, updateJob } = ctx;
  const targetQualityNum = quality === 'best' ? 9999 : Number(quality) || 9999;
  const variants = item.qualityVariants?.length ? item.qualityVariants : null;

  if (mode === 'audio' && (item.audioUrl || item.mediaType === 'video')) {
    const filename = `${stem}_${index + 1}.mp3`;
    const targetFile = resolveSafeDownloadFile(jobId, filename);
    const audioSource = item.audioUrl || item.url;
    updateJob({ progress_percent: 40, status_message: 'Extrayendo audio de TikTok...' });
    await runLocalOrStreamFfmpeg(
      ['-y', '-user_agent', BROWSER_UA, '-i', audioSource, '-vn', '-c:a', 'libmp3lame', '-q:a', '2', targetFile],
      targetFile,
      durationSeconds,
      (ffPct) => updateJob({ progress_percent: Math.min(98, Math.max(40, ffPct)), status_message: 'Extrayendo audio de TikTok...' })
    );
    return buildSavedFileInfo(jobId, filename, fs.statSync(targetFile).size, 'audio');
  }

  const filename = `${stem}_${index + 1}${item.ext}`;
  const targetFile = resolveSafeDownloadFile(jobId, filename);

  if (item.mediaType === 'image') {
    updateJob({
      progress_percent: Math.round(30 + ((index + 1) / total) * 60),
      status_message: `Guardando imagen de TikTok (${index + 1} de ${total})...`,
    });
    await downloadStreamToFile(item.url, targetFile, { 'User-Agent': BROWSER_UA });
    return buildSavedFileInfo(jobId, filename, fs.statSync(targetFile).size, 'image');
  }

  const chosenVariant = variants
    ? variants.find((v) => v.quality <= targetQualityNum) || variants[variants.length - 1]
    : null;
  const candidateUrls = [
    ...new Set([chosenVariant?.url, ...(variants?.map((v) => v.url) || []), item.url].filter((u): u is string => Boolean(u))),
  ];

  const tmpRaw = path.join(jobDir, `.tt_raw_${index}_${Date.now()}.mp4`);
  try {
    updateJob({ progress_percent: 20, status_message: 'Descargando video de TikTok...' });
    let fetched = false;
    let lastAttemptError: unknown = null;
    for (const candidateUrl of candidateUrls) {
      try {
        await downloadStreamToFile(candidateUrl, tmpRaw, { 'User-Agent': BROWSER_UA }, 45000, (done, totalBytes) => {
          if (totalBytes > 0) {
            const pct = Math.min(68, Math.max(20, Math.round(20 + (done / totalBytes) * 48)));
            updateJob({ progress_percent: pct, status_message: `Descargando video de TikTok (${pct}%)...` });
          }
        });
        fetched = true;
        break;
      } catch (attemptErr) {
        lastAttemptError = attemptErr;
      }
    }
    if (!fetched) {
      throw lastAttemptError instanceof Error
        ? lastAttemptError
        : new Error('TikTok rechazó la descarga en todas las variantes disponibles.');
    }

    updateJob({ progress_percent: 70, status_message: 'Asegurando formato universal H.264...' });
    await ensureBrowserPlayableMp4(tmpRaw, targetFile, durationSeconds, (pct) => {
      const scaled = Math.min(99, Math.max(70, Math.round(70 + pct * 0.29)));
      updateJob({ progress_percent: scaled, status_message: `Optimizando TikTok (${scaled}%)...` });
    });
    return buildSavedFileInfo(jobId, filename, fs.statSync(targetFile).size, 'video');
  } finally {
    if (fs.existsSync(tmpRaw)) fs.rmSync(tmpRaw, { force: true });
  }
}

async function downloadXTwitterJobItem(ctx: PlatformDownloadContext): Promise<DownloadedFileInfo | null> {
  const { jobId, jobDir, item, index, total, stem, mode, quality, durationSeconds, updateJob } = ctx;
  const targetQualityNum = quality === 'best' ? 9999 : Number(quality) || 9999;
  const variants = item.qualityVariants?.length ? item.qualityVariants : null;
  const chosenVariant = variants
    ? variants.find((v) => v.quality <= targetQualityNum) || variants[variants.length - 1]
    : null;
  const targetUrl = chosenVariant?.url || item.url;

  if (mode === 'audio' && item.mediaType === 'video') {
    const filename = `${stem}_${index + 1}.mp3`;
    const targetFile = resolveSafeDownloadFile(jobId, filename);
    updateJob({ progress_percent: 45, status_message: 'Extrayendo audio de X...' });
    await runLocalOrStreamFfmpeg(
      ['-y', '-user_agent', BROWSER_UA, '-i', targetUrl, '-vn', '-c:a', 'libmp3lame', '-q:a', '2', targetFile],
      targetFile,
      durationSeconds,
      (ffPct) => updateJob({ progress_percent: Math.min(98, Math.max(45, ffPct)), status_message: 'Extrayendo audio de X...' })
    );
    return buildSavedFileInfo(jobId, filename, fs.statSync(targetFile).size, 'audio');
  }

  const filename = `${stem}_${index + 1}${item.ext}`;
  const targetFile = resolveSafeDownloadFile(jobId, filename);
  if (item.mediaType === 'image') {
    updateJob({
      progress_percent: Math.round(30 + ((index + 1) / total) * 60),
      status_message: `Guardando imagen de X (${index + 1} de ${total})...`,
    });
    await downloadStreamToFile(targetUrl, targetFile, { 'User-Agent': BROWSER_UA });
    return buildSavedFileInfo(jobId, filename, fs.statSync(targetFile).size, 'image');
  }

  const tmpRaw = path.join(jobDir, `.x_raw_${index}_${Date.now()}.mp4`);
  const tryHlsFallback = async (): Promise<DownloadedFileInfo> => {
    const hlsFilename = `${stem}_${index + 1}.mp4`;
    const workDir = path.join(jobDir, `.x_hls_${index}_${Date.now()}`);
    await downloadHlsWithConcurrentSegments({
      hlsUrl: item.hlsFallbackUrl!,
      targetFile,
      workDir,
      referer: 'https://x.com/',
      userAgent: BROWSER_UA,
      isAudio: false,
      durationSeconds,
      onProgress: (pct, msg) => updateJob({ progress_percent: pct, status_message: msg }),
    });
    return buildSavedFileInfo(jobId, hlsFilename, fs.statSync(targetFile).size, 'video');
  };

  let preferHlsEarly = false;
  if (item.hlsFallbackUrl) {
    try {
      const headRes = await fetchWithHeaderTimeout(targetUrl, { method: 'HEAD', headers: { 'User-Agent': BROWSER_UA } }, 8000);
      const cl = Number(headRes.headers.get('content-length') || 0);
      if (cl > 950_000_000) {
        preferHlsEarly = true;
      }
    } catch {
      // Continuar con descarga directa si HEAD no responde
    }
  }

  if (preferHlsEarly && item.hlsFallbackUrl) {
    updateJob({ progress_percent: 18, status_message: 'Video grande de X: descargando segmentos HLS estables...' });
    return tryHlsFallback();
  }

  try {
    updateJob({ progress_percent: 20, status_message: 'Descargando video de X...' });
    try {
      await downloadStreamToFile(targetUrl, tmpRaw, { 'User-Agent': BROWSER_UA }, 45000, (done, totalBytes) => {
        if (totalBytes > 0) {
          const pct = Math.min(82, Math.max(20, Math.round(20 + (done / totalBytes) * 62)));
          updateJob({ progress_percent: pct, status_message: `Descargando video de X (${pct}%)...` });
        }
      });
    } catch (directErr) {
      if (item.hlsFallbackUrl) {
        updateJob({ progress_percent: 22, status_message: 'Cambiando a descarga segmentada HLS de X...' });
        return await tryHlsFallback();
      }
      throw directErr;
    }
    updateJob({ progress_percent: 85, status_message: 'Optimizando video de X...' });
    await ensureBrowserPlayableMp4(tmpRaw, targetFile, durationSeconds, (ffPct) => {
      updateJob({
        progress_percent: Math.min(99, Math.max(85, Math.round(85 + ffPct * 0.14))),
        status_message: 'Optimizando video de X...',
      });
    });
    return buildSavedFileInfo(jobId, filename, fs.statSync(targetFile).size, 'video');
  } finally {
    if (fs.existsSync(tmpRaw)) fs.rmSync(tmpRaw, { force: true });
  }
}

async function downloadRedditJobItem(ctx: PlatformDownloadContext): Promise<DownloadedFileInfo | null> {
  const { jobId, jobDir, item, index, total, stem, mode, durationSeconds, updateJob } = ctx;
  if (item.kind === 'hls') {
    const isAudio = mode === 'audio';
    const filename = `${stem}_${index + 1}${isAudio ? '.mp3' : '.mp4'}`;
    const targetFile = resolveSafeDownloadFile(jobId, filename);
    const workDir = path.join(jobDir, `.rd_hls_${index}_${Date.now()}`);
    await downloadHlsWithConcurrentSegments({
      hlsUrl: item.url,
      targetFile,
      workDir,
      referer: item.referer || 'https://www.reddit.com/',
      userAgent: BROWSER_UA,
      isAudio,
      durationSeconds,
      onProgress: (pct, msg) => updateJob({ progress_percent: pct, status_message: msg }),
    });
    return buildSavedFileInfo(jobId, filename, fs.statSync(targetFile).size, isAudio ? 'audio' : 'video');
  }

  const filename = `${stem}_${index + 1}${item.ext}`;
  const targetFile = resolveSafeDownloadFile(jobId, filename);
  if (item.mediaType === 'image') {
    updateJob({
      progress_percent: Math.round(30 + ((index + 1) / total) * 60),
      status_message: `Guardando imagen de Reddit (${index + 1} de ${total})...`,
    });
    await downloadStreamToFile(item.url, targetFile, { 'User-Agent': BROWSER_UA });
    return buildSavedFileInfo(jobId, filename, fs.statSync(targetFile).size, 'image');
  }

  const tmpRaw = path.join(jobDir, `.rd_raw_${index}_${Date.now()}.mp4`);
  try {
    updateJob({ progress_percent: 20, status_message: 'Descargando video de Reddit...' });
    await downloadStreamToFile(item.url, tmpRaw, { 'User-Agent': BROWSER_UA }, 45000, (done, totalBytes) => {
      if (totalBytes > 0) {
        const pct = Math.min(82, Math.max(20, Math.round(20 + (done / totalBytes) * 62)));
        updateJob({ progress_percent: pct, status_message: `Descargando video de Reddit (${pct}%)...` });
      }
    });
    updateJob({ progress_percent: 85, status_message: 'Optimizando video de Reddit...' });
    await ensureBrowserPlayableMp4(tmpRaw, targetFile, durationSeconds, (ffPct) => {
      updateJob({
        progress_percent: Math.min(99, Math.max(85, Math.round(85 + ffPct * 0.14))),
        status_message: 'Optimizando video de Reddit...',
      });
    });
    return buildSavedFileInfo(jobId, filename, fs.statSync(targetFile).size, 'video');
  } finally {
    if (fs.existsSync(tmpRaw)) fs.rmSync(tmpRaw, { force: true });
  }
}

async function downloadGenericJobItem(ctx: PlatformDownloadContext): Promise<DownloadedFileInfo | null> {
  const { jobId, jobDir, item, index, total, stem, mode, quality, durationSeconds, updateJob } = ctx;

  if (item.kind === 'hls') {
    const isAudio = mode === 'audio';
    const filename = `${stem}_${index + 1}${isAudio ? '.mp3' : '.mp4'}`;
    const targetFile = resolveSafeDownloadFile(jobId, filename);
    const workDir = path.join(jobDir, `.gen_hls_${index}_${Date.now()}`);
    await downloadHlsWithConcurrentSegments({
      hlsUrl: item.url,
      targetFile,
      workDir,
      referer: item.referer,
      userAgent: item.userAgent || BROWSER_UA,
      isAudio,
      durationSeconds,
      onProgress: (pct, msg) => updateJob({ progress_percent: pct, status_message: msg }),
    });
    return buildSavedFileInfo(jobId, filename, fs.statSync(targetFile).size, isAudio ? 'audio' : 'video');
  }

  const targetQualityNum = quality === 'best' ? 9999 : Number(quality) || 9999;
  const variants = item.qualityVariants?.length ? item.qualityVariants : null;
  const chosenDirect = variants
    ? variants.find((v) => v.quality <= targetQualityNum) || variants[variants.length - 1]
    : null;
  const chosenDirectUrl =
    mode === 'audio' && item.audioUrl ? item.audioUrl : chosenDirect?.url || item.url;

  if (mode === 'audio' && item.mediaType === 'video') {
    const filename = `${stem}_${index + 1}.mp3`;
    const targetFile = resolveSafeDownloadFile(jobId, filename);
    let headerLines = '';
    if (item.referer) {
      const safeRef = await assertSafePublicUrl(item.referer);
      headerLines = `Referer: ${safeRef.origin}/\r\nOrigin: ${safeRef.origin}\r\n`;
    }
    updateJob({ progress_percent: 35, status_message: 'Extrayendo audio...' });
    await runLocalOrStreamFfmpeg(
      ['-y', '-user_agent', BROWSER_UA, ...(headerLines ? ['-headers', headerLines] : []), '-i', chosenDirectUrl, '-vn', '-c:a', 'libmp3lame', '-q:a', '2', targetFile],
      targetFile,
      durationSeconds,
      (ffPct) => updateJob({ progress_percent: Math.min(98, Math.max(35, ffPct)), status_message: 'Extrayendo audio...' })
    );
    return buildSavedFileInfo(jobId, filename, fs.statSync(targetFile).size, 'audio');
  }

  const headers: Record<string, string> = { 'User-Agent': BROWSER_UA };
  if (item.referer) {
    const safeRef = await assertSafePublicUrl(item.referer);
    headers.Referer = safeRef.toString();
  }
  const filename = `${stem}_${index + 1}${item.ext}`;
  const targetFile = resolveSafeDownloadFile(jobId, filename);
  const tmpRaw = path.join(jobDir, `.gen_raw_${index}_${Date.now()}${item.ext}`);

  try {
    const basePct = Math.round(20 + (index / total) * 60);
    const spanPct = Math.max(10, Math.round(60 / total));
    updateJob({
      progress_percent: basePct,
      status_message: `Guardando archivo ${index + 1} de ${total}...`,
    });
    await downloadStreamToFile(chosenDirectUrl, tmpRaw, headers, 45000, (done, totalBytes) => {
      if (totalBytes > 0) {
        const pct = Math.min(82, Math.round(basePct + (done / totalBytes) * spanPct));
        updateJob({
          progress_percent: pct,
          status_message: `Guardando archivo ${index + 1} de ${total} (${pct}%)...`,
        });
      }
    });
    if (item.mediaType === 'video') {
      updateJob({ progress_percent: 85, status_message: 'Optimizando video compatible...' });
      await ensureBrowserPlayableMp4(tmpRaw, targetFile, durationSeconds, (ffPct) => {
        updateJob({
          progress_percent: Math.min(99, Math.max(85, Math.round(85 + ffPct * 0.14))),
          status_message: 'Optimizando video compatible...',
        });
      });
    } else {
      fs.renameSync(tmpRaw, targetFile);
    }
    return buildSavedFileInfo(jobId, filename, fs.statSync(targetFile).size, item.mediaType);
  } finally {
    if (fs.existsSync(tmpRaw)) fs.rmSync(tmpRaw, { force: true });
  }
}

function selectPlatformDownloadHandler(platform: string): PlatformDownloadHandler {
  switch (platform) {
    case 'YouTube':
      return downloadYouTubeJobItem;
    case 'Instagram':
      return downloadInstagramJobItem;
    case 'Facebook':
      return downloadFacebookJobItem;
    case 'Pornhub':
      return downloadPornhubJobItem;
    case 'TikTok':
      return downloadTikTokJobItem;
    case 'X (Twitter)':
      return downloadXTwitterJobItem;
    case 'Reddit':
      return downloadRedditJobItem;
    default:
      return downloadGenericJobItem;
  }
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
      const isGoogleVideo = safeUrl.hostname.toLowerCase().endsWith('.googlevideo.com');
      const resolveYouTubeProxyUa = () => {
        const clientTag = safeUrl.searchParams.get('c') || '';
        if (clientTag === 'IOS') return IOS_YT_UA;
        if (clientTag === 'ANDROID') return ANDROID_YT_UA;
        return ANDROID_VR_160_UA;
      };

      const baseHeaders: Record<string, string> = {
        'User-Agent': isGoogleVideo ? resolveYouTubeProxyUa() : BROWSER_UA,
      };
      if (rawRef) {
        const safeRef = await assertSafePublicUrl(rawRef);
        baseHeaders.Referer = safeRef.toString();
      }
      if (typeof req.headers.range === 'string') {
        baseHeaders.Range = req.headers.range;
      }

      const fetchProxyAttempt = async (hdrs: Record<string, string>) =>
        fetchWithHeaderTimeout(safeUrl.toString(), { headers: hdrs, redirect: 'follow' }, 25000);

      let upstream = await fetchProxyAttempt(baseHeaders);
      if (!upstream.ok && upstream.status !== 206 && !isGoogleVideo) {
        const noRefHeaders = { ...baseHeaders };
        delete noRefHeaders.Referer;
        upstream = await fetchProxyAttempt(noRefHeaders);
        if (!upstream.ok && upstream.status !== 206) {
          upstream = await fetchProxyAttempt({ ...noRefHeaders, 'User-Agent': CRAWLER_UA });
        }
      }

      const rawCt = (upstream.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
      const inferExtMime = () => {
        const ext = path.extname(safeUrl.pathname).toLowerCase();
        if (ext === '.mp4' || ext === '.m4v') return 'video/mp4';
        if (ext === '.webm') return 'video/webm';
        if (ext === '.mp3') return 'audio/mpeg';
        if (ext === '.m4a') return 'audio/mp4';
        if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
        if (ext === '.png') return 'image/png';
        if (ext === '.webp') return 'image/webp';
        return 'video/mp4';
      };

      const isMediaMime =
        rawCt !== 'image/x.fb.keyframes' &&
        (rawCt.startsWith('image/') ||
          rawCt.startsWith('video/') ||
          rawCt.startsWith('audio/') ||
          rawCt === 'application/octet-stream' ||
          rawCt === 'binary/octet-stream' ||
          rawCt === 'application/mp4' ||
          rawCt === '');

      if ((!upstream.ok && upstream.status !== 206) || !isMediaMime || !upstream.body) {
        res.status(415).json({ detail: 'Contenido no compatible para vista previa.' });
        return;
      }

      const resolvedCt =
        !rawCt || rawCt === 'application/octet-stream' || rawCt === 'binary/octet-stream' || rawCt === 'application/mp4'
          ? inferExtMime()
          : rawCt;

      res.status(upstream.status);
      res.setHeader('Content-Type', resolvedCt);
      const contentLength = upstream.headers.get('content-length');
      if (contentLength) res.setHeader('Content-Length', contentLength);
      const contentRange = upstream.headers.get('content-range');
      if (contentRange) res.setHeader('Content-Range', contentRange);
      const acceptRanges = upstream.headers.get('accept-ranges');
      if (acceptRanges) {
        res.setHeader('Accept-Ranges', acceptRanges);
      } else if (resolvedCt.startsWith('video/') || resolvedCt.startsWith('audio/')) {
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

      const upstream = await fetchWithHeaderTimeout(safeUrl.toString(), { headers }, 25000);

      if ((!upstream.ok && upstream.status !== 206) || !upstream.body) {
        res.status(upstream.status || 502).json({ detail: 'No se pudo cargar el flujo HLS.' });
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

      res.status(upstream.status);
      res.setHeader('Content-Type', contentType || 'video/mp2t');
      const contentLength = upstream.headers.get('content-length');
      if (contentLength) res.setHeader('Content-Length', contentLength);
      const acceptRanges = upstream.headers.get('accept-ranges');
      if (acceptRanges) res.setHeader('Accept-Ranges', acceptRanges);
      const contentRange = upstream.headers.get('content-range');
      if (contentRange) res.setHeader('Content-Range', contentRange);
      res.setHeader('Cache-Control', 'public, max-age=120');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      const segStream = Readable.fromWeb(upstream.body as any);
      res.on('close', () => {
        if (!res.writableFinished) segStream.destroy();
      });
      await pipeline(segStream, res).catch(() => undefined);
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

      const args = [
        '-loglevel',
        'error',
        '-http_persistent',
        '0',
        '-rw_timeout',
        '12000000',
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
      let headersSent = false;

      ff.stdout.on('data', (chunk: Buffer) => {
        if (!headersSent) {
          headersSent = true;
          res.setHeader('Content-Type', 'video/mp4');
          res.setHeader('Cache-Control', 'no-store');
          res.setHeader('X-Content-Type-Options', 'nosniff');
        }
        if (!res.destroyed && !res.write(chunk)) {
          ff.stdout.pause();
          res.once('drain', () => ff.stdout.resume());
        }
      });

      ff.stdout.on('end', () => {
        if (headersSent && !res.writableEnded) {
          res.end();
        }
      });

      const cleanup = () => {
        if (!ff.killed) ff.kill('SIGKILL');
      };
      res.on('close', () => {
        if (!res.writableFinished) cleanup();
      });
      ff.on('close', () => {
        if (!headersSent && !res.headersSent) {
          res.status(502).json({ detail: 'No se pudo iniciar la transmisión de vista previa.' });
        } else if (!res.writableEnded) {
          res.end();
        }
      });
      ff.on('error', () => {
        if (!res.headersSent) res.status(500).end();
      });
    } catch {
      res.status(400).json({ detail: 'Enlace de vista previa no válido.' });
    }
  });

  app.get('/api/yt-preview', async (req: Request, res: Response) => {
    const videoId = String(req.query.v || '').trim();
    if (!/^[a-zA-Z0-9_-]{11}$/.test(videoId)) {
      res.status(400).json({ detail: 'Identificador de video inválido.' });
      return;
    }
    try {
      const visitorData = await fetchYouTubeVisitorData(videoId);
      const { player, clientUa, status } = await queryYouTubeInnertubePlayer(videoId, visitorData);
      if (status !== 'OK' || !player) {
        res.status(422).json({ detail: 'No disponible para vista previa directa.' });
        return;
      }
      const adaptive: any[] = Array.isArray(player?.streamingData?.adaptiveFormats)
        ? player.streamingData.adaptiveFormats.filter((f: any) => typeof f?.url === 'string')
        : [];
      const avcStreams = adaptive
        .filter((f) => /video\/mp4/i.test(String(f.mimeType || '')) && /avc1/i.test(String(f.mimeType || '')))
        .sort((a, b) => Number(a.height || 0) - Number(b.height || 0));
      const vidStream = avcStreams.find((f) => Number(f.height) >= 360) || avcStreams[0];
      const audStream = adaptive
        .filter((f) => /audio\/mp4/i.test(String(f.mimeType || '')))
        .sort((a, b) => Number(b.bitrate || 0) - Number(a.bitrate || 0))[0];

      if (!vidStream?.url || !audStream?.url) {
        res.status(422).json({ detail: 'Sin flujos compatibles para vista previa.' });
        return;
      }

      const ff = spawn(
        'ffmpeg',
        [
          '-loglevel',
          'error',
          '-user_agent',
          clientUa,
          '-i',
          String(vidStream.url),
          '-user_agent',
          clientUa,
          '-i',
          String(audStream.url),
          '-map',
          '0:v:0',
          '-map',
          '1:a:0',
          '-t',
          '120',
          '-c',
          'copy',
          '-f',
          'mp4',
          '-movflags',
          'frag_keyframe+empty_moov+default_base_moof',
          'pipe:1',
        ],
        { shell: false }
      );
      let headersSent = false;
      ff.stdout.on('data', (chunk: Buffer) => {
        if (!headersSent) {
          headersSent = true;
          res.setHeader('Content-Type', 'video/mp4');
          res.setHeader('Cache-Control', 'no-store');
          res.setHeader('X-Content-Type-Options', 'nosniff');
        }
        if (!res.destroyed && !res.write(chunk)) {
          ff.stdout.pause();
          res.once('drain', () => ff.stdout.resume());
        }
      });
      ff.stdout.on('end', () => {
        if (headersSent && !res.writableEnded) res.end();
      });
      res.on('close', () => {
        if (!res.writableFinished && !ff.killed) ff.kill('SIGKILL');
      });
      ff.on('close', () => {
        if (!headersSent && !res.headersSent) {
          res.status(502).json({ detail: 'No se pudo cargar la vista previa de video.' });
        } else if (!res.writableEnded) {
          res.end();
        }
      });
    } catch {
      if (!res.headersSent) {
        res.status(502).json({ detail: 'Error al preparar vista previa.' });
      }
    }
  });

  app.get('/api/history', (_req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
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

    // Procesamiento asíncrono en segundo plano con métodos independientes por plataforma
    void (async () => {
      let lastPersistTime = 0;
      let lastStage = 'Preparando descarga';
      let lastPct = 5;
      let lastStatusMsg = 'Preparando descarga...';

      const updateJob = (patch: Partial<DownloadJob>) => {
        if (typeof patch.progress_percent === 'number') lastPct = patch.progress_percent;
        if (typeof patch.status_message === 'string') lastStatusMsg = patch.status_message;
        if (!jobsStore.some((j) => j.job_id === jobId)) return;
        jobsStore = jobsStore.map((j) => (j.job_id === jobId ? { ...j, ...patch } : j));
        const nowMs = Date.now();
        if (patch.status === 'completed' || patch.status === 'failed' || nowMs - lastPersistTime >= 1500) {
          lastPersistTime = nowMs;
          writeJsonStore(HISTORY_FILE, jobsStore);
        }
      };

      try {
        lastStage = 'Extracción de enlaces';
        updateJob({ status: 'running', progress_percent: 15, status_message: 'Obteniendo archivos...' });
        const { preview, directItems, blockedReason } = await inspectUrlPreview(rawUrl);

        if (directItems.length === 0) {
          const baseErr = blockedReason || {
            summary: 'Esta plataforma requiere el servicio local de escritorio',
            explanation: `${preview.platform} separa sus pistas de video y audio en flujos protegidos que necesitan procesamiento local para unirse en MP4.`,
            suggestion:
              'Ya pudiste validar su vista previa arriba. Ejecuta el servidor FastAPI local con ffmpeg para descargar archivos completos de esta plataforma.',
          };
          const errInfo: HumanErrorInfo = {
            ...baseErr,
            detail: baseErr.detail || `Plataforma: ${preview.platform} · Fase: ${lastStage} · Sin flujos directos descargables`,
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
            message: `${errInfo.summary} (${preview.platform})`,
            url: rawUrl,
            error_info: errInfo,
          });
          return;
        }

        const jobDir = path.join(DOWNLOADS_DIR, jobId);
        fs.mkdirSync(jobDir, { recursive: true });

        const savedFiles: DownloadedFileInfo[] = [];
        const baseTitle = sanitizeFilename(preview.title || 'media');
        const stem = path.parse(baseTitle).name || 'media';
        const handler = selectPlatformDownloadHandler(preview.platform);

        lastStage = `Descarga / Procesamiento (${preview.platform})`;
        for (let i = 0; i < directItems.length; i += 1) {
          const saved = await handler({
            jobId,
            jobDir,
            item: directItems[i],
            index: i,
            total: directItems.length,
            stem,
            mode,
            quality,
            durationSeconds: preview.duration_seconds || null,
            updateJob,
          });
          if (saved) {
            savedFiles.push(saved);
          }
        }

        if (savedFiles.length === 0) {
          throw new Error('La plataforma no devolvió ningún archivo válido al finalizar la transferencia.');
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
        const low = msg.toLowerCase();
        let summary = 'No pudimos completar la descarga';
        let suggestion = 'Revisa el detalle técnico e inténtalo de nuevo.';
        if (low.includes('403')) {
          summary = 'Acceso rechazado por el servidor (HTTP 403)';
          suggestion = 'Refresca la vista previa para obtener un enlace nuevo y vuelve a descargar.';
        } else if (low.includes('enospc') || low.includes('no space')) {
          summary = 'Espacio insuficiente en disco';
          suggestion = 'Libera almacenamiento antes de descargar archivos grandes.';
        } else if (low.includes('inactividad') || low.includes('agotado') || low.includes('abort')) {
          summary = 'La descarga se detuvo por corte o inactividad de red';
          suggestion = 'Vuelve a intentarlo o elige una resolución más ligera si la red es inestable.';
        } else if (low.includes('ffmpeg')) {
          summary = 'Fallo al ensamblar o optimizar el video con ffmpeg';
          suggestion = 'Consulta el detalle técnico para ver la línea exacta reportada por ffmpeg.';
        }

        const detail = `Plataforma: ${platform} · Fase: ${lastStage} · Progreso: ${lastPct}% (${lastStatusMsg})\n${msg}`;
        const errInfo: HumanErrorInfo = {
          summary,
          explanation: msg,
          suggestion,
          detail,
        };
        console.error(`[MediaVault ERROR] job=${jobId} ${detail}`);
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
          message: `${errInfo.summary}: ${msg.slice(0, 140)}`,
          url: rawUrl,
          error_info: errInfo,
        });
      }
    })();
  });

  app.get('/api/downloads/:jobId', (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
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
      const ext = path.extname(target).toLowerCase();
      const mimeMap: Record<string, string> = {
        '.mp4': 'video/mp4',
        '.m4v': 'video/mp4',
        '.mov': 'video/quicktime',
        '.webm': 'video/webm',
        '.mp3': 'audio/mpeg',
        '.m4a': 'audio/mp4',
        '.ogg': 'audio/ogg',
        '.wav': 'audio/wav',
        '.jpg': 'image/jpeg',
        '.jpeg': 'image/jpeg',
        '.png': 'image/png',
        '.webp': 'image/webp',
        '.gif': 'image/gif',
      };
      if (mimeMap[ext]) {
        res.setHeader('Content-Type', mimeMap[ext]);
      }
      res.setHeader('Accept-Ranges', 'bytes');
      res.setHeader('Content-Disposition', 'inline');
      res.setHeader('Cache-Control', 'no-cache');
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

  const httpServer = app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server listening on http://0.0.0.0:${PORT}`);
  });
  httpServer.requestTimeout = 0;
  httpServer.timeout = 0;
  httpServer.headersTimeout = 65000;
}

void startServer();
