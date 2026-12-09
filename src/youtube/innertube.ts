import { AppError } from '../errors';
import type { Segment, Transcript } from './transcript';

/** The subset of `fetch` the YouTube client needs, so the proxy tunnel can stand in for it. */
export type Fetcher = (url: string, init?: RequestInit) => Promise<Response>;

/** YouTube refused the request as bot traffic; worth retrying on another route. */
export class YouTubeBlockedError extends AppError {
  /** `detail` says which request was refused and how, for the logs. */
  constructor(readonly detail: string) {
    super('YOUTUBE_BLOCKED', 'YouTube 拦截了服务器的请求（人机验证）。请稍后重试，或在「粘贴字幕」中手动提供字幕。', 503);
  }
}

// The web player now needs a browser-generated proof-of-origin token before it serves captions.
// The Android client's caption URLs work without one, which is also what open-source transcript tools rely on.
const PLAYER_URL = 'https://www.youtube.com/youtubei/v1/player?prettyPrint=false';
const CLIENT = { clientName: 'ANDROID', clientVersion: '20.10.38', hl: 'en', gl: 'US' };
const HEADERS = {
  'content-type': 'application/json',
  'user-agent': `com.google.android.youtube/${CLIENT.clientVersion} (Linux; U; Android 14) gzip`,
};

interface CaptionTrack {
  baseUrl: string;
  languageCode: string;
  kind?: string;
}

interface PlayerResponse {
  playabilityStatus?: { status?: string; reason?: string };
  videoDetails?: { videoId: string; title: string; author: string; lengthSeconds?: string; shortDescription?: string; isLiveContent?: boolean };
  captions?: {
    playerCaptionsTracklistRenderer?: {
      captionTracks?: CaptionTrack[];
      /** Only present for videos with several audio tracks (e.g. AI dubs); ids look like `en-US.4`. */
      audioTracks?: { audioTrackId?: string }[];
      defaultAudioTrackIndex?: number;
    };
  };
}

/** A way out to YouTube: the Worker's own `fetch`, or a proxy tunnel. `name` goes into the logs. */
export interface Route {
  name: string;
  fetch: Fetcher;
}

export const DIRECT: Route = { name: 'direct', fetch: (url, init) => fetch(url, init) };

/**
 * Every request goes out on the first route and moves to the next only when YouTube refuses it or the
 * route itself fails. Per request rather than per transcript: through datacenter proxies the player call
 * often passes while the caption download is rate-limited, and caption URLs are not bound to an IP
 * (`ip=0.0.0.0`), so each step can take whichever route works.
 */
export async function fetchYouTubeTranscript(videoId: string, routes: Route[] = [DIRECT]): Promise<Transcript> {
  const player = await firstOpenRoute(routes, 'player', (fetch) => requestPlayer(fetch, videoId));
  const { captionTracks: tracks = [], audioTracks = [], defaultAudioTrackIndex = 0 } = player.captions?.playerCaptionsTracklistRenderer ?? {};
  const track = pickTrack(tracks, audioTracks[defaultAudioTrackIndex]?.audioTrackId?.split('.')[0]);
  if (!track) throw new AppError('NO_CAPTIONS', '这个视频没有字幕。请换一个带字幕的视频，或在「粘贴字幕」中手动提供。', 422);
  const segments = await firstOpenRoute(routes, 'timedtext', (fetch) => requestCaptions(fetch, track));

  const details = player.videoDetails;
  return {
    video: {
      videoId,
      title: details?.title ?? videoId,
      author: details?.author ?? '',
      lengthSeconds: Number(details?.lengthSeconds) || undefined,
      description: details?.shortDescription,
    },
    language: track.languageCode,
    segments,
    timed: true,
  };
}

async function requestPlayer(fetch: Fetcher, videoId: string): Promise<PlayerResponse> {
  const response = await fetch(PLAYER_URL, { method: 'POST', headers: HEADERS, body: JSON.stringify({ context: { client: CLIENT }, videoId }) });
  if (response.status === 429) throw new YouTubeBlockedError('HTTP 429');
  if (!response.ok) throw new AppError('YOUTUBE_FAILED', `YouTube 返回了错误（HTTP ${response.status}），请稍后重试。`, 502);
  const player = (await response.json()) as PlayerResponse;
  checkPlayable(player, Boolean(player.captions?.playerCaptionsTracklistRenderer?.captionTracks?.length));
  return player;
}

async function requestCaptions(fetch: Fetcher, track: CaptionTrack): Promise<Segment[]> {
  const response = await fetch(track.baseUrl.replace(/&fmt=[^&]*/, ''), { headers: { 'user-agent': HEADERS['user-agent'] } });
  if (response.status === 429) throw new YouTubeBlockedError('HTTP 429');
  const segments = parseTimedText(await response.text());
  if (!segments.length) throw new AppError('YOUTUBE_FAILED', 'YouTube 返回了空字幕，请稍后重试，或在「粘贴字幕」中手动提供。', 502);
  return segments;
}

/**
 * Runs `request` on each route in turn. A refusal (bot check, HTTP 429) or a failure of the route itself
 * (network or proxy error) moves on to the next route; a definite answer such as "no captions" does not.
 */
async function firstOpenRoute<T>(routes: Route[], step: string, request: (fetch: Fetcher) => Promise<T>): Promise<T> {
  let blocked: YouTubeBlockedError | undefined;
  for (const route of routes) {
    try {
      return await request(route.fetch);
    } catch (error) {
      if (error instanceof AppError && !(error instanceof YouTubeBlockedError)) throw error;
      if (error instanceof YouTubeBlockedError) blocked = error;
      const detail = error instanceof YouTubeBlockedError ? error.detail : String(error);
      console.warn(JSON.stringify({ event: 'youtube_route_failed', step, route: route.name, detail }));
    }
  }
  throw blocked ?? new AppError('YOUTUBE_FAILED', '暂时连不上 YouTube，请稍后重试，或在「粘贴字幕」中手动提供。', 502);
}

function checkPlayable(player: PlayerResponse, hasCaptions: boolean): void {
  const { status, reason = '' } = player.playabilityStatus ?? {};
  if (status === 'OK' || (hasCaptions && status !== 'LOGIN_REQUIRED')) return;
  if (/bot|sign in to confirm/i.test(reason)) throw new YouTubeBlockedError(`${status}: ${reason}`);
  if (status === 'LOGIN_REQUIRED') throw new AppError('VIDEO_UNAVAILABLE', '这个视频需要登录才能观看（私享视频或有年龄限制），无法读取字幕。', 422);
  if (status === 'ERROR') throw new AppError('VIDEO_UNAVAILABLE', '找不到这个视频，它可能不存在或已被删除。', 404);
  if (status === 'LIVE_STREAM_OFFLINE' || player.videoDetails?.isLiveContent) {
    throw new AppError('VIDEO_UNAVAILABLE', '这是一场直播，YouTube 要等直播结束、回放生成后才提供字幕。', 422);
  }
  throw new AppError('VIDEO_UNAVAILABLE', `这个视频无法播放${reason ? `（YouTube：${reason}）` : ''}。`, 422);
}

/**
 * Picks the captions closest to what is actually said: human captions in the spoken language, then the
 * auto-generated track for it. The spoken language is the default audio track's (dubbed videos carry one
 * auto-generated track per dub) or else the auto-generated track's. With no signal at all, Chinese human
 * captions win, since the article is written in Chinese.
 */
export function pickTrack(tracks: CaptionTrack[], spokenLanguage?: string): CaptionTrack | undefined {
  const base = (code: string) => code.split('-')[0].toLowerCase();
  const auto = tracks.filter((track) => track.kind === 'asr');
  const manual = tracks.filter((track) => track.kind !== 'asr');
  const language = base(spokenLanguage ?? auto[0]?.languageCode ?? 'zh');
  const inLanguage = (list: CaptionTrack[]) => list.find((track) => base(track.languageCode) === language);
  return inLanguage(manual) ?? inLanguage(auto) ?? manual[0] ?? auto[0];
}

/** Parses YouTube's timed-text XML, both the classic `<text start dur>` and the srv3 `<p t d>` format. */
export function parseTimedText(xml: string): Segment[] {
  const segments: Segment[] = [];
  for (const match of xml.matchAll(/<text start="([\d.]+)"[^>]*>([\s\S]*?)<\/text>/g)) {
    segments.push({ start: Number(match[1]), text: cleanCaption(match[2]) });
  }
  if (!segments.length) {
    for (const match of xml.matchAll(/<p t="(\d+)"[^>]*>([\s\S]*?)<\/p>/g)) {
      segments.push({ start: Number(match[1]) / 1000, text: cleanCaption(match[2]) });
    }
  }
  return segments.filter((segment) => segment.text);
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

function decodeEntities(text: string): string {
  return text.replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (entity, name: string) => {
    if (name[0] !== '#') return ENTITIES[name.toLowerCase()] ?? entity;
    const code = name[1] === 'x' || name[1] === 'X' ? parseInt(name.slice(2), 16) : Number(name.slice(1));
    return Number.isFinite(code) ? String.fromCodePoint(code) : entity;
  });
}

function cleanCaption(raw: string): string {
  // Caption text arrives XML-escaped, and the escaped text is itself HTML (`&amp;#39;`), so decode twice.
  return decodeEntities(decodeEntities(raw)).replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
}
