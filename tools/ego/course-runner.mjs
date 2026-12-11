// 用 ego lite 驱动雨课堂新版学习页（ai-workspace）无人值守刷课。
//
// 用法（ego lite 已安装、浏览器里已登录雨课堂）：
//   ego-browser nodejs < tools/ego/course-runner.mjs
//
// 每一轮：找标签 → 注入/重启 → 恢复播放 → 卡住检测 → 完成/补漏判定 → 输出状态。
// 由外层循环（见 tools/ego/README.md）反复调用，直到两门课完成度 100%。

const { readFile, writeFile } = await import('node:fs/promises');
const { homedir } = await import('node:os');

// ego lite 的 Node 进程 cwd 是 /，用 home 拼默认仓库位置；放在别处就改这里。
const REPO = homedir() + '/code/yuketang-jiaoben';
const STATE_PATH = '/tmp/ykt-runner-state.json';
const STUCK_MS = 15 * 60 * 1000;
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

const TARGETS = JSON.parse(await readFile(REPO + '/tools/ego/targets.json', 'utf8'));
const scriptSource = await readFile(REPO + '/yuketang.js', 'utf8');
const SPEED = String(TARGETS.playbackRate || 2);

let prevState = {};
try { prevState = JSON.parse(await readFile(STATE_PATH, 'utf8')); } catch (_) { /* 首次运行 */ }

let task;
try {
  task = await takeOverTaskSpace(TARGETS.space);
} catch (err) {
  // 任务被判定结束后需要显式 claim 才能继续（用户已要求持续刷完）
  task = await claimTaskSpace(TARGETS.space);
}
const out = { ts: new Date().toISOString(), lessons: [] };
const advanceWait = { };

const inject = async (page, speed = SPEED) => {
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
  }, { source: scriptSource, speed: String(speed) });
  await sleep(2500);
};

const isComplete = (value) => {
  const matched = /^(\d+)\/(\d+)$/.exec(value || '');
  return Boolean(matched) && Number(matched[1]) > 0 && matched[1] === matched[2];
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
    // 以左侧目录里「视频」节点的完成数作为真实进度，页面顶部的「完成度」是平台加权值，偏差很大
    completion: (() => {
      const boxes = [...document.querySelectorAll('.nav-item-leaf-box')];
      if (!boxes.length) return null;
      let done = 0;
      let video = 0;
      boxes.forEach((b) => {
        const text = b.innerText || '';
        if (!/视频/.test(text)) return;
        video += 1;
        if (b.querySelector('.leaf-item-status .icon-yuanquangou-mianzhuang')) done += 1;
      });
      return video ? done + '/' + video : null;
    })(),
  };
});

const clickStart = async (page) => page.evaluate(() => {
  const doc = document.getElementById('ykt-helper-iframe')?.contentDocument;
  const button = doc?.getElementById('btn-start');
  if (button) button.click();
  return !!button;
});

const reloadAndResume = async (page) => {
  await page.reload({ waitUntil: 'load', timeout: 30000 });
  await sleep(5000);
  await inject(page);
  await clickStart(page);
};

// 打开课程学习内容页，点第一个未完成的视频，返回新标签的 Page。
const openFirstUnfinished = async (courseId) => {
  // 不复用固定标签 p1（可能被关闭），找现有的学习内容页或新开一个
  const allTabs = await task.tabs();
  const contentTab = allTabs.find(t => t.url && t.url.includes('studentLog/'));
  const p1 = contentTab && contentTab.label ? task.page(contentTab.label) : await task.newPage();
  const url = 'https://www.yuketang.cn/v2/web/studentLog/' + courseId
    + '?university_id=2656&platform_id=3&classroom_id=' + courseId + '&content_url=&tab=content';
  await p1.goto(url, { waitUntil: 'load', timeout: 30000 });
  await sleep(4000);
  // 学习内容 iframe 是异步加载的，等节点列表真正出现再找，避免误判「没有未完成视频」
  try {
    await p1.waitForFunction(() => {
      const frame = document.querySelector('iframe');
      const doc = frame && frame.contentDocument;
      return !!(doc && doc.querySelectorAll('.leaf-detail').length > 0);
    }, undefined, { timeout: 25000 });
  } catch (_) { /* 超时则按空处理 */ }
  await sleep(1000);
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
  if (!leaf.ok) return null;
  await p1.mouse.click(leaf.x, leaf.y, { label: 'open unfinished lesson' });
  await sleep(5000);
  const tabs = await task.tabs();
  const tab = tabs.find(t => (t.url || '').includes('lms-graph/' + courseId));
  if (!tab) return null;
  return tab.label ? task.page(tab.label) : await task.adopt(tab.page);
};

const tabs = await task.tabs();
const now = Date.now();

for (const course of TARGETS.courses) {
  const entry = { course: course.name, id: course.id, actions: [] };
  const rate = Number(course.playbackRate || SPEED);
  const tab = tabs.find(t => (t.url || '').includes('lms-graph/' + course.id));
  if (!tab) {
    entry.missing = true;
    out.lessons.push(entry);
    continue;
  }
  try {
    const page = tab.label ? task.page(tab.label) : await task.adopt(tab.page);
    // 关键：让 CDP 把页面保持 active，否则后台标签的计时节流会让平台只记 70~85% 的进度
    try { await page.cdp('Page.setWebLifecycleState', { state: 'active' }); } catch (_) {}
    // 1x 的课程对后台节流最敏感，每轮把它切到前台；2x 的后台也能正常记
    if (course.playbackRate === 1) {
      try { await page.cdp('Page.bringToFront'); } catch (_) {}
    }
    let state = await stateOf(page);
    entry.completion = state.completion;

    if (isComplete(state.completion)) {
      entry.done = true;
      out.lessons.push(entry);
      prevState[course.id] = { url: state.url, t: state.video?.t ?? null, ts: now, completion: state.completion };
      continue;
    }

    if (!state.hasPanel) {
      await inject(page, rate);
      entry.actions.push('reinject');
      state = await stateOf(page);
    }

    const prev = prevState[course.id];
    if (prev && prev.url === state.url && prev.t === (state.video?.t ?? null) && now - prev.ts > STUCK_MS) {
      await reloadAndResume(page);
      entry.actions.push('stuck-reload');
      state = await stateOf(page);
    }

    if (state.start === '开始刷课') {
      await clickStart(page);
      entry.actions.push('start');
    }

    // 兜底：视频停在结尾时，不要立刻切下一节——平台按心跳分段记进度，
    // 立即切换会让最后几段记录丢失、节点永久停在 80% 左右。
    if (state.video && state.video.paused && state.video.d > 1 && state.video.t >= state.video.d - 1) {
      const advanceKey = course.id + ':' + state.url;
      const nowTs = Date.now();
      if (!advanceWait[advanceKey]) {
        advanceWait[advanceKey] = nowTs;
        // 回退 30 秒保持播放，等平台把最后几段记录补上
        await page.evaluate(() => {
          const v = document.querySelector('video');
          if (!v || !v.duration) return;
          v.currentTime = Math.max(0, v.duration - 30);
          v.muted = true;
          v.play().catch(() => {});
        }).catch(() => null);
        entry.actions.push('wait-record');
      } else if (nowTs - advanceWait[advanceKey] >= 90000) {
        const advanced = await page.evaluate(() => {
          const boxes = [...document.querySelectorAll('.nav-item-leaf-box')];
          const idx = boxes.findIndex(b => b.querySelector('.leaf-item.is-active'));
          if (idx < 0) return null;
          const next = boxes[idx + 1];
          if (!next) return null;
          next.scrollIntoView({ block: 'center' });
          (next.firstChild || next).click();
          return (next.innerText || '').replace(/\s+/g, ' ').slice(0, 30);
        }).catch(() => null);
        delete advanceWait[advanceKey];
        if (advanced) entry.actions.push('advance-after-record');
      } else {
        entry.actions.push('waiting-record');
      }
    }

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

    if (state.start === '刷完啦~' && !isComplete(state.completion)) {
      const reopened = await openFirstUnfinished(course.id);
      if (reopened) {
        try { await reopened.cdp('Page.setWebLifecycleState', { state: 'active' }); } catch (_) {}
        await inject(reopened, rate);
        await clickStart(reopened);
        entry.actions.push('refill');
      } else {
        entry.actions.push('refill-none');
      }
    }

    entry.state = await stateOf(page);
    prevState[course.id] = { url: entry.state.url, t: entry.state.video?.t ?? null, ts: now, completion: entry.state.completion };
  } catch (err) {
    entry.error = String(err).slice(0, 140);
  }
  out.lessons.push(entry);
}

// 标签被关掉时：从 v2 学习内容页重新点开第一个未完成视频。
for (const entry of out.lessons.filter(x => x.missing)) {
  try {
    const page = await openFirstUnfinished(entry.id);
    if (!page) { entry.recover = 'no-unfinished-video'; continue; }
    try { await page.cdp('Page.setWebLifecycleState', { state: 'active' }); } catch (_) {}
    const recoverRate = Number((TARGETS.courses.find(c => c.id === entry.id) || {}).playbackRate || SPEED);
    await inject(page, recoverRate);
    const clicked = await clickStart(page);
    entry.recover = clicked ? 'started' : 'start-failed';
    prevState[entry.id] = { url: null, t: null, ts: now, completion: null };
  } catch (err) {
    entry.recover = 'error:' + String(err).slice(0, 100);
  }
}

try { await writeFile(STATE_PATH, JSON.stringify(prevState)); } catch (_) {}
console.log(JSON.stringify(out));
