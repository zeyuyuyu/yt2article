import { AppError } from '../errors';
import type { Segment, Transcript } from './transcript';

/** The subset of `fetch` the YouTube client needs, so the proxy tunnel can stand in for it. */
export type Fetcher = (url: string, init?: RequestInit) => Promise<Response>;

/** YouTube refused the request as bot traffic; worth retrying through a proxy. */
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
  'accept-language': 'en-US,en;q=0.9',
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

const defaultFetcher: Fetcher = (url, init) => fetch(url, init);

export async function fetchYouTubeTranscript(videoId: string, fetcher = defaultFetcher): Promise<Transcript> {
  const response = await fetcher(PLAYER_URL, {
    method: 'POST',
    headers: HEADERS,
    body: JSON.stringify({ context: { client: CLIENT }, videoId }),
  });
  if (response.status === 429) throw new YouTubeBlockedError('player: HTTP 429');
  if (!response.ok) throw new AppError('YOUTUBE_FAILED', `YouTube 返回了错误（HTTP ${response.status}），请稍后重试。`, 502);

  const player = (await response.json()) as PlayerResponse;
  const { captionTracks: tracks = [], audioTracks = [], defaultAudioTrackIndex = 0 } = player.captions?.playerCaptionsTracklistRenderer ?? {};
  checkPlayable(player, tracks.length > 0);

  const track = pickTrack(tracks, audioTracks[defaultAudioTrackIndex]?.audioTrackId?.split('.')[0]);
  if (!track) throw new AppError('NO_CAPTIONS', '这个视频没有字幕。请换一个带字幕的视频，或在「粘贴字幕」中手动提供。', 422);

  const captions = await fetcher(track.baseUrl.replace(/&fmt=[^&]*/, ''), { headers: { 'user-agent': HEADERS['user-agent'] } });
  if (captions.status === 429) throw new YouTubeBlockedError('timedtext: HTTP 429');
  const segments = parseTimedText(await captions.text());
  if (!segments.length) throw new AppError('YOUTUBE_FAILED', 'YouTube 返回了空字幕，请稍后重试，或在「粘贴字幕」中手动提供。', 502);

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

function checkPlayable(player: PlayerResponse, hasCaptions: boolean): void {
  const { status, reason = '' } = player.playabilityStatus ?? {};
  if (status === 'OK' || (hasCaptions && status !== 'LOGIN_REQUIRED')) return;
  if (/bot|sign in to confirm/i.test(reason)) throw new YouTubeBlockedError(`player: ${status} ${reason}`);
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
