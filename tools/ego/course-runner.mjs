// 用 ego lite 驱动雨课堂新版学习页（ai-workspace）无人值守刷课。
//
// 用法（ego lite 已安装、浏览器里已登录雨课堂）：
//   ego-browser nodejs < tools/ego/course-runner.mjs
//
// 每轮做四件事：
//   1. 找到每门课正在运行的学习页标签；没有就从 v2 课程页打开第一个未完成视频；
//   2. 注入 yuketang.js（自带面板与自动播放），补上焦点/可见性伪装；
//   3. 视频暂停就恢复、倍速不足就拉回配置值；
//   4. 输出一行 JSON 状态，交给外层循环（见 tools/ego/README.md）。
//
// 只依赖 ego lite 的 TaskSpace/Page API 与本地 yuketang.js，不依赖 Playwright。

const { readFile } = await import('node:fs/promises');
const { homedir } = await import('node:os');

// ego lite 的 Node 进程 cwd 是 /，所以用 home 拼默认仓库位置；放在别处就改这里。
const REPO = homedir() + '/code/yuketang-jiaoben';
const TARGETS = JSON.parse(await readFile(REPO + '/tools/ego/targets.json', 'utf8'));
const scriptSource = await readFile(REPO + '/yuketang.js', 'utf8');
const SPEED = String(TARGETS.playbackRate || 2);

const task = await takeOverTaskSpace(TARGETS.space);
const out = { ts: new Date().toISOString(), lessons: [] };

const inject = async (page) => {
  await page.evaluate(({ source, speed }) => {
    try { localStorage.setItem('ykt_playback_rate', speed); } catch (e) {}
    Object.defineProperties(document, {
      hidden: { value: false, configurable: true },
      visibilityState: { value: 'visible', configurable: true },
      hasFocus: { value: () => true, configurable: true },
    });
    if (typeof window.unsafeWindow === 'undefined') window.unsafeWindow = window;
    if (typeof window.GM_xmlhttpRequest !== 'function') {
      window.GM_xmlhttpRequest = function(details) {
        details = details || {};
        var opts = { method: details.method || 'GET', headers: details.headers || {} };
        if (details.data) opts.body = details.data;
        var aborted = false;
        fetch(details.url, opts)
          .then(r => r.text().then(t => ({ status: r.status, responseText: t, responseHeaders: '' })))
          .then(res => { if (!aborted && details.onload) details.onload(res); })
          .catch(err => { if (!aborted && details.onerror) details.onerror(err); });
        return { abort() { aborted = true; if (details.onabort) details.onabort(); } };
      };
    }
    (0, eval)(source);
  }, { source: scriptSource, speed: SPEED });
  await new Promise(r => setTimeout(r, 2500));
};

const stateOf = (page) => page.evaluate(() => {
  const doc = document.getElementById('ykt-helper-iframe')?.contentDocument;
  const video = document.querySelector('video');
  return {
    url: location.href.replace('https://www.yuketang.cn', ''),
    status: window.__yktStatus?.state || null,
    hasPanel: !!doc,
    start: doc?.getElementById('btn-start')?.textContent?.trim() || '',
    video: video ? { t: Math.round(video.currentTime), d: Math.round(video.duration), paused: video.paused, rate: video.playbackRate } : null,
    lastLog: doc?.getElementById('info')?.innerText?.split('\n').slice(-1)[0] || '',
    completion: ((document.body.innerText || '').match(/完成度\s*([\d.]+%)/) || [])[1] || null,
  };
});

const tabs = await task.tabs();
for (const course of TARGETS.courses) {
  const entry = { course: course.name, id: course.id };
  const tab = tabs.find(t => (t.url || '').includes('lms-graph/' + course.id));
  if (!tab) {
    entry.missing = true;
    out.lessons.push(entry);
    continue;
  }
  try {
    const page = tab.label ? task.page(tab.label) : await task.adopt(tab.page);
    entry.actions = [];
    let state = await stateOf(page);
    if (!state.hasPanel) {
      await inject(page);
      entry.actions.push('reinject');
      state = await stateOf(page);
    }
    if (state.start === '开始刷课') {
      await page.evaluate(() => document.getElementById('ykt-helper-iframe').contentDocument.getElementById('btn-start').click());
      entry.actions.push('start');
    }
    const rate = Number(SPEED);
    if (state.video && state.video.paused && state.video.t < state.video.d - 2) {
      await page.evaluate((r) => {
        const video = document.querySelector('video');
        if (video) { video.playbackRate = r; video.muted = true; video.play().catch(() => {}); }
      }, rate);
      entry.actions.push('resume');
    } else if (state.video && !state.video.paused && state.video.rate < rate) {
      await page.evaluate((r) => {
        const video = document.querySelector('video');
        if (video) video.playbackRate = r;
      }, rate);
      entry.actions.push('speed-up');
    }
    entry.state = await stateOf(page);
  } catch (err) {
    entry.error = String(err).slice(0, 140);
  }
  out.lessons.push(entry);
}

// 课程标签被关掉时：从 v2 学习内容页重新找到第一个未完成视频并拉起。
for (const entry of out.lessons.filter(x => x.missing)) {
  try {
    const p1 = task.page('p1');
    const url = 'https://www.yuketang.cn/v2/web/studentLog/' + entry.id
      + '?university_id=2656&platform_id=3&classroom_id=' + entry.id + '&content_url=&tab=content';
    await p1.goto(url, { waitUntil: 'load', timeout: 30000 });
    await new Promise(r => setTimeout(r, 6000));
    const leaf = await p1.evaluate(() => {
      const frame = document.querySelector('iframe');
      const doc = frame?.contentDocument;
      if (!doc) return { ok: false };
      const target = [...doc.querySelectorAll('.leaf-detail')]
        .find(d => /icon--shipin/.test(d.innerHTML) && !/已完成/.test(d.innerText));
      if (!target) return { ok: false };
      target.scrollIntoView({ block: 'center' });
      const rect = target.getBoundingClientRect();
      const frameRect = frame.getBoundingClientRect();
      return {
        ok: true,
        x: frameRect.left + rect.left + rect.width / 2,
        y: frameRect.top + rect.top + rect.height / 2,
      };
    });
    if (!leaf.ok) { entry.recover = 'no-unfinished-video'; continue; }
    await p1.mouse.click(leaf.x, leaf.y, { label: 'recover lesson' });
    await new Promise(r => setTimeout(r, 5000));
    const nextTabs = await task.tabs();
    const nextTab = nextTabs.find(t => (t.url || '').includes('lms-graph/' + entry.id));
    if (!nextTab) { entry.recover = 'no-lesson-tab'; continue; }
    const page = nextTab.label ? task.page(nextTab.label) : await task.adopt(nextTab.page);
    await new Promise(r => setTimeout(r, 1200));
    await inject(page);
    const clicked = await page.evaluate(() => {
      const doc = document.getElementById('ykt-helper-iframe')?.contentDocument;
      const button = doc?.getElementById('btn-start');
      if (button) button.click();
      return !!button;
    });
    entry.recover = clicked ? 'started' : 'start-failed';
  } catch (err) {
    entry.recover = 'error:' + String(err).slice(0, 100);
  }
}

console.log(JSON.stringify(out));
