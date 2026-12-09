import { AppError } from '../errors';
import { formatTime, toSeconds } from '../shared/markdown';
import type { TranscriptSource, VideoMeta } from '../shared/types';
import demo from './fixtures/xRh2sVcNXQ8.json';
import { fetchYouTubeTranscript, YouTubeBlockedError } from './innertube';
import { proxyFetcher } from './proxy';

export interface Segment {
  /** Seconds from the start of the video. */
  start: number;
  text: string;
}

export interface Transcript {
  video: VideoMeta;
  language?: string;
  segments: Segment[];
  /** False for pasted plain text, which has no timestamps. */
  timed: boolean;
}

/** Bundled transcripts: the demo video always works, even when YouTube refuses to serve captions. */
const BUILTIN: Record<string, Transcript> = { [demo.video.videoId]: { ...demo, timed: true } };

const CACHE_TTL_SECONDS = 7 * 24 * 3600;
const cacheKey = (videoId: string) => `transcript:v1:${videoId}`;

/** Bundled → KV cache → YouTube (directly, then through the proxy if YouTube blocks the Worker's IP). */
export async function loadTranscript(videoId: string, env: Env): Promise<{ transcript: Transcript; source: TranscriptSource }> {
  const builtin = BUILTIN[videoId];
  if (builtin) return { transcript: builtin, source: 'builtin' };

  const cached = await env.TRANSCRIPTS.get<Transcript>(cacheKey(videoId), 'json');
  if (cached) return { transcript: cached, source: 'cache' };

  let transcript: Transcript;
  try {
    transcript = await fetchYouTubeTranscript(videoId);
  } catch (error) {
    if (!(error instanceof YouTubeBlockedError)) throw error;
    console.warn(JSON.stringify({ event: 'youtube_blocked', videoId, detail: error.detail, retryViaProxy: Boolean(env.YT_PROXY_URL) }));
    if (!env.YT_PROXY_URL) throw error;
    transcript = await fetchYouTubeTranscript(videoId, proxyFetcher(env.YT_PROXY_URL));
  }
  await env.TRANSCRIPTS.put(cacheKey(videoId), JSON.stringify(transcript), { expirationTtl: CACHE_TTL_SECONDS });
  return { transcript, source: 'youtube' };
}

const CUE_TIMING = /^((?:\d+:)?\d{1,2}:\d{2})[.,]\d{1,3}\s*-->/;
const LEADING_STAMP = /^[[(（]?((?:\d{1,2}:)?\d{1,2}:\d{2})[\])）]?(?:\s+|$)/;
/** The screen-reader label YouTube's transcript panel puts under each timestamp ("1 minute, 5 seconds"). */
const SPOKEN_TIME = /^(\d+ (hours?|minutes?|seconds?),?\s*)+$/i;

/**
 * Parses a transcript the user pasted: SRT/WebVTT, YouTube's "Show transcript" panel copy
 * (a timestamp line, then text), `[m:ss] text` lines, or plain untimed text.
 */
export function parsePastedTranscript(raw: string): Pick<Transcript, 'segments' | 'timed'> {
  const lines = raw.replace(/\r\n?/g, '\n').split('\n').map((line) => line.trim());
  const segments: Segment[] = [];
  let timed = false;
  let current: Segment | undefined;
  let previousLine = '';

  for (const line of lines) {
    const cue = CUE_TIMING.exec(line);
    const stamp = cue ? undefined : LEADING_STAMP.exec(line);
    if (cue || stamp) {
      timed = true;
      current = { start: toSeconds((cue ?? stamp)![1]), text: cue ? '' : line.slice(stamp![0].length) };
      segments.push(current);
      continue;
    }
    if (!line || line === 'WEBVTT' || /^\d+$/.test(line) || /^(Kind|Language|NOTE)\b/.test(line) || SPOKEN_TIME.test(line)) continue;
    const text = line.replace(/<[^>]+>/g, '').trim();
    // Rolling auto-captions start each cue with the previous cue's last line; keep each line once.
    if (!text || text === previousLine) continue;
    previousLine = text;
    if (!current) {
      current = { start: 0, text: '' };
      segments.push(current);
    }
    current.text = current.text ? `${current.text} ${text}` : text;
  }
  const kept = segments.filter((segment) => segment.text);
  if (!kept.length) throw new AppError('INVALID_INPUT', '粘贴的字幕里没有可用的文本。', 400);
  return { segments: kept, timed };
}

/** Caps what goes into the prompt (~100k tokens); a three-hour podcast fits. */
const MAX_PROMPT_CHARS = 400_000;
/** Segments are merged into paragraphs of about this length, each prefixed with its start time. */
const PARAGRAPH_SECONDS = 45;

export function transcriptToPrompt(transcript: Transcript): { text: string; truncated: boolean } {
  const paragraphs: string[] = [];
  let start = 0;
  let words: string[] = [];
  const flush = () => {
    if (!words.length) return;
    const text = words.join(' ').replace(/\s+/g, ' ').trim();
    paragraphs.push(transcript.timed ? `[${formatTime(start)}] ${text}` : text);
    words = [];
  };
  for (const segment of transcript.segments) {
    if (!words.length) start = segment.start;
    words.push(segment.text);
    if (segment.start - start >= PARAGRAPH_SECONDS) flush();
  }
  flush();

  let text = paragraphs.join('\n');
  const truncated = text.length > MAX_PROMPT_CHARS;
  if (truncated) text = text.slice(0, text.lastIndexOf('\n', MAX_PROMPT_CHARS));
  return { text, truncated };
}

/** For a pasted transcript, the video's title and channel come from YouTube's public oEmbed endpoint. */
export async function pastedTranscript(videoId: string, text: string): Promise<Transcript> {
  const parsed = parsePastedTranscript(text);
  const video: VideoMeta = { videoId, title: `YouTube 视频 ${videoId}`, author: '' };
  try {
    const watchUrl = `https://www.youtube.com/watch?v=${videoId}`;
    const response = await fetch(`https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(watchUrl)}`);
    if (response.ok) {
      const { title, author_name } = (await response.json()) as { title?: string; author_name?: string };
      video.title = title || video.title;
      video.author = author_name ?? '';
    }
  } catch {
    // The title is cosmetic; the article can be written without it.
  }
  return { video, ...parsed };
}
