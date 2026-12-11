// ==UserScript==
// @name         雨课助手
// @namespace    http://tampermonkey.net/
// @version      3.0.9
// @description  针对雨课堂视频进行自动播放，配置AI自动答题
// @author       风之子
// @license      GPL3
// @match        *://*.yuketang.cn/*
// @match        *://*.gdufemooc.cn/*
// @run-at       document-start
// @icon         http://yuketang.cn/favicon.ico
// @grant        unsafeWindow
// @grant        GM_xmlhttpRequest
// @connect      127.0.0.1
// @connect      api.openai.com
// @connect      api.moonshot.cn
// @connect      api.deepseek.com
// @connect      dashscope.aliyuncs.com
// @connect      api.anthropic.com
// @connect      *
// @connect      cdn.jsdelivr.net
// @connect      unpkg.com
// @require      https://cdnjs.cloudflare.com/ajax/libs/html2canvas/1.4.1/html2canvas.min.js
// @require      https://unpkg.com/tesseract.js@v2.1.0/dist/tesseract.min.js
// ==/UserScript==

(() => {
  'use strict';

  let panel; // UI 面板实例后置初始化

  // 供本机管理台 / 外部驱动读取的运行状态（挂在页面 window 上）
  function setRunStatus(state, extra = {}) {
    try {
      window.__yktStatus = Object.assign(
        {},
        window.__yktStatus || {},
        { version: Config.version, state, ts: Date.now(), url: location.href },
        extra
      );
    } catch (_) { /* 忽略 */ }
  }

  // ---- 脚本配置，用户可修改 ----
  const Config = {
    version: '3.0.9',     // 版本号
    // 视频播放倍速：默认 2，可用 localStorage['ykt_playback_rate'] 覆盖（1–8）
    playbackRate: (() => {
      try {
        const saved = Number(localStorage.getItem('ykt_playback_rate'));
        return saved >= 1 && saved <= 8 ? saved : 2;
      } catch (_) {
        return 2;
      }
    })(),
    pptInterval: 3000,    // ppt翻页间隔
    videoLoadTimeout: 60, // 秒：等待视频真正加载/开始播放的最长时间（可在面板改）
    switchDelay: 3,       // 秒：切换章节后先等页面加载，再判断播放
    // 本机管理台（ykt App / CLI）配置同步：服务只监听 127.0.0.1，端口范围与 App 一致
    appSync: {
      ports: [8899, 8900, 8901, 8902, 8903, 8904, 8905, 8906, 8907, 8908, 8909, 8910],
      timeout: 400,
    },
    storageKeys: {        // 使用者勿动
      progress: '[雨课堂脚本]刷课进度信息',
      ai: 'ykt_ai_conf',
      proClassCount: 'pro_lms_classCount',
      feature: 'ykt_feature_conf', // 是否开启AI作答/自动评论
      pendingAutoStart: 'ykt_pending_auto_start',
      waits: 'ykt_wait_conf',       // 视频加载/切换等待设置
      appPort: 'ykt_app_port'      // 上次成功同步配置的本机端口
    }
  };

  const Utils = {
    // 短暂睡眠，等待网页加载
    sleep: (ms = 1000) => new Promise(resolve => setTimeout(resolve, ms)),
    // 将一个 JSON 字符串解析为 JavaScript 对象
    safeJSONParse(value, fallback) {
      try {
        return JSON.parse(value);
      } catch (_) {
        return fallback;
      }
    },
    // 每隔一段时间检查某个条件是否满足（通过 checker 函数），如果满足就成功返回；如果超时仍未满足，就失败返回
    poll(checker, { interval = 1000, timeout = 20000 } = {}) {
      return new Promise(resolve => {
        const start = Date.now();
        const timer = setInterval(() => {
          if (checker()) {
            clearInterval(timer);
            resolve(true);
            return;
          }
          if (Date.now() - start > timeout) {
            clearInterval(timer);
            resolve(false);
          }
        }, interval);
      });
    },
    // 使用UI课程完成度来判别是否完成课程
    isProgressDone(text) {
      if (!text) return false;
      return text.includes('100%') || text.includes('99%') || text.includes('98%') || text.includes('已完成');
    },
    // 真实媒体是否播放完毕：只认 ended 或 currentTime 接近 duration，避免旧进度文本误判
    isMediaDone(media) {
      if (!media) return false;
      const duration = Number(media.duration || 0);
      const current = Number(media.currentTime || 0);
      if ([duration, current].some(n => !Number.isFinite(n))) return false;
      if (media.ended && current > 0.5) return true;
      return duration > 1 && current > 0.5 && current >= duration - 0.5;
    },
    mediaKey(media) {
      if (!media) return '';
      return String(media.currentSrc || media.src || '');
    },
    // 解析播放器上的 mm:ss / hh:mm:ss 文本（解析失败返回 null）
    parseClock(text) {
      const raw = String(text || '').trim();
      if (!raw) return null;
      const parts = raw.split(':').map(part => Number(part.trim()));
      if (parts.some(n => !Number.isFinite(n))) return null;
      return parts.reduce((total, part) => total * 60 + part, 0);
    },
    // 主要是规避firefox会创建多个iframe的问题
    inIframe() {
      return window.top !== window.self;
    },
    // 下滑到最底部，触发课程加载
    scrollToBottom(containerSelector) {
      const el = document.querySelector(containerSelector);
      if (el) el.scrollTop = el.scrollHeight;
    },
    // 从任意 URL 解析课堂 ID（面板在 iframe 内时用父页面 URL 调用）
    classroomIdFromUrl(url = '') {
      try {
        const target = new URL(url || location.href, location.href);
        const queryId = target.searchParams.get('classroom_id') || target.searchParams.get('classroomId');
        if (queryId) return queryId;
        const path = target.pathname;
        return path.match(/^\/ai-workspace\/lms-graph\/([^/]+)/)?.[1]
          || path.match(/^\/v2\/web\/studentLog\/([^/]+)/)?.[1]
          || path.match(/\/(\d+)\/studycontent$/)?.[1]
          || '';
      } catch (_) {
        return '';
      }
    },
    getCurrentClassroomId() {
      return this.classroomIdFromUrl(location.href);
    },
    returnUrl() { // 得到课程开始的url
      if (location.pathname.includes('/v2/web/studentLog/') || location.pathname.includes('pro/lms/')) {
        return location.href
      }
      return ""
    },
    isSupportedLearningPage() {
      const path = location.pathname;
      return path.includes('/ai-workspace/lms-graph/')
        || path.includes('/v2/web/')
        || path.includes('/pro/lms/');
    },
    waitForMountTarget(timeout = 15000) {
      const getTarget = () => document.body || document.documentElement;
      const existing = getTarget();
      if (existing) return Promise.resolve(existing);

      return new Promise(resolve => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          observer.disconnect();
          clearTimeout(timer);
          resolve(getTarget());
        };
        const observer = new MutationObserver(() => {
          if (getTarget()) finish();
        });
        observer.observe(document, { childList: true, subtree: true });
        document.addEventListener('DOMContentLoaded', finish, { once: true });
        window.addEventListener('load', finish, { once: true });
        const timer = setTimeout(finish, timeout);
      });
    },
    async getDDL() {
      const element = document.querySelector('video') || document.querySelector('audio');

      const fallback = 180_000;
      if (!element) return fallback;

      let duration = Number(element.duration);
      if (!Number.isFinite(duration) || duration <= 0) {
        await new Promise(resolve => element.addEventListener('loadedmetadata', resolve, { once: true }));
        duration = Number(element.duration);
      }

      const elementDurationMs = duration * 1000;               // 转为秒
      const timeout = Math.max(elementDurationMs * 3, 10_000); // 至少 10 秒（防极短视频）;
      return timeout;
    },
    // 关闭雨课堂的挂机/离开检测弹窗，避免遮罩拦截刷课流程
    dismissPopups() {
      const wrappers = document.querySelectorAll('.el-dialog__wrapper, .el-message-box__wrapper');
      for (const wrapper of wrappers) {
        const style = getComputedStyle(wrapper);
        const rect = wrapper.getBoundingClientRect();
        if (style.display === 'none' || style.visibility === 'hidden' || rect.width === 0) continue;
        const text = wrapper.innerText || '';
        const buttons = [...wrapper.querySelectorAll('button')];
        const clickBtn = label => {
          const btn = buttons.find(b => (b.innerText || '').trim().includes(label));
          if (btn) btn.click();
        };
        if (text.includes('好好学习') || text.includes('继续观看')) {
          clickBtn('继续观看');
        } else if (text.includes('报告老师')) {
          clickBtn('取消');
        }
      }
    }
  };

  // ---- 存储工具 ----
  const Store = {
    getProgress(url) {
      const raw = localStorage.getItem(Config.storageKeys.progress);
      const all = Utils.safeJSONParse(raw, {}) || { url: { outside: 0, inside: 0 } };
      if (!all[url]) {
        all[url] = { outside: 0, inside: 0 };
        localStorage.setItem(Config.storageKeys.progress, JSON.stringify(all));
      }
      return { all, current: all[url] };
    },
    setProgress(url, outside, inside = 0) {
      const raw = localStorage.getItem(Config.storageKeys.progress);
      const all = Utils.safeJSONParse(raw, {});
      all[url] = { outside, inside };
      localStorage.setItem(Config.storageKeys.progress, JSON.stringify(all));
    },
    removeProgress(url) {
      const raw = localStorage.getItem(Config.storageKeys.progress);
      const all = Utils.safeJSONParse(raw, {});
      delete all[url];
      localStorage.setItem(Config.storageKeys.progress, JSON.stringify(all));
    },
    getAIConf() {
      const raw = localStorage.getItem(Config.storageKeys.ai);
      const saved = Utils.safeJSONParse(raw, {}) || {};
      const conf = {
        url: saved.url ?? "https://api.deepseek.com/chat/completions",
        key: saved.key ?? "sk-xxxxxxx",
        model: saved.model ?? "deepseek-chat",
        apiFormat: saved.apiFormat ?? "openai", // openai 或 anthropic
        authMethod: saved.authMethod ?? "bearer", // bearer 或 x-api-key
      };
      localStorage.setItem(Config.storageKeys.ai, JSON.stringify(conf));
      return conf;
    },
    setAIConf(conf) {
      localStorage.setItem(Config.storageKeys.ai, JSON.stringify(conf));
    },
    getProClassCount() {
      const value = localStorage.getItem(Config.storageKeys.proClassCount);
      return value ? Number(value) : 1;
    },
    setProClassCount(count) {
      localStorage.setItem(Config.storageKeys.proClassCount, count);
    },
    getFeatureConf() {
      const raw = localStorage.getItem(Config.storageKeys.feature);
      const saved = Utils.safeJSONParse(raw, {}) || {};
      const conf = {
        autoAI: saved.autoAI ?? false,
        autoComment: saved.autoComment ?? false,
      };
      localStorage.setItem(Config.storageKeys.feature, JSON.stringify(conf));
      return conf;
    },
    setFeatureConf(conf) {
      localStorage.setItem(Config.storageKeys.feature, JSON.stringify(conf));
    },
    getWaitConf() {
      const raw = localStorage.getItem(Config.storageKeys.waits);
      const saved = Utils.safeJSONParse(raw, {}) || {};
      const conf = {
        videoLoadTimeout: Number(saved.videoLoadTimeout) > 0 ? Number(saved.videoLoadTimeout) : Config.videoLoadTimeout,
        switchDelay: Number(saved.switchDelay) > 0 ? Number(saved.switchDelay) : Config.switchDelay,
      };
      localStorage.setItem(Config.storageKeys.waits, JSON.stringify(conf));
      return conf;
    },
    setWaitConf(conf) {
      localStorage.setItem(Config.storageKeys.waits, JSON.stringify(conf));
    },
    // 按课堂分桶保存「待自动续跑」信息，多门课并行时互不覆盖。
    // 兼容旧版单条格式：旧值会被迁移成 { classroomId: entry }。
    readPendingBucket() {
      const raw = localStorage.getItem(Config.storageKeys.pendingAutoStart);
      const saved = Utils.safeJSONParse(raw, null);
      if (!saved || typeof saved !== 'object') return {};
      if (saved.classroomId) return { [saved.classroomId]: saved };
      return saved;
    },
    writePendingBucket(bucket) {
      localStorage.setItem(Config.storageKeys.pendingAutoStart, JSON.stringify(bucket || {}));
    },
    getPendingAutoStart(classroomId = '') {
      const bucket = this.readPendingBucket();
      const now = Date.now();
      let result = null;
      let changed = false;
      Object.keys(bucket).forEach(key => {
        const item = bucket[key];
        if (!item || !item.classroomId || !item.ts || now - item.ts > 30 * 60 * 1000) {
          delete bucket[key];
          changed = true;
          return;
        }
        if (classroomId && String(item.classroomId) !== String(classroomId)) return;
        if (!result || item.ts > result.ts) result = item;
      });
      if (changed) this.writePendingBucket(bucket);
      return result;
    },
    setPendingAutoStart(classroomId = '', returnUrl = '') {
      if (!classroomId) return;
      const bucket = this.readPendingBucket();
      const prev = bucket[classroomId] || {};
      bucket[classroomId] = {
        classroomId,
        returnUrl: returnUrl || prev.returnUrl || '',
        ts: Date.now()
      };
      this.writePendingBucket(bucket);
    },
    clearPendingAutoStart(classroomId = '') {
      if (!classroomId) {
        localStorage.removeItem(Config.storageKeys.pendingAutoStart);
        return;
      }
      const bucket = this.readPendingBucket();
      delete bucket[classroomId];
      this.writePendingBucket(bucket);
    },
  };

  // ---- 本机管理台配置同步 ----
  // 打开雨课堂页面时，尝试从本机 ykt App / CLI 的本地服务（127.0.0.1:8899~8910）拉取
  // AI 与功能配置。未启动本地服务、同步关闭或本机尚未保存过配置时，静默回退到网页面板设置。
  const AppSync = {
    endpoint(port) {
      return `http://127.0.0.1:${port}/api/config`;
    },
    cachedPort() {
      const value = Number(localStorage.getItem(Config.storageKeys.appPort));
      return Config.appSync.ports.includes(value) ? value : 0;
    },
    rememberPort(port) {
      try {
        localStorage.setItem(Config.storageKeys.appPort, String(port));
      } catch (_) { /* 忽略隐私模式下的写入失败 */ }
    },
    candidatePorts() {
      const cached = this.cachedPort();
      if (!cached) return Config.appSync.ports.slice();
      return [cached].concat(Config.appSync.ports.filter(port => port !== cached));
    },
    fetchPort(port) {
      return new Promise(resolve => {
        if (typeof GM_xmlhttpRequest !== 'function') return resolve(null);
        let settled = false;
        const finish = value => {
          if (settled) return;
          settled = true;
          resolve(value);
        };
        try {
          GM_xmlhttpRequest({
            method: 'GET',
            url: this.endpoint(port),
            headers: { 'X-YKT-Client': 'userscript' },
            timeout: Config.appSync.timeout,
            onload: res => {
              if (res.status !== 200) return finish(null);
              try {
                const data = JSON.parse(res.responseText);
                finish(data && data.ok && data.app === 'ykt' ? data : null);
              } catch (_) {
                finish(null);
              }
            },
            onerror: () => finish(null),
            ontimeout: () => finish(null),
          });
        } catch (_) {
          finish(null);
        }
      });
    },
    fetchFromApp() {
      const ports = this.candidatePorts();
      return new Promise(resolve => {
        let pending = ports.length;
        let done = false;
        ports.forEach(port => {
          this.fetchPort(port).then(data => {
            if (done) return;
            if (data) {
              done = true;
              this.rememberPort(port);
              resolve({ data, port });
              return;
            }
            pending -= 1;
            if (pending === 0) resolve(null);
          });
        });
      });
    },
    // 按段覆盖：只有本机保存过 "ai" / "features" 段时才覆盖对应网页设置，
    // 避免「只配了 AI」时把网页面板里的功能开关重置为 false。
    apply({ data }) {
      if (!data.sync || !data.sync.enabled) return [];
      const applied = [];
      const hasAI = data.hasAI !== undefined ? Boolean(data.hasAI) : Boolean(data.configured);
      const hasFeatures = data.hasFeatures !== undefined ? Boolean(data.hasFeatures) : Boolean(data.configured);
      if (hasAI) {
        const ai = data.ai || {};
        const saved = Store.getAIConf();
        Store.setAIConf({
          url: ai.url || saved.url,
          key: ai.key || saved.key,
          model: ai.model || saved.model,
          apiFormat: ai.apiFormat || saved.apiFormat,
          authMethod: ai.authMethod || saved.authMethod,
        });
        applied.push('AI');
      }
      if (hasFeatures) {
        Store.setFeatureConf({
          autoAI: Boolean(data.features && data.features.autoAI),
          autoComment: Boolean(data.features && data.features.autoComment),
        });
        applied.push('功能开关');
      }
      if (applied.length && panel && typeof panel.refreshSettings === 'function') panel.refreshSettings();
      return applied;
    },
    async sync() {
      const result = await this.fetchFromApp();
      if (!result) return false;
      if (!result.data.sync || !result.data.sync.enabled) {
        if (panel) panel.log('本机配置同步已关闭，继续使用网页面板设置');
        return false;
      }
      if (!result.data.configured) {
        if (panel) panel.log('本机 App 尚未保存配置，继续使用网页面板设置');
        return false;
      }
      const applied = this.apply(result);
      if (panel && applied.length) panel.log(`已从本机 App 同步配置：${applied.join('与')}（端口 ${result.port}）`);
      return applied.length > 0;
    },
  };

  // ---- UI 面板 ----
  function createPanel() {
    const iframe = document.createElement('iframe');
    iframe.style.position = 'fixed';
    iframe.style.top = '40px';
    iframe.style.left = '40px';
    iframe.style.width = '520px';
    iframe.style.height = '340px';
    iframe.style.zIndex = '999999';
    iframe.style.border = 'none';
    iframe.style.borderRadius = '12px';
    iframe.style.background = 'transparent';
    iframe.style.overflow = 'hidden';
    iframe.style.boxShadow = '0 12px 32px rgba(0, 0, 0, 0.22)';
    iframe.setAttribute('frameborder', '0');
    iframe.setAttribute('id', 'ykt-helper-iframe');
    iframe.setAttribute('allowtransparency', 'true');
    const mountTarget = document.body || document.documentElement;
    if (!mountTarget) {
      throw new Error('面板挂载点不存在');
    }
    mountTarget.appendChild(iframe);

    const doc = iframe.contentDocument || iframe.contentWindow.document;
    doc.open();
    doc.write(`
      <style>
        :root {
          color-scheme: light dark;
          --panel-bg: #ffffff;
          --panel-bg-2: #f5f5f7;
          --label: #1d1d1f;
          --label-2: #6e6e73;
          --separator: rgba(0, 0, 0, 0.08);
          --accent: #007aff;
          --accent-hover: #0a84ff;
          --danger: #d70015;
          --danger-soft: rgba(215, 0, 21, 0.10);
          --control: rgba(0, 0, 0, 0.05);
          --control-hover: rgba(0, 0, 0, 0.09);
          --focus: rgba(0, 122, 255, 0.32);
        }
        @media (prefers-color-scheme: dark) {
          :root {
            --panel-bg: #2c2c2e;
            --panel-bg-2: #232326;
            --label: #f5f5f7;
            --label-2: #98989d;
            --separator: rgba(255, 255, 255, 0.09);
            --accent: #0a84ff;
            --accent-hover: #3d9bff;
            --danger: #ff6b60;
            --danger-soft: rgba(255, 69, 58, 0.14);
            --control: rgba(255, 255, 255, 0.08);
            --control-hover: rgba(255, 255, 255, 0.13);
            --focus: rgba(10, 132, 255, 0.45);
          }
        }
        html, body {
          overflow: hidden;
          margin: 0;
          padding: 0;
          font: 12px/1.6 -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", sans-serif;
          color: var(--label);
          background: transparent;
          -webkit-font-smoothing: antialiased;
        }

        .mini-basic {
          position: absolute;
          inset: 0;
          background: var(--accent);
          color: #ffffff;
          height: 100%;
          width: 100%;
          min-height: 42px;
          min-width: 42px;
          border-radius: 12px;
          text-align: center;
          line-height: 1;
          z-index: 1000000;
          cursor: pointer;
          display: none;
          align-items: center;
          justify-content: center;
          font-size: 12px;
          font-weight: 500;
        }
        .mini-basic.show { display: flex; }

        .panel {
          width: 100%;
          height: 100%;
          background: var(--panel-bg);
          border: 1px solid var(--separator);
          border-radius: 12px;
          position: relative;
          overflow: hidden;
        }

        .header {
          height: 38px;
          display: flex;
          align-items: center;
          justify-content: space-between;
          padding: 0 6px 0 12px;
          background: var(--panel-bg-2);
          border-bottom: 1px solid var(--separator);
          cursor: move;
          user-select: none;
        }
        .header-title {
          font-size: 13px;
          font-weight: 600;
          color: var(--label);
        }
        .tools ul {
          margin: 0;
          padding: 0;
          list-style: none;
          display: flex;
          gap: 2px;
        }
        .tools li {
          width: 24px;
          height: 24px;
          display: flex;
          align-items: center;
          justify-content: center;
          border-radius: 5px;
          color: var(--label-2);
          font-size: 13px;
          line-height: 1;
          cursor: pointer;
        }
        .tools li:hover { background: var(--control); color: var(--label); }

        .body {
          height: calc(100% - 86px);
          overflow-y: auto;
          padding: 10px 12px;
          box-sizing: border-box;
        }
        .info { margin: 0; padding: 0; list-style: none; }
        .info li {
          margin: 0 0 5px;
          font-size: 12px;
          line-height: 1.65;
          color: var(--label-2);
          word-break: break-word;
        }
        .info li strong { color: var(--label); font-weight: 500; }
        .info hr { border: 0; border-top: 1px solid var(--separator); margin: 10px 0; }

        #settings {
          display: none;
          position: absolute;
          top: 38px;
          left: 0;
          width: 100%;
          height: calc(100% - 38px);
          background: var(--panel-bg);
          z-index: 99;
          padding: 12px 14px;
          box-sizing: border-box;
          overflow-y: auto;
        }
        .form-item { margin-bottom: 10px; }
        .form-item label {
          display: block;
          margin-bottom: 4px;
          font-size: 12px;
          color: var(--label-2);
        }
        .form-item input[type="text"],
        .form-item input[type="password"],
        .form-item input[type="number"],
        .form-item select {
          width: 100%;
          height: 28px;
          padding: 0 8px;
          border: 1px solid var(--separator);
          border-radius: 6px;
          font: 12px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif;
          color: var(--label);
          background: var(--panel-bg);
          box-sizing: border-box;
          outline: none;
        }
        .form-item input:focus,
        .form-item select:focus {
          border-color: var(--accent);
          box-shadow: 0 0 0 3px var(--focus);
        }
        .form-note {
          margin: 0 0 10px;
          font-size: 11px;
          line-height: 1.6;
          color: var(--label-3);
        }
        .form-item .checkbox-label {
          display: flex;
          align-items: center;
          gap: 8px;
          font-size: 12px;
          color: var(--label);
          cursor: pointer;
        }
        .form-item .checkbox-label input { margin: 0; accent-color: var(--accent); }

        .settings-footer {
          display: flex;
          justify-content: flex-end;
          gap: 8px;
          margin-top: 14px;
          padding-top: 12px;
          border-top: 1px solid var(--separator);
        }

        .footer {
          position: absolute;
          bottom: 0;
          left: 0;
          width: 100%;
          height: 48px;
          background: var(--panel-bg-2);
          border-top: 1px solid var(--separator);
          display: flex;
          align-items: center;
          justify-content: center;
          gap: 6px;
          padding: 0 10px;
          box-sizing: border-box;
        }
        button {
          font: 500 12px/1 -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif;
          height: 28px;
          padding: 0 11px;
          border: none;
          border-radius: 6px;
          cursor: pointer;
          transition: background-color 120ms ease, color 120ms ease;
        }
        button:focus-visible { outline: none; box-shadow: 0 0 0 3px var(--focus); }
        #btn-start, #save_settings { background: var(--accent); color: #ffffff; }
        #btn-start:hover, #save_settings:hover { background: var(--accent-hover); }
        #btn-stop, #btn-reload, #btn-setting, #close_settings {
          background: var(--control);
          color: var(--label);
        }
        #btn-stop:hover, #btn-reload:hover, #btn-setting:hover, #close_settings:hover {
          background: var(--control-hover);
        }
        #btn-clear { background: transparent; color: var(--danger); }
        #btn-clear:hover { background: var(--danger-soft); }
      </style>

      <div class="mini-basic" id="mini-basic">展开</div>
      <div class="panel" id="panel">
        <div class="header" id="header">
          <span class="header-title">雨课助手</span>
          <div class="tools">
            <ul>
              <li class="minimality" id="minimality" title="收起">_</li>
              <li class="question" id="question" title="关于">?</li>
            </ul>
          </div>
        </div>
        <div class="body">
          <ul class="info" id="info">
            <li><strong>支持范围</strong> 雨课堂全部学习页（v2 / pro-lms / ai-workspace）</li>
            <li><strong>支持模型</strong> DeepSeek、Kimi、通义千问、OpenAI、Claude</li>
            <li><strong>自动答题</strong> 先在「AI 配置」中填写 API Key</li>
            <li><strong>开始刷课</strong> 进入课程目录页后点击「开始刷课」</li>
            <li><strong>网速慢</strong> 在「AI 配置」面板调大视频加载超时，避免加载中被误判完成</li>
            <hr>
          </ul>
        </div>
        <div id="settings">
          <div class="form-item">
            <label>API 地址</label>
            <input type="text" id="ai_url" placeholder="https://api.deepseek.com/chat/completions">
          </div>
          <div class="form-item">
            <label>API Key</label>
            <input type="password" id="ai_key" placeholder="sk-xxxxxxxx">
          </div>
          <div class="form-item">
            <label>模型</label>
            <input type="text" id="ai_model" placeholder="deepseek-chat">
          </div>
          <div class="form-item">
            <label>接口格式</label>
            <select id="ai_format">
              <option value="openai">OpenAI 兼容（Chat Completions）</option>
              <option value="anthropic">Anthropic Messages</option>
            </select>
          </div>
          <div class="form-item">
            <label>认证方式</label>
            <select id="auth_method">
              <option value="bearer">Bearer Token</option>
              <option value="x-api-key">X-API-Key</option>
            </select>
          </div>
          <div class="form-item">
            <label class="checkbox-label">
              <input type="checkbox" id="feature_auto_ai">
              用 AI 自动作答（作业/题目）
            </label>
          </div>
          <div class="form-item">
            <label class="checkbox-label">
              <input type="checkbox" id="feature_auto_comment">
              图文讨论自动回复
            </label>
          </div>
          <div class="form-item">
            <label>视频加载超时（秒）</label>
            <input type="number" id="wait_load_timeout" min="10" max="300" step="5">
          </div>
          <div class="form-item">
            <label>切换视频后等待（秒）</label>
            <input type="number" id="wait_switch_delay" min="1" max="20" step="1">
          </div>
          <p class="form-note">网速慢时调大加载超时。脚本只认真实播放完成；超时会停止本次刷课并提示，不会跳过后续章节。</p>
          <div class="settings-footer">
            <button id="close_settings">取消</button>
            <button id="save_settings">保存并关闭</button>
          </div>
        </div>
        <div class="footer">
          <button id="btn-setting">AI 配置</button>
          <button id="btn-clear">清除缓存</button>
          <button id="btn-start">开始刷课</button>
          <button id="btn-stop">停止刷课</button>
          <button id="btn-reload">重新加载</button>
        </div>
      </div>
    `);
    doc.close();

    const ui = {
      iframe,
      doc,
      panel: doc.getElementById('panel'),
      header: doc.getElementById('header'),
      info: doc.getElementById('info'),
      btnStart: doc.getElementById('btn-start'),
      btnClear: doc.getElementById('btn-clear'),
      btnSetting: doc.getElementById('btn-setting'),
      btnStop: doc.getElementById('btn-stop'),
      btnReload: doc.getElementById('btn-reload'),
      settings: doc.getElementById('settings'),
      saveSettings: doc.getElementById('save_settings'),
      closeSettings: doc.getElementById('close_settings'),
      aiUrlInput: doc.getElementById('ai_url'),
      aiKeyInput: doc.getElementById('ai_key'),
      aiModelInput: doc.getElementById('ai_model'),
      aiFormatSelect: doc.getElementById('ai_format'),
      authMethodSelect: doc.getElementById('auth_method'),
      featureAutoAI: doc.getElementById('feature_auto_ai'),
      featureAutoComment: doc.getElementById('feature_auto_comment'),
      waitLoadInput: doc.getElementById('wait_load_timeout'),
      waitSwitchInput: doc.getElementById('wait_switch_delay'),
      minimality: doc.getElementById('minimality'),
      question: doc.getElementById('question'),
      miniBasic: doc.getElementById('mini-basic')
    };

    let isDragging = false;
    let startX = 0, startY = 0, startLeft = 0, startTop = 0;
    const hostWindow = window.parent || window;
    const onMove = e => {
      if (!isDragging) return;
      const deltaX = e.screenX - startX;
      const deltaY = e.screenY - startY;
      const maxLeft = Math.max(0, hostWindow.innerWidth - iframe.offsetWidth);
      const maxTop = Math.max(0, hostWindow.innerHeight - iframe.offsetHeight);
      iframe.style.left = Math.min(Math.max(0, startLeft + deltaX), maxLeft) + 'px';
      iframe.style.top = Math.min(Math.max(0, startTop + deltaY), maxTop) + 'px';
    };
    const stopDrag = () => {
      if (!isDragging) return;
      isDragging = false;
      iframe.style.transition = '';
      doc.body.style.userSelect = '';
    };
    ui.header.addEventListener('mousedown', e => {
      isDragging = true;
      startX = e.screenX;
      startY = e.screenY;
      startLeft = parseFloat(iframe.style.left) || 0;
      startTop = parseFloat(iframe.style.top) || 0;
      iframe.style.transition = 'none';
      doc.body.style.userSelect = 'none';
      e.preventDefault();
    });
    doc.addEventListener('mousemove', onMove);
    hostWindow.addEventListener('mousemove', onMove);
    doc.addEventListener('mouseup', stopDrag);
    hostWindow.addEventListener('mouseup', stopDrag);
    hostWindow.addEventListener('blur', stopDrag);

    const normalSize = { width: parseFloat(iframe.style.width), height: parseFloat(iframe.style.height) };
    const miniSize = 64;
    let isMinimized = false;
    const enterMini = () => {
      if (isMinimized) return;
      isMinimized = true;
      ui.panel.style.display = 'none';
      ui.miniBasic.classList.add('show');
      iframe.style.width = miniSize + 'px';
      iframe.style.height = miniSize + 'px';
    };
    const exitMini = () => {
      if (!isMinimized) return;
      isMinimized = false;
      ui.panel.style.display = '';
      ui.miniBasic.classList.remove('show');
      iframe.style.width = normalSize.width + 'px';
      iframe.style.height = normalSize.height + 'px';
    };
    ui.minimality.addEventListener('click', enterMini);
    ui.miniBasic.addEventListener('click', exitMini);

    ui.question.addEventListener('click', () => {
      window.parent.alert('雨课助手 · 问题反馈与更新：github.com/Niuwh/yuketang-jiaoben');
    });

    const log = message => {
      const li = doc.createElement('li');
      li.innerText = message;
      ui.info.appendChild(li);
      if (ui.info.lastElementChild) ui.info.lastElementChild.scrollIntoView({ behavior: 'smooth', block: 'end', inline: 'nearest' });
    };

    const warn = message => {
      const li = doc.createElement('li');
      li.innerText = '警告：' + message;
      ui.info.appendChild(li);
      if (ui.info.lastElementChild) ui.info.lastElementChild.scrollIntoView({ behavior: 'smooth', block: 'end', inline: 'nearest' });
    };

    const error = message => {
      const li = doc.createElement('li');
      li.innerText = '报错：' + message;
      ui.info.appendChild(li);
      if (ui.info.lastElementChild) ui.info.lastElementChild.scrollIntoView({ behavior: 'smooth', block: 'end', inline: 'nearest' });
    };

    const defaultAI = { url: 'https://api.deepseek.com/chat/completions', key: 'sk-xxxxxxx', model: 'deepseek-chat', apiFormat: 'openai', authMethod: 'bearer' };
    const loadAIConf = () => {
      const saved = Store.getAIConf();
      ui.aiUrlInput.value = saved.url || defaultAI.url;
      ui.aiKeyInput.value = saved.key || defaultAI.key;
      ui.aiModelInput.value = saved.model || defaultAI.model;
      ui.aiFormatSelect.value = saved.apiFormat || defaultAI.apiFormat;
      ui.authMethodSelect.value = saved.authMethod || defaultAI.authMethod;
    };
    const loadFeatureConf = () => {
      const saved = Store.getFeatureConf();
      ui.featureAutoAI.checked = saved.autoAI;
      ui.featureAutoComment.checked = saved.autoComment;
    };
    const loadWaitConf = () => {
      const saved = Store.getWaitConf();
      ui.waitLoadInput.value = saved.videoLoadTimeout;
      ui.waitSwitchInput.value = saved.switchDelay;
    };
    loadAIConf();
    loadFeatureConf();
    loadWaitConf();
    ui.btnSetting.onclick = () => {
      loadAIConf();
      loadFeatureConf();
      loadWaitConf();
      ui.settings.style.display = 'block';
    };
    ui.closeSettings.onclick = () => {
      ui.settings.style.display = 'none';
    };
    ui.saveSettings.onclick = () => {
      const conf = {
        url: ui.aiUrlInput.value.trim(),
        key: ui.aiKeyInput.value.trim(),
        model: ui.aiModelInput.value.trim(),
        apiFormat: ui.aiFormatSelect.value,
        authMethod: ui.authMethodSelect.value
      };
      Store.setAIConf(conf);
      const featureConf = {
        autoAI: ui.featureAutoAI.checked,
        autoComment: ui.featureAutoComment.checked
      };
      Store.setFeatureConf(featureConf);
      const clampNumber = (value, min, max, fallback) => {
        const num = Number(value);
        if (!Number.isFinite(num)) return fallback;
        return Math.min(max, Math.max(min, Math.round(num)));
      };
      const waitConf = {
        videoLoadTimeout: clampNumber(ui.waitLoadInput.value, 10, 300, Config.videoLoadTimeout),
        switchDelay: clampNumber(ui.waitSwitchInput.value, 1, 20, Config.switchDelay)
      };
      Store.setWaitConf(waitConf);
      ui.waitLoadInput.value = waitConf.videoLoadTimeout;
      ui.waitSwitchInput.value = waitConf.switchDelay;
      ui.settings.style.display = 'none';
      log(`配置已保存（视频加载超时 ${waitConf.videoLoadTimeout} 秒，切换等待 ${waitConf.switchDelay} 秒）`);
    };

    ui.btnClear.onclick = () => {
      const parentClassroomId = Utils.classroomIdFromUrl(window.parent.location.href);
      Store.removeProgress(window.parent.location.href);
      localStorage.removeItem(Config.storageKeys.proClassCount);
      Store.clearPendingAutoStart(parentClassroomId);
      log('已清除当前课程的刷课进度缓存');
    };

    // 停止刷课：清除自动恢复标记后刷新页面，刷新后脚本回到空闲状态（进度缓存保留）
    ui.btnStop.onclick = () => {
      Store.clearPendingAutoStart(Utils.classroomIdFromUrl(window.parent.location.href));
      log('已停止刷课，页面即将刷新');
      window.parent.location.reload();
    };

    // 重新加载：重建自动恢复标记后刷新页面，刷新后自动恢复刷课（停止后点击同样生效）
    ui.btnReload.onclick = () => {
      Store.setPendingAutoStart(Utils.getCurrentClassroomId());
      log('正在重新加载脚本...');
      window.parent.location.reload();
    };

    let startHandler = null;
    let running = false;
    const invokeStart = () => {
      if (running) {
        log('已在刷课中，忽略重复启动');
        return;
      }
      running = true;
      log('启动中...');
      ui.btnStart.innerText = '刷课中...';
      startHandler && startHandler();
    };

    // 后面赋值给panel
    return {
      ...ui,
      log,
      warn,
      error,
      setStartHandler(fn) {
        startHandler = fn;
        ui.btnStart.onclick = invokeStart;
      },
      start() {
        invokeStart();
      },
      resetStartButton(text = '开始刷课') {
        ui.btnStart.innerText = text;
        if (text !== '刷课中...') running = false;
      },
      refreshSettings() {
        if (!ui.settings || ui.settings.style.display === 'none') return;
        loadAIConf();
        loadFeatureConf();
        loadWaitConf();
      }
    };
  }

  // ---- 播放器工具 ----
  const Player = {
    isNearEnd(media, threshold = 1) {
      if (!media) return false;
      const duration = Number(media.duration || 0);
      const currentTime = Number(media.currentTime || 0);
      return Number.isFinite(duration) && duration > 1 && currentTime > 0 && duration - currentTime <= threshold;
    },
    applySpeed() {
      const rate = Config.playbackRate;
      const speedBtn = document.querySelector('xt-speedlist xt-button') || document.getElementsByTagName('xt-speedlist')[0]?.firstElementChild?.firstElementChild;
      const speedWrap = document.getElementsByTagName('xt-speedbutton')[0];
      if (speedBtn && speedWrap) {
        speedBtn.setAttribute('data-speed', rate);
        speedBtn.setAttribute('keyt', `${rate}.00`);
        speedBtn.innerText = `${rate}.00X`;
        const mousemove = document.createEvent('MouseEvent');
        mousemove.initMouseEvent('mousemove', true, true, unsafeWindow, 0, 10, 10, 10, 10, 0, 0, 0, 0, 0, null);
        speedWrap.dispatchEvent(mousemove);
        speedBtn.click();
      } else if (document.querySelector('video')) {
        document.querySelector('video').playbackRate = rate;
      }
    },
    mute() {
      const muteBtn = document.querySelector('#video-box > div > xt-wrap > xt-controls > xt-inner > xt-volumebutton > xt-icon');
      if (muteBtn) muteBtn.click();
      const video = document.querySelector('video');
      if (video) video.volume = 0;
    },
    applyMediaDefault(media) {
      if (!media) return;
      media.play();
      media.volume = 0;
      media.playbackRate = Config.playbackRate;
    },
    observePause(video, shouldResume = () => true) {
      if (!video) return () => { };
      const canResume = () => shouldResume() && !video.ended && !this.isNearEnd(video);
      // 自动播放
      const playVideo = () => {
        if (!canResume()) return;
        video.play().catch(e => {
          if (!canResume()) return;
          console.warn('自动播放失败:', e);
          setTimeout(playVideo, 3000);
        });
      };
      playVideo();
      // 直接监听 pause 事件，不依赖播放器 UI 元素
      const onPause = () => { if (canResume()) playVideo(); };
      video.addEventListener('pause', onPause);
      // 定时兜底：防止 pause 事件被拦截
      const timer = setInterval(() => { if (video.paused && canResume()) playVideo(); }, 5000);
      // 播放器 UI 观察：按钮被点击暂停时 tip 变为「播放」
      const target = document.getElementsByClassName('play-btn-tip')[0];
      let observer = null;
      if (target) {
        observer = new MutationObserver(list => {
          for (const mutation of list) {
            if (mutation.type === 'childList' && target.innerText === '播放' && canResume()) {
              video.play();
            }
          }
        });
        observer.observe(target, { childList: true });
      }
      return () => {
        video.removeEventListener('pause', onPause);
        clearInterval(timer);
        if (observer) observer.disconnect();
      };
    },
    waitForEnd(media, timeout = 0) {
      return new Promise(resolve => {
        if (!media) return resolve();
        if (media.ended) return resolve();
        let timer;
        const onEnded = () => {
          clearTimeout(timer);
          resolve();
        };
        media.addEventListener('ended', onEnded, { once: true });
        if (timeout > 0) {
          timer = setTimeout(() => {
            media.removeEventListener('ended', onEnded);
            resolve();
          }, timeout);
        }
      });
    }
  };

  // ---- ai-workspace 路由工具 ----
  const AiWorkspace = {
    normalizeText(text) {
      return String(text || '').replace(/\s+/g, ' ').trim();
    },
    isVisibleElement(element) {
      if (!element || element.nodeType !== 1) return false;
      const view = element.ownerDocument?.defaultView || window;
      const style = view.getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      return style.display !== 'none'
        && style.visibility !== 'hidden'
        && rect.width > 0
        && rect.height > 0;
    },
    getRoute() {
      const match = location.pathname.match(/^\/ai-workspace\/lms-graph\/([^/]+)\/([^/]+)\/([^/?#]+)/);
      if (!match) return null;
      const [, classroomId, type, leafId] = match;
      const query = new URLSearchParams(location.search);
      return {
        classroomId,
        type,
        leafId,
        nodeId: query.get('node_id') || ''
      };
    },
    getMediaCandidates() {
      return [...document.querySelectorAll('video, audio')].filter(media => {
        if (!(media instanceof HTMLMediaElement)) return false;
        const rect = media.getBoundingClientRect();
        const isVisible = rect.width > 0 && rect.height > 0;
        return isVisible || media.tagName.toLowerCase() === 'audio';
      });
    },
    getMedia() {
      const candidates = this.getMediaCandidates();
      if (!candidates.length) return document.querySelector('video') || document.querySelector('audio');
      const score = media => {
        const rect = media.getBoundingClientRect();
        const area = rect.width * rect.height;
        const playingBoost = !media.paused && !media.ended ? 1_000_000 : 0;
        const currentBoost = Number(media.currentTime || 0);
        return playingBoost + area + currentBoost;
      };
      return [...candidates].sort((a, b) => score(b) - score(a))[0];
    },
    isPlayerDone(media, { startTime = 0, minPlayedDelta = 0 } = {}) {
      if (!media) return false;
      const currentTime = Number(media?.currentTime || 0);
      const duration = Number(media?.duration || 0);
      const playedDelta = Math.max(0, currentTime - startTime);
      if (playedDelta < minPlayedDelta) return false;
      if (media?.ended) return true;
      if (duration > 1 && currentTime > 0 && duration - currentTime <= 1) return true;
      const display = document.querySelector('.xt_video_player_current_time_display')?.innerText?.trim() || '';
      const [current, total] = display.split(' / ').map(text => text?.trim());
      return Boolean(playedDelta >= minPlayedDelta && current && total && current === total);
    },
    keepAlive(shouldResume = () => true) {
      let lastMedia = null;
      const tick = () => {
        if (!shouldResume()) return;
        const media = this.getMedia();
        if (!media) return;
        if (lastMedia !== media) {
          lastMedia = media;
          media.addEventListener('pause', tick);
        }
        media.muted = true;
        media.defaultMuted = true;
        media.volume = 0;
        media.playbackRate = Config.playbackRate;
        if (media.paused && !media.ended && !Player.isNearEnd(media)) {
          media.play().catch(() => { });
        }
      };
      const timer = setInterval(tick, 500);
      document.addEventListener('visibilitychange', tick);
      window.addEventListener('focus', tick);
      tick();
      return () => {
        clearInterval(timer);
        if (lastMedia) lastMedia.removeEventListener('pause', tick);
        document.removeEventListener('visibilitychange', tick);
        window.removeEventListener('focus', tick);
      };
    },
    getActiveLeafTitle() {
      return document.querySelector('.leaf-item.is-active')?.innerText?.replace(/\s+/g, ' ').trim() || '';
    },
    getExerciseDocument() {
      const localHasExercise = document.querySelector('#app .container-body .container-problem')
        || document.querySelector('#app .container-problem')
        || document.querySelector('.container-problem');
      if (localHasExercise) return document;

      const frames = [...document.querySelectorAll('iframe')];
      for (const frame of frames) {
        try {
          const doc = frame.contentDocument;
          if (!doc?.body) continue;
          if (
            doc.querySelector('.container-problem')
            || doc.querySelector('.subject-item')
            || doc.querySelector('.item-body')
          ) {
            return doc;
          }
        } catch (_) {
          // ignore cross-document access failures
        }
      }
      return null;
    },
    getExerciseContainer() {
      const exerciseDoc = this.getExerciseDocument();
      return exerciseDoc?.querySelector('#app .container-body .container-problem')
        || exerciseDoc?.querySelector('#app .container-problem')
        || exerciseDoc?.querySelector('.container-problem')
        || null;
    },
    getExerciseQuestionTabs(root = this.getExerciseContainer()) {
      if (!root) return [];
      const selectors = [
        '.subject-item.J_order',
        '.subject-item',
        '.problem-index-item',
        '.question-index-item',
        '[class*="subject-item"]',
        '[class*="problem-index"]',
        '[class*="question-index"]'
      ].join(',');
      const all = [...root.querySelectorAll(selectors)];
      return all.filter((el, index, arr) => {
        if (!this.isVisibleElement(el)) return false;
        if (arr.indexOf(el) !== index) return false;
        const text = this.normalizeText(el.innerText);
        return text && text.length <= 20;
      });
    },
    getExerciseQuestionBody(root = this.getExerciseContainer()) {
      if (!root) return null;
      const itemType = root.querySelector('.item-type');
      if (itemType?.parentElement && this.isVisibleElement(itemType.parentElement)) return itemType.parentElement;
      const selectors = [
        '.item-body',
        '.problem-content',
        '.question-content',
        '.problem-main',
        '.problem-body',
        '.question-body',
        '[class*="problem-content"]',
        '[class*="question-content"]',
        '[class*="problem-body"]',
        '[class*="question-body"]'
      ];
      for (const selector of selectors) {
        const match = [...root.querySelectorAll(selector)].find(el => this.isVisibleElement(el));
        if (match) return match;
      }
      return root;
    },
    isExerciseAnswered(root = this.getExerciseContainer()) {
      if (!root) return false;
      const disabled = root.querySelector('.el-button.el-button--info.is-disabled.is-plain')
        || root.querySelector('button[disabled]');
      if (disabled) return true;
      const statusSelectors = [
        '.result',
        '.status',
        '.answer-status',
        '[class*="result"]',
        '[class*="status"]'
      ];
      for (const selector of statusSelectors) {
        const statusNode = [...root.querySelectorAll(selector)]
          .find(el => this.isVisibleElement(el) && /已完成|已作答|已提交|回答正确|回答错误/.test(this.normalizeText(el.innerText)));
        if (statusNode) return true;
      }
      return false;
    },
    getExerciseActionButton(root = this.getExerciseContainer(), pattern = /提交|保存|确认|确定|下一题|下一道|下一步|完成本题/) {
      if (!root) return null;
      const selectors = 'button, .el-button, [role="button"], [class*="button"]';
      const nodes = [
        ...root.querySelectorAll(selectors),
        ...document.querySelectorAll(selectors)
      ];
      return nodes.find(el => this.isVisibleElement(el) && pattern.test(this.normalizeText(el.innerText)));
    },
    getAllScourse() { // 获得ai-workspace的课程列表
      const list = document?.querySelectorAll(".nav-item-leaf-box")
      if (!list) panel.warn("没有发现课程资源")
      return list
    }
  };

  // ---- 防切屏 ----
  function preventScreenCheck() {
    const win = unsafeWindow;
    const blackList = new Set(['visibilitychange', 'blur', 'pagehide']);
    win._addEventListener = win.addEventListener;
    win.addEventListener = (...args) => blackList.has(args[0]) ? undefined : win._addEventListener(...args);
    document._addEventListener = document.addEventListener;
    document.addEventListener = (...args) => blackList.has(args[0]) ? undefined : document._addEventListener(...args);
    Object.defineProperties(document, {
      hidden: { value: false },
      visibilityState: { value: 'visible' },
      hasFocus: { value: () => true },
      onvisibilitychange: { get: () => undefined, set: () => { } },
      onblur: { get: () => undefined, set: () => { } }
    });
    Object.defineProperties(win, {
      onblur: { get: () => undefined, set: () => { } },
      onpagehide: { get: () => undefined, set: () => { } }
    });
  }

  // ---- OCR & AI ----
  const Solver = {
    async recognize(element) {
      if (!element) return '无元素';
      try {
        panel.log('正在截图...');
        const canvas = await html2canvas(element, {
          useCORS: true,
          logging: false,
          scale: 2,
          backgroundColor: '#ffffff'
        });
        panel.log('正在 OCR 识别 (首轮较慢)...');
        const { data: { text } } = await Tesseract.recognize(canvas, 'chi_sim', {
          logger: m => {
            if (m.status === 'downloading tesseract lang') {
              console.log(`正在下载语言包 ${(m.progress * 100).toFixed(0)}%`);
            }
          }
        });
        return text.replace(/\s+/g, ' ').trim();
      } catch (err) {
        console.error('OCR error:', err);
        panel.log(`OCR 失败: ${err.message || '网络错误'}`);
        return 'OCR识别出错';
      }
    },
    async askAI(ocrText, optionCount = 0) {
      const saved = Store.getAIConf();
      const API_URL = saved.url;
      const API_KEY = saved.key;
      const MODEL_NAME = saved.model;
      const API_FORMAT = saved.apiFormat || 'openai';
      const AUTH_METHOD = saved.authMethod || 'bearer';
      return new Promise((resolve, reject) => {
        if (!API_KEY || API_KEY.includes('sk-xxxx')) {
          const msg = '请在「AI 配置」中填写有效的 API Key';
          panel.log(msg);
          reject(msg);
          return;
        }
        const maxChar = String.fromCharCode(65 + optionCount - 1);
        const rangeStr = optionCount ? `A-${maxChar}` : 'A-D';
        const prompt = `
你是专业做题助手，请分析 OCR 文本，判断题型后给出答案。
强约束：
1) 本题只有 ${optionCount || '若干'} 个选项，范围 ${rangeStr}
2) 忽略 OCR 错误的选项字母，按出现顺序映射 A/B/C/D...
3) 输出格式必须包含“正确答案：”前缀，例如 正确答案：A 或 正确答案：ABD 或 正确答案：对/错
题目内容：
${ocrText}
`;
        const systemPrompt = "你是一个只输出答案的助手。判断题输出'对'或'错'，选择题输出字母。";

        // 构建认证 header
        const authHeader = AUTH_METHOD === 'x-api-key'
          ? { 'x-api-key': API_KEY }
          : { 'Authorization': `Bearer ${API_KEY}` };

        if (API_FORMAT === 'anthropic') {
          // Anthropic API 格式
          const headers = {
            'Content-Type': 'application/json',
            ...authHeader
          };
          // 只有原生 Anthropic API 才需要 anthropic-version，代理通常不需要
          if (API_URL.includes('api.anthropic.com')) {
            headers['anthropic-version'] = '2023-06-01';
          }
          const requestBody = {
            model: MODEL_NAME,
            max_tokens: 1024,
            system: systemPrompt,
            messages: [
              { role: 'user', content: prompt }
            ]
          };
          // 调试日志
          console.log('[AI请求] URL:', API_URL);
          console.log('[AI请求] Headers:', headers);
          console.log('[AI请求] Body:', requestBody);
          panel.log(`请求 ${API_URL}...`);
          GM_xmlhttpRequest({
            method: 'POST',
            url: API_URL,
            headers,
            data: JSON.stringify(requestBody),
            data: JSON.stringify({
              model: MODEL_NAME,
              max_tokens: 1024,
              system: systemPrompt,
              messages: [
                { role: 'user', content: prompt }
              ]
            }),
            timeout: 120000, // 120秒，思考模型需要更长响应时间
            onload: res => {
              console.log('[AI响应] Status:', res.status);
              console.log('[AI响应] Response:', res.responseText);
              if (res.status === 200) {
                try {
                  const json = JSON.parse(res.responseText);
                  // Anthropic 返回格式: content[0].text
                  const answerText = json.content?.[0]?.text || json.choices?.[0]?.message?.content;
                  resolve(answerText);
                } catch (e) {
                  reject('JSON 解析失败');
                }
              } else {
                const err = `请求失败: HTTP ${res.status} - ${res.responseText}`;
                panel.log(err);
                reject(err);
              }
            },
            onerror: () => reject('网络错误'),
            ontimeout: () => reject('请求超时')
          });
        } else {
          // OpenAI API 格式（默认）
          GM_xmlhttpRequest({
            method: 'POST',
            url: API_URL,
            headers: {
              'Content-Type': 'application/json',
              ...authHeader
            },
            data: JSON.stringify({
              model: MODEL_NAME,
              messages: [
                { role: 'system', content: systemPrompt },
                { role: 'user', content: prompt }
              ],
              temperature: 0.1
            }),
            timeout: 120000, // 120秒，思考模型需要更长响应时间
            onload: res => {
              if (res.status === 200) {
                try {
                  const json = JSON.parse(res.responseText);
                  const answerText = json.choices[0].message.content;
                  resolve(answerText);
                } catch (e) {
                  reject('JSON 解析失败');
                }
              } else {
                const err = `请求失败: HTTP ${res.status}`;
                panel.log(err);
                reject(err);
              }
            },
            onerror: () => reject('网络错误'),
            ontimeout: () => reject('请求超时')
          });
        }
      });
    },
    async autoSelectAndSubmit(aiResponse, itemBodyElement) {
      const match = aiResponse.match(/(?:正确)?答案[：:]?\s*([A-F]+(?:[,，][A-F]+)*|[对错]|正确|错误)/i);
      if (!match) {
        panel.log('未提取到有效选项，请人工检查');
        return;
      }
      let answerRaw = match[1].replace(/[,，]/g, '').trim();
      const map = { 'A': 0, 'B': 1, 'C': 2, 'D': 3, 'E': 4, 'F': 5 };
      let targetIndices = [];
      if (answerRaw === '对' || answerRaw === '正确') {
        targetIndices = [0];
      } else if (answerRaw === '错' || answerRaw === '错误') {
        targetIndices = [1];
      } else {
        for (const char of answerRaw.toUpperCase()) {
          if (map[char] !== undefined) targetIndices.push(map[char]);
        }
      }
      if (!targetIndices.length) return;
      panel.log(`AI 建议选：${answerRaw}`);

      const listContainer = itemBodyElement.querySelector('.list-inline.list-unstyled-radio') ||
        itemBodyElement.querySelector('.list-unstyled.list-unstyled-radio') ||
        itemBodyElement.querySelector('.list-unstyled') ||
        itemBodyElement.querySelector('ul.list') ||
        itemBodyElement.querySelector('[class*="option-list"]') ||
        itemBodyElement.querySelector('[class*="answer-list"]') ||
        itemBodyElement.querySelector('ul') ||
        itemBodyElement.querySelector('[role="radiogroup"]');
      if (!listContainer) {
        panel.log('未找到选项容器');
        return;
      }
      const options = listContainer.querySelectorAll('li, .option-item, .answer-item, [class*="option-item"], [class*="answer-item"]');
      for (const idx of targetIndices) {
        if (!options[idx]) continue;
        const clickable = options[idx].querySelector('label.el-radio') ||
          options[idx].querySelector('label.el-checkbox') ||
          options[idx].querySelector('.el-radio__label') ||
          options[idx].querySelector('.el-checkbox__label') ||
          options[idx].querySelector('[role="radio"]') ||
          options[idx].querySelector('[role="checkbox"]') ||
          options[idx].querySelector('input') ||
          options[idx];
        clickable.click();
        await Utils.sleep(150);
      }
      const submitBtn = (() => {
        const ownerDocument = itemBodyElement.ownerDocument || document;
        const roots = [itemBodyElement.parentElement, itemBodyElement, ownerDocument].filter(Boolean);
        const matchText = text => /提交|保存|确认|确定|提交答案/.test(text);
        for (const root of roots) {
          const local = root.querySelectorAll('button, .el-button, [role="button"]');
          for (const btn of local) {
            if (btn.offsetParent !== null && matchText(btn.innerText || '')) return btn;
          }
        }
        const global = ownerDocument.querySelectorAll('.el-button.el-button--primary.el-button--medium');
        for (const btn of global) {
          if (matchText(btn.innerText || '') && btn.offsetParent !== null) return btn;
        }
        return null;
      })();
      if (submitBtn) {
        panel.log('正在提交...');
        submitBtn.click();
      } else {
        panel.log('未找到提交按钮，请手动提交');
      }
    }
  };

  // ---- v2 逻辑 ----
  class V2Runner {
    constructor(panel) {
      this.panel = panel;
      this.baseUrl = location.href;
      const { current } = Store.getProgress(this.baseUrl);
      this.outside = current.outside;
      this.inside = current.inside;
      this.shouldStop = false;
    }

    updateProgress(outside, inside = 0) {
      this.outside = outside;
      this.inside = inside;
      Store.setProgress(this.baseUrl, outside, inside);
    }

    async waitForExternalHandoff(timeout = 1200) {
      await Utils.sleep(timeout);
      if (document.visibilityState === 'hidden' || !document.hasFocus()) {
        this.shouldStop = true;
        this.panel.log('已交给新页面继续，返回目录页后会自动续跑');
        return true;
      }
      return false;
    }

    checkCompletionStatus(statusBox, statusText) {
      // 1. 检查明确的完成状态文本
      if (statusText.includes('已完成') || statusText.includes('已读')) {
        return true;
      }

      // 2. 检查明确的未完成状态文本
      if (statusText.includes('未开始') || statusText.includes('未读') || statusText.includes('进行中')) {
        return false;
      }

      // 3. 检查学习进度数字比例
      const progressMatch = statusText.match(/(\d+)\/(\d+)/);
      if (progressMatch) {
        const [, current, total] = progressMatch;
        const currentNum = parseInt(current, 10);
        const totalNum = parseInt(total, 10);

        // 根据数字进度判断：相等且大于0表示已完成
        return currentNum === totalNum && totalNum > 0;
      }

      // 默认返回false（未完成）
      return false;
    }

    async run() {
      this.panel.log(`检测到已播放到第 ${this.outside} 集，继续刷课...`);
      // 在课件页恢复时直接续播当前内容，不重新走列表流程
      if (location.pathname.includes('/studentCards/')) {
        const videoBox = document.querySelector('.video-box');
        const boxText = videoBox?.innerText || '';
        if ((videoBox || document.querySelector('video')) && !boxText.includes('已完成')) {
          this.panel.log('检测到当前课件页，直接续播当前内容');
          const resumedOk = await this.waitCoursewareVideo();
          if (!resumedOk || this.shouldStop) return;
          history.back();
          await Utils.sleep(1000);
        }
      }
      while (true) {
        await this.autoSlide();
        const list = document.querySelector('.logs-list')?.childNodes;
        if (!list || !list.length) {
          // 可能停留在课件页：跳回目录页继续，避免无限重试
          const pending = Store.getPendingAutoStart(Utils.getCurrentClassroomId());
          const returnUrl = pending?.returnUrl
            || (pending?.classroomId ? `/v2/web/studentLog/${pending.classroomId}` : '');
          if (returnUrl && !location.pathname.includes('/studentLog/')) {
            this.panel.log('当前页面无课程列表，返回目录页继续');
            location.href = returnUrl;
            return;
          }
          this.panel.log('未找到课程列表，稍后重试');
          await Utils.sleep(2000);
          continue;
        }
        console.log(`当前集数:${this.outside}/全部集数${list.length}`);
        if (this.outside >= list.length) {
          this.panel.log('课程已刷完');
          this.panel.resetStartButton('刷完啦~');
          setRunStatus('done');
          Store.removeProgress(this.baseUrl);
          Store.clearPendingAutoStart(Utils.getCurrentClassroomId());
          break;
        }
        const course = list[this.outside]?.querySelector('.content-box')?.querySelector('section');
        if (!course) {
          this.panel.log('未找到当前课程节点，跳过');
          this.updateProgress(this.outside + 1, 0);
          continue;
        }
        const type = course.querySelector('.tag')?.querySelector('use')?.getAttribute('xlink:href') || 'piliang';
        const title = course.querySelector('h2')?.innerText?.trim() || `第${this.outside + 1}项`;

        // 预检查完成状态
        const statusBox = course.querySelector('.statistics-box .aside');
        const statusText = statusBox?.innerText || '';

        // 判断是否已完成
        let isCompleted = this.checkCompletionStatus(statusBox, statusText);

        if (isCompleted) {
          this.panel.log(`${title} 已完成，跳过`);
          this.updateProgress(this.outside + 1, 0);
          continue;
        }

        this.panel.log(`刷课状态：第 ${this.outside + 1}/${list.length} 个，类型 ${type}，标题：${title}`);
        if (type.includes('shipin')) {
          await this.handleVideo(course);
        } else if (type.includes('piliang')) {
          await this.handleBatch(course, list);
        } else if (type.includes('ketang')) {
          await this.handleClassroom(course);
        } else if (type.includes('kejian')) {
          await this.handleCourseware(course);
        } else if (type.includes('kaoshi')) {
          this.panel.log('考试区域脚本会被屏蔽，已跳过');
          this.updateProgress(this.outside + 1, 0);
        } else {
          this.panel.log('非视频/批量/课件/考试，已跳过');
          this.updateProgress(this.outside + 1, 0);
        }
        if (this.shouldStop) return;
      }
    }

    async autoSlide() {
      const frequency = Math.floor((this.outside + 1) / 20) + 1;
      for (let i = 0; i < frequency; i++) {
        Utils.scrollToBottom('.viewContainer');
        await Utils.sleep(800);
      }
    }

    // 读取页面右下角/播放器旁的课程进度文本（旧逻辑只看这段文本，容易把旧进度当成新视频完成）
    readProgressText() {
      return document.querySelector('.progress-wrap')?.querySelector('.text')?.innerHTML || '';
    }

    // 音频/视频真正开始前先等页面切换：新媒体就绪，或进度文本先变成非完成态
    async waitForFreshPlayback({ previousVideo = null, previousMediaSrc = '', previousProgressText = '', label = '视频' } = {}) {
      const waitConf = Store.getWaitConf();
      const timeoutMs = Math.max(10, waitConf.videoLoadTimeout) * 1000;
      const startedAt = Date.now();
      let warnedSlowLoad = false;
      while (Date.now() - startedAt < timeoutMs) {
        Utils.dismissPopups();
        const media = document.querySelector('video') || document.querySelector('audio');
        const progress = this.readProgressText();
        const mediaFresh = media
          && (media !== previousVideo || (previousMediaSrc && Utils.mediaKey(media) !== previousMediaSrc))
          && Number(media.duration || 0) > 1
          && media.readyState >= 1;
        const progressFresh = progress && progress !== previousProgressText && !Utils.isProgressDone(progress);
        if (mediaFresh || progressFresh) {
          this.panel.log(`${label} 已开始加载（等待 ${Math.round((Date.now() - startedAt) / 1000)} 秒）`);
          return { started: true, media, mediaFresh, progress };
        }
        if (!warnedSlowLoad && Date.now() - startedAt > 5000) {
          warnedSlowLoad = true;
          this.panel.log(`${label} 加载较慢，继续等待（上限 ${waitConf.videoLoadTimeout} 秒）`);
        }
        await Utils.sleep(500);
      }
      return { started: false, mediaFresh: false, media: document.querySelector('video') || document.querySelector('audio'), progress: this.readProgressText() };
    }

    // 完成判定：以真实媒体播完为准；UI 进度只在媒体确实播放过之后作为兜底
    async waitForMediaFinish({ previousVideo = null, previousMediaSrc = '', previousProgressText = '', label = '视频' } = {}) {
      const waitConf = Store.getWaitConf();
      const startResult = await this.waitForFreshPlayback({ previousVideo, previousMediaSrc, previousProgressText, label });
      if (!startResult.started) {
        return { ok: false, reason: 'load-timeout' };
      }
      let media = startResult.media;
      let mediaTrusted = !!startResult.mediaFresh;
      const stopObserve = media ? Player.observePause(media) : () => { };
      let sawNonDone = !Utils.isProgressDone(startResult.progress);
      let played = false;
      const startedAt = Date.now();
      const duration = Number(media?.duration || 0);
      const finishTimeout = Math.max((duration > 1 ? duration * 3000 : 0), 20_000);
      let ok = false;
      try {
        ok = await Utils.poll(() => {
          Utils.dismissPopups();
          const current = document.querySelector('video') || document.querySelector('audio');
          if (current) media = current;
          if (media && (media !== previousVideo || (previousMediaSrc && Utils.mediaKey(media) !== previousMediaSrc))) {
            mediaTrusted = true;
          }
          const progress = this.readProgressText();
          if (!Utils.isProgressDone(progress)) sawNonDone = true;
          if (mediaTrusted && media) {
            if (Number(media.currentTime || 0) > 0.5) played = true;
            if (Utils.isMediaDone(media)) return true;
          }
          // UI 完成必须是「切换后先见过非完成态」；有视频时必须真的播放过且媒体已换新，防止旧 100% 文本跳章
          if (Utils.isProgressDone(progress) && sawNonDone) {
            if (!media) return true;
            if (mediaTrusted && played) return true;
          }
          return false;
        }, { interval: 1000, timeout: finishTimeout });
      } finally {
        stopObserve();
      }
      return { ok, media, reason: ok ? 'done' : 'finish-timeout' };
    }

    // 加载/播放失败时不跳章：停止本次刷课并明确提示，等用户检查网络后重来
    videoFailure(label, reason) {
      const waitConf = Store.getWaitConf();
      if (reason === 'load-timeout') {
        this.panel.error(`「${label}」在 ${waitConf.videoLoadTimeout} 秒内没有加载完成，已停止刷课，避免跳过后续章节。请检查网络后重新开始。`);
      } else {
        this.panel.error(`「${label}」没有检测到真实播放完成，已停止刷课，避免跳过后续章节。`);
      }
      this.shouldStop = true;
    }

    async handleVideo(course) {
      const previousVideo = document.querySelector('video') || document.querySelector('audio');
      const previousMediaSrc = Utils.mediaKey(previousVideo);
      const previousProgressText = this.readProgressText();
      const waitConf = Store.getWaitConf();
      course.click();
      if (await this.waitForExternalHandoff(1500)) return;
      await Utils.sleep(waitConf.switchDelay * 1000);
      const progressNode = document.querySelector('.progress-wrap')?.querySelector('.text');
      const title = document.querySelector('.title')?.innerText || '视频';
      const isDeadline = document.querySelector('.box')?.innerText.includes('已过考核截止时间');
      if (isDeadline) {
        this.panel.log(`${title} 已过截止，进度不再增加，将直接跳过`);
        Player.applySpeed();
        Player.mute();
        const stopObserve = Player.observePause(document.querySelector('video'));
        await Utils.poll(() => {
          Utils.dismissPopups();
          return Utils.isProgressDone(progressNode?.innerHTML);
        }, { interval: 5000, timeout: await Utils.getDDL() });
        stopObserve();
        this.updateProgress(this.outside + 1, 0);
        history.back();
        await Utils.sleep(1200);
        return;
      }
      this.panel.log(`等待「${title}」加载并播放…`);
      const result = await this.waitForMediaFinish({ previousVideo, previousMediaSrc, previousProgressText, label: title });
      if (!result.ok) {
        this.videoFailure(title, result.reason);
        return;
      }
      this.panel.log(`${title} 播放完成`);
      this.updateProgress(this.outside + 1, 0);
      history.back();
      await Utils.sleep(1500);
    }

    async handleBatch(course, list) {
      const expandBtn = course.querySelector('.sub-info')?.querySelector('.gray')?.querySelector('span');
      if (!expandBtn) {
        this.panel.log('未找到批量展开按钮，跳过');
        this.updateProgress(this.outside + 1, 0);
        return;
      }
      expandBtn.click();
      await Utils.sleep(1200);
      const activities = list[this.outside]?.querySelector('.leaf_list__wrap')?.querySelectorAll('.activity__wrap') || [];
      let idx = this.inside;
      this.panel.log(`进入批量区，内部进度 ${idx}/${activities.length}`);
      while (idx < activities.length) {
        const item = activities[idx];
        if (!item) break;

        const tagText = item.querySelector('.tag')?.innerText || '';
        const tagHref = item.querySelector('.tag')?.querySelector('use')?.getAttribute('xlink:href') || '';
        const title = item.querySelector('h2')?.innerText || `第${idx + 1}项`;

        // 检查当前项目的完成状态
        const statusBox = item.querySelector('.statistics-box .aside');
        const statusText = statusBox?.innerText || '';
        const isCompleted = this.checkCompletionStatus(statusBox, statusText);

        if (isCompleted) {
          this.panel.log(`${title} 已完成，跳过`);
          idx++;
          this.updateProgress(this.outside, idx);
          continue;
        }

        if (tagText === '音频') {
          idx = await this.playAudioItem(item, title, idx);
        } else if (tagHref.includes('shipin')) {
          idx = await this.playVideoItem(item, title, idx);
        } else if (tagHref.includes('tuwen') || tagHref.includes('taolun')) {
          idx = await this.autoCommentItem(item, tagHref.includes('tuwen') ? '图文' : '讨论', idx);
        } else if (tagHref.includes('zuoye')) {
          idx = await this.handleHomework(item, idx);
        } else {
          this.panel.log(`类型未知，已跳过：${title}`);
          idx++;
          this.updateProgress(this.outside, idx);
        }
        if (this.shouldStop) return;
      }
      this.updateProgress(this.outside + 1, 0);
      await Utils.sleep(1000);
    }

    async playAudioItem(item, title, idx) {
      const previousVideo = document.querySelector('video') || document.querySelector('audio');
      const previousMediaSrc = Utils.mediaKey(previousVideo);
      const previousProgressText = this.readProgressText();
      const waitConf = Store.getWaitConf();
      this.panel.log(`开始播放音频：${title}`);
      item.click();
      if (await this.waitForExternalHandoff()) return idx;
      await Utils.sleep(waitConf.switchDelay * 1000);
      const result = await this.waitForMediaFinish({ previousVideo, previousMediaSrc, previousProgressText, label: title });
      if (!result.ok) {
        this.videoFailure(title, result.reason);
        return idx;
      }
      this.panel.log(`${title} 播放完成`);
      idx++;
      this.updateProgress(this.outside, idx);
      history.back();
      await Utils.sleep(1500);
      return idx;
    }

    async playVideoItem(item, title, idx) {
      const previousVideo = document.querySelector('video') || document.querySelector('audio');
      const previousMediaSrc = Utils.mediaKey(previousVideo);
      const previousProgressText = this.readProgressText();
      const waitConf = Store.getWaitConf();
      this.panel.log(`开始播放视频：${title}`);
      item.click();
      if (await this.waitForExternalHandoff()) return idx;
      await Utils.sleep(waitConf.switchDelay * 1000);
      const result = await this.waitForMediaFinish({ previousVideo, previousMediaSrc, previousProgressText, label: title });
      if (!result.ok) {
        this.videoFailure(title, result.reason);
        return idx;
      }
      this.panel.log(`${title} 播放完成`);
      idx++;
      this.updateProgress(this.outside, idx);
      history.back();
      await Utils.sleep(1500);
      return idx;
    }

    async autoCommentItem(item, typeText, idx) {
      this.panel.log(`开始处理${typeText}：${item.querySelector('h2')?.innerText || ''}`);
      item.click();
      await Utils.sleep(1200);

      // 检查是否开启自动评论功能
      const featureFlags = Store.getFeatureConf();
      if (!featureFlags.autoComment) {
        this.panel.log(`${typeText}已查看，但未开启自动回复功能`);
        idx++;
        this.updateProgress(this.outside, idx);
        history.back();
        await Utils.sleep(1000);
        return idx;
      }

      // 开启了自动评论功能，执行评论逻辑
      window.scrollTo(0, document.body.scrollHeight);
      await Utils.sleep(800);
      window.scrollTo(0, 0);
      const commentSelectors = ['#new_discuss .new_discuss_list .cont_detail', '.new_discuss_list dd .cont_detail', '.cont_detail.word-break'];
      let firstComment = '';
      for (let retry = 0; retry < 30 && !firstComment; retry++) {
        for (const sel of commentSelectors) {
          const list = document.querySelectorAll(sel);
          for (const node of list) {
            if (node?.innerText?.trim()) {
              firstComment = node.innerText.trim();
              break;
            }
          }
          if (firstComment) break;
        }
        if (!firstComment) await Utils.sleep(500);
      }
      if (!firstComment) {
        this.panel.log('未找到评论内容，跳过该项');
      } else {
        const input = document.querySelector('.el-textarea__inner');
        if (input) {
          input.value = firstComment;
          input.dispatchEvent(new Event('input', { bubbles: true }));
          input.dispatchEvent(new Event('change', { bubbles: true }));
          await Utils.sleep(800);
          const sendBtn = document.querySelector('.el-button.submitComment') ||
            document.querySelector('.publish_discuss .postBtn button') ||
            document.querySelector('.el-button--primary');
          if (sendBtn && !sendBtn.disabled && !sendBtn.classList.contains('is-disabled')) {
            sendBtn.click();
            this.panel.log(`已在${typeText}区发表评论`);
          } else {
            this.panel.log('发送按钮不可用或不存在');
          }
        } else {
          this.panel.log('未找到评论输入框，跳过');
        }
      }
      idx++;
      this.updateProgress(this.outside, idx);
      history.back();
      await Utils.sleep(1000);
      return idx;
    }

    async handleHomework(item, idx) {
      const featureFlags = Store.getFeatureConf();
      if (!featureFlags.autoAI) {
        this.panel.log('已关闭AI自动答题，跳过该项');
        idx++;
        this.updateProgress(this.outside, idx);
        return idx;
      }
      this.panel.log('进入作业，启动 OCR + AI');
      item.click();
      await Utils.sleep(1500);
      let i = 0;
      const maxRetry = 3; // 最大重试次数
      while (true) {
        const items = document.querySelectorAll('.subject-item.J_order');
        if (i >= items.length) {
          this.panel.log(`所有题目处理完毕，共 ${items.length} 题，准备交卷`);
          break;
        }
        const listItem = items[i];
        listItem.scrollIntoView({ behavior: 'smooth', block: 'center' });
        listItem.click();
        await Utils.sleep(1800);
        const disabled = document.querySelectorAll('.el-button.el-button--info.is-disabled.is-plain');
        if (disabled.length > 0) {
          this.panel.log(`第 ${i + 1} 题已完成，跳过...`);
          i++;
          continue;
        }
        const targetEl = document.querySelector('.item-type')?.parentElement || document.querySelector('.item-body');
        let optionCount = 0;
        const listContainer = targetEl?.querySelector('.list-inline.list-unstyled-radio') ||
          targetEl?.querySelector('.list-unstyled.list-unstyled-radio') ||
          targetEl?.querySelector('ul.list');
        if (listContainer) optionCount = listContainer.querySelectorAll('li').length;
        const ocrResult = await Solver.recognize(targetEl);
        if (ocrResult && ocrResult.length > 5) {
          let retryCount = 0;
          let success = false;
          while (retryCount < maxRetry && !success) {
            try {
              if (retryCount > 0) {
                this.panel.log(`第 ${i + 1} 题重试 ${retryCount}/${maxRetry}…`);
              }
              panel.log('请求 AI 获取答案…');
              const aiText = await Solver.askAI(ocrResult, optionCount);
              await Solver.autoSelectAndSubmit(aiText, targetEl);
              success = true;
            } catch (err) {
              retryCount++;
              this.panel.log(`AI 答题失败：${err}`);
              if (retryCount < maxRetry) {
                this.panel.log(`等待 5 秒后重试...`);
                await Utils.sleep(5000);
              } else {
                this.panel.log(`第 ${i + 1} 题重试 ${maxRetry} 次后仍失败，跳过`);
              }
            }
          }
        }
        await Utils.sleep(1500);
        i++;
      }
      idx++;
      this.updateProgress(this.outside, idx);
      history.back();
      await Utils.sleep(1200);
      return idx;
    }

    async handleClassroom(course) {
      this.panel.log('进入课堂模式...');
      course.click();
      await Utils.sleep(5000);
      const iframe = document.querySelector('iframe.lesson-report-mobile');
      if (!iframe || !iframe.contentDocument) {
        this.panel.log('未找到课堂 iframe，跳过');
        this.updateProgress(this.outside + 1, 0);
        return;
      }
      const video = iframe.contentDocument.querySelector('video');
      const audio = iframe.contentDocument.querySelector('audio');
      if (video) {
        Player.applyMediaDefault(video);
        await Player.waitForEnd(video);
      }
      if (audio) {
        Player.applyMediaDefault(audio);
        await Player.waitForEnd(audio);
      }
      this.updateProgress(this.outside + 1, 0);
      history.go(-1);
      await Utils.sleep(1200);
    }

    // 等待课件视频播放完毕；只认真实播放进度，旧「0:00 / 0:00」或旧完成文本不再算完成
    async waitCoursewareVideo() {
      const waitConf = Store.getWaitConf();
      const deadline = Date.now() + Math.max(20, waitConf.videoLoadTimeout) * 1000 + await Utils.getDDL();
      let boundVideo = null;
      let stopObserve = () => { };
      let reopenAttempts = 0;
      let sawPlayback = false;
      try {
        while (Date.now() < deadline) {
          Utils.dismissPopups();
          const video = document.querySelector('video');
          const display = document.querySelector('.xt_video_player_current_time_display');
          if (!video) {
            const videoBox = document.querySelector('.video-box');
            if (videoBox && !videoBox.innerText.includes('已完成')) {
              this.panel.log('播放器被关闭，正在重新打开');
              videoBox.click();
              boundVideo = null;
            }
            reopenAttempts++;
            if (reopenAttempts >= 4) {
              this.panel.error('播放器恢复失败，已停止本次刷课，避免跳过后续章节。');
              this.shouldStop = true;
              return false;
            }
            await Utils.sleep(2000);
            continue;
          }
          reopenAttempts = 0;
          if (!display) {
            await Utils.sleep(800);
            continue;
          }
          if (video !== boundVideo) {
            stopObserve();
            Player.applySpeed();
            Player.mute();
            boundVideo = video;
            stopObserve = Player.observePause(video);
          }
          if (Number(video.currentTime || 0) > 0.5) sawPlayback = true;
          if (Utils.isMediaDone(video)) return true;
          const times = display.innerText || '';
          const [nowTime, totalTime] = times.split(' / ');
          const current = Utils.parseClock(nowTime);
          const total = Utils.parseClock(totalTime);
          if (sawPlayback && current !== null && total !== null && total > 0 && current >= total - 1) return true;
          await Utils.sleep(800);
        }
        this.panel.error(`课件视频在 ${waitConf.videoLoadTimeout} 秒内没有加载完成，已停止刷课，避免跳过后续章节。请检查网络后重新开始。`);
        this.shouldStop = true;
        return false;
      } finally {
        stopObserve();
      }
    }

    async handleCourseware(course) {
      const tableData = course.parentNode?.parentNode?.parentNode?.__vue__?.tableData;
      const deadlinePassed = (tableData?.deadline || tableData?.end) ? (tableData.deadline < Date.now() || tableData.end < Date.now()) : false;
      if (deadlinePassed) {
        this.panel.log(`${course.querySelector('h2')?.innerText || '课件'} 已结课，跳过`);
        this.updateProgress(this.outside + 1, 0);
        return;
      }
      course.click();
      await Utils.sleep(3000);

      // 检测"查看课件"按钮（课件概况页专用）
      const checkBtn = document.querySelector('.ppt_img_box .check') || document.querySelector('p.check');
      if (checkBtn && checkBtn.innerText?.trim() === '查看课件') {
        this.panel.log('检测到"查看课件"按钮，正在点击...');
        checkBtn.click();
        await Utils.sleep(2000);
      }
      const classType = document.querySelector('.el-card__header')?.innerText || '';
      const className = document.querySelector('.dialog-header')?.firstElementChild?.innerText || '课件';
      if (classType.includes('PPT')) {
        const slides = document.querySelector('.swiper-wrapper')?.children || [];
        this.panel.log(`开始播放 PPT：${className}`);
        for (let i = 0; i < slides.length; i++) {
          slides[i].click();
          this.panel.log(`${className}：第 ${i + 1} 张`);
          await Utils.sleep(Config.pptInterval);
        }
        await Utils.sleep(Config.pptInterval);
        const videoBoxes = document.querySelectorAll('.video-box');
        if (videoBoxes?.length) {
          this.panel.log('PPT 中有视频，继续播放');
          for (let i = 0; i < videoBoxes.length; i++) {
            if (videoBoxes[i].innerText === '已完成') {
              this.panel.log(`第 ${i + 1} 个视频已完成，跳过`);
              continue;
            }
            videoBoxes[i].click();
            await Utils.sleep(2000);
            const videoOk = await this.waitCoursewareVideo();
            if (!videoOk || this.shouldStop) return;
          }
        }
        this.panel.log(`${className} 已播放完毕`);
      } else {
        const videoBox = document.querySelector('.video-box');
        if (videoBox) {
          videoBox.click();
          await Utils.sleep(1800);
          const videoOk = await this.waitCoursewareVideo();
          if (!videoOk || this.shouldStop) return;
          this.panel.log(`${className} 视频播放完毕`);
        }
      }
      this.updateProgress(this.outside + 1, 0);
      history.back();
      await Utils.sleep(1000);
    }
  }

  // ---- pro/lms 旧版（仅做转发） ----
  class ProOldRunner {
    constructor(panel) {
      this.panel = panel;
    }
    run() {
      this.panel.log('准备打开新标签页...');
      const leafDetail = document.querySelectorAll('.leaf-detail');
      let classCount = Store.getProClassCount() - 1;
      while (leafDetail[classCount] && !leafDetail[classCount].firstChild.querySelector('i').className.includes('shipin')) {
        classCount++;
        Store.setProClassCount(classCount + 1);
        this.panel.log('课程不属于视频，已跳过');
      }
      leafDetail[classCount]?.click();
    }
  }

  // ---- pro/lms 新版（主要逻辑） ----
  class ProNewRunner {
    constructor(panel) {
      this.panel = panel;
    }
    async run() {
      preventScreenCheck();
      let classCount = Store.getProClassCount();
      while (true) {
        this.panel.log(`准备播放第 ${classCount} 集...`);
        await Utils.sleep(2000);
        const className = document.querySelector('.header-bar')?.firstElementChild?.innerText || '';
        const classType = document.querySelector('.header-bar')?.firstElementChild?.firstElementChild?.getAttribute('class') || '';
        const classStatus = document.querySelector('#app > div.app_index-wrapper > div.wrap > div.viewContainer.heightAbsolutely > div > div > div > div > section.title')?.lastElementChild?.innerText || '';
        if (classType.includes('tuwen') && !classStatus.includes('已读')) {
          this.panel.log(`正在阅读：${className}`);
          await Utils.sleep(2000);
        } else if (classType.includes('taolun')) {
          this.panel.log(`讨论区暂不自动发帖，${className}`);
          await Utils.sleep(2000);
        } else if (classType.includes('shipin') && !classStatus.includes('100%')) {
          const waitConf = Store.getWaitConf();
          this.panel.log(`等待视频加载并播放：${className}（加载上限 ${waitConf.videoLoadTimeout} 秒）`);
          let boundVideo = null;
          let stopObserve = () => { };
          let played = false;
          let sawNonDone = false;
          const startedAt = Date.now();
          const timeoutMs = waitConf.videoLoadTimeout * 1000 + await Utils.getDDL();
          const ok = await Utils.poll(() => {
            const status = document.querySelector('#app > div.app_index-wrapper > div.wrap > div.viewContainer.heightAbsolutely > div > div > div > div > section.title')?.lastElementChild?.innerText || '';
            if (!Utils.isProgressDone(status)) sawNonDone = true;
            const video = document.querySelector('video');
            if (video) {
              if (video !== boundVideo) {
                stopObserve();
                Player.applySpeed();
                Player.mute();
                boundVideo = video;
                stopObserve = Player.observePause(video);
              }
              if (Number(video.currentTime || 0) > 0.5) played = true;
              if (Utils.isMediaDone(video)) return true;
            }
            return Utils.isProgressDone(status) && sawNonDone && played;
          }, { interval: 1000, timeout: timeoutMs });
          stopObserve();
          if (!ok) {
            this.panel.error(`「${className}」没有真实播放完成（等待 ${Math.round((Date.now() - startedAt) / 1000)} 秒），已停止，避免跳过后续章节。请检查网络后重新开始。`);
            return;
          }
          this.panel.log(`${className} 播放完毕`);
        } else if (classType.includes('zuoye')) {
          this.panel.log(`进入作业：${className}（暂无自动答题）`);
          await Utils.sleep(2000);
        } else if (classType.includes('kaoshi')) {
          this.panel.log(`进入考试：${className}（不会自动答题）`);
          await Utils.sleep(2000);
        } else if (classType.includes('ketang')) {
          this.panel.log(`进入课堂：${className}（暂无自动功能）`);
          await Utils.sleep(2000);
        } else {
          this.panel.log(`已看过：${className}`);
          await Utils.sleep(2000);
        }
        this.panel.log(`第 ${classCount} 集播放完毕`);
        classCount++;
        Store.setProClassCount(classCount);
        const nextBtn = document.querySelector('.btn-next');
        if (nextBtn) {
          const event1 = new Event('mousemove', { bubbles: true });
          event1.clientX = 9999;
          event1.clientY = 9999;
          nextBtn.dispatchEvent(event1);
          nextBtn.dispatchEvent(new Event('click'));
        } else {
          localStorage.removeItem(Config.storageKeys.proClassCount);
          this.panel.log('课程播放完毕');
          setRunStatus('done');
          Store.clearPendingAutoStart(Utils.getCurrentClassroomId());
          this.panel.resetStartButton('开始刷课');
          break;
        }
      }
    }
  }

  // ---- ai-workspace 新版学习空间 ----
  class AiWorkspaceRunner {
    constructor(panel) {
      this.panel = panel;
    }

    getExerciseQuestionLabel(root) {
      const tabs = AiWorkspace.getExerciseQuestionTabs(root);
      const active = tabs.find(tab => /active|current|selected|is-active/.test(tab.className));
      return AiWorkspace.normalizeText(active?.innerText || '');
    }

    // 获取要跳转回去的目标地址
    getReturnUrl() {
      const route = AiWorkspace.getRoute();
      if (!route) return '';
      const pending = Store.getPendingAutoStart(route.classroomId);
      if (!pending || pending.classroomId !== route.classroomId) return '';
      console.log(`returnUrl:${pending.returnUrl}`)
      return pending.returnUrl || '';
    }

    async autoSelect() {
      // 进入ai - workspace的方式有两种：可以处理两种不同的逻辑，增加兼容性
      const returnUrl = this.getReturnUrl()
      // 1. 从传统的 v2 - pro / lms 的目录新开标签页进入（开始刷课）的
      if (returnUrl) {
        await this.returnToSource(returnUrl)
      } else {
        // 2. 直接从ai - workspac页面进入（开始刷课）的
        this.panel.log("检测到是从ai - workspac页面点击开始刷课");
        this.source = AiWorkspace.getAllScourse(); // 得到课程列表
        this.activateIndex = Array.from(this.source).findIndex(el => el.firstChild.classList.contains("is-active")) // 现在正在刷第几个（从0开始）
        await this.handleNext(this.activateIndex + 1)
      }
    }

    // 获取父窗口对象 window.opener
    getSourceWindow() {
      try {
        if (!window.opener || window.opener.closed) return null;
        if (window.opener.location.origin !== location.origin) return null;
        return window.opener;
      } catch (_) {
        return null;
      }
    }

    async returnToSource(returnUrl) {
      this.panel.log('媒体播放完成，返回课程目录页继续匹配');
      await Utils.sleep(1200);
      const sourceWindow = this.getSourceWindow();
      console.log(sourceWindow);
      if (sourceWindow) {
        try {
          sourceWindow.location.href = returnUrl;
          sourceWindow.focus();
          window.close();
          return true;
        } catch (e) {
          console.error("跳转父窗口异常", e);
        }
      }
      // if (location.href !== returnUrl) {
      //   location.href = returnUrl;
      // } else {
      //   history.back();
      // }
      // return true;
    }

    async handleMedia(route) {
      const title = AiWorkspace.getActiveLeafTitle() || `${route.type} ${route.leafId}`;
      this.panel.log(`开始播放：${title}`);
      const ready = await Utils.poll(() => Boolean(AiWorkspace.getMedia()), { interval: 500, timeout: 20000 });
      let media = AiWorkspace.getMedia();
      if (!ready || !media) {
        this.panel.log('未找到视频/音频元素，停止当前轮次');
        return false;
      }

      // 打开时播放器已经在结尾，但平台往往只记了 70%~90%：回退一段真实重播补尾，
      // 否则会「打开→停在结尾→按完成跳过」，永远补不满。
      const initialTime = Number(media.currentTime || 0);
      const initialDuration = Number(media.duration || 0);
      if (initialDuration > 1 && initialTime >= initialDuration - 1) {
        const rewind = Math.min(120, Math.max(30, initialDuration * 0.25));
        try {
          media.currentTime = Math.max(0, initialDuration - rewind);
          media.muted = true;
          media.playbackRate = Config.playbackRate;
          media.play().catch(() => {});
          this.panel.log(`${title} 已在结尾，回退 ${Math.round(rewind)} 秒补尾`);
        } catch (_) {
          this.panel.log(`${title} 已在结尾，按完成处理`);
          return true;
        }
      }

      const playbackState = { completed: false };
      const shouldResume = () => !playbackState.completed;
      let stopObserve = () => { };
      if (media.tagName.toLowerCase() === 'video') {
        Player.applySpeed();
        Player.mute();
        stopObserve = Player.observePause(media, shouldResume);
      } else {
        Player.applyMediaDefault(media);
      }
      const stopKeepAlive = AiWorkspace.keepAlive(shouldResume);
      this.panel.log(`已接管播放器：${media.tagName.toLowerCase()}，目标倍速 ${Config.playbackRate}x，静音开启`);
      try {
        let startTime = Number(media.currentTime || 0);
        const started = await Utils.poll(() => {
          const currentMedia = AiWorkspace.getMedia();
          if (currentMedia) media = currentMedia;
          if (!media) return false;
          const currentTime = Number(media.currentTime || 0);
          return currentTime > startTime + 0.5 || (!media.paused && media.readyState >= 2 && currentTime > startTime + 0.2);
        }, { interval: 500, timeout: 15000 });
        if (!started) {
          this.panel.log('未确认到视频实际开始播放，停止当前轮次');
          return false;
        }
        startTime = Number(media.currentTime || 0);

        let resolveEnded;
        const endedPromise = new Promise(resolve => {
          resolveEnded = resolve;
        });
        const onEnded = () => {
          playbackState.completed = true;
          resolveEnded(true);
        };
        media.addEventListener('ended', onEnded);
        // 尾部停滞检测：流媒体最后几秒偶尔不再前进，卡住不结束会拖死整门课
        let lastTickTime = -1;
        let lastTickChangeAt = Date.now();
        let doneAt = 0;
        const done = await Promise.race([
          endedPromise,
          Utils.poll(() => {
            if (playbackState.completed) return true;
            const currentMedia = AiWorkspace.getMedia();
            if (currentMedia) media = currentMedia;
            if (!media) return false;
            const tickTime = Number(media.currentTime || 0);
            const tickDuration = Number(media.duration || 0);
            if (Math.abs(tickTime - lastTickTime) > 0.5) {
              lastTickTime = tickTime;
              lastTickChangeAt = Date.now();
            } else if (
              tickDuration > 1
              && tickTime > tickDuration - 90
              && Date.now() - lastTickChangeAt > 45000
            ) {
              this.panel.log('视频尾部停滞，按完成处理，继续下一节');
              playbackState.completed = true;
              return true;
            }
            if (AiWorkspace.isPlayerDone(media, { startTime, minPlayedDelta: 3 })) {
              // 播放器到结尾 ≠ 平台记满：平台按心跳分段记进度，最后几段还没提交就切走会永久停在 80% 左右。
              // 这里先回退一小段保持播放，等够记录时间再走。
              if (!doneAt) {
                doneAt = Date.now();
                const tail = Math.min(30, Math.max(5, (Number(media.duration) || 0) * 0.05));
                this.panel.log('已到结尾，回退 ' + Math.round(tail) + ' 秒保持播放，等待平台记录进度');
                try {
                  media.currentTime = Math.max(0, (Number(media.duration) || 0) - tail);
                  media.muted = true;
                  media.play().catch(() => {});
                } catch (e) {}
                return false;
              }
              if (Date.now() - doneAt >= 90000) {
                playbackState.completed = true;
                return true;
              }
              if (media.paused && !media.ended) media.play().catch(() => {});
              return false;
            }
            return false;
          }, { interval: 1000, timeout: await Utils.getDDL() })
        ]);
        media.removeEventListener('ended', onEnded);
        playbackState.completed = true;
        if (!done) {
          this.panel.log('等待播放完成超时，停止当前轮次');
          return false;
        }
      } finally {
        stopObserve();
        stopKeepAlive();
      }

      this.panel.log(`${title} 播放完成`);
      return true;
    }

    async solveExerciseQuestion(root, label = '') {
      const questionRoot = AiWorkspace.getExerciseQuestionBody(root);
      if (!questionRoot) {
        this.panel.log('未找到题目容器，停止当前轮次');
        return false;
      }
      if (AiWorkspace.isExerciseAnswered(questionRoot)) {
        this.panel.log(`${label || '当前题目'} 已完成，跳过`);
        return true;
      }

      const listContainer = questionRoot.querySelector('.list-inline.list-unstyled-radio')
        || questionRoot.querySelector('.list-unstyled.list-unstyled-radio')
        || questionRoot.querySelector('.list-unstyled')
        || questionRoot.querySelector('ul.list')
        || questionRoot.querySelector('[class*="option-list"]')
        || questionRoot.querySelector('[class*="answer-list"]')
        || questionRoot.querySelector('ul')
        || questionRoot.querySelector('[role="radiogroup"]');
      const optionCount = listContainer
        ? listContainer.querySelectorAll('li, .option-item, .answer-item, [class*="option-item"], [class*="answer-item"]').length
        : 0;
      if (!optionCount) {
        this.panel.log(`${label || '当前题目'} 未找到选项，跳过`);
        return false;
      }

      const ocrResult = await Solver.recognize(questionRoot);
      if (!ocrResult || ocrResult.length <= 5) {
        this.panel.log(`${label || '当前题目'} OCR 结果过短，跳过`);
        return false;
      }

      const maxRetry = 3;
      for (let retryCount = 0; retryCount < maxRetry; retryCount++) {
        try {
          if (retryCount > 0) this.panel.log(`${label || '当前题目'} 重试 ${retryCount}/${maxRetry - 1}`);
          this.panel.log('请求 AI 获取答案…');
          const aiText = await Solver.askAI(ocrResult, optionCount);
          await Solver.autoSelectAndSubmit(aiText, questionRoot);
          await Utils.sleep(1200);
          return true;
        } catch (err) {
          this.panel.log(`AI 答题失败：${err}`);
          // Key 无效/鉴权失败时重试没有意义，直接进入下一题，避免作业页长时间空转
          if (/40[13]|unauthor|invalid.{0,10}key/i.test(String(err))) break;
          if (retryCount < maxRetry - 1) await Utils.sleep(5000);
        }
      }
      return false;
    }

    async advanceExerciseQuestion(root, previousFingerprint = '') {
      const currentRoot = AiWorkspace.getExerciseContainer() || root;
      const nextBtn = AiWorkspace.getExerciseActionButton(currentRoot, /下一题|下一道|下一步/);
      if (!nextBtn) return false;
      nextBtn.click();
      return Utils.poll(() => {
        const latestRoot = AiWorkspace.getExerciseContainer() || currentRoot;
        const questionRoot = AiWorkspace.getExerciseQuestionBody(latestRoot);
        const fingerprint = AiWorkspace.normalizeText(questionRoot?.innerText || '').slice(0, 120);
        return fingerprint && fingerprint !== previousFingerprint;
      }, { interval: 500, timeout: 5000 });
    }

    async handleExercise(route) {
      const featureFlags = Store.getFeatureConf();
      if (!featureFlags.autoAI) {
        this.panel.log('已关闭 AI 自动答题，作业将直接跳过');
        return true;
      }

      const ready = await Utils.poll(() => Boolean(AiWorkspace.getExerciseContainer()), { interval: 500, timeout: 20000 });
      const root = AiWorkspace.getExerciseContainer();
      if (!ready || !root) {
        this.panel.log('未找到作业容器，停止当前轮次');
        return false;
      }

      this.panel.log(`开始处理作业：${AiWorkspace.getActiveLeafTitle() || route.leafId}`);
      const tabs = AiWorkspace.getExerciseQuestionTabs(root);
      if (tabs.length) {
        this.panel.log(`检测到题目索引 ${tabs.length} 个，按题号顺序作答`);
        let consecutiveFails = 0;
        for (let i = 0; i < tabs.length; i++) {
          const currentRoot = AiWorkspace.getExerciseContainer() || root;
          const currentTabs = AiWorkspace.getExerciseQuestionTabs(currentRoot);
          const currentTab = currentTabs[i];
          if (!currentTab) break;
          currentTab.click();
          await Utils.sleep(1200);
          const ok = await this.solveExerciseQuestion(AiWorkspace.getExerciseContainer() || currentRoot, `第 ${i + 1} 题`);
          // AI 连续失败（Key 无效 / 依赖缺失）时不再逐题空转，直接跳过整个作业
          consecutiveFails = ok ? 0 : consecutiveFails + 1;
          if (consecutiveFails >= 2) {
            this.panel.log('AI 连续作答失败，跳过本作业，不再逐题重试');
            break;
          }
        }
        return true;
      }

      this.panel.log('未找到题号列表，尝试只处理当前题并按下一题推进');
      let previousFingerprint = '';
      for (let i = 0; i < 20; i++) {
        const currentRoot = AiWorkspace.getExerciseContainer() || root;
        const questionRoot = AiWorkspace.getExerciseQuestionBody(currentRoot);
        const fingerprint = AiWorkspace.normalizeText(questionRoot?.innerText || '').slice(0, 120);
        if (!fingerprint) break;
        if (i > 0 && fingerprint === previousFingerprint) break;
        await this.solveExerciseQuestion(currentRoot, this.getExerciseQuestionLabel(currentRoot) || `第 ${i + 1} 题`);
        previousFingerprint = fingerprint;
        const moved = await this.advanceExerciseQuestion(currentRoot, fingerprint);
        if (!moved) break;
      }
      return true;
    }

    // 直接在ai-workspace页面处理课程的逻辑
    async handleNext(count) {
      // 跳过已完成节点，避免把已经刷完的视频再打开一遍（用户看到的就是「重复播放」）
      let idx = count;
      while (idx < this.source.length) {
        const item = this.source[idx];
        const done = item && item.querySelector && item.querySelector('.leaf-item-status .icon-yuanquangou-mianzhuang');
        if (!done) break;
        idx++;
      }
      if (idx >= this.source.length) {
        this.panel.log('课程已刷完');
        this.panel.resetStartButton('刷完啦~');
        setRunStatus('done');
        Store.clearPendingAutoStart(Utils.getCurrentClassroomId());
        return;
      }
      this.source[idx].firstChild.click();
      await Utils.sleep(2000);
      await this.run(false)
    }

    async run(preventScreenCheckSwitch = true) {
      // 仅开启一次防切屏
      if (preventScreenCheckSwitch) preventScreenCheck();
      const route = AiWorkspace.getRoute();
      if (!route) {
        this.panel.log('当前页面已离开 ai-workspace/lms-graph');
        return;
      }
      if (!route.leafId) {
        this.panel.log('未能识别当前知识点');
        return;
      }
      let ok = false;
      if (route.type === 'video' || route.type === 'audio') {
        ok = await this.handleMedia(route);
      } else if (route.type === 'exercise') {
        ok = await this.handleExercise(route);
      } else {
        this.panel.log(`当前类型为 ${route.type}，当前暂不自动处理此类型，自动跳过`);
        await Utils.sleep(2000);
        ok = true;
      }
      if (!ok) this.panel.warn("(该视频可能已经刷完了)，即将跳过开始下一个");
      // 继续下一个
      await this.autoSelect()
    }
  }

  // ---- 路由 ----
  function start() {
    // ---- ai-workspace获取课程根目录信息并保存（处理完一个课程重定向到根目录） ----
    const classroomId = Utils.getCurrentClassroomId();
    setRunStatus('running', { classroomId });
    const returnUrl = Utils.returnUrl()
    Store.setPendingAutoStart(classroomId, returnUrl);
    const aiRoute = AiWorkspace.getRoute();
    if (aiRoute) {
      panel.log(`正在匹配处理逻辑：ai-workspace/lms-graph/${aiRoute.type}`);
      new AiWorkspaceRunner(panel).run();
      return;
    }
    // ---- ai-workspace end
    const url = location.host;
    const path = location.pathname.split('/');
    const matchURL = `${url}${path[0]}/${path[1]}/${path[2]}`;
    panel.log(`正在匹配处理逻辑：${matchURL}`);
    if (matchURL.includes('yuketang.cn/v2/web') || matchURL.includes('gdufemooc.cn/v2/web')) {
      new V2Runner(panel).run();
    } else if (matchURL.includes('yuketang.cn/pro/lms') || matchURL.includes('gdufemooc.cn/pro/lms')) {
      if (document.querySelector('.btn-next')) {
        new ProNewRunner(panel).run();
      } else {
        new ProOldRunner(panel).run();
      }
    } else {
      panel.resetStartButton('开始刷课');
      panel.log('当前页面非刷课页面，应匹配 */v2/web/*、*/pro/lms/* 或 */ai-workspace/lms-graph/*');
    }
  }

  // ---- 启动 ----
  async function boot() {
    if (Utils.inIframe()) return;
    await Utils.waitForMountTarget();
    try {
      panel = createPanel();
      panel.log(`雨课助手 v${Config.version} 已加载`);
      setRunStatus('idle', { classroomId: Utils.getCurrentClassroomId() });
      panel.setStartHandler(start);
      // 异步尝试从本机管理台同步 AI / 功能配置，失败不影响正常使用
      const syncDone = AppSync.sync().catch(err => console.debug('[ykt] 本机配置同步失败', err));
      const currentClassroomId = Utils.getCurrentClassroomId();
      const pendingAutoStart = Store.getPendingAutoStart(currentClassroomId);
      if (
        pendingAutoStart
        && Utils.isSupportedLearningPage()
        && currentClassroomId
        && pendingAutoStart.classroomId === currentClassroomId
      ) {
        panel.log(`检测到跨页面跳转，自动恢复刷课：课堂 ${currentClassroomId}`);
        // L11：先等配置同步完成（最多约 800ms），避免用旧 AI/功能配置恢复刷课
        Promise.race([syncDone, Utils.sleep(800)]).finally(() => {
          setTimeout(() => panel.start(), 400);
        });
      }
    } catch (err) {
      console.error('面板初始化失败:', err);
    }
  }

  boot();

})();
