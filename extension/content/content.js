/**
 * 内容脚本总控：装载简历 → 适配器 → 扫描（含 MutationObserver 动态表单）→ 匹配 → 高亮 → 填充。
 * 快捷键 Ctrl+Shift+B / 工具栏点击 / background 命令 三路均可开关悬浮球。
 */
(function () {
  'use strict';
  if (window.__FO_LOADED__) return;
  window.__FO_LOADED__ = true;
  var FO = window.FO;
  var sequenceStorage = null;
  try { sequenceStorage = window.sessionStorage; } catch (e) { /* 沙箱页面可能禁止存储 */ }
  var fillSequence = FO.fillSequence ? FO.fillSequence.create(sequenceStorage) : null;
  var sequenceWrites = new WeakMap();
  var ocrLabels = new WeakMap();

  var state = {
    resume: FO.emptyResume(),
    settings: FO.DEFAULT_SETTINGS,
    matches: [],
    adapter: FO.adapters.pick(location.href),
    visible: false,
    filledOnce: false,
    lastToggleAt: 0,
    mlRequested: false,
    // 本地修正记忆：host::控件特征 → 用户手工选定的字段 key。
    // 重扫/一键填充时优先套用，避免「纠正过又被填错」。
    corrections: {},
    lastFocused: null, // 用户最后聚焦的页面控件（手动填写目标）
    totalControls: 0,  // 本页表单控件总数（用于命中率计算）
    ocrIdentified: 0,  // 视觉识别关联到标签的控件数
    filling: false,    // 拟人化串行填充进行中
    fillToken: 0       // 填充取消令牌（递增即作废进行中的队列）
  };

  // ---------- 存储装载 ----------
  function loadStorage(cb) {
    try {
      chrome.storage.local.get(['resume', 'settings', 'corrections'], function (r) {
        state.resume = FO.normalizeResume(r && r.resume);
        state.settings = Object.assign({}, FO.DEFAULT_SETTINGS, (r && r.settings) || {});
        state.corrections = (r && r.corrections) || {};
        cb();
      });
    } catch (e) {
      // 测试环境（无 chrome API）：window.__FO_TEST_DATA__ 兜底
      var t = window.__FO_TEST_DATA__ || {};
      state.resume = FO.normalizeResume(t.resume);
      state.settings = Object.assign({}, FO.DEFAULT_SETTINGS, t.settings || {});
      state.corrections = t.corrections || {};
      cb();
    }
  }

  function saveSettings() {
    try { chrome.storage.local.set({ settings: state.settings }); } catch (e) { /* noop */ }
  }

  // 只改 settings 里的个别字段：先合并最新存储再写，
  // 避免用页面加载时的旧快照覆盖掉 Side Panel 刚改过的其它设置。
  function patchSettings(patch) {
    try {
      chrome.storage.local.get('settings', function (r) {
        var st = Object.assign({}, FO.DEFAULT_SETTINGS, (r && r.settings) || {}, patch);
        state.settings = st;
        chrome.storage.local.set({ settings: st });
      });
    } catch (e) {
      Object.assign(state.settings, patch);
    }
  }

  // ---------- 本地修正记忆 ----------
  // 用于记住「这个网页上的这个控件 = 用户选的哪个字段」，重扫后覆盖规则/ML 的判断。
  // 自定义字段（custom.*）不在 schema 中，同样允许记忆。
  function isKnownKey(key) {
    return !!FO.fieldDef(key) || /^custom\./.test(key || '');
  }

  function ctrlSignature(ctrl) {
    if (!ctrl || !ctrl.signals) return '';
    var s = ctrl.signals;
    var parts = [
      FO.matcher.norm(s.name || ''),
      FO.matcher.norm(s.id || ''),
      FO.matcher.norm(s.labelText || ''),
      FO.matcher.norm(s.placeholder || '')
    ];
    var sig = parts.join('|').replace(/\|+/g, '|').replace(/^\||\|$/g, '');
    return sig ? sig.slice(0, 160) : '';
  }

  function correctionKey(ctrl) {
    var sig = ctrlSignature(ctrl);
    return sig ? (location.host + '::' + FO.matcher.norm(ctrl.contextText || '') + '::' + sig) : '';
  }

  function saveCorrections() {
    try { chrome.storage.local.set({ corrections: state.corrections }); } catch (e) { /* noop */ }
  }

  function recordCorrection(ctrl, key) {
    if (!ctrl || !ctrl.el || !key || !isKnownKey(key)) return;
    var mk = correctionKey(ctrl);
    if (!mk) return;
    state.corrections[mk] = { key: key, ts: Date.now() };
    var keys = Object.keys(state.corrections);
    if (keys.length > 2000) {
      keys.sort(function (a, b) { return (state.corrections[a].ts || 0) - (state.corrections[b].ts || 0); });
      keys.slice(0, keys.length - 1500).forEach(function (k) { delete state.corrections[k]; });
    }
    saveCorrections();
  }

  // 用修正记忆覆盖匹配结果；并给「被修正过但规则没匹配上」的控件补一条匹配，
  // 让「一键填充」也能覆盖到它们。
  function applyCorrections(matches, controls) {
    var mem = state.corrections;
    if (!mem || !Object.keys(mem).length) return;
    var host = location.host;
    matches.forEach(function (m) {
      if (!m || !m.ctrl || !m.ctrl.el) return;
      var rec = mem[correctionKey(m.ctrl)] || mem[host + '::' + ctrlSignature(m.ctrl)];
      if (rec && rec.key && rec.key !== m.key && isKnownKey(rec.key)) {
        m.key = rec.key;
        m.score = 1;
        m.tier = 'auto';
        m.source = 'memory';
      }
    });
    var seen = new Set();
    matches.forEach(function (m) { if (m && m.ctrl && m.ctrl.el) seen.add(m.ctrl.el); });
    (controls || []).forEach(function (ctrl, i) {
      if (!ctrl || !ctrl.el || seen.has(ctrl.el)) return;
      var rec = mem[correctionKey(ctrl)] || mem[host + '::' + ctrlSignature(ctrl)];
      if (!rec || !rec.key || !isKnownKey(rec.key)) return;
      matches.push({
        id: 'mem' + i,
        ctrl: ctrl,
        key: rec.key,
        score: 1,
        source: 'memory',
        candidates: [{ key: rec.key, score: 1 }],
        tier: 'auto',
        segmentIdx: 0
      });
    });
  }

  // 控件是否已经有值（用于「跳过已有内容」）。占位选项（请选择 / --）不算有值。
  function ctrlHasValue(ctrl) {
    if (!ctrl || !ctrl.el) return false;
    var el = ctrl.el;
    try {
      if (ctrl.kind === 'radio' || ctrl.kind === 'checkbox') {
        var grp = ctrl.radioGroup || [el];
        return Array.prototype.some.call(grp, function (r) { return !!(r && r.checked); });
      }
      if (ctrl.kind === 'contenteditable' || (el.getAttribute && el.getAttribute('contenteditable') !== null)) {
        return !!String(el.textContent || '').trim();
      }
      if (el.tagName === 'SELECT') {
        var opt = el.selectedIndex >= 0 ? el.options[el.selectedIndex] : null;
        var txt = opt ? String(opt.text || '').trim() : '';
        var val = String(el.value || '').trim();
        if (!txt && !val) return false;
        if (/^(请选择|请选择…|请选择\.\.\.|--+|—+|-+|选择|全部|不限)$/.test(txt)) return false;
        return true;
      }
      if (ctrl.kind === 'combobox') {
        if (String(el.value || '').trim()) return true;
        var box = el.closest ? el.closest('[class*="select"],[class*="picker"],[class*="dropdown"]') : null;
        var bt = box ? String(box.textContent || '').trim() : '';
        return !!bt && !/请选择|请输入/.test(bt);
      }
      return !!String(el.value || '').trim();
    } catch (e) { return false; }
  }

  function matchHasValue(m) {
    if (!m || !m.ctrl) return false;
    if (m.dateGroup && m.dateGroup.parts) {
      return m.dateGroup.parts.some(function (p) { return ctrlHasValue({ el: p.el, kind: 'text' }); });
    }
    return ctrlHasValue(m.ctrl);
  }

  // ---------- ML 模型懒加载（可选；models/model.json 不存在则纯规则） ----------
  function ensureModel(done) {
    if (!state.settings.mlEnabled || state.mlRequested) { done(); return; }
    state.mlRequested = true;
    fetchModelThenPredict(function (ok) { if (!ok) FO.ml = null; done(); });
  }

  function fetchModelThenPredict(cb) {
    var url = '';
    try { url = chrome.runtime.getURL('models/model.json'); } catch (e) { cb(false); return; }
    // 只 HEAD 探测是否存在，避免每次页面加载都拉 404
    fetch(url, { method: 'HEAD' }).then(function (resp) {
      if (!resp.ok) { cb(false); return; }
      // 动态注入 TFJS + 推理桥（均来自扩展包，离线可用）
      try {
        chrome.runtime.sendMessage({ type: 'FO_INJECT_ML' }, function (resp2) {
          if (resp2 && resp2.ok && FO.ml) {
            FO.ml.init(url).then(function () { cb(true); }).catch(function () { cb(false); });
          } else cb(false);
        });
      } catch (e) { cb(false); }
    }).catch(function () { cb(false); });
  }

  // ---------- 扫描 + 匹配 ----------
  var scanning = false, rescanTimer = null, lastScanAt = 0;
  // 两次自动重扫之间的最小间隔：切断「重扫 → 重渲染 → 再重扫」的自激循环
  var MIN_RESCAN_INTERVAL = 1200;

  function scheduleRescan(delay) {
    // 拟人化填充进行中：填充本身就在改 DOM（Layui/antd 组件频繁切 class），
    // 此时重扫会反复重建面板、打断填充队列与用户操作，故直接忽略自动重扫。
    if (state.filling) return;
    var since = Date.now() - lastScanAt;
    if (lastScanAt && since >= 0 && since < MIN_RESCAN_INTERVAL) {
      delay = Math.max(MIN_RESCAN_INTERVAL - since + 50, delay || 0);
    }
    clearTimeout(rescanTimer);
    rescanTimer = setTimeout(scan, Math.max(delay || 600, 200));
  }

  function scan() {
    if (scanning) { scheduleRescan(400); return; }
    scanning = true;
    var adapter = state.adapter;
    try { if (adapter && adapter.expandAddButtons) adapter.expandAddButtons(); } catch (e) { /* noop */ }

    var controls = FO.scanner.scan(document);
    controls.forEach(function (ctrl) {
      var label = ocrLabels.get(ctrl.el);
      if (label) ctrl.signals.ocrText = label;
    });
    // 适配器强映射
    if (adapter && adapter.resolveKey) {
      controls.forEach(function (c) { c.adapterKey = adapter.resolveKey(c) || ''; });
    } else {
      controls.forEach(function (c) { c.adapterKey = ''; });
    }

    ensureModel(function () {
      var predictions = [];
      if (FO.ml && FO.ml.ready) {
        // 推理逐控件进行（模型极小，首屏 <200ms）
        var pending = controls.length;
        var idx = 0;
        (function next() {
          while (idx < controls.length) {
            var i = idx++;
            try {
              var p = FO.ml.predictSync(controls[i].signals, controls[i].contextText || '');
              predictions[i] = p;
            } catch (e) { predictions[i] = null; }
          }
          finish();
        })();
      } else {
        finish();
      }
      function finish() {
        state.totalControls = controls.length;
        state.matches = FO.matcher.matchAll(controls, state.resume, state.settings, predictions);
        // 本地修正记忆最后覆盖：用户手工纠正过的控件以修正结果为准
        applyCorrections(state.matches, controls);
        FO.matcher.finalizeMatches(state.matches, state.resume, state.settings);
        applyFillSequence();
        state.ocrIdentified = controls.filter(function (ctrl) { return !!ctrl.signals.ocrText; }).length;
        state.matches.forEach(function (m) { m._resume = state.resume; m.fromOcr = !!m.ctrl.signals.ocrText; });
        lastScanAt = Date.now();
        render();
        scanning = false;
      }
    });
  }

  // 结果签名：字段/分段/层级/来源都没变时，重扫不必重建面板，
  // 否则会清空 #fo-list，打断用户正在进行的点击、滚动与逐字段填写。
  var lastRenderSig = '';
  function matchSignature(matches, total, ocrN) {
    var parts = [String(total || 0), String(ocrN || 0)];
    for (var i = 0; i < matches.length; i++) {
      var m = matches[i];
      parts.push(m.key + '@' + (m.segmentIdx || 0) + '#' + (m.tier || '') + (m.fromOcr ? 'o' : ''));
    }
    return parts.join('|');
  }

  function render() {
    if (!state.visible) return;
    var shown = state.matches;
    var sig = matchSignature(shown, state.totalControls, state.ocrIdentified) +
      (fillSequence ? '|' + JSON.stringify(fillSequence.snapshot()) : '');
    if (sig === lastRenderSig) return;
    lastRenderSig = sig;
    FO.highlight.clear();
    // 角标默认关闭（面板手动填写为主）；用户可在设置里重新开启
    if (state.settings.highlight && shown.length) {
      FO.highlight.render(shown, onBadgeAction);
    }
    var matchMap = {};
    shown.forEach(function (m) {
      (matchMap[m.key] = matchMap[m.key] || []).push({ segIdx: m.segmentIdx, matchId: m.id, tier: m.tier, fromOcr: !!m.fromOcr });
    });
    FO.floatball.setState({
      matches: shown,
      matchMap: matchMap,
      resume: state.resume,
      resumeEmpty: FO.isResumeEmpty(state.resume),
      totalControls: state.totalControls || 0,
      ocrIdentified: state.ocrIdentified || 0,
      skipFilled: !!state.settings.skipFilled,
      fillProgress: fillSequence ? fillSequence.snapshot() : {}
    });
  }

  // ---------- 填充 ----------
  function valueFor(m) {
    if (m.segmentMissing || m.sequenceExhausted) return '';
    var adapter = state.adapter;
    var v = FO.getResumeValue(state.resume, m.key, m.segmentIdx);
    if (!v) return '';
    if (adapter && adapter.transformValue) {
      v = adapter.transformValue(m.key, v, m.ctrl.signals.labelText + ' ' + m.ctrl.signals.name + ' ' + m.ctrl.signals.id);
    }
    return v;
  }

  /**
   * 日期区间（年/月 下拉）成组填充：把简历里的 "2018-09" 拆到「年」「月」子控件。
   * 预检不通过就整组放弃 —— 半填的日期比不填更糟。
   */
  function fillDateGroupMatch(m, segIdx) {
    var dg = m.dateGroup;
    var idx = segIdx != null ? segIdx : m.segmentIdx;
    var plan = [];
    dg.parts.forEach(function (p) {
      plan.push({ el: p.el, part: p.datePart, key: p.key, value: FO.getResumeValue(state.resume, p.key, idx) });
    });
    if (!plan.length || !plan[0].value) return { ok: false, message: '简历中无值' };
    // 区间必须成对：缺结束值时若有「至今」勾选框则只填开始，否则整组放弃
    if (plan.some(function (p) { return !p.value; })) {
      if (!dg.untilEl) return { ok: false, message: '日期区间不完整，已跳过' };
      var startKey = dg.parts[0].key;
      plan = plan.filter(function (p) { return p.key === startKey && p.value; });
      if (!plan.length) return { ok: false, message: '简历中无值' };
    }
    for (var i = 0; i < plan.length; i++) {
      if (FO.filler.datePartOption(plan[i].el, plan[i].part, plan[i].value) == null) {
        return { ok: false, message: '日期下拉无匹配项，已跳过' };
      }
    }
    var wrote = 0;
    for (var j = 0; j < plan.length; j++) {
      var r = FO.filler.fillDatePart(plan[j].el, plan[j].part, plan[j].value);
      if (!r.ok) return { ok: wrote > 0, message: r.message };
      wrote++;
    }
    if (dg.untilEl) { try { if (!dg.untilEl.checked) dg.untilEl.click(); } catch (e) { /* noop */ } }
    return { ok: true, message: '' };
  }

  function fillMatch(m, forcedValue, segIdx) {
    if (m.segmentMissing || (m.sequenceExhausted && forcedValue == null && segIdx == null)) return { ok: false, message: '该组经历已填完或没有对应家庭成员' };
    if (m.dateGroup) return fillDateGroupMatch(m, segIdx);
    var v = forcedValue != null ? forcedValue : valueFor(m);
    if (!v) return { ok: false, message: '简历中无值' };
    var adapter = state.adapter;
    if (adapter && adapter.fillField) {
      var custom = adapter.fillField(m.ctrl, v, m.key);
      if (custom) return custom;
    }
    // 级联行政区划：籍贯/现居地/期望城市 + 同容器双下拉
    if (/^(basicInfo\.(nativePlace|currentCity|expectedCity))$/.test(m.key) && m.ctrl.kind === 'select') {
      var cas = FO.filler.findRegionCascade(m.ctrl.el);
      if (cas) return FO.filler.fillRegionCascade(cas, v);
    }
    return FO.filler.fillControl(m.ctrl, v, {
      key: m.key,
      typed: !!state.settings.humanTyping,  // 逐字符输入（可选开关）
      settings: state.settings
    });
  }

  /**
   * 拟人化串行填充：字段之间随机停顿、写入前模拟鼠标悬停，异步控件（下拉/逐字符）等落值后再进下一个。
   * 目的：避免整页字段在同一 tick 内写完全部值，形成明显的机器操作特征。
   * 结果计数与完成提示由队列跑完后统一汇总。
   */
  function applyFillSequence() {
    if (fillSequence) fillSequence.apply(state.matches, state.resume, location.origin);
  }

  function fillAll() {
    if (state.filling) { FO.floatball.toast('正在填充中，请稍候…'); return; }
    // 每次点击先重扫当前可见表单，防止刚打开的下一段仍使用旧控件列表。
    scan();
    if (scanning) { FO.floatball.toast('正在识别当前表单，请稍后再点击填写'); return; }
    if (!state.matches.length) { FO.floatball.toast('本页没有识别到可填字段'); return; }
    applyFillSequence();
    var H = FO.humanize;
    var exhausted = {};
    state.matches.forEach(function (m) {
      if (m.sequenceExhausted) exhausted[FO.groupOf(m.key)] = true;
    });
    var queue = state.matches.filter(function (m) { return m.tier === 'auto' && !m.sequenceExhausted; });
    var confirmN = state.matches.filter(function (m) { return m.tier !== 'auto' && !m.sequenceExhausted; }).length;
    var exhaustedMsg = Object.keys(exhausted).map(function (g) { return FO.groupDef(g).label + '已全部填写'; }).join('、');
    if (!queue.length) {
      FO.floatball.toast(exhaustedMsg || (confirmN ? confirmN + ' 项待确认（点橙色角标）' : '没有可自动填充的字段'));
      return;
    }

    state.filling = true;
    state.filledOnce = true;
    var token = ++state.fillToken;   // 取消令牌：clearAll / 新一轮填充都会让它失效
    var skipFilled = !!state.settings.skipFilled;
    var acc = { ok: 0, fuzzy: 0, miss: 0, skip: 0, fuzzyMsg: [] };
    var advanced = {};
    var i = 0;

    function step() {
      if (token !== state.fillToken || i >= queue.length) return Promise.resolve();
      var m = queue[i];
      i++;
      // 跳过已有内容：不覆盖用户手工填过 / 改过的值（占位选项不算有值）
      var previousWrite = m.ctrl && sequenceWrites.get(m.ctrl.el);
      var sameAutomaticValue = m.sequenceSingle && previousWrite &&
        previousWrite.value === String(m.ctrl.el.value || m.ctrl.el.textContent || '') &&
        previousWrite.index < m.segmentIdx;
      if (skipFilled && matchHasValue(m) && !sameAutomaticValue) {
        acc.skip++;
        return Promise.resolve().then(step);
      }
      var label = (FO.fieldDef(m.key) || {}).label || m.key;
      var gap = H ? H.nextGap(state.settings, i) : 0;
      return (H ? H.sleep(gap) : Promise.resolve()).then(function () {
        if (token !== state.fillToken) return;
        FO.floatball.progress('填充中 ' + i + '/' + queue.length + '：' + label);
        if (H && m.ctrl && m.ctrl.el) H.hoverInto(m.ctrl.el, state.settings);
        var r = fillMatch(m);
        // 异步下拉写入成功后才计数、推进，失败的点击仍使用当前段。
        return Promise.resolve(r && r.promise).then(function (result) {
          if (token !== state.fillToken) return;
          if (r && r.ok && !(result && result.ok === false)) {
            acc.ok++;
            if (m.sequenceSingle) {
              advanced[FO.groupOf(m.key)] = m.segmentIdx + 1;
              sequenceWrites.set(m.ctrl.el, { index: m.segmentIdx, value: String(m.ctrl.el.value || m.ctrl.el.textContent || '') });
            }
            if (r.fuzzy) { acc.fuzzy++; acc.fuzzyMsg.push(label); }
          } else acc.miss++;
        }).catch(function () { acc.miss++; });
      }).then(step);
    }

    step().catch(function () { /* 队列异常兜底，确保状态复位 */ }).then(function () {
      FO.floatball.progressEnd();
      if (token !== state.fillToken) return;   // 已被 clearAll 取消，不覆盖其提示
      state.filling = false;
      if (fillSequence) fillSequence.commit(advanced);
      applyFillSequence();
      render();
      // 填充期间自动重扫被挂起；结束后补一次（结果未变时 render 会自行跳过，不打断用户）
      scheduleRescan(1500);
      var msg = '已填充 ' + acc.ok + ' 项' + (acc.skip ? '，跳过已有内容 ' + acc.skip + ' 项' : '') + (confirmN ? '，' + confirmN + ' 项待确认（点橙色角标）' : '') + (acc.miss ? '，' + acc.miss + ' 项缺值' : '');
      if (acc.fuzzy) msg += '；' + acc.fuzzy + ' 项为接近匹配：' + acc.fuzzyMsg.slice(0, 2).join('、');
      Object.keys(advanced).forEach(function (g) { msg += '；' + FO.groupDef(g).label + '本次第' + advanced[g] + '段'; });
      if (exhaustedMsg) msg += '；' + exhaustedMsg;
      FO.floatball.toast(msg);
    });
  }

  function onBadgeAction(m, forcedValue, segIdx) {
    if (m.tier === 'skip' && forcedValue == null) return;
    var r = fillMatch(m, forcedValue, segIdx);
    if (r && r.ok) {
      // 用户确认/修正即产生一条训练样本（本地，不上传）
      logSample(m);
      if (m.tier === 'confirm') { m.tier = 'auto'; m.score = Math.max(m.score, 0.9); render(); }
      // combobox 等异步填充由 filler 完成后自行 toast，这里不重复提示
      if (!r.async) FO.floatball.toast('已填入：' + ((FO.fieldDef(m.key) || {}).label || m.key));
    } else {
      FO.floatball.toast((r && r.message) || '填入失败');
    }
  }

  function logSample(m) {
    try {
      chrome.runtime.sendMessage({
        type: 'FO_LOG_SAMPLE',
        sample: {
          signals: m.ctrl.signals,
          contextText: m.ctrl.contextText || '',
          label: m.key,
          score: m.score,
          url: location.origin,
          ts: Date.now()
        }
      }, function () { void chrome.runtime.lastError; });
    } catch (e) { /* 测试环境 */ }
  }

  // ---------- 视觉识别（截图 OCR 兜底） ----------
  // DOM 信号弱（组件库自绘表单、标签无 label 元素等）时的第二识别通道：
  // 截当前视口 → offscreen 本地 OCR → 行级文本按几何位置关联到邻近控件 → 重跑匹配。
  function applyOcr(payload) {
    var lines = (payload && payload.lines) || [];
    var imgW = (payload && payload.imgW) || 0;
    if (!lines.length || !imgW) {
      FO.floatball.toast('视觉识别完成：页面上没有读到可用文字');
      return;
    }
    var cssLines = FO.ocr.scaleLines(lines, imgW, window.innerWidth);
    var controls = FO.scanner.scan(document);
    state.totalControls = controls.length;
    var adapter = state.adapter;
    controls.forEach(function (c) { c.adapterKey = adapter && adapter.resolveKey ? (adapter.resolveKey(c) || '') : ''; });
    var n = FO.ocr.assignLinesToControls(cssLines, controls, window.innerWidth);
    if (!n) {
      FO.floatball.toast('视觉识别完成：未找到与表单控件相邻的标签');
      return;
    }
    // 记录哪些控件拿到了 OCR 标签（用于在列表中标注「视觉识别」来源）
    var ocrEls = new Set();
    controls.forEach(function (c) {
      if (c.signals.ocrText) { ocrEls.add(c.el); ocrLabels.set(c.el, c.signals.ocrText); }
    });
    state.ocrIdentified = n;
    state.matches = FO.matcher.matchAll(controls, state.resume, state.settings, null);
    applyCorrections(state.matches, controls);
    FO.matcher.finalizeMatches(state.matches, state.resume, state.settings);
    applyFillSequence();
    state.matches.forEach(function (m) {
      m._resume = state.resume;
      m.fromOcr = ocrEls.has(m.ctrl.el);
    });
    // OCR 过程中悬浮球被隐藏、面板被收起；识别完成后重新展开，让用户立刻看到结果
    if (!state.visible) { state.visible = true; }
    FO.floatball.setVisible(true);
    FO.floatball.expand(true);
    render();
    var pct = state.totalControls ? Math.round(state.matches.length / state.totalControls * 100) : 0;
    FO.floatball.toast('视觉识别完成：本页 ' + state.totalControls + ' 个字段，命中 ' + state.matches.length + ' 个（' + pct + '%），其中 ' + n + ' 个来自视觉识别');
  }

  document.addEventListener('fo-ocr-scan', function () {
    FO.floatball.setOcrBusy(true);
    FO.floatball.toast('视觉识别中…（首次需加载 OCR 模型，约几秒）');
    try {
      chrome.runtime.sendMessage({ type: 'FO_OCR_SCAN' }, function (r) {
        void chrome.runtime.lastError;
        FO.floatball.setOcrBusy(false);
        if (!r || !r.ok) FO.floatball.toast('视觉识别失败：' + ((r && r.error) || '未知错误'));
      });
    } catch (e) {
      FO.floatball.setOcrBusy(false);
      FO.floatball.toast('当前环境不支持视觉识别');
    }
  });

  // ---------- 悬浮球事件总线 ----------
  document.addEventListener('fo-fill-all', function () { fillAll(); });
  document.addEventListener('fo-reset-sequence', function () {
    if (state.filling) { FO.floatball.toast('请等待本次填写结束后再重置段序'); return; }
    if (fillSequence) fillSequence.reset();
    sequenceWrites = new WeakMap();
    applyFillSequence();
    render();
    FO.floatball.toast('段序已重置，各组下次从第1段开始');
  });
  document.addEventListener('fo-toggle-skipfilled', function (e) {
    var on = !!(e.detail && e.detail.value);
    patchSettings({ skipFilled: on });
    FO.floatball.toast(on
      ? '一键填充：已开启「跳过已有内容」（不覆盖已填字段）'
      : '一键填充：已关闭「跳过已有内容」（将按匹配覆盖，含本地修正记忆）');
  });
  document.addEventListener('fo-clear-all', function () {
    state.fillToken++;              // 作废仍在跑的拟人化填充队列
    state.filling = false;
    if (fillSequence) fillSequence.reset();
    sequenceWrites = new WeakMap();
    FO.floatball.progressEnd();
    var n = FO.filler.clearAll();
    FO.floatball.toast(n ? '已还原 ' + n + ' 个字段' : '没有可还原的字段');
  });
  document.addEventListener('fo-open-editor', function () {
    try {
      chrome.runtime.sendMessage({ type: 'FO_OPEN_PANEL' }, function (resp) {
        void chrome.runtime.lastError;
        if (!resp || !resp.ok) {
          // sidePanel 打不开（旧版浏览器）→ 新标签页兜底
          try { chrome.runtime.sendMessage({ type: 'FO_OPEN_TAB' }, function () { void chrome.runtime.lastError; }); } catch (e) { /* noop */ }
        }
      });
    } catch (e) { /* 测试环境 */ }
  });
  document.addEventListener('fo-rescan', function () { scan(); });
  document.addEventListener('fo-item-click', function (e) {
    var id = e.detail && e.detail.matchId;
    var m = state.matches.find(function (x) { return x.id === id; });
    if (!m) return;
    if (m.tier === 'confirm' || m.tier === 'skip') {
      var v = FO.getResumeValue(state.resume, m.key, m.segmentIdx);
      if (v) onBadgeAction(m, v);
      else FO.floatball.toast('简历中缺少：' + ((FO.fieldDef(m.key) || {}).label || m.key));
    } else {
      onBadgeAction(m);
    }
  });

  // ---------- 手动填写：面板每行「填写」按钮 → 填入当前聚焦的页面输入框 ----------
  // 追踪用户最后聚焦的控件：focusin（真实点击）+ mousedown（预点击）双路径，
  // 兜底在填充时读 document.activeElement（部分环境 programmatic focus 不派发 focus 事件）。
  function trackFocusTarget(el) {
    var ctrl = FO.scanner.describe(el);
    if (ctrl) state.lastFocused = ctrl;
  }
  document.addEventListener('focusin', function (e) { trackFocusTarget(e.target); }, true);
  document.addEventListener('mousedown', function (e) {
    if (e.target && e.target.nodeType === 1 && e.target.tagName === 'INPUT') trackFocusTarget(e.target);
  }, true);

  document.addEventListener('fo-manual-fill', function (e) {
    var d = e.detail || {};
    var key = d.key;
    var def = FO.fieldDef(key);
    // 自定义字段不在 schema 中，def 为 null；此时用 key 的字段名作为标签
    var label = def ? def.label : key.split('.').slice(1).join('.');
    if (!def && !label) return;
    var segIdx = d.segIdx || 0;
    var target = (state.lastFocused && state.lastFocused.el && state.lastFocused.el.isConnected) ? state.lastFocused : null;
    if (!target) {
      var ae = document.activeElement;
      if (ae && ae !== document.body && ae.id !== 'fo-ball-host') target = FO.scanner.describe(ae);
    }
    if (!target) {
      FO.floatball.toast('请先点击网页上要填写的输入框，再点「填写」');
      return;
    }
    var v = FO.getResumeValue(state.resume, key, segIdx);
    if (!v) {
      FO.floatball.toast('简历里还没有「' + label + '」，先去编辑简历补充');
      return;
    }
    var adapter = state.adapter;
    if (adapter && adapter.transformValue) {
      v = adapter.transformValue(key, v, [target.signals.labelText, target.signals.name, target.signals.id].join(' '));
    }
    // 目标是级联中的省/市下拉时，尝试整组级联填充
    if (/^(basicInfo\.(nativePlace|currentCity|expectedCity))$/.test(key) && target.kind === 'select') {
      var cas = FO.filler.findRegionCascade(target.el);
      if (cas) {
        var cr = FO.filler.fillRegionCascade(cas, v);
        if (cr.ok) { FO.floatball.toast('已级联填入：' + label); return; }
      }
    }
    var r = FO.filler.fillControl(target, v, { key: key });
    if (r && r.ok) {
      // 手动填写时「用户选中的字段」才是真值：以用户选的 key 记样本，
      // 而不是引擎对该控件的猜测（m.key）——否则会把错误映射学成正确答案。
      logSample({ ctrl: target, key: key, score: 1 });
      // 本地修正记忆：记住「这个控件 = 用户选的字段」，重扫/一键填充优先套用
      recordCorrection(target, key);
      var hit = state.matches.find(function (x) { return x.ctrl && x.ctrl.el === target.el; });
      if (hit && hit.key !== key) { hit.key = key; hit.score = 1; hit.tier = 'auto'; hit.source = 'memory'; }
      // combobox 等异步填充由 filler 完成后自行 toast
      if (!r.async) FO.floatball.toast('已填入：' + label + (segIdx ? '（第' + (segIdx + 1) + '条）' : '') + (r.fuzzy ? '（接近匹配，请核对）' : ''));
    } else {
      FO.floatball.toast((r && r.message) || '填入失败');
    }
  });

  // ---------- 开关 ----------
  function toggleBall() {
    var now = Date.now();
    if (now - state.lastToggleAt < 300) return; // 命令消息 + 键盘事件 双路径去抖
    state.lastToggleAt = now;
    state.visible = !state.visible;
    FO.floatball.setVisible(state.visible);
    if (state.visible) {
      FO.floatball.initPosition();
      scan();
    } else {
      FO.highlight.clear();
    }
  }

  document.addEventListener('fo-toggle', toggleBall);

  document.addEventListener('keydown', function (e) {
    if (e.ctrlKey && e.shiftKey && !e.altKey && (e.code === 'KeyB' || e.key === 'B' || e.key === 'b')) {
      var tag = (document.activeElement && document.activeElement.tagName) || '';
      var typing = tag === 'INPUT' || tag === 'TEXTAREA' || (document.activeElement && document.activeElement.isContentEditable);
      if (typing) return;
      e.preventDefault();
      toggleBall();
    }
  }, true);

  // background：chrome.commands / 工具栏点击 / URL 变化 / 视觉识别
  try {
    chrome.runtime.onMessage.addListener(function (msg, sender, sendResponse) {
      if (!msg) return;
      if (msg.type === 'FO_PING') { sendResponse({ ok: true }); return; }
      if (msg.type === 'FO_TOGGLE_BALL') toggleBall();
      else if (msg.type === 'FO_URL_CHANGED') scheduleRescan(500);
      else if (msg.type === 'FO_MENU_FILL') {
        if (!state.visible) { state.visible = true; FO.floatball.setVisible(true); FO.floatball.initPosition(); }
        setTimeout(fillAll, 200);
      } else if (msg.type === 'FO_OCR_PREPARE') {
        // 截图前隐藏自家 UI，避免悬浮球/角标入镜被 OCR 当成页面文本
        state.ocrWasVisible = state.visible;
        if (state.visible) FO.floatball.setVisible(false);
        FO.highlight.clear();
        sendResponse({ ok: true });
      } else if (msg.type === 'FO_OCR_RESTORE') {
        if (state.ocrWasVisible) { state.ocrWasVisible = false; FO.floatball.setVisible(true); }
      } else if (msg.type === 'FO_OCR_RESULT') {
        try { applyOcr(msg); } catch (e) { FO.floatball.toast('视觉识别处理失败：' + (e && e.message)); }
      }
    });
  } catch (e) { /* 测试环境 */ }

  try {
    chrome.storage.onChanged.addListener(function (changes, area) {
      if (area !== 'local' || !changes.resume) return;
      state.fillToken++;
      state.filling = false;
      FO.floatball.progressEnd();
      state.resume = FO.normalizeResume(changes.resume.newValue);
      sequenceWrites = new WeakMap();
      if (fillSequence) fillSequence.reset();
      scheduleRescan(200);
    });
  } catch (e) { /* 测试环境 */ }

  // ---------- 动态表单监听 ----------
  // 站点常用 jQuery .show()/.hide() 切换 style/class 显隐（无 DOM 插入）。
  // 但组件库（Layui/antd 等）在打开下拉、聚焦时会高频切换 class（如 layui-form-selected），
  // 若只按「容器含表单控件」判定，就会触发重扫风暴。这里只认「显隐相关的属性真的变了」。
  var VIS_CLASS_RE = /(^|[\s-])(hidden|hide|show|none|collapse|collapsed|expand|expanded|display|visible|invisible|fade|masked)([\s-]|$)/i;
  // 组件库高频切换、但与显隐无关的类名（Layui 开合下拉/聚焦态等），必须先剔除
  var VIS_CLASS_NOISE = /^(layui-select-none|layui-form-selected|layui-this|layui-input-focus|layui-input-block|active|selected|open|closed|checked|hover|focus)$/i;
  var VIS_STYLE_RE = /(?:^|;)\s*(display|visibility|opacity)\s*:\s*([^;]+)/gi;

  /** 从 class 串里挑出与显隐有关的类名（忽略 selected/active 这类高频噪声类） */
  function visClassPart(cls) {
    if (!cls) return '';
    var out = [];
    cls.split(/\s+/).forEach(function (c) {
      if (!c || VIS_CLASS_NOISE.test(c)) return;
      if (VIS_CLASS_RE.test(c)) out.push(c);
    });
    return out.sort().join(' ');
  }

  /** 从内联 style 串里挑出 display/visibility/opacity 的值 */
  function visStylePart(styleText) {
    if (!styleText) return '';
    var out = [], m;
    VIS_STYLE_RE.lastIndex = 0;
    while ((m = VIS_STYLE_RE.exec(String(styleText)))) {
      out.push(m[1].toLowerCase() + ':' + m[2].trim().toLowerCase());
    }
    return out.sort().join(';');
  }

  /** 该属性变化是否代表「真实显隐切换」（而非组件库的装饰性 class） */
  function visibilityChanged(m) {
    var t = m.target;
    if (!t || t.nodeType !== 1) return false;
    var name = m.attributeName;
    if (name === 'hidden') return (m.oldValue !== null) !== t.hasAttribute('hidden');
    var oldV = m.oldValue == null ? '' : String(m.oldValue);
    var newV = '';
    try { newV = String(t.getAttribute(name) || ''); } catch (e) { newV = ''; }
    if (name === 'style') return visStylePart(oldV) !== visStylePart(newV);
    if (name === 'class') return visClassPart(oldV) !== visClassPart(newV);
    return false;
  }

  var mo = null;
  function startObserver() {
    if (mo || !document.documentElement) return;
    mo = new MutationObserver(function (muts) {
      // 忽略自家 UI 的 DOM 变化
      var relevant = muts.some(function (m) {
        if (m.type === 'attributes') {
          if (!visibilityChanged(m)) return false;   // 纯装饰性 class 变化一律忽略
          var t = m.target;
          if (t.id === 'fo-ball-host' || t.id === 'fo-badge-host') return false;
          if (t.closest && t.closest('#fo-ball-host,#fo-badge-host')) return false;
          // 只有「显隐切换后暴露/隐藏了表单控件」才值得重扫
          var sel = 'input,select,textarea,[contenteditable="true"]';
          return !!(t.matches && t.matches(sel)) ||
            !!(t.querySelector && t.querySelector(sel));
        }
        for (var i = 0; i < m.addedNodes.length; i++) {
          var n = m.addedNodes[i];
          if (n.nodeType !== 1) continue;
          if (n.id === 'fo-ball-host' || n.id === 'fo-badge-host') continue;
          if (n.closest && n.closest('#fo-ball-host,#fo-badge-host')) continue;
          if (n.tagName === 'INPUT' || n.tagName === 'SELECT' || n.tagName === 'TEXTAREA') return true;
          if (n.isContentEditable) return true;
          if (n.querySelector && n.querySelector('input,select,textarea,[contenteditable="true"]')) return true;
        }
        return false;
      });
      if (relevant) scheduleRescan(700);
    });
    mo.observe(document.documentElement, {
      childList: true, subtree: true,
      attributes: true, attributeOldValue: true,
      attributeFilter: ['style', 'class', 'hidden']
    });
  }

  // ---------- 启动 ----------
  function boot() {
    loadStorage(function () {
      startObserver();
      // 默认不自动展开悬浮球（不遮挡站点）；首次按 Ctrl+Shift+B 唤起
      FO.floatball.initPosition();
      // 预扫描一次，按 B 时秒出结果
      scan();
      // 只读诊断口（控制台：__FO_DEBUG__.getState()）
      try {
        window.__FO_DEBUG__ = {
          getState: function () {
            return {
              visible: state.visible,
              scanning: scanning,
              matchCount: state.matches.length,
              topKeys: state.matches.slice(0, 10).map(function (m) { return m.key + '@' + m.score; }),
              settings: JSON.parse(JSON.stringify(state.settings)),
              resumeEmpty: FO.isResumeEmpty(state.resume),
              adapter: state.adapter ? state.adapter.id : 'generic',
              fillProgress: fillSequence ? fillSequence.snapshot() : {}
            };
          }
        };
      } catch (e) { /* noop */ }
    });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
