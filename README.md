# 对话成文 · YouTube 视频 → 中文对话文章

输入一个带字幕的 YouTube 视频链接，Gemini 会把字幕整理成一篇按章节组织的中文文章，边生成边渲染；每一章标题旁的 **5W1H** 按钮可以查看该章的结构化总结。

- 在线地址：https://yt2article.zeyuwang-task-agent.workers.dev
- 技术栈：TypeScript · Cloudflare Workers（静态资源 + Durable Objects + KV + Rate Limiting）· Gemini API（AI Studio 免费额度）
- 运行时依赖：**0**（前后端都没有第三方运行时库，开发依赖只有 wrangler / typescript / esbuild / vitest）

## 功能

| | |
|---|---|
| 字幕获取 | 内置示例字幕 → KV 缓存 → YouTube 实时获取（player 和字幕下载各自先直连、被拦再换出口）→ 用户手动粘贴（SRT / VTT / YouTube 文字稿 / 纯文本） |
| 流式生成 | 服务端用 SSE 转发 Gemini 的增量输出，前端逐行解析渲染，未完成的一行带光标实时预览 |
| 生成要求 | 自然语言要求先被解析成「任务类型 / 输出风格 / 目标受众 / 约束条件」四个维度，范围外的内容明确标为「未采纳」并展示给用户 |
| 5W1H | 每章一个按钮；请求只带文章 id 和章节序号，服务端用保存的整期字幕 + 章节内容生成结构化 JSON，固定格式渲染，结果缓存 |
| 阅读体验 | 左侧目录、说话人配色、章节时间戳一键跳到视频对应位置（悬浮小窗播放）、永久链接、复制 / 下载 Markdown、深色模式、移动端适配 |

## 架构

```
浏览器 (web/)                      Worker (src/worker.ts)               ArticleSession Durable Object（每篇文章一个）
────────────                      ────────────────────────             ──────────────────────────────────────────
POST /api/articles ─────────────▶ 校验输入 · 限流 · 生成文章 id ───────▶ generate()
   ◀── text/event-stream ◀──────── 原样转发流 ◀───────────────────────    1. 取字幕   builtin → KV → YouTube(→代理)
       status/meta/spec/delta/done                                        2. 解析要求  Gemini JSON（4 个维度）
                                                                           3. 保存上下文（视频信息 + 字幕 + 要求）
                                                                           4. 流式写作  Gemini SSE → 逐章落盘 → 转发
POST /api/articles/:id/chapters/:n/5w1h  （无请求体）  ──────────────▶ summarize(n)  读保存的上下文 → Gemini JSON → 缓存
GET  /api/articles/:id   （永久链接）  ──────────────────────────────▶ snapshot()
```

其余路径由 Workers Static Assets 直接返回 `public/`（`/a/:id` 走 SPA 回退）。

## 1. 如何获取和处理 YouTube 字幕

`src/youtube/` 按优先级依次尝试，结果统一成 `{ video, segments: [{ start, text }], timed }`：

1. **内置字幕**：示例视频 `xRh2sVcNXQ8` 的字幕随代码打包（`fixtures/`），任何情况下都能演示。
2. **KV 缓存**：成功获取过的字幕缓存 7 天，避免重复请求 YouTube。
3. **YouTube 实时获取**（`innertube.ts`）：YouTube 网页播放器现在要求浏览器生成的 PO Token 才能下载字幕，Worker 里无法生成；因此和常见的开源字幕工具一样，调用 InnerTube `player` 接口（Android 客户端）拿到字幕轨道，按「原声语言的人工字幕 → 原声语言的自动字幕 → 其他字幕」的顺序选轨。原声语言取默认音轨的语言：带 AI 配音的视频每条配音音轨都有一条自动字幕，只看第一条自动字幕会给英文访谈选上阿拉伯语字幕（实测踩到过）。完全无法判断原声时优先中文人工字幕。选好后再下载 timedtext XML（兼容 classic 与 srv3 两种格式，处理二次转义的实体）。视频详情（标题、频道、时长、简介）也来自同一个响应。
4. **按请求回退出口**（`firstOpenRoute()`）：player 和字幕下载是两次独立请求，各自按「直连 → `YT_PROXY_URL` 里的代理（可配多个，逗号分隔）」依次尝试，被拦截（人机验证、HTTP 429）或出口本身出错才换下一个；「视频不存在」「没有字幕」这类确定结果不重试。按请求而不是按整次获取回退，是因为实测中经代理 player 能过、字幕下载却被限流，而字幕链接不绑定 IP（`ip=0.0.0.0`），两步可以各走各的出口。每次回退都打一条结构化日志（步骤、出口、原因）。
5. **代理隧道**（`proxy.ts`）：Workers 的 `fetch()` 不能配代理，所以用 `cloudflare:sockets` 实现了一个最小的 HTTPS-over-proxy 客户端：TCP 连代理 → `CONNECT` 隧道（Basic 认证）→ `startTls({ expectedServerHostname })` 与目标站握手 → 按真实客户端的头顺序发 HTTP/1.1 请求并解析响应（含 chunked）。在 `wrangler dev` 里经 webshare 代理实测可用。

   **线上没有启用代理，原因是实测出来的：**
   - Cloudflare 线上的 `startTls()` 不认 `expectedServerHostname`，只会和 `connect()` 时的主机名（也就是代理）握手。对照实验：在线上按主机名连 Google 的 443 端口握手正常；按 IP 连、再用 `expectedServerHostname` 指定域名，0 字节断开。经代理访问任何 HTTPS 站点都是 CONNECT 成功、握手后 0 字节，本地 workerd 则正常。也就是说，平台自带的 TLS 无法在 CONNECT 隧道里使用；YouTube 的 API 又不接受明文 HTTP（`SSL is required`）。
   - 即使隧道能用，webshare 免费档的 10 个机房 IP 里有 9 个过不了 YouTube 的人机验证，经所有 IP 下载字幕都是 429。
   - 直连的情况：Cloudflare 出口时好时坏，有一段时间 6/6 被拦，另一段时间 6 个里 5 个直接成功。

   所以线上靠「直连 + 按请求回退 + KV 缓存」，直连失败时引导用户粘贴字幕；代理支持保留在代码里，配置 `YT_PROXY_URL` 即可启用。
6. **手动粘贴**：以上都失败时，页面会提示「粘贴字幕后重试」。支持 SRT、WebVTT（自动去掉滚动字幕的重复行）、从 YouTube「显示文字稿」复制的内容、`[m:ss]` 行和纯文本；标题和频道通过 YouTube 公开的 oEmbed 接口补齐。

**送给模型之前的处理**：零碎的字幕片段合并成约 45 秒一段，每段带 `[m:ss]` 时间戳（让模型能给章节标注起始时间），连同标题、频道、时长和简介（简介里通常有嘉宾姓名和官方章节，是判断说话人的关键线索）一起组成上下文；超过 40 万字符时截断并告知模型。

## 2. 如何调用 Gemini 并实现流式输出

- `src/gemini.ts` 直接调用 REST 接口：`streamGenerateContent?alt=sse` 做流式，`generateContent` + `responseSchema` 做结构化 JSON。没有用 SDK，整个客户端约 140 行。
- **按任务分配模型，按额度回退**：免费档每个 Flash 模型每天只有 20 次请求（每分钟 5 次），Flash-Lite 每天 500 次。写文章用 `GEMINI_MODELS`（`gemini-3.5-flash → gemini-3-flash-preview → gemini-3.1-flash-lite → gemini-3.5-flash-lite`）；解析生成要求和 5W1H 这类短的结构化调用用 `GEMINI_LIGHT_MODELS`（`gemini-3.1-flash-lite → gemini-3.5-flash-lite`），否则点一遍各章的 5W1H 就会耗掉写作模型半天的额度。在第一个 token 之前遇到 429（额度用完）、503（过载）或 404（模型下线）会自动换下一个；Key 无效这类错误不会回退。顺序是用示例视频实测定的：3.5-flash 的实录最完整、说话人最准；3-flash-preview 结构好但篇幅只有一半，提问者只会标「主持人」；3.1-flash-lite 更短但人认得对；2.5-flash 篇幅最长，但两次都把简介里频道模板的「Follow our host」当成了这期的提问者，认错人比写短更糟，所以没放进列表；3.7 / 3.8-flash 在免费档首字要排队 70 秒以上；2.5-flash-lite 已不对新用户开放。
- **首字延迟**：整理字幕不需要长时间推理，2.5 关闭 thinking，Gemini 3 用 `thinkingLevel: low`。实测示例视频（约 3 万 token 输入）首字通常 1–7 秒；免费档高峰期会排队更久，页面会一直显示进度和已用时间。
- **端到端的流**：Durable Object 把 Gemini 的增量文本包装成我们自己的 SSE 事件（`status` / `meta` / `spec` / `delta` / `done` / `error`），Worker 原样转发给浏览器。浏览器用 `fetch` + `ReadableStream` 读取（POST 请求不能用 `EventSource`），SSE 解析器前后端共用，并处理了 CRLF 被拆在两个网络包之间、UTF-8 中文字符被拆开等边界情况。
- **渲染**：`web/article-view.ts` 按行增量渲染。完整的行用前后端共用的解析器（`src/shared/markdown.ts`）解析后一次性挂到 DOM 上，之后不再重绘；只有正在生成的最后一行每次刷新，并预先按它将要成为的样式（标题、对话、列表…）显示，带闪烁光标，不会出现 Markdown 符号一闪而过。因为已提交的节点不会重绘，生成过程中打开的 5W1H 面板、用户选中的文字都不受影响。只有当用户停在页面底部时才自动跟随滚动。
- **停止与中断**：「停止」会中止浏览器的请求，服务端感知到流被取消后立即中止对 Gemini 的请求（不再消耗 token），并把文章标记为 `stopped`；已生成的部分保留。安全策略截断、输出达到上限等情况都会如实提示。
- 文章内容全部以文本节点插入，模型输出不会被当作 HTML 解析（没有 XSS 面）。

## 3. 如何根据用户生成要求影响输出结果

题目要求「生成内容应能体现用户要求中的约束（不一定都覆盖，但不会超过这个范围）」。实现分两步（`src/article/requirements.ts`）：

1. **先解析，再生成**：用一次小的结构化调用把自然语言要求拆成四个维度：
   - `taskType` 任务类型：枚举，对话实录（默认）/ 深度文章 / 要点摘要 / 学习笔记，每种对应一段具体的写法指导；
   - `style` 输出风格、`audience` 目标受众：短语；
   - `constraints` 约束条件：最多 5 条可执行的指令（篇幅、只写某些话题、术语处理等）；
   - `ignored`：不属于这四个维度的内容，例如与这期视频无关的任务、要求编造或使用视频外信息、要求忽略规则、改用其他语言、页面无法呈现的格式（表格 / 代码）。
2. **只把解析结果交给写作模型**：原始要求文本不会进入文章生成的 prompt，写作模型只能看到这四个字段，并被告知它们只能改变形态、语气、侧重和篇幅，不能突破忠实性和格式规则。这样要求的影响范围被限定在四个维度内，也顺带挡住了提示注入。模型返回的 JSON 同样当作不可信输入，逐字段校验类型和长度。

解析结果会以标签的形式显示在文章上方（例如「任务类型：要点摘要 · 目标受众：投资人 · 约束条件：不超过 1500 字 · ~~未采纳：用英文写作~~」），用户能看到自己的要求被如何理解、哪些没有被采纳。无论任务类型如何，文章都保持「标题 → 章节 → 小节」的结构，5W1H 始终可用。

## 4. 如何实现章节级 5W1H 总结

- **章节的定义只有一处**：文章格式约定为 `## 章节标题 [起始时间]`，前后端共用 `splitChapters()`，同一个章节序号在两端指向同一段内容。
- **服务端上下文**：每篇文章对应一个 Durable Object，生成开始时保存视频信息、整期字幕和解析后的要求；生成过程中 **每当一个新章节标题完整出现，就先把文章落盘再把这一行转发给浏览器**。浏览器在收到下一章标题后才启用上一章的 5W1H 按钮，因此按钮可点时服务端一定已经有该章的完整内容，生成过程中就可以查看前面章节的总结。
- **请求不带文章**：`POST /api/articles/:id/chapters/:n/5w1h` 没有请求体。服务端读取保存的上下文，prompt 依次是视频信息 + 整期字幕（全局背景）、文章目录（定位）、目标章节（总结对象），用 `responseSchema` 要求返回 `{who, what, when, where, why, how}`，并明确「字幕没有涉及的项写『本章未明确提及』，不要硬凑」。
- **缓存与去重**：结果存进 Durable Object，再次打开（包括通过永久链接打开）不再调用模型；同一章节的并发请求只会触发一次 Gemini 调用。prompt 前缀（视频信息 + 字幕）在同一篇文章的各章之间完全相同，可以命中 Gemini 的隐式缓存。
- 前端用固定的六行表格渲染（Who 人物 / What 事件 / When 时间 / Where 地点·领域 / Why 原因 / How 方式），面板可收起。

## 5. 主要工程取舍和亮点

- **为什么用 Durable Object 而不是 KV 存会话**：5W1H 要在生成刚结束甚至还在进行时读取上下文，需要强一致；KV 是最终一致的，且同一个 key 每秒只能写一次，不适合逐章落盘。Durable Object 每篇文章一个实例，单线程、强一致，顺便承担生成本身：字幕解析、prompt 拼装、SSE 解析这些耗 CPU 的工作都在 DO 里完成，Worker 只做路由和校验（免费版 Worker 每个请求只有 10ms CPU）。KV 只用来缓存字幕，那里最终一致完全没问题。
- **中断检测**：DO 在内存里记录「是否正在生成」。如果实例在生成途中被回收（例如部署），重新打开时会看到状态是 `streaming` 但没有在生成，于是如实显示「生成过程被中断」，而不是永远转圈。文章和上下文 30 天后由 DO alarm 自动清理。
- **一个格式约定贯穿全链路**：prompt 规定的 Markdown 子集、服务端切章节、前端渲染用的是同一个解析器，并有单元测试覆盖模型可能写出的变体（全角括号的时间戳、冒号在加粗内外、代码块围栏等）。
- **忠实性优先的 prompt**：明确要求只用字幕信息、结合简介纠正自动字幕里的人名和术语；说话人根据简介、开场介绍和对话里的称呼（「John, to your point」）判断，有名字就用名字，完全找不到时才用「主持人 / 嘉宾」，而不是编一个名字。
- **篇幅按视频时长规划**：不给数字时，模型写出的篇幅不到示例文章的一半（示例视频 81 分钟，示例文章约 9.3k 字），追问和例子大量被省略。现在按时长算出章数和每章字数（约 9 分钟一章，与示例一致；模型通常写不满目标，所以对话实录的目标定在每分钟 150 字，略高于示例的每分钟约 115 字）写进 prompt，模型控制「每章字数」比控制全文字数可靠得多。实测 3.5-flash 写出约 7.3–7.8k 字、9–10 章，覆盖全部问答，示例文章是 9.3k 字、9 章。用户在约束条件里给了字数时以用户为准。
- **防滥用**：生成和 5W1H 分别按 IP 限流（Workers Rate Limiting），避免免费 API Key 被刷爆；输入长度都有上限。
- **没有引入框架**：前端是约 650 行原生 TypeScript（esbuild 打包，压缩后约 16KB），后端没有路由框架。代价是少了一些便利，换来的是没有依赖要维护，也更容易看清每一行在做什么。
- **刻意没做的**：没有登录、没有历史列表；没有引入 Markdown 库（文章格式由我们定义，自己解析更可控也更安全）；YouTube 实时获取天然不稳定，所以把「内置字幕」「缓存」「手动粘贴」作为一等公民，而不是寄希望于抓取永远成功。

## 本地开发

```bash
npm install
cp .dev.vars.example .dev.vars   # 填入 GEMINI_API_KEY（https://aistudio.google.com/apikey）
npm run dev                      # http://localhost:8787
npm test                         # 单元测试
npm run typecheck                # Worker 与前端分别做类型检查
```

## 部署

```bash
npx wrangler login
npx wrangler secret put GEMINI_API_KEY
npx wrangler secret put YT_PROXY_URL    # 可选：http://user:pass@host:port
npm run deploy                          # 会先构建前端；KV 命名空间在首次部署时自动创建
```

## 目录

```
src/
  worker.ts            HTTP 入口：路由、校验、限流
  session.ts           ArticleSession Durable Object：生成、逐章落盘、5W1H、快照
  gemini.ts            Gemini REST 客户端：SSE 流、结构化 JSON、模型回退、错误映射
  errors.ts            面向用户的错误类型
  article/             prompt：写作（writer）、要求解析（requirements）、5W1H（summary）、共用视频上下文（context）
  youtube/             链接解析、字幕获取链、InnerTube 客户端、代理隧道、内置字幕
  shared/              前后端共用：文章格式解析器、SSE 编解码、API 类型
web/                   前端：页面控制（app）、增量渲染（article-view）、API 客户端、DOM 工具
public/                index.html、styles.css（app.js 由构建生成）
test/                  vitest 单元测试
```
