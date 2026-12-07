import { formatTime } from '../shared/markdown';
import type { VideoMeta } from '../shared/types';

/**
 * The video block every prompt about this video starts with: details, then the whole transcript.
 * It is byte-identical across a session's 5W1H calls, so Gemini's implicit prompt cache can reuse it.
 */
export function videoContext(video: VideoMeta, transcript: string, timed: boolean, truncated: boolean): string {
  const lines = ['# 视频信息', `标题：${video.title}`];
  if (video.author) lines.push(`频道：${video.author}`);
  if (video.lengthSeconds) lines.push(`时长：${formatTime(video.lengthSeconds)}`);
  if (video.description) lines.push(`简介：\n${video.description.slice(0, 3000)}`);
  lines.push('', timed ? '# 字幕（自动识别，每段开头是它在视频中的开始时间）' : '# 字幕（没有时间戳）', transcript);
  if (truncated) lines.push('（字幕过长，以上只是前面的部分。）');
  return lines.join('\n');
}
