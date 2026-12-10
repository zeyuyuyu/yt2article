import { articleTitle, formatTime } from '../src/shared/markdown';
import { TASK_TYPES, type ArticleStatus, type GenerationSpec, type StreamEvent, type TranscriptSource, type VideoMeta } from '../src/shared/types';
import { parseVideoId } from '../src/youtube/url';
import { ApiError, generate, getArticle, getSummary, type GenerateRequest } from './api';
import { ArticleView } from './article-view';
import { $, countWords, h } from './dom';

const ui = {
  composer: $('composer'),
  form: $<HTMLFormElement>('form'),
  url: $<HTMLInputElement>('url'),
  requirement: $<HTMLTextAreaElement>('requirement'),
  paste: $<HTMLDetailsElement>('paste'),
  transcript: $<HTMLTextAreaElement>('transcript'),
  formError: $('form-error'),
  reader: $('reader'),
  toc: $('toc'),
  video: $('video'),
  spec: $('spec'),
  status: $('status'),
  article: $('article'),
  actions: $('doc-actions'),
  player: $('player'),
};

const SOURCE_LABELS: Record<TranscriptSource, string> = {
  builtin: '内置示例字幕',
  cache: '字幕来自缓存',
  youtube: '字幕实时获取',
  pasted: '手动粘贴的字幕',
};
/** Errors the user can work around by pasting the transcript themselves. */
const TRANSCRIPT_ERRORS = new Set(['YOUTUBE_BLOCKED', 'YOUTUBE_FAILED', 'NO_CAPTIONS', 'VIDEO_UNAVAILABLE']);
const ARTICLE_PATH = /^\/a\/([0-9a-z]{16})$/;

interface Session {
  id?: string;
  videoId: string;
  view: ArticleView;
  abort?: AbortController;
}
let session: Session | undefined;

// ——— Composer ———

ui.form.addEventListener('submit', (event) => {
  event.preventDefault();
  const url = ui.url.value.trim();
  if (!parseVideoId(url)) return showFormError('请输入有效的 YouTube 视频链接（例如 https://www.youtube.com/watch?v=xRh2sVcNXQ8）。');
  showFormError();
  // A pasted transcript counts only while its panel is open, so text left from another video is never sent.
  const transcript = ui.paste.open ? ui.transcript.value.trim() : '';
  void start({ url, requirement: ui.requirement.value.trim() || undefined, transcript: transcript || undefined });
});

ui.form.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) ui.form.requestSubmit();
});

$('examples').addEventListener('click', (event) => {
  const chip = (event.target as HTMLElement).closest<HTMLButtonElement>('button');
  if (!chip) return;
  if (chip.dataset.url) ui.url.value = chip.dataset.url;
  if (chip.dataset.requirement) ui.requirement.value = ui.requirement.value === chip.dataset.requirement ? '' : chip.dataset.requirement;
});

function showFormError(message?: string): void {
  ui.formError.hidden = !message;
  ui.formError.textContent = message ?? '';
  if (message) ui.url.focus();
}

function showComposer(options: { paste?: boolean } = {}): void {
  stopGeneration();
  closePlayer();
  ui.reader.hidden = true;
  ui.composer.hidden = false;
  document.title = '对话成文 · YouTube 视频生成中文文章';
  if (options.paste) {
    ui.paste.open = true;
    ui.transcript.focus();
  } else {
    ui.url.focus();
  }
  if (ARTICLE_PATH.test(location.pathname)) history.pushState(null, '', '/');
}

// ——— Generation ———

async function start(request: GenerateRequest): Promise<void> {
  stopGeneration();
  const abort = new AbortController();
  const current: Session = { videoId: parseVideoId(request.url)!, view: newView(), abort };
  session = current;
  showReader();
  renderVideo({ videoId: current.videoId, title: '正在读取视频信息…', author: '' });
  ui.spec.hidden = true;
  setStatus('working', '正在连接…');

  const startedAt = Date.now();
  let ended = false;
  try {
    for await (const event of generate(request, abort.signal)) {
      ended = handle(event, current, request, startedAt) || ended;
    }
    if (!ended) throw new ApiError('DISCONNECTED', '与服务器的连接中断了，已生成的内容保留在页面上。');
  } catch (error) {
    clearProgress();
    current.view.finish(false);
    if (abort.signal.aborted) {
      if (session === current) setStatus('stopped', `已停止 · 保留了已生成的 ${countWords(current.view.markdown).toLocaleString()} 字`);
    } else {
      showError(error as Error, request);
    }
  } finally {
    current.abort = undefined;
    if (session === current) ui.actions.hidden = !current.view.markdown;
  }
}

/** Applies one stream event to the page. Returns true when the stream has ended. */
function handle(event: StreamEvent, current: Session, request: GenerateRequest, startedAt: number): boolean {
  switch (event.type) {
    case 'status':
      setStatus('working', event.message);
      return false;
    case 'meta':
      current.id = event.id;
      history.pushState(null, '', `/a/${event.id}`);
      renderVideo(event.video, event.source, event.truncated);
      return false;
    case 'spec':
      renderSpec(event.spec);
      return false;
    case 'delta':
      followStream(() => current.view.append(event.text));
      updateProgress(current.view);
      return false;
    case 'done': {
      clearProgress();
      current.view.finish(true);
      const seconds = Math.round((Date.now() - startedAt) / 1000);
      const note = event.truncated ? ' · 已达到输出长度上限，结尾可能不完整' : '';
      setStatus('done', `${summaryLine(current.view)} · 用时 ${formatTime(seconds)} · ${event.model}${note}`);
      return true;
    }
    case 'error':
      clearProgress();
      current.view.finish(false);
      showError(new ApiError(event.error.code, event.error.message), request);
      return true;
  }
}

function stopGeneration(): void {
  session?.abort?.abort();
}

function newView(): ArticleView {
  return new ArticleView(ui.article, ui.toc, {
    summarize: (index) => getSummary(session!.id!, index),
    seek: (seconds) => playVideo(session!.videoId, seconds),
  });
}

let progressTimer = 0;
function updateProgress(view: ArticleView): void {
  if (progressTimer) return;
  progressTimer = window.setTimeout(() => {
    progressTimer = 0;
    if (session?.view === view && session.abort) setStatus('working', `正在撰写 · ${summaryLine(view)}`);
  }, 250);
}

function clearProgress(): void {
  clearTimeout(progressTimer);
  progressTimer = 0;
}

function summaryLine(view: ArticleView): string {
  return `${view.chapterCount} 章 · ${countWords(view.markdown).toLocaleString()} 字`;
}

/** Keeps the newest text in view, but only while the reader is already at the bottom. */
function followStream(render: () => void): void {
  const root = document.documentElement;
  const atBottom = window.innerHeight + window.scrollY >= root.scrollHeight - 160;
  render();
  if (atBottom) window.scrollTo({ top: root.scrollHeight });
}

// ——— Saved articles ———

async function openSaved(id: string): Promise<void> {
  showReader();
  setStatus('working', '正在加载文章…');
  try {
    const article = await getArticle(id);
    session = { id, videoId: article.video.videoId, view: newView() };
    ui.url.value = `https://www.youtube.com/watch?v=${article.video.videoId}`;
    renderVideo(article.video, article.source);
    renderSpec(article.spec);
    session.view.append(article.markdown);
    // Still being written: leave the last line open; followSaved finishes it.
    if (article.status !== 'streaming') session.view.finish(article.status === 'done');
    session.view.setSummaries(article.summaries);
    ui.actions.hidden = !article.markdown;
    setStatus(...savedStatus(article.status, article.error?.message, session.view));
    if (article.status === 'streaming') followSaved(session, article.markdown);
  } catch (error) {
    showError(error as Error);
  }
}

/** A permalink opened while its article is still being written: follow the saved copy until it ends. */
function followSaved(current: Session, shown: string): void {
  window.setTimeout(async () => {
    const article = await getArticle(current.id!).catch(() => undefined);
    if (session !== current) return;
    if (!article) return followSaved(current, shown);
    current.view.append(article.markdown.slice(shown.length));
    if (article.status === 'streaming') {
      setStatus(...savedStatus('streaming', undefined, current.view));
      return followSaved(current, article.markdown);
    }
    current.view.finish(article.status === 'done');
    current.view.setSummaries(article.summaries);
    ui.actions.hidden = !article.markdown;
    setStatus(...savedStatus(article.status, article.error?.message, current.view));
  }, 3000);
}

function savedStatus(status: ArticleStatus, error: string | undefined, view: ArticleView): [StatusKind, string] {
  switch (status) {
    case 'done':
      return ['done', summaryLine(view)];
    case 'streaming':
      return ['working', `正在生成 · ${summaryLine(view)} · 页面会自动更新`];
    case 'stopped':
      return ['stopped', `生成中途停止了 · ${summaryLine(view)}`];
    case 'failed':
      return ['error', `生成没有完成：${error ?? '未知错误'}`];
  }
}

// ——— Reader chrome ———

type StatusKind = 'working' | 'done' | 'stopped' | 'error';

function setStatus(kind: StatusKind, text: string, ...actions: HTMLElement[]): void {
  ui.status.dataset.kind = kind;
  const icon = kind === 'working' ? h('span', { class: 'spinner' }) : h('span', { class: 'status-icon' }, { done: '✓', stopped: '■', error: '!' }[kind]);
  if (kind === 'working' && session?.abort) actions.push(button('停止', stopGeneration));
  ui.status.replaceChildren(icon, h('span', { class: 'status-text' }, text), ...actions);
}

function showError(error: Error, request?: GenerateRequest): void {
  const code = error instanceof ApiError ? error.code : '';
  const actions: HTMLElement[] = [];
  if (TRANSCRIPT_ERRORS.has(code)) actions.push(button('粘贴字幕后重试', () => showComposer({ paste: true })));
  else if (request) actions.push(button('重试', () => void start(request)));
  else actions.push(button('新建一篇', () => showComposer()));
  setStatus('error', error.message || '出错了，请重试。', ...actions);
}

function button(label: string, onClick: () => void): HTMLButtonElement {
  const element = h('button', { type: 'button', class: 'link' }, label);
  element.addEventListener('click', onClick);
  return element;
}

function showReader(): void {
  ui.composer.hidden = true;
  ui.reader.hidden = false;
  ui.actions.hidden = true;
  window.scrollTo({ top: 0 });
}

function renderVideo(video: VideoMeta, source?: TranscriptSource, truncated = false): void {
  const watchUrl = `https://www.youtube.com/watch?v=${video.videoId}`;
  const thumb = h('button', { type: 'button', class: 'thumb', title: '播放视频', 'aria-label': '播放视频' }, h('img', { src: `https://i.ytimg.com/vi/${video.videoId}/mqdefault.jpg`, alt: '' }));
  thumb.addEventListener('click', () => playVideo(video.videoId, 0));
  const facts = [video.author, video.lengthSeconds ? formatTime(video.lengthSeconds) : ''].filter(Boolean).join(' · ');
  ui.video.replaceChildren(
    thumb,
    h('div', { class: 'video-info' },
      h('a', { class: 'video-title', href: watchUrl, target: '_blank', rel: 'noopener' }, video.title),
      h('div', { class: 'video-facts' }, facts,
        source && h('span', { class: `badge source-${source}` }, SOURCE_LABELS[source]),
        truncated && h('span', { class: 'badge' }, '字幕过长，只用了前面部分')),
    ),
  );
}

/** Shows how the requirement was understood, including what was set aside as out of scope. */
function renderSpec(spec: GenerationSpec): void {
  const rows: [string, string][] = [];
  if (spec.taskType !== 'dialogue') rows.push(['任务类型', TASK_TYPES[spec.taskType]]);
  if (spec.style) rows.push(['输出风格', spec.style]);
  if (spec.audience) rows.push(['目标受众', spec.audience]);
  spec.constraints.forEach((constraint) => rows.push(['约束条件', constraint]));
  const applied = rows.length;
  spec.ignored.forEach((item) => rows.push(['未采纳', item]));
  ui.spec.hidden = !rows.length;
  ui.spec.replaceChildren(
    h('div', { class: 'spec-title' }, applied ? '已按你的要求调整' : '生成要求未采纳'),
    ...rows.map(([label, value]) => h('span', { class: `chip${label === '未采纳' ? ' ignored' : ''}` }, h('b', {}, label), value)),
  );
}

// ——— Mini player ———

function playVideo(videoId: string, seconds: number): void {
  const close = button('关闭', closePlayer);
  close.classList.add('player-close');
  ui.player.replaceChildren(
    h('iframe', {
      src: `https://www.youtube-nocookie.com/embed/${videoId}?autoplay=1&rel=0&start=${Math.floor(seconds)}`,
      title: 'YouTube 视频',
      allow: 'autoplay; encrypted-media; picture-in-picture; fullscreen',
    }),
    close,
  );
  ui.player.hidden = false;
}

function closePlayer(): void {
  ui.player.hidden = true;
  ui.player.replaceChildren();
}

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && !ui.player.hidden) closePlayer();
});

// ——— Export ———

ui.actions.addEventListener('click', async (event) => {
  const action = (event.target as HTMLElement).closest<HTMLButtonElement>('button')?.dataset.action;
  if (!action || !session) return;
  const { markdown } = session.view;
  if (action === 'new') {
    ui.transcript.value = '';
    ui.paste.open = false;
    return showComposer();
  }
  if (action === 'download') {
    const title = articleTitle(markdown) ?? 'article';
    const link = h('a', { href: URL.createObjectURL(new Blob([markdown], { type: 'text/markdown' })), download: `${title}.md` });
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
    return;
  }
  const text = action === 'copy' ? markdown : location.href;
  await navigator.clipboard.writeText(text);
  flash((event.target as HTMLElement).closest('button')!, '已复制');
});

function flash(target: HTMLElement, text: string): void {
  const original = target.textContent;
  target.textContent = text;
  setTimeout(() => (target.textContent = original), 1500);
}

// ——— Table of contents: highlight the part being read ———

let spyFrame = 0;
window.addEventListener(
  'scroll',
  () => {
    if (spyFrame || ui.reader.hidden) return;
    spyFrame = requestAnimationFrame(() => {
      spyFrame = 0;
      let current = '';
      for (const heading of ui.article.querySelectorAll<HTMLElement>('h1[id], h2[id], h3[id]')) {
        if (heading.getBoundingClientRect().top > 120) break;
        current = `#${heading.id}`;
      }
      for (const link of ui.toc.querySelectorAll('a')) link.classList.toggle('active', link.getAttribute('href') === current);
    });
  },
  { passive: true },
);

// ——— Routing ———

function route(): void {
  const id = ARTICLE_PATH.exec(location.pathname)?.[1];
  if (id) void openSaved(id);
  else showComposer();
}

window.addEventListener('popstate', route);
route();
