import { describe, expect, it } from 'vitest';
import { parseTimedText, pickTrack } from '../src/youtube/innertube';
import { dechunk } from '../src/youtube/proxy';
import { parsePastedTranscript, transcriptToPrompt, type Transcript } from '../src/youtube/transcript';
import { parseVideoId } from '../src/youtube/url';

describe('parseVideoId', () => {
  const id = 'xRh2sVcNXQ8';
  it.each([
    id,
    `https://www.youtube.com/watch?v=${id}`,
    `https://www.youtube.com/watch?v=${id}&t=551s&list=PL123`,
    `youtube.com/watch?v=${id}`,
    `https://m.youtube.com/watch?v=${id}`,
    `https://youtu.be/${id}?si=abc`,
    `https://www.youtube.com/shorts/${id}`,
    `https://www.youtube.com/embed/${id}`,
    `https://www.youtube.com/live/${id}?feature=share`,
    `https://www.youtube-nocookie.com/embed/${id}`,
  ])('accepts %s', (input) => {
    expect(parseVideoId(input)).toBe(id);
  });

  it.each(['', 'hello', 'https://vimeo.com/123456', `https://evil.com/watch?v=${id}`, 'https://www.youtube.com/watch?v=short', 'https://www.youtube.com/'])(
    'rejects %s',
    (input) => {
      expect(parseVideoId(input)).toBeUndefined();
    },
  );
});

describe('parseTimedText', () => {
  it('reads the classic format and decodes double-escaped entities', () => {
    const xml = '<?xml version="1.0"?><transcript><text start="0.32" dur="2.1">it&amp;#39;s  a\nnew wave</text><text start="2.5" dur="1">&lt;b&gt;AI&lt;/b&gt; &amp;amp; chips</text></transcript>';
    expect(parseTimedText(xml)).toEqual([
      { start: 0.32, text: "it's a new wave" },
      { start: 2.5, text: 'AI & chips' },
    ]);
  });

  it('reads the srv3 format', () => {
    const xml = '<timedtext><body><p t="1200" d="2000"><s>hello</s><s> world</s></p><p t="4000" d="10"></p></body></timedtext>';
    expect(parseTimedText(xml)).toEqual([{ start: 1.2, text: 'hello world' }]);
  });
});

describe('pickTrack', () => {
  const asrEn = { baseUrl: 'asr-en', languageCode: 'en', kind: 'asr' };
  const manualEn = { baseUrl: 'en-US', languageCode: 'en-US' };
  const manualDe = { baseUrl: 'de', languageCode: 'de' };

  it('prefers human captions in the spoken language', () => {
    expect(pickTrack([manualDe, asrEn, manualEn])?.baseUrl).toBe('en-US');
  });
  it('falls back to the auto-generated track, then any human track', () => {
    expect(pickTrack([manualDe, asrEn])?.baseUrl).toBe('asr-en');
    expect(pickTrack([manualDe])?.baseUrl).toBe('de');
    expect(pickTrack([])).toBeUndefined();
  });
  it('takes the spoken language from the original audio track when the video has AI dubs', () => {
    const asrAr = { baseUrl: 'asr-ar', languageCode: 'ar', kind: 'asr' };
    const manualZh = { baseUrl: 'zh', languageCode: 'zh-Hans' };
    expect(pickTrack([asrAr, manualZh, asrEn], 'en-US')?.baseUrl).toBe('asr-en');
  });
  it('prefers Chinese human captions when nothing says what is spoken', () => {
    const manualZh = { baseUrl: 'zh', languageCode: 'zh-Hans' };
    expect(pickTrack([manualEn, manualZh])?.baseUrl).toBe('zh');
  });
});

describe('parsePastedTranscript', () => {
  it('reads SRT', () => {
    const srt = '1\n00:00:01,000 --> 00:00:03,000\nHello there\n\n2\n00:01:05,500 --> 00:01:07,000\nSecond <i>line</i>\n';
    expect(parsePastedTranscript(srt)).toEqual({ timed: true, segments: [{ start: 1, text: 'Hello there' }, { start: 65, text: 'Second line' }] });
  });

  it('reads WebVTT and drops the repeated lines of rolling captions', () => {
    const vtt = 'WEBVTT\nKind: captions\n\n00:00.000 --> 00:02.000\nfirst words\n\n00:02.000 --> 00:04.000\nfirst words\nmore words\n';
    expect(parsePastedTranscript(vtt).segments).toEqual([
      { start: 0, text: 'first words' },
      { start: 2, text: 'more words' },
    ]);
  });

  it("reads a copy of YouTube's transcript panel", () => {
    const panel = '0:00\n0 seconds\nthis new wave of AI companies\n1:08:44\n1 hour, 8 minutes, 44 seconds\nsociety adopts AI';
    expect(parsePastedTranscript(panel)).toEqual({
      timed: true,
      segments: [
        { start: 0, text: 'this new wave of AI companies' },
        { start: 4124, text: 'society adopts AI' },
      ],
    });
  });

  it('reads [m:ss] lines and plain text', () => {
    expect(parsePastedTranscript('[1:51] What inning are we in?').segments).toEqual([{ start: 111, text: 'What inning are we in?' }]);
    expect(parsePastedTranscript('Just some text.\nMore text.')).toEqual({ timed: false, segments: [{ start: 0, text: 'Just some text. More text.' }] });
  });

  it('rejects input without text', () => {
    expect(() => parsePastedTranscript('\n\n1\n')).toThrow('没有可用的文本');
  });
});

describe('transcriptToPrompt', () => {
  const video = { videoId: 'x', title: 't', author: 'a' };

  it('merges segments into timestamped paragraphs of about 45 seconds', () => {
    const transcript: Transcript = {
      video,
      timed: true,
      segments: [
        { start: 0, text: 'a' },
        { start: 20, text: 'b' },
        { start: 46, text: 'c' },
        { start: 60, text: 'd' },
      ],
    };
    expect(transcriptToPrompt(transcript)).toEqual({ text: '[0:00] a b c\n[1:00] d', truncated: false });
  });

  it('leaves timestamps out for untimed text', () => {
    const transcript: Transcript = { video, timed: false, segments: [{ start: 0, text: 'plain' }] };
    expect(transcriptToPrompt(transcript).text).toBe('plain');
  });
});

describe('dechunk', () => {
  it('decodes chunked transfer encoding', () => {
    const body = new TextEncoder().encode('5\r\nhello\r\n7;ext=1\r\n, world\r\n0\r\n\r\n');
    expect(new TextDecoder().decode(dechunk(body))).toBe('hello, world');
  });
});
