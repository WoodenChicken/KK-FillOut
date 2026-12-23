/**
 * 家庭成员与连续填写回归；运行 node --test scripts/fill-regression.test.js。
 */
'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');
const fs = require('fs');
const path = require('path');

function page(t, html, resume, settings = {}) {
  const dom = new JSDOM(html, { url: 'https://recruit.example/apply', runScripts: 'outside-only', pretendToBeVisual: true });
  t.after(() => dom.window.close());
  const w = dom.window;
  w.Element.prototype.getClientRects = function () {
    for (let n = this; n; n = n.parentElement) if (n.hidden || n.style.display === 'none') return [];
    return [{ width: 100, height: 20 }];
  };
  w.Element.prototype.getBoundingClientRect = () => ({ width: 100, height: 20, top: 0, left: 0, right: 100, bottom: 20 });
  w.Element.prototype.scrollIntoView = () => {};
  function load(file) { w.eval(fs.readFileSync(path.join(__dirname, '../extension', file), 'utf8')); }
  ['utils/schema.js', 'utils/regions.js', 'content/matcher.js', 'content/fill-sequence.js', 'content/scanner.js', 'content/ocr-assign.js', 'content/filler.js'].forEach(load);
  const FO = w.FO;
  const messages = [];
  FO.adapters = { pick: () => null };
  FO.highlight = { clear() {}, render() {} };
  FO.humanize = { sleep: () => Promise.resolve(), nextGap: () => 0, hoverInto() {} };
  FO.floatball = {
    initPosition() {}, setVisible() {}, expand() {}, setState() {}, progress() {}, progressEnd() {},
    toast: (message) => messages.push(message)
  };
  w.__FO_TEST_DATA__ = { resume, settings: { mlEnabled: false, skipFilled: true, humanTyping: false, ...settings } };
  let onMessage;
  w.chrome = { runtime: { onMessage: { addListener: (fn) => { onMessage = fn; } } } };
  load('content/content.js');
  const dispatch = (event) => w.document.dispatchEvent(new w.CustomEvent(event));
  async function ready() {
    for (let i = 0; i < 100 && !w.__FO_DEBUG__; i++) await new Promise((resolve) => setTimeout(resolve, 2));
    assert.ok(w.__FO_DEBUG__);
  }
  async function fill() {
    const before = messages.length;
    dispatch('fo-fill-all');
    for (let i = 0; i < 300; i++) {
      if (messages.slice(before).some((m) => /已填充|已全部填写|没有可|待确认/.test(m))) return;
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    throw new Error('填写未完成：' + messages.join('；'));
  }
  return { w, FO, ready, fill, dispatch, messages, message: (data) => onMessage(data, {}, () => {}) };
}

const resume = {
  basicInfo: { name: '学生本人', phone: '13800000000' },
  family: [
    { relation: '母亲', name: '母亲姓名', workUnit: '母亲单位', jobTitle: '母亲职务' },
    { relation: '父亲', name: '父亲姓名', workUnit: '父亲单位', jobTitle: '父亲职务' }
  ],
  education: [{ school: '本科院校', degree: '本科' }, { school: '硕士院校', degree: '硕士' }],
  internship: [{ company: '实习单位甲' }, { company: '实习单位乙' }]
};

test('无标题家庭行共享下拉亲属证据，姓名单位不填成本人', async (t) => {
  const p = page(t, `<div class="member-row">
    <div class="form-item"><label>关系</label><select id="relation"><option>请选择</option><option>父亲</option><option>母亲</option></select></div>
    <div class="form-item"><label for="name">姓名</label><input id="name"></div>
    <div class="form-item"><label for="unit">工作单位</label><input id="unit"></div>
    <div class="form-item"><label for="job">职务</label><input id="job"></div>
    </div>`, resume);
  await p.ready();
  await p.fill();
  assert.equal(p.w.document.querySelector('#name').value, '母亲姓名');
  assert.equal(p.w.document.querySelector('#unit').value, '母亲单位');
  assert.equal(p.w.document.querySelector('#job').value, '母亲职务');
});

test('父母固定标签按关系取值，不依赖简历成员排列；申请人仍取本人', async (t) => {
  const p = page(t, `<section><h3>家庭成员</h3>
    <div class="member-card"><strong>父亲</strong><label for="father">姓名</label><input id="father"><label for="fatherUnit">工作单位</label><input id="fatherUnit"></div>
    <div class="member-card"><strong>母亲</strong><label for="mother">姓名</label><input id="mother"><label for="motherUnit">工作单位</label><input id="motherUnit"></div>
    <label for="student">申请人姓名</label><input id="student"></section>`, resume);
  await p.ready();
  await p.fill();
  assert.equal(p.w.document.querySelector('#father').value, '父亲姓名');
  assert.equal(p.w.document.querySelector('#fatherUnit').value, '父亲单位');
  assert.equal(p.w.document.querySelector('#mother').value, '母亲姓名');
  assert.equal(p.w.document.querySelector('#motherUnit').value, '母亲单位');
  assert.equal(p.w.document.querySelector('#student').value, '学生本人');
});

test('单段教育连续点击填本科、硕士；重扫不推进，第三次提示用完', async (t) => {
  const p = page(t, `<section><h3>教育经历</h3><label for="school">学校名称</label><input id="school">
    <label for="degree">学历</label><select id="degree"><option>请选择</option><option>本科</option><option>硕士</option></select></section>`, resume);
  await p.ready();
  await p.fill();
  assert.equal(p.w.document.querySelector('#school').value, '本科院校');
  p.dispatch('fo-rescan');
  assert.equal(p.w.__FO_DEBUG__.getState().fillProgress.education, 1);
  await p.fill();
  assert.equal(p.w.document.querySelector('#school').value, '硕士院校');
  assert.equal(p.w.document.querySelector('#degree').value, '硕士');
  await p.fill();
  assert.equal(p.w.document.querySelector('#school').value, '硕士院校');
  assert.ok(p.messages.some((m) => m.includes('教育经历已全部填写')));
});

test('新开空白控件无需等自动重扫；实习进度不受教育点击次数影响', async (t) => {
  const p = page(t, `<section id="edu"><h3>教育经历</h3><label for="school">学校名称</label><input id="school"></section>`, resume);
  await p.ready();
  await p.fill();
  p.w.document.querySelector('#school').replaceWith(p.w.document.createElement('input'));
  p.w.document.querySelector('input').id = 'school';
  await p.fill();
  assert.equal(p.w.document.querySelector('#school').value, '硕士院校');
  p.w.document.body.innerHTML = `<section><h3>实习经历</h3><label for="company">工作单位</label><input id="company"></section>`;
  await p.fill();
  assert.equal(p.w.document.querySelector('#company').value, '实习单位甲');
  await p.fill();
  assert.equal(p.w.document.querySelector('#company').value, '实习单位乙');
});

test('保留手填内容、不推进全次失败；重置段序后可从头填写', async (t) => {
  const p = page(t, `<section><h3>教育经历</h3><label for="school">学校名称</label><input id="school" value="用户手填"></section>`, resume);
  await p.ready();
  await p.fill();
  assert.equal(p.w.document.querySelector('#school').value, '用户手填');
  assert.equal(p.w.__FO_DEBUG__.getState().fillProgress.education, undefined);
  p.w.document.querySelector('#school').value = '';
  const original = p.FO.filler.fillControl;
  p.FO.filler.fillControl = () => ({ ok: true, promise: Promise.resolve({ ok: false }) });
  await p.fill();
  assert.equal(p.w.__FO_DEBUG__.getState().fillProgress.education, undefined);
  p.FO.filler.fillControl = original;
  await p.fill();
  assert.equal(p.w.__FO_DEBUG__.getState().fillProgress.education, 1);
  p.dispatch('fo-reset-sequence');
  assert.equal(p.w.document.querySelector('#school').value, '本科院校');
  p.w.document.querySelector('#school').value = '';
  await p.fill();
  assert.equal(p.w.document.querySelector('#school').value, '本科院校');
});

test('进度跨刷新恢复、简历变化重置，持久化不包含个人资料', (t) => {
  const p = page(t, '', resume);
  const storage = p.w.sessionStorage;
  const first = p.FO.fillSequence.create(storage);
  const make = () => [{ key: 'education.school', segmentIdx: 0 }];
  first.apply(make(), resume, 'site');
  first.commit({ education: true });
  assert.ok(!storage.getItem('fillout:sequence:v1').includes('学生本人'));
  assert.ok(!storage.getItem('fillout:sequence:v1').includes('本科院校'));
  const second = p.FO.fillSequence.create(storage);
  const matches = make();
  second.apply(matches, resume, 'site');
  assert.equal(matches[0].segmentIdx, 1);
  const changed = { ...resume, education: [{ school: '新院校' }] };
  second.apply(matches, changed, 'site');
  assert.equal(matches[0].segmentIdx, 0);
});

test('多段同时显示仍按位置填写，不能被连续点击进度偏移', async (t) => {
  const p = page(t, `<section><h3>教育经历</h3>
    <div class="record"><label for="s1">学校名称</label><input id="s1"><label for="d1">学历</label><input id="d1"></div>
    <div class="record"><label for="s2">学校名称</label><input id="s2"><label for="d2">学历</label><input id="d2"></div>
    </section>`, resume);
  await p.ready();
  await p.fill();
  assert.equal(p.w.document.querySelector('#s1').value, '本科院校');
  assert.equal(p.w.document.querySelector('#s2').value, '硕士院校');
  assert.equal(p.w.__FO_DEBUG__.getState().fillProgress.education, undefined);
});

test('视觉识别后的点击重扫保留OCR标签，仍能填写对应姓名', async (t) => {
  const p = page(t, '<input>', resume, { autoFillThreshold: 0.5 });
  await p.ready();
  p.message({ type: 'FO_OCR_RESULT', imgW: p.w.innerWidth, lines: [{ text: '姓名', x0: -80, x1: -5, y0: 0, y1: 20 }] });
  assert.equal(p.w.__FO_DEBUG__.getState().matchCount, 1);
  await p.fill();
  assert.equal(p.w.document.querySelector('input').value, '学生本人');
});

test('旧的本人修正记忆和模型预测不能覆盖同行家庭成员证据', async (t) => {
  const p = page(t, `<div class="member-row"><label for="r">关系</label><select id="r"><option>父亲</option><option>母亲</option></select>
    <label for="n">姓名</label><input id="n"></div>`, resume);
  await p.ready();
  const controls = p.FO.scanner.scan(p.w.document);
  const name = controls.find((c) => c.el.id === 'n');
  const matches = p.FO.matcher.matchAll(controls, p.FO.normalizeResume(resume), {}, controls.map(() => ({ key: 'basicInfo.name', prob: 0.99 })));
  const m = matches.find((item) => item.ctrl === name);
  m.key = 'basicInfo.name';
  m.source = 'memory';
  p.FO.matcher.finalizeMatches(matches, p.FO.normalizeResume(resume), {});
  assert.equal(m.key, 'family.name');
  assert.equal(m.tier, 'auto');
});

test('本人信息与家庭成员共用同一容器时，姓名/移动电话/出生日期/民族不被误判为家庭成员', async (t) => {
  // 复刻「基本信息区没有独立包裹层」的页面：申请人字段与家庭成员的字段最近的公共容器就是整块表单。
  // 修复前，inFamilyContext 会一路向上爬到该公共容器并把「称谓」当证据，导致申请人姓名被填成亲属姓名、
  // 移动电话/出生日期/民族被 familyBoost（×0.7）压制到待确认档。
  const resume2 = {
    basicInfo: { name: '学生本人', phone: '13800000000', birthDate: '2000-01-01', ethnicity: '汉族' },
    family: [{ relation: '母亲', name: '母亲姓名', workUnit: '母亲单位' }]
  };
  const p = page(t, `<div class="ant-form">
    <div class="form-row"><label for="self">姓名</label><input id="self" placeholder="请填写姓名"></div>
    <div class="form-row"><label for="idcard">身份证号码</label><input id="idcard" placeholder="请填写身份证号码"></div>
    <div class="form-row"><label for="mobile">移动电话</label><input id="mobile" placeholder="请填写移动电话"></div>
    <div class="form-row"><label for="birth">出生日期</label><input id="birth" placeholder="请选择出生日期"></div>
    <div class="form-row"><label for="nation">民族</label><select id="nation"><option>请选择</option><option>汉族</option><option>回族</option></select></div>
    <div class="family-row">
      <div class="form-item"><input id="famName1" placeholder="请填写姓名"></div>
      <div class="form-item"><input id="famRel1" placeholder="请填写称谓"></div>
      <div class="form-item"><input id="famUnit1" placeholder="请填写工作单位"></div>
    </div>
  </div>`, resume2);
  await p.ready();
  const controls = p.FO.scanner.scan(p.w.document);
  const matches = p.FO.matcher.matchAll(controls, p.FO.normalizeResume(resume2), {});
  const matchOf = (id) => { const c = controls.find((x) => x.el.id === id); return matches.find((x) => x.ctrl === c); };
  assert.equal(matchOf('self').key, 'basicInfo.name');
  assert.equal(matchOf('mobile').key, 'basicInfo.phone');
  assert.equal(matchOf('birth').key, 'basicInfo.birthDate');
  assert.equal(matchOf('birth').tier, 'auto');
  assert.equal(matchOf('nation').key, 'basicInfo.ethnicity');
  assert.equal(matchOf('nation').tier, 'auto');
  assert.equal(matchOf('famName1').key, 'family.name');
  assert.equal(matchOf('famUnit1').key, 'family.workUnit');
});

test('北森式家庭行：仅靠占位符（请填写姓名/称谓/工作单位/职位）也能识别，姓名单位不填成本人/实习单位', async (t) => {
  // 复刻 wecruit.hotjob.cn 结构：字段名只在 placeholder 里，关系是空文本输入，
  // 本人「请填写姓名」与家庭成员「请填写姓名」占位完全相同，行内控件经 antd 多层包装。
  const p = page(t, `<div class="ant-form">
    <div class="basic-block">
      <div class="ant-row ant-form-item"><input class="ant-input" id="self" placeholder="请填写姓名"></div>
      <div class="ant-row ant-form-item"><input class="ant-input" id="idcard" placeholder="请填写身份证号码"></div>
      <div class="ant-row ant-form-item"><input class="ant-input" id="hukou" placeholder="请填写户籍地址"></div>
      <div class="ant-row ant-form-item"><input class="ant-input" id="mobile" placeholder="请填写移动电话"></div>
      <div class="ant-row ant-form-item"><input class="ant-input" id="mail" placeholder="请填写电子邮箱"></div>
      <div class="ant-row ant-form-item"><input class="ant-input" id="birth" readonly placeholder="请选择出生日期"></div>
    </div>
    <div class="intern-block">
      <div class="ant-row ant-form-item"><input class="ant-input" id="internCompany" placeholder="请填写单位"></div>
      <div class="ant-row ant-form-item"><input class="ant-input" id="internDept" placeholder="请填写部门"></div>
      <div class="ant-row ant-form-item"><input class="ant-input" id="internPos" placeholder="请填写岗位"></div>
    </div>
    <div class="family-block">
      <div class="family-row">
        <div class="ant-form-item"><input class="ant-input" id="famName1" placeholder="请填写姓名"></div>
        <div class="ant-form-item"><input class="ant-input" id="famRel1" placeholder="请填写称谓"></div>
        <div class="ant-form-item"><div class="ant-select"><span class="ant-select-selection__placeholder">请选择政治面貌</span><input class="ant-select-search__field" role="combobox" id="famPol1"></div></div>
        <div class="ant-form-item"><input class="ant-input" id="famUnit1" placeholder="请填写工作单位"></div>
        <div class="ant-form-item"><input class="ant-input" id="famJob1" placeholder="请填写职位"></div>
      </div>
      <div class="family-row">
        <div class="ant-form-item"><input class="ant-input" id="famName2" placeholder="请填写姓名"></div>
        <div class="ant-form-item"><div class="ant-select"><span class="ant-select-selection__placeholder">请选择关系</span><input class="ant-select-search__field" role="combobox" id="famRel2"></div></div>
        <div class="ant-form-item"><input class="ant-input" id="famAddr2" placeholder="请填写通讯地址"></div>
        <div class="ant-form-item"><input class="ant-input" id="famPhone2" placeholder="请填写联系电话"></div>
      </div>
    </div>
    </div>`, resume, { autoFillThreshold: 0.5 });
  await p.ready();
  await p.fill();
  const val = (id) => p.w.document.querySelector('#' + id).value;
  assert.equal(val('self'), '学生本人');
  assert.equal(val('internCompany'), '实习单位甲');
  assert.equal(val('famName1'), '母亲姓名');
  assert.equal(val('famUnit1'), '母亲单位');
  assert.equal(val('famJob1'), '母亲职务');
  assert.equal(val('famName2'), '父亲姓名');
});
