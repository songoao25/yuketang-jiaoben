# 用 ego lite 无人值守刷课

雨课堂新版课程页把学习内容放在 `/ai-workspace/lms-graph` 里：从「学习内容」点一个视频会**新开标签页**，
旧版目录页里的按钮点完就停在目录。油猴脚本仍然可用，但「打开课程 → 找未完成视频 → 开始」这几步需要人点。

这个目录把这几步固化成 ego lite（ego-browser）脚本：直接驱动你已登录的浏览器，不装扩展、不用手动点。

## 前置

- 已安装 `ego-browser`，并在它的浏览器里登录雨课堂；
- `tools/ego/targets.json` 里的 `space`（TaskSpace id）指向那个已登录空间；
- 浏览器保持运行，窗口不需要在前台（脚本会伪装焦点/可见性）。

## 用法

```bash
# 每一轮：检查 → 注入/恢复 → 拉回倍速；建议放后台每 3 分钟跑一次
while true; do ego-browser nodejs < tools/ego/course-runner.mjs 2>&1 | tee -a /tmp/ykt-run.log; sleep 180; done
```

单轮输出是一行 JSON：每门课的当前节点、播放进度、倍速、完成度、本轮动作。

收尾核对（统计每个单元是否已完成、按类型分组）：

```bash
ego-browser nodejs < tools/ego/verify-courses.mjs
```

## targets.json

```json
{
  "space": 4,
  "playbackRate": 4,
  "courses": [
    { "id": "33793548", "name": "互联网金融" },
    { "id": "33793565", "name": "人工智能导论" }
  ]
}
```

- `space`：`listTaskSpaces()` 里带雨课堂标签的空间 id；
- `playbackRate`：写进 `localStorage['ykt_playback_rate']`，脚本启动时读取（1–8，默认 2）；
- `courses`：要刷的课堂 id（课程页 URL 里的 `classroom_id`）。

## 一轮做什么

1. 找到每门课正在运行的学习页标签；标签被关掉时，从 v2 学习内容页重新点开第一个未完成视频；
2. 注入 `yuketang.js`，并补上 `document.hasFocus/visibilityState` 伪装（浏览器在后台也能继续）；
3. 面板显示「开始刷课」就点开始；视频暂停就恢复播放；倍速低于配置值就拉回；
4. 输出状态。

脚本自己的 `AiWorkspaceRunner` 会在同一个标签里点下一节，一直播到课程结束（按钮变成「刷完啦~」，`window.__yktStatus.state === 'done'`）。

## 中断后恢复

- **浏览器/标签被关**：重新跑一轮 `course-runner.mjs` 即可，它会从课程学习内容页找第一个未完成视频，重新注入并开始；
- **Agent 会话结束**：后台循环如果是 nohup 起的会继续跑；如果是会话内后台任务，可能随之结束。重新起循环即可，脚本会从当前节点续播（学习内容页记录着进度）；
- **电脑重启**：重新登录雨课堂后跑一轮；`targets.json` 里的 space id 可能变化，先 `listTaskSpaces()` 确认；
- **判断是否在跑**：`tail -f /tmp/ykt-run.log`，每 3 分钟一行；没有新行就说明循环停了。

## 限制

- 倍速只影响播放器；平台是否接受更高倍速取决于它自己的完成判定，建议先用一门课验证再全量提高；
- 视频必须真实播到结尾，总时长下限 = 视频总时长 ÷ 倍速，无法「跳着刷」；
- 雨课堂改版可能改 DOM，脚本里的选择器（`.nav-item-leaf-box`、`#btn-start` 等）需要跟着改；
- 本工具只负责「驱动 + 监控」，登录态、验证码、风控提示仍需人处理（`task.handOff()`）。
- 作业/测验的 AI 自动答题在 ego 环境不可用：脚本依赖 Tampermonkey 的 `GM_xmlhttpRequest`（自带 `fetch` shim 只能部分替代，跨域 AI 接口仍会被 CORS 拦），OCR 还依赖 `@require` 引入的 html2canvas 与 Tesseract；缺依赖时脚本会记一条错误然后跳过该作业，不影响视频刷课。
