# 对话成文 · YouTube 视频 → 中文对话文章

输入带字幕的 YouTube 链接，Gemini 把字幕整理成按章节组织的中文对话文章，边生成边渲染；每章标题旁的 **5W1H** 按钮给出该章的结构化总结。

- 在线地址：https://yt2article.zeyuwang-task-agent.workers.dev
- 生成好的示例（可直接看、点 5W1H）：[示例视频，无额外要求](https://yt2article.zeyuwang-task-agent.workers.dev/a/ucxdw0srf60ykiow) · [示例视频 + 要求「面向投资人写成深度文章，只写中美竞争和监管，3000 字以内，再译成英文」](https://yt2article.zeyuwang-task-agent.workers.dev/a/mle4r6onvygb1lr2)
- 技术栈：TypeScript · Cloudflare Workers（Static Assets + Durable Objects + KV + Rate Limiting）· Gemini API（AI Studio 免费额度）
- 运行时依赖为 0；前端约 700 行原生 TypeScript，打包后 17KB
- 阅读体验：章节目录、说话人配色、时间戳跳转到视频对应位置（悬浮小窗）、永久链接、复制 / 下载 Markdown、深色模式、移动端适配

## 架构

```
浏览器 (web/)                      Worker (src/worker.ts)               ArticleSession Durable Object（每篇文章一个）
POST /api/articles ─────────────▶ 校验 · 限流 · 生成 id ─────────────▶ generate()
   ◀── text/event-stream ◀──────── 原样转发流 ◀───────────────────────    1. 取字幕    内置 → KV → 直连 / 代理
       status/meta/spec/delta/done                                        2. 保存上下文（视频信息 + 整期字幕），永久链接从此可用
                                                                           3. 解析要求 + 识别说话人  两次 Gemini JSON，并行
                                                                           4. 流式写作  Gemini SSE → 逐章落盘 → 转发
POST /api/articles/:id/chapters/:n/5w1h（无请求体）───────────────────▶ summarize(n)  读上下文 → Gemini JSON → 缓存
GET  /api/articles/:id（永久链接）────────────────────────────────────▶ snapshot()
```

## 1. 如何获取和处理 YouTube 字幕

依次尝试，结果统一成 `{ video, segments: [{ start, text }], timed }`（`src/youtube/`）：

1. **内置字幕**：示例视频的字幕随代码打包，任何时候都能演示。
2. **KV 缓存**：获取过的字幕缓存 7 天。
3. **YouTube 实时获取**（先直连，被拦时经代理，见下）：网页播放器下载字幕需要浏览器生成的 PO Token，所以改用 InnerTube `player` 接口（Android 客户端）拿字幕轨道，再下载 timedtext XML。选轨顺序是原声语言的人工字幕、原声语言的自动字幕；原声语言取默认音轨的语言，因为带 AI 配音的视频每种配音都有一条自动字幕，只看第一条会给英文访谈选上阿拉伯语。
4. **手动粘贴**：以上都失败时，页面提示粘贴字幕（SRT / VTT / YouTube 文字稿 / 纯文本），标题和频道用 oEmbed 补齐。

送给模型前，字幕合并成约 45 秒一段并带 `[m:ss]`（模型据此标注章节时间），连同标题、频道、时长和简介（判断说话人的主要线索）组成上下文。

**验证码与代理**（题目建议用 TCP Socket + webshare）：

- `proxy.ts` 用 `cloudflare:sockets` 连到代理，按绝对 URL 发请求（`POST https://www.youtube.com/youtubei/v1/player HTTP/1.1`），由代理去和 YouTube 建立 TLS。最初写的是标准的 `CONNECT` 隧道 + `startTls()`，本地 `wrangler dev` 可用，部署后却 0 字节断开。原因是 Cloudflare 线上的 `startTls()` 不认 `expectedServerHostname`，只按 `connect()` 的地址（也就是代理）握手。对照实验：线上按域名连 Google 的 443 端口握手正常，按 IP 连接再指定域名就断开。改用绝对 URL 后，代理到 YouTube 仍是 HTTPS；Worker 到代理这一段是明文，只传公开的视频数据和代理密码，而代理密码在 `CONNECT` 方式下本来也是明文。
- player 和字幕下载两个请求各自按「直连 → 代理 1 → 代理 2 …」尝试，遇到人机验证、429 或代理自身故障就换下一个；视频不存在、没有字幕这类确定的回答不再重试。之所以按请求回退而不是整次回退，是因为字幕链接不绑定 IP。线上实测：前三个代理被要求验证（各约 150 ms），第四个拿到 player；字幕下载在第一个代理遇到 429，第二个成功，共 1.8 秒。
- webshare 免费的 10 个 IP 里约 3 个能通过 YouTube 的人机验证；Cloudflare 出口直连时好时坏。直连和全部代理都不行时，页面提示粘贴字幕。

## 2. 如何调用 Gemini 并实现流式输出

- `src/gemini.ts`（没有用 SDK）：`streamGenerateContent?alt=sse` 流式写作，`generateContent` + `responseSchema` 做结构化 JSON。
- Durable Object 把增量文本包装成自己的 SSE 事件（`status / meta / spec / delta / done / error`），Worker 原样转发。浏览器用 `fetch` + `ReadableStream` 读取，SSE 解析器前后端共用，处理了 CRLF 和 UTF-8 字符被拆在两个包里的情况。
- 前端按行增量渲染：完整的行解析后挂到 DOM、不再重绘；只有正在生成的一行带光标实时预览，不会闪出 Markdown 符号。「停止」会一路中止到 Gemini 请求，已生成的部分保留。
- 模型按额度安排。免费档 Flash 每天 20 次、Flash-Lite 每天 500 次：
  - 写文章先用 `gemini-3.5-flash`，额度用完或过载时依次退到 `3-flash-preview → 3.1-flash-lite → 3.5-flash-lite`。
  - 解析要求和 5W1H 依次用 `3.5-flash-lite → 2.5-flash → 3.1-flash-lite`，不占写作额度。免费档延迟波动很大：同一个模型一小时内从 3 秒变成 28 秒，3.5-flash-lite 时常返回 503。所以这类调用每个模型最多等 12 秒，超时就换下一个。
  - 顺序是用示例视频实测定的；2.5-flash 写文章时两次把简介里频道模板的 "Follow our host" 当成了提问者，所以不用它写文章。
  - 有模型过载（5xx）时，整个列表停 2 秒再试一轮：线上见过写作模型同一时刻全部失败，几秒后又都恢复。额度用完和超时不重试。
- **写文章时思考级别用 `minimal`**：用 `low` 并给出篇幅要求时，3 Flash 会先在不输出的思考里把整篇写完，40–100 秒没有任何文字，然后一次性吐出全文；改成 `minimal` 后通常第 2–6 秒就开始逐段输出。结构化调用仍用 `low`。

## 3. 如何根据用户生成要求影响输出结果

1. **先解析**：一次结构化调用把要求拆成四个维度，即任务类型（对话实录 / 深度文章 / 要点摘要 / 学习笔记）、输出风格、目标受众、约束条件（最多 5 条）。范围外的内容放进 `ignored`，比如无关任务、要求编造或使用视频外的信息、改用其他语言、要求忽略规则。
2. **再生成**：写作模型只看到这四个字段，看不到原话，并被告知它们只能改变形态、语气、侧重和篇幅，不能突破忠实性和格式规则。这样要求的影响被限定在四个维度内，也降低了提示注入的风险。约束只要求部分话题时，章数和篇幅随之缩减。
3. 解析结果以标签显示在文章上方，未采纳的项会划掉，用户能看到要求是怎么被理解的。解析失败时不丢文章：按默认方式生成，并在标签里说明要求没能解析。

## 4. 如何实现章节级 5W1H 总结

- 文章格式约定为 `## 章节标题 [起始时间]`，前后端用同一个解析器切章节，同一个序号在两端指向同一段内容。
- 每篇文章一个 Durable Object，生成开始时保存视频信息、整期字幕和解析后的要求。每当下一章标题完整出现，先把文章落盘再转发给浏览器，所以按钮可点时服务端一定已有该章全文，生成过程中就能查看前面章节的总结。
- `POST /api/articles/:id/chapters/:n/5w1h` 没有请求体。服务端把「整期字幕（全局背景）+ 文章目录 + 本章内容」交给 Gemini，用 `responseSchema` 约束返回 `{who, what, when, where, why, how}`，前端固定六行渲染。who 从本章正文的说话人里选，与正文称呼一致；本章没直接说到的 when / where 结合整期背景来写。结果缓存在 Durable Object 里，同一章的并发请求只调用一次；缓存键带提示词版本，改了提示词旧结果就不再使用。

## 5. 主要工程取舍和亮点

- **用 Durable Object 而不是 KV 存会话**：5W1H 需要强一致地读到刚落盘的章节。DO 还承担生成本身，耗 CPU 的工作不占 Worker 每个请求 10ms 的限额。KV 只用来缓存字幕。
- **一个格式约定贯穿全链路**：prompt 规定的 Markdown 子集、服务端切章节、前端渲染共用一个解析器，单元测试覆盖了模型常见的写法变体。
- **篇幅按时长规划**：按示例的节奏（每分钟约 120 字、约 9 分钟一章）算出章数和每章字数，系统提示里写一次，结尾指令里再重复一次；只写在系统提示里时，文章只有目标的一半。实测（页面计数）：示例 7.0k 字、9 章；3.5 Flash 写出 1.1–1.3 万字、8–9 章；备用的 3 Flash 约 5.6k 字。
- **先定说话人，再写作**：轻量模型先从简介、开场介绍和对话里的称呼（如 "Jen, to your point"）确定谁在发言、怎么称呼，写作模型只用这份名单。之前备用模型在同一篇里把同一位主持人写成了 Jen、主持人、提问者（Jen）三种称呼。
- **如实的状态**：永久链接在开始写作前就已存在；生成中打开会自动跟进进度；中途停止或被中断会如实标出，不会一直转圈。文章 30 天后自动清理。
- **防滥用**：生成和 5W1H 按 IP 限流，输入有长度上限；模型输出只以文本节点插入页面。
- **刻意没做的**：登录、历史列表、Markdown 库、前端框架。

## 本地运行与部署

```bash
npm install
cp .dev.vars.example .dev.vars        # 填入 GEMINI_API_KEY（https://aistudio.google.com/apikey），可选 YT_PROXY_URL
npm run dev                           # http://localhost:8787
npm test && npm run typecheck
npx wrangler secret put GEMINI_API_KEY && npx wrangler secret put YT_PROXY_URL && npm run deploy
```

## 目录

```
src/worker.ts      HTTP 入口：路由、校验、限流
src/session.ts     Durable Object：生成、逐章落盘、5W1H、快照
src/gemini.ts      Gemini REST 客户端：SSE、结构化 JSON、模型回退
src/article/       prompt：写作、要求解析、说话人识别、5W1H
src/youtube/       链接解析、字幕获取、代理、内置字幕
src/shared/        前后端共用：文章格式解析器、SSE、类型
web/               前端：页面控制、增量渲染、API 客户端
test/              vitest 单元测试
```
