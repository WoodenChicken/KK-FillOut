/**
 * 单段经历填写进度：按业务组记录成功填写次数，重扫不推进，失败不消耗段号。
 * sessionStorage 隔离浏览器标签页，同一表单刷新后仍可继续；简历变化后重新开始。
 */
(function (root) {
  'use strict';
  var FO = root.FO = root.FO || {};

  FO.fillSequence = {
    create: function (storage) {
      var progress = {}, scope = '', stamp = '';
      var storageKey = 'fillout:sequence:v1';

      function save() {
        try { storage.setItem(storageKey, JSON.stringify({ scope: scope, stamp: stamp, progress: progress })); } catch (e) { /* 存储受限时保留内存进度 */ }
      }

      function sync(resume, page) {
        // 只保存变更指纹，不把简历内容写进招聘网页可读取的 sessionStorage。
        var text = JSON.stringify(resume);
        var hash = 2166136261;
        for (var i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 16777619);
        var nextStamp = String(hash >>> 0) + ':' + text.length;
        if (scope === page && stamp === nextStamp) return;
        scope = page;
        stamp = nextStamp;
        progress = {};
        try {
          var saved = JSON.parse(storage.getItem(storageKey) || 'null');
          if (saved && saved.scope === scope && saved.stamp === stamp) {
            Object.keys(saved.progress || {}).forEach(function (group) {
              var value = saved.progress[group];
              if (FO.groupDef(group) && Number.isSafeInteger(value) && value >= 0) progress[group] = value;
            });
          }
        } catch (e) { /* 使用空进度 */ }
        save();
      }

      function groupsOf(matches) {
        var groups = {};
        matches.forEach(function (m) {
          if (!FO.isArrayKey(m.key)) return;
          var group = FO.groupOf(m.key);
          (groups[group] = groups[group] || []).push(m);
        });
        return groups;
      }

      function single(ms) {
        return ms.length > 0 && !ms.some(function (m) {
          return m.familyFixedSegment || m.segmentMissing || (m.pageSegmentIdx || 0) > 0;
        });
      }

      function apply(matches, resume, page) {
        sync(resume, page);
        var groups = groupsOf(matches);
        Object.keys(groups).forEach(function (group) {
          var ms = groups[group];
          ms.forEach(function (m) {
            if (m.pageSegmentIdx == null) m.pageSegmentIdx = m.segmentIdx || 0;
            m.sequenceExhausted = false;
            m.sequenceSingle = false;
          });
          if (!single(ms)) return;
          var index = progress[group] || 0;
          var count = FO.segmentCount(resume, group);
          ms.forEach(function (m) {
            m.sequenceSingle = true;
            m.sequenceExhausted = index >= count;
            // 不交给 getResumeValue 的越界回退逻辑，避免用完后又填写第一段。
            m.segmentIdx = Math.min(index, count - 1);
          });
        });
      }

      function commit(groups) {
        Object.keys(groups).forEach(function (group) { progress[group] = (progress[group] || 0) + 1; });
        save();
      }

      function reset() { progress = {}; save(); }

      return { apply: apply, commit: commit, reset: reset, snapshot: function () { return Object.assign({}, progress); } };
    }
  };
})(typeof self !== 'undefined' ? self : globalThis);
