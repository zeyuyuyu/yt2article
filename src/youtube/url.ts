const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;
const YOUTUBE_HOST = /(^|\.)(youtube\.com|youtube-nocookie\.com|youtu\.be)$/i;
const ID_IN_PATH = /^\/(?:shorts|embed|live|v|e)\/([^/?#]+)/;

/** Extracts the video id from any common YouTube link form (watch, youtu.be, shorts, embed, live, mobile) or a bare id. */
export function parseVideoId(input: string): string | undefined {
  const text = input.trim();
  if (VIDEO_ID.test(text)) return text;

  let url: URL;
  try {
    url = new URL(/^https?:\/\//i.test(text) ? text : `https://${text}`);
  } catch {
    return undefined;
  }
  if (!YOUTUBE_HOST.test(url.hostname)) return undefined;

  const candidate = /(^|\.)youtu\.be$/i.test(url.hostname)
    ? url.pathname.split('/')[1]
    : (url.searchParams.get('v') ?? ID_IN_PATH.exec(url.pathname)?.[1]);
  return candidate && VIDEO_ID.test(candidate) ? candidate : undefined;
}
