/**
 * 后台 Service Worker（无远程请求，纯本地）：
 * - 快捷键/工具栏 → 开关悬浮球
 * - SPA 路由变化通知内容脚本重扫
 * - Side Panel（简历编辑器）打开
 * - 「修正填充」训练样本写入扩展自己的 IndexedDB（绝不经过页面域存储）
 * - 按需注入本地 TFJS + 推理桥
 */

const PANEL_URL = chrome.runtime.getURL('panel/panel.html');

// 关掉「点工具栏图标直接开侧栏」：否则点击会被 sidePanel 抢走，chrome.action.onClicked 不会触发。
// 放在顶层（每次 Service Worker 启动都确认一次），避免 onInstalled 未跑时残留旧行为。
try {
  if (chrome.sidePanel && chrome.sidePanel.setPanelBehavior) {
    chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: false }).catch(() => {});
  }
} catch (e) { /* 旧版浏览器无 sidePanel */ }

chrome.runtime.onInstalled.addListener(() => {
  try {
    chrome.contextMenus.create({ id: 'fo-toggle', title: '显示/隐藏 填表小精灵（Ctrl+Shift+B）', contexts: ['all'] });
    chrome.contextMenus.create({ id: 'fo-panel', title: '打开简历编辑器', contexts: ['all'] });
    chrome.contextMenus.create({ id: 'fo-sep', type: 'separator', contexts: ['all'] });
    chrome.contextMenus.create({ id: 'fo-fill', title: '⚡ 一键填充本页表单', contexts: ['all'] });
  } catch (e) { /* 重复创建忽略 */ }
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (!tab || !tab.id) return;
  if (info.menuItemId === 'fo-toggle') toggleBallOnTab(tab.id);
  else if (info.menuItemId === 'fo-panel') openPanel(tab);
  else if (info.menuItemId === 'fo-fill') {
    toggleBallOnTab(tab.id);
    setTimeout(() => sendToTab(tab.id, { type: 'FO_MENU_FILL' }), 350);
  }
});

chrome.commands.onCommand.addListener(async (command) => {
  if (command !== 'toggle-ball') return;
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (tab && tab.id) toggleBallOnTab(tab.id);
});

chrome.action.onClicked.addListener((tab) => {
  if (tab && tab.id) toggleBallOnTab(tab.id);
});

// SPA 路由切换（北森/Moka 分步表单常用 pushState）→ 重新扫描
chrome.webNavigation.onHistoryStateUpdated.addListener((details) => {
  if (details.frameId === 0 && details.tabId >= 0) {
    sendToTab(details.tabId, { type: 'FO_URL_CHANGED' });
  }
});

function sendToTab(tabId, msg) {
  try {
    chrome.tabs.sendMessage(tabId, msg, () => void chrome.runtime.lastError);
  } catch (e) { /* 页面不支持注入时静默 */ }
}

// 扩展「重新加载」后，已打开页面里的旧内容脚本会失联（窗口还在，但 chrome.runtime 已失效）：
// 此时工具栏点击/快捷键发消息无人接收，悬浮球既不显示、工具栏里那颗旧的也点不动。
// 这里先 ping 一次——没响应就按需重新注入内容脚本，再发开关消息。
function pingTab(tabId) {
  return new Promise((resolve) => {
    try {
      chrome.tabs.sendMessage(tabId, { type: 'FO_PING' }, (r) => {
        void chrome.runtime.lastError;
        resolve(!!(r && r.ok));
      });
    } catch (e) { resolve(false); }
  });
}

function contentScriptFiles() {
  try {
    const cs = (chrome.runtime.getManifest().content_scripts || []).find((c) => c.js && c.js.length);
    return cs ? cs.js : [];
  } catch (e) { return []; }
}

const healingTabs = new Set();

function healTab(tabId) {
  if (healingTabs.has(tabId)) return Promise.resolve();
  healingTabs.add(tabId);
  const files = contentScriptFiles();
  return new Promise((resolve) => {
    // 先清掉旧脚本残留的悬浮球节点与「已加载」标记，避免注入后出现两个球
    chrome.scripting.executeScript({
      target: { tabId },
      func: () => {
        try { delete window.__FO_LOADED__; } catch (e) { window.__FO_LOADED__ = false; }
        ['fo-ball-host', 'fo-badge-host'].forEach((id) => {
          const el = document.getElementById(id);
          if (el) el.remove();
        });
      }
    }, () => {
      void chrome.runtime.lastError;
      if (!files.length) { healingTabs.delete(tabId); resolve(); return; }
      chrome.scripting.executeScript({ target: { tabId }, files }, () => {
        void chrome.runtime.lastError;
        healingTabs.delete(tabId);
        resolve();
      });
    });
  });
}

async function toggleBallOnTab(tabId) {
  if (await pingTab(tabId)) { sendToTab(tabId, { type: 'FO_TOGGLE_BALL' }); return; }
  await healTab(tabId);
  sendToTab(tabId, { type: 'FO_TOGGLE_BALL' });
}

async function openPanel(tab) {
  try {
    if (chrome.sidePanel && chrome.sidePanel.open) {
      await chrome.sidePanel.open({ tabId: tab.id });
      await chrome.sidePanel.setOptions({ tabId: tab.id, path: 'panel/panel.html', enabled: true });
      return;
    }
    throw new Error('no sidePanel');
  } catch (e) {
    chrome.tabs.create({ url: PANEL_URL });
  }
}

// ---------- 消息中枢 ----------
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || !msg.type) return;
  switch (msg.type) {
    case 'FO_OPEN_PANEL':
      openPanel(sender.tab || { id: chrome.windows.WINDOW_ID_CURRENT }).then(
        () => sendResponse({ ok: true }),
        () => sendResponse({ ok: false })
      );
      return true; // async
    case 'FO_OPEN_TAB':
      chrome.tabs.create({ url: PANEL_URL });
      sendResponse({ ok: true });
      break;
    case 'FO_LOG_SAMPLE':
      saveSample(msg.sample).then(() => sendResponse({ ok: true }), () => sendResponse({ ok: false }));
      return true;
    case 'FO_GET_SAMPLES_COUNT':
      countSamples().then((n) => sendResponse({ ok: true, count: n }), () => sendResponse({ ok: false, count: 0 }));
      return true;
    case 'FO_EXPORT_SAMPLES':
      exportSamples().then(
        (rows) => sendResponse({ ok: true, rows }),
        () => sendResponse({ ok: false, rows: [] })
      );
      return true;
    case 'FO_CLEAR_ALL_DATA':
      clearAllData().then(() => sendResponse({ ok: true }), () => sendResponse({ ok: false }));
      return true;
    case 'FO_INJECT_ML':
      injectML(sender.tab && sender.tab.id).then(
        () => sendResponse({ ok: true }),
        (err) => sendResponse({ ok: false, error: String(err && err.message || err) })
      );
      return true;
    case 'FO_OCR_SCAN':
      ocrScan(sender && sender.tab).then(
        () => sendResponse({ ok: true }),
        (err) => sendResponse({ ok: false, error: String(err && err.message || err) })
      );
      return true;
  }
  // no async response needed
});

// ---------- 视觉识别（截图 OCR 兜底识别） ----------
// 流程：内容脚本隐藏自家 UI → captureVisibleTab 截当前视口 → offscreen 页本地 OCR →
//       行级文本+坐标发回内容脚本，按几何位置关联到附近控件。
async function ocrScan(tab) {
  if (!tab || !tab.id || tab.id < 0) {
    const [t] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    tab = t;
  }
  if (!tab || !tab.id || tab.id < 0) throw new Error('找不到活动标签页');
  if (/^(chrome|edge|about|chrome-extension):/.test(tab.url || '')) throw new Error('此页面不支持识别');

  const ack = await askTab(tab.id, { type: 'FO_OCR_PREPARE' }); // 隐藏悬浮球/角标，避免入镜
  if (!ack || !ack.ok) throw new Error('页面未就绪（请刷新后重试）');
  let dataUrl;
  try {
    await sleep(120); // 等 UI 隐藏后的重绘
    dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId || chrome.windows.WINDOW_ID_CURRENT, { format: 'png' });
  } finally {
    sendToTab(tab.id, { type: 'FO_OCR_RESTORE' });
  }

  await ensureOffscreen();
  const res = await askOffscreen({ type: 'FO_OCR_RUN', dataUrl });
  if (!res || !res.ok) throw new Error((res && res.error) || 'OCR 识别失败');
  sendToTab(tab.id, { type: 'FO_OCR_RESULT', lines: res.lines, imgW: res.imgW, imgH: res.imgH, ms: res.ms });
}

function askTab(tabId, msg) {
  return new Promise((resolve) => {
    try {
      chrome.tabs.sendMessage(tabId, msg, (r) => {
        void chrome.runtime.lastError;
        resolve(r || null);
      });
    } catch (e) { resolve(null); }
  });
}

function askOffscreen(msg) {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage(msg, (r) => {
        void chrome.runtime.lastError;
        resolve(r || null);
      });
    } catch (e) { resolve(null); }
  });
}

async function ensureOffscreen() {
  let has = false;
  try {
    if (chrome.runtime.getContexts) {
      const ctx = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
      has = !!(ctx && ctx.length);
    } else {
      has = chrome.offscreen.hasDocument();
    }
  } catch (e) { has = false; }
  if (!has) {
    await chrome.offscreen.createDocument({
      url: 'offscreen/ocr.html',
      reasons: ['DOM_SCRAPING'],
      justification: '本地 OCR：识别页面截图中的表单标签（模型与代码均在扩展包内，无远程请求）'
    });
  }
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function injectML(tabId) {
  if (!tabId || tabId < 0) throw new Error('no tab');
  await chrome.scripting.executeScript({
    target: { tabId },
    files: ['vendor/tf.min.js', 'ml/tf-bridge.js']
  });
}

// ---------- 训练样本 IndexedDB（扩展域，本地） ----------
function idb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('fillout-local', 1);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains('samples')) {
        req.result.createObjectStore('samples', { keyPath: 'id', autoIncrement: true });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function saveSample(sample) {
  if (!sample || !sample.label) return;
  const db = await idb();
  await new Promise((resolve, reject) => {
    const tx = db.transaction('samples', 'readwrite');
    tx.objectStore('samples').add({ ...sample, ts: sample.ts || Date.now() });
    tx.oncomplete = resolve;
    tx.onerror = () => reject(tx.error);
  });
}

async function countSamples() {
  const db = await idb();
  return new Promise((resolve) => {
    const tx = db.transaction('samples', 'readonly');
    const rq = tx.objectStore('samples').count();
    rq.onsuccess = () => resolve(rq.result);
    rq.onerror = () => resolve(0);
  });
}

async function exportSamples() {
  const db = await idb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('samples', 'readonly');
    const rq = tx.objectStore('samples').getAll();
    rq.onsuccess = () => resolve(rq.result || []);
    rq.onerror = () => reject(rq.error);
  });
}

async function clearAllData() {
  const db = await idb();
  await new Promise((resolve) => {
    const tx = db.transaction('samples', 'readwrite');
    tx.objectStore('samples').clear();
    tx.oncomplete = resolve;
    tx.onerror = () => resolve();
  });
  await chrome.storage.local.clear();
}
