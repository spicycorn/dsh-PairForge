/*
 * PairForge 悬浮窗口（DSH Web 客户端插件）。
 *
 * 形态：右下角启动按钮 + 可拖动悬浮窗；底部标签：计划 / 进度 / 待审 / 设置。
 * 关键约束：
 *  - 按当前会话取项目（sessionId），不串别的会话；
 *  - 计划页是唯一主页：当前执行 + 开始/暂停/终止 + 批准核对都在这里；待审只放验收与决策卡；
 *  - 进度按阶段竖向排列，任务地图并在进度里，不再横向拉进度条；
 *  - 数据来自宿主 panel 路由（SSE 实时推送，失败降级轮询）。
 */
window.__ModuleLoader__.load({
      id: 'dsh-pairforge',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useState, useEffect, useMemo, useRef, useCallback } = React;

    /*
     * 当前会话 id：两个入口的取法已经统一——右侧栏 tab 与对话视图都由宿主直接给
     * `props.sessionId`；只有在拿不到时（如浮层/探针兜底）才用 composer.dock 探针记下的
     * `liveSessionId`。面板自身只认一个 sessionId，避免两处各算一份。
     */
    let liveSessionId = '';
    const sessionListeners = new Set();
    function setLiveSession(id) {
      const next = typeof id === 'string' ? id : '';
      if (next === liveSessionId) return;
      liveSessionId = next;
      for (const fn of sessionListeners) { try { fn(next); } catch { /* ignore */ } }
    }

    const PLAN_STATUS_LABEL = {
      'awaiting-approval': '待批准', approved: '执行中', 'check-failed': '判据未过',
      'awaiting-acceptance': '待验收', accepted: '已验收', rejected: '已退回',
      paused: '已暂停', queued: '排队中', abandoned: '已弃', discarded: '已删',
    };

    const COLOR = {
      bg: 'var(--dsw-alias-bg-layer-1, #ffffff)',
      bg2: 'var(--dsw-alias-bg-layer-2, #f6f7f9)',
      line: 'var(--dsw-alias-border-l1, #e6e8ec)',
      line2: 'var(--dsw-alias-border-l2, #d6d9df)',
      text: 'var(--dsw-alias-label-primary, #1f2329)',
      muted: 'var(--dsw-alias-label-secondary, #6b7280)',
      brand: 'var(--dsw-alias-brand-primary, #2f6bff)',
      ok: 'var(--dsw-alias-state-success-primary, #16a34a)',
      warn: 'var(--dsw-alias-state-warn-primary, #d97706)',
      err: 'var(--dsw-alias-state-error-primary, #dc2626)',
      idle: 'var(--dsw-alias-state-idle-primary, #9aa0a6)',
    };

    const STATUS = {
      done: { label: '已完成', glyph: '✔', color: COLOR.ok },
      current: { label: '进行中', glyph: '▶', color: COLOR.brand },
      reopened: { label: '复改中', glyph: '↺', color: COLOR.warn },
      skipped: { label: '已跳过', glyph: '—', color: COLOR.idle },
      superseded: { label: '已作废', glyph: '⌫', color: COLOR.idle },
      pending: { label: '待办', glyph: '○', color: COLOR.muted },
      pass: { label: '通过', glyph: '✔', color: COLOR.ok },
      fail: { label: '未通过', glyph: '✕', color: COLOR.err },
      file: { label: '产物', glyph: '◆', color: COLOR.brand },
    };

    function ago(iso) {
      if (!iso) return '';
      const t = Date.parse(iso);
      if (!Number.isFinite(t)) return '';
      const s = Math.max(0, Math.round((Date.now() - t) / 1000));
      if (s < 60) return `${s} 秒前`;
      if (s < 3600) return `${Math.round(s / 60)} 分钟前`;
      if (s < 86400) return `${Math.round(s / 3600)} 小时前`;
      return `${Math.round(s / 86400)} 天前`;
    }

    function shorten(text, max) {
      const value = String(text || '');
      return value.length > max ? `${value.slice(0, max - 1)}…` : value;
    }

    function statusOf(step) {
      return STATUS[step.status] || STATUS.pending;
    }

    function loadLocal(key, fallback) {
      try {
        const raw = window.localStorage.getItem(key);
        return raw ? JSON.parse(raw) : fallback;
      } catch { return fallback; }
    }

    function saveLocal(key, value) {
      try { window.localStorage.setItem(key, JSON.stringify(value)); } catch { /* ignore */ }
    }

    /** 兜底：从地址栏取会话 id（有的壳把当前会话放在 /session/<id> 或 ?session=）。 */
    function sessionFromUrl() {
      try {
        const m = window.location.pathname.match(/\/sessions?\/([^/?#]+)/) || window.location.search.match(/[?&]session=([^&]+)/);
        return m ? decodeURIComponent(m[1]) : '';
      } catch { return ''; }
    }

    function Small(props) {
      return h('div', { style: { fontSize: 13, color: COLOR.muted, lineHeight: 1.5, ...(props.style || {}) } }, props.children);
    }

    function Button(props) {
      const { tone, disabled, onClick, children } = props;
      const color = tone === 'primary' ? COLOR.brand : tone === 'danger' ? COLOR.err : COLOR.text;
      return h('button', {
        onClick, disabled,
        style: {
          appearance: 'none', border: `1px solid ${tone === 'primary' ? COLOR.brand : COLOR.line2}`,
          background: tone === 'primary' ? 'color-mix(in srgb, var(--dsw-alias-brand-primary, #2f6bff) 10%, transparent)' : 'transparent',
          color, borderRadius: 8, padding: '5px 10px', fontSize: 14.5, fontWeight: 600,
          cursor: disabled ? 'default' : 'pointer', opacity: disabled ? 0.5 : 1,
        },
      }, children);
    }

    function Details(props) {
      const { children } = props;
      const [open, setOpen] = useState(false);
      return h('div', null,
        h('button', {
          onClick: () => setOpen(!open),
          style: { border: 'none', background: 'transparent', color: COLOR.brand, cursor: 'pointer', fontSize: 13, padding: 0 },
        }, open ? '收起详情' : '查看详情'),
        open ? h('div', { style: { marginTop: 6, display: 'flex', flexDirection: 'column', gap: 6 } }, children) : null);
    }

    /* 面板内联编辑框的统一外观（改目标 / 编辑排队计划共用）。 */
    const INPUT_STYLE = {
      width: '100%', boxSizing: 'border-box', border: `1px solid ${COLOR.line2}`, borderRadius: 8,
      padding: '5px 8px', fontSize: 14, background: COLOR.bg, color: COLOR.text, fontFamily: 'inherit',
    };

    /* ---------- 标签内容 ---------- */

    /* 所有"带备注的动作"必须走这里：note 与图片一起打包，避免某个入口忘了传 image
     * （验收卡就漏过——有 NoteBox 却没有提交图片，用户贴的图直接丢了）。 */
    const notePayload = (note, image) => ({
      ...(String(note || '').trim() ? { note: String(note).trim() } : {}),
      ...(image ? { image } : {}),
    });

    /* 批准前的核对内容：渲染在「计划」页当前执行区，主按钮（开始/暂停/终止）由 PlansBody 统一排。
     * 用户定稿：开始计划的批准不再放「待审」；退回仍是用户专属动作，留在这里但不抢主按钮位。 */
    function ApprovalBody(props) {
      const { data, busy, note, onNote, image, onImage, onReject } = props;
      const plan = data.plan;
      const steps = data.steps || [];
      const checks = (data.boundaries && data.boundaries.promises) || [];
      const risks = (plan && plan.risks) || [];
      const files = (data.boundaries && data.boundaries.allowedFiles) || [];
      return h('div', { style: { border: `1px solid ${COLOR.line}`, borderRadius: 12, padding: '10px 12px', background: COLOR.bg, display: 'flex', flexDirection: 'column', gap: 8 } },
        h('div', { style: { fontSize: 15.5, fontWeight: 700, lineHeight: 1.4 } }, `批准前核对「${shorten(plan.goal, 40)}」`),
        h(Small, null, `${steps.length} 步 · 预计改 ${files.length} 个文件 · 检查 ${checks.length} 条 · 风险 ${risks.length} 条`),
        plan.needsReconfirm ? h(Small, { style: { color: COLOR.warn } }, '⚠ 这份计划在待批准期间被修改过：核对无误后再点上方「开始」。') : null,
        h('div', { style: { display: 'flex', flexDirection: 'column', gap: 4 } },
          h(Small, null, '给 AI 的备注（可换行、可粘贴图片）'),
          h(NoteBox, { value: note, onChange: onNote, image, onImage, placeholder: '例如：这步先别动配置，等我确认（可选）' })),
        h('div', { style: { display: 'flex', gap: 6 } },
          h(Button, { tone: 'danger', disabled: !!busy, onClick: onReject }, '退回修改')),
        h(Details, null,
          /* 计划表（plan 必须带，缺一不许提交）：批准前先逐行看"改哪个文件的哪一块、怎么算做完"。 */
          (plan.detailTable && plan.detailTable.length)
            ? h('div', null, h(Small, null, `计划表（${plan.detailTable.length} 行 · 步骤 | 文件 | 改动内容 | 验收）`),
                plan.detailTable.map((row, index) => h('div', {
                  key: `t${index}`,
                  style: { fontSize: 14, display: 'flex', flexDirection: 'column', gap: 1, padding: '4px 0', borderTop: `1px solid ${COLOR.line}` },
                },
                  h('span', null, `${index + 1}. ${row.step}`),
                  h(Small, null, `文件：${(row.files || []).join('、') || '—'}`),
                  h(Small, null, `改动：${row.change || '—'}`),
                  h(Small, { style: { color: COLOR.ok } }, `验收：${row.accept || '—'}`))))
            : h('div', null, h(Small, { style: { color: COLOR.warn } }, '计划表缺失：这份计划没有「步骤 | 文件 | 改动内容 | 验收」表，建议退回让 AI 补齐。')),
          /* 四项自检原文上卡：用户批准时能看到 AI 到底想过没有。 */
          plan.selfCheck
            ? h('div', null, h(Small, null, '提交前自检（边界 / 失败模式 / 反例 / 验收）'),
                h('div', { style: { fontSize: 14 } }, `① 边界：${plan.selfCheck.boundary}`),
                h('div', { style: { fontSize: 14 } }, `② 失败模式：${plan.selfCheck.failure}`),
                h('div', { style: { fontSize: 14 } }, `③ 反例：${plan.selfCheck.counter}`),
                h('div', { style: { fontSize: 14 } }, `④ 验收方式：${plan.selfCheck.acceptance}`))
            : h('div', null, h(Small, { style: { color: COLOR.warn } }, '自检缺失：没写边界/失败模式/反例/验收，建议退回。')),
          steps.length ? h('div', null, h(Small, null, '步骤'),
            steps.slice(0, 8).map((step) => h('div', { key: step.id, style: { fontSize: 14 } }, `${statusOf(step).glyph} ${step.id} ${step.title}${step.risk === 'high' ? '（高风险）' : ''}`))) : null,
          files.length ? h('div', null, h(Small, null, '预计改的文件'), h('div', { style: { fontSize: 14 } }, files.join('、'))) : null,
          checks.length ? h('div', null, h(Small, null, '验收判据'), checks.map((check) => h('div', { key: check.id, style: { fontSize: 14 } }, `· ${check.id} ${check.title || ''}`))) : null,
          risks.length ? h('div', null, h(Small, null, '风险'), risks.map((risk, index) => h('div', { key: index, style: { fontSize: 14, color: COLOR.warn } }, `· ${risk}`))) : null),
      );
    }

    /* 备注框：多行 + 支持粘贴图片（图片提交时由宿主存成项目内文件，不塞进文字备注）。 */
    function NoteBox(props) {
      const { placeholder, value, onChange, image, onImage } = props;
      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 4 } },
        h('textarea', {
          value,
          rows: 3,
          placeholder,
          onChange: (event) => onChange(event.target.value),
          onPaste: (event) => {
            try {
              const items = [...((event.clipboardData && event.clipboardData.items) || [])];
              const item = items.find((it) => String(it.type || '').startsWith('image/'));
              if (!item) return;
              const file = item.getAsFile();
              if (!file) return;
              const reader = new FileReader();
              reader.onload = () => onImage(String(reader.result || ''));
              reader.readAsDataURL(file);
            } catch { /* 读图失败就当纯文字 */ }
          },
          style: {
            border: `1px solid ${COLOR.line2}`, borderRadius: 8, padding: '6px 9px',
            fontSize: 14.5, background: COLOR.bg2, color: COLOR.text,
            resize: 'vertical', minHeight: 62, fontFamily: 'inherit', lineHeight: 1.45,
          },
        }),
        image
          ? h('div', { style: { display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, color: COLOR.muted } },
              '已附 1 张图片（提交时存成文件，并把路径写进备注）',
              h('button', { onClick: () => onImage(''), style: { border: 'none', background: 'transparent', color: COLOR.brand, cursor: 'pointer', fontSize: 12 } }, '移除'))
          : null);
    }

    function AcceptanceBody(props) {
      const { data, onAction, busy } = props;
      const plan = data.plan;
      const steps = data.steps || [];
      const checks = (data.checks && data.checks.results) || [];
      const changes = data.changes || [];
      const risks = (plan && plan.risks) || [];
      const [note, setNote] = useState('');
      const [noteImage, setNoteImage] = useState('');
      const done = steps.filter((step) => step.status !== 'pending').length;
      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
        h('div', { style: { fontSize: 17, fontWeight: 700, lineHeight: 1.4 } }, `验收「${shorten(plan.goal, 40)}」？`),
        h(Small, null, `${done}/${steps.length} 步完成 · 改动 ${changes.length} 个文件 · 检查 ${checks.filter((c) => c.passed).length}/${checks.length}`),
        h('div', { style: { display: 'flex', gap: 6 } },
          h(Button, { tone: 'primary', disabled: !!busy, onClick: () => onAction('accept', notePayload(note, noteImage)) }, 'A 验收通过'),
          h(Button, { tone: 'danger', disabled: !!busy, onClick: () => onAction('reject', { note: note.trim() }) }, 'B 退回修改')),
        h(NoteBox, { value: note, onChange: setNote, image: noteImage, onImage: setNoteImage, placeholder: '验收备注（可选，可换行/贴图）' }),
        h(Details, null,
          h('div', null, h(Small, null, '步骤'),
            steps.map((step) => h('div', { key: step.id, style: { fontSize: 14, color: step.status === 'superseded' ? COLOR.muted : COLOR.text } }, `${statusOf(step).glyph} ${step.id} ${step.title}${step.status === 'superseded' ? '（已作废）' : ''}`))),
          h('div', null, h(Small, null, `改动文件（${changes.length}）`),
            changes.length ? h('div', { style: { fontSize: 14 } }, changes.map((change) => `${change.file}（${change.action}）`).join('；')) : h('div', { style: { fontSize: 14, color: COLOR.muted } }, '无自动写入记录')),
          checks.length ? h('div', null, h(Small, null, '验收检查'),
            checks.map((check) => h('div', { key: check.id, style: { fontSize: 14, color: check.passed ? COLOR.ok : COLOR.err } }, `${check.passed ? '✔' : '✖'} ${check.id} ${check.title || ''}`))) : null,
          risks.length ? h('div', null, h(Small, null, '风险'), risks.map((risk, index) => h('div', { key: index, style: { fontSize: 14, color: COLOR.warn } }, `· ${risk}`))) : null),
      );
    }

    function DecisionBody(props) {
      const { decision, onAction, busy } = props;
      const [note, setNote] = useState('');
      const [noteImage, setNoteImage] = useState('');
      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
        h('div', { style: { fontSize: 15.5, fontWeight: 700, lineHeight: 1.45 } }, shorten(decision.message, 160)),
        h(Small, null, `决策 ${decision.id}${decision.refreshed ? ` · 已刷新 ${decision.refreshed} 次` : ''} · ${decision.blocking === false ? '可先继续（只拦相关文件）' : '必须处理才能继续'}`),
        h('div', { style: { display: 'flex', flexDirection: 'column', gap: 4, marginTop: 2 } },
          h(Small, null, '给 AI 的备注（可换行、可粘贴图片）'),
          h(NoteBox, { value: note, onChange: setNote, image: noteImage, onImage: setNoteImage, placeholder: '例如：这次只批这一个，别的先别动（可选）' })),
        h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 2 } },
          (decision.options || []).map((option) => h(Button, {
            key: option.letter, tone: 'primary', disabled: !!busy,
            onClick: () => onAction('decide', { id: decision.id, choice: option.key, ...notePayload(note, noteImage) }),
          }, `${option.letter} ${option.label}`))),
      );
    }

    function DecisionsBody(props) {
      const { data, onAction, busy } = props;
      const plan = data.plan;
      const pending = (data.decisions && data.decisions.pending) || [];
      const resolved = (data.decisions && data.decisions.recent) || [];
      const [showResolved, setShowResolved] = useState(false);
      /* 「已处理」默认显示条数与计划历史同一口径（10 条 + 加载更多），别一边 3 条一边 10 条。 */
      const [resolvedShown, setResolvedShown] = useState(10);
      const blocks = [];
      /* 开始计划的批准已搬到「计划」→「当前执行」（用户定稿）；待审只留验收、决策与范围申请。 */
      /* 每种待处理各占一块，谁也不许挤掉谁（之前验收卡被 pending 挤没了，用户只看到一条批准） */
      if (plan && plan.status === 'awaiting-acceptance') {
        blocks.push(h(AcceptanceBody, { key: 'acceptance', data, onAction, busy }));
      }
      for (const decision of pending) blocks.push(h(DecisionBody, { key: decision.id, decision, onAction, busy }));
      if (data.halted && !blocks.length) blocks.push(h(Small, { key: 'halted' }, '任务已暂停：等你处理。'));
      /* 待审可累计：条目按时间陈列、各自独立按钮；下面再给「已处理」折叠区，处理过的不会无声消失。 */
      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 14 } },
        blocks.length ? h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, fontSize: 12.5, color: COLOR.muted } },
          `待审 ${blocks.length} 项（累计，互不顶掉）`) : null,
        blocks.length ? blocks : h(Small, null, '暂无待审'),
        resolved.length
          ? h('div', { style: { borderTop: `1px solid ${COLOR.line}`, paddingTop: 8 } },
              h('button', {
                onClick: () => setShowResolved(!showResolved),
                style: { border: 'none', background: 'transparent', color: COLOR.brand, cursor: 'pointer', fontSize: 12.5, padding: 0 },
              }, `已处理 ${(data.decisions && data.decisions.recentTotal) || resolved.length} 项${showResolved ? ' ▲' : ' ▼'}`),
              showResolved
                ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 4, marginTop: 6 } },
                    resolved.slice(0, resolvedShown).map((item) => h('div', { key: item.id, style: { fontSize: 12, color: COLOR.muted } },
                      `${String(item.at || '').slice(0, 16)} · ${item.id} · ${item.kind || ''} · ${item.choice || '已处理'}${item.note ? ` · 备注：${shorten(item.note, 30)}` : ''}`)),
                    resolved.length > resolvedShown
                      ? h('button', {
                          onClick: () => setResolvedShown(resolvedShown + 10),
                          style: { border: 'none', background: 'transparent', color: COLOR.brand, cursor: 'pointer', fontSize: 12, textAlign: 'left', padding: 0 },
                        }, `加载更多（还有 ${resolved.length - resolvedShown} 条）`)
                      : null)
                : null)
          : null);
    }

    function PlansBody(props) {
      const { data, onAction, busy } = props;
      const plans = data.plans || { active: null, queued: [], recent: [] };
      const [showHistory, setShowHistory] = useState(false);
      const [historyShown, setHistoryShown] = useState(10);
      const [detailId, setDetailId] = useState('');
      const [detail, setDetail] = useState(null);
      const [showAll, setShowAll] = useState(false);
      /* 待批准时在当前执行区核对并「开始」：备注/图片与计划页共用一份，避免两个入口各自为政。 */
      const [approveNote, setApproveNote] = useState('');
      const [approveImage, setApproveImage] = useState('');
      /* 改目标（活动计划）与编辑排队计划（目标 + 步骤文字）。 */
      const [goalEditOpen, setGoalEditOpen] = useState(false);
      const [goalDraft, setGoalDraft] = useState('');
      const [editId, setEditId] = useState('');
      const [editGoal, setEditGoal] = useState('');
      const [editSteps, setEditSteps] = useState([]);
      /* 切计划必须清空"给 AI 的批准备注/图片"：否则 A 计划写的备注会跟着批到 B 计划上（串计划）。 */
      const approveForPlan = data.plan ? String(data.plan.id || '') : '';
      const lastApprovePlan = useRef(approveForPlan);
      useEffect(() => {
        if (lastApprovePlan.current === approveForPlan) return;
        lastApprovePlan.current = approveForPlan;
        setApproveNote('');
        setApproveImage('');
        setGoalEditOpen(false);
        setGoalDraft('');
        setEditId('');
      }, [approveForPlan]);
      const badge = (status) => ({
        approved: '进行中', 'awaiting-approval': '待批准', 'awaiting-acceptance': '待验收',
        'check-failed': '检查未过', queued: '排队', accepted: '已完成', rejected: '已退回',
        deleted: '已删除', archived: '已归档', discarded: '已丢弃', paused: '已暂停',
      })[status] || status || '';
      /* 排队计划编辑（报告 P1-5）：目标是计划级字段，步骤只改标题/说明；文件范围仍走 rework/ask。 */
      const openQueuedEditor = async (plan) => {
        if (editId === plan.id) { setEditId(''); return; }
        setEditId(plan.id);
        setEditGoal(plan.goal || '');
        setEditSteps([]);
        try {
          const res = await onAction('planDetail', { planId: plan.id });
          const full = res && res.result;
          if (full && String(full.id) === String(plan.id)) {
            setEditGoal(full.goal || '');
            setEditSteps((full.steps || []).map((step) => ({ id: step.id, title: step.title || '', desc: step.desc || '', descTruncated: !!step.descTruncated })));
          }
        } catch { /* 详情读不到就只改目标：不假装有步骤 */ }
      };
      const editValid = !!editId && !!editGoal.trim() && editSteps.length > 0
        && editSteps.every((step) => String(step.title || '').trim());
      const saveQueuedEdit = async () => {
        if (!editValid) return;
        const res = await onAction('editPlan', {
          planId: editId,
          goal: editGoal.trim(),
          steps: editSteps.map((step) => ({ id: step.id, title: step.title.trim(), desc: String(step.desc || '').trim() })),
          note: '面板编辑排队计划',
        });
        if (res) setEditId('');
      };
      /* 详情要能回答「完整做过什么」：目标全文 + 状态进度 + 时间 + 步骤清单（每步结果）+ 涉及文件。
       * 摘要先出（不等网络），随后用 planDetail 补全——三类行（执行/排队/历史）共用这一份渲染。 */
      const rowDetail = (d) => h('div', {
        style: {
          fontSize: 12.5, color: COLOR.text, margin: '2px 0 6px 14px',
          borderLeft: `2px solid ${COLOR.brand}`, padding: '5px 9px', background: COLOR.bg2, borderRadius: 6,
          display: 'flex', flexDirection: 'column', gap: 2,
        },
      },
        h('div', { style: { whiteSpace: 'pre-wrap' } }, `目标：${d.goal || '—'}`),
        h('div', null, `状态：${d.status || '—'}｜步骤：${(d.steps && d.steps.length) ? d.steps.filter((s) => s.done).length : (d.done || 0)}/${(d.steps && d.steps.length) || d.total || 0}${d.note ? `｜备注：${d.note}` : ''}`),
        h('div', null, `时间：${[d.createdAt && `创建 ${String(d.createdAt).slice(5, 16)}`, d.approvedAt && `批准 ${String(d.approvedAt).slice(5, 16)}`].filter(Boolean).join(' · ') || (d.at ? String(d.at).slice(5, 16) : '—')}`),
        (d.steps && d.steps.length)
          ? h('div', { style: { marginTop: 4 } },
            h('div', { style: { fontWeight: 650 } }, `做过什么（${d.steps.filter((s) => s.done).length}/${d.steps.length}）`),
            d.steps.map((s, i) => h('div', { key: `s${i}` }, `${s.done ? '✔' : '·'} ${i + 1}. ${s.title}${s.note ? ` — ${s.note}` : ''}`)))
          : null,
        (d.files && d.files.length) ? h('div', { style: { marginTop: 4, color: COLOR.muted } }, `涉及文件：${d.files.join('、')}`) : null);
      const row = (p, extra) => {
        const id = String(p.id || '');
        const open = detailId === id && !!detail;
        return h('div', {
          key: p.id || p.at,
          onClick: async () => {
            if (open) { setDetailId(''); setDetail(null); return; }
            setDetailId(id);
            setDetail({ id, goal: p.goal || '', status: p.status, done: p.done || 0, total: p.steps || 0, at: p.at || p.createdAt || '', note: p.note || '', steps: [], files: [] });
            try {
              const res = await onAction('planDetail', { planId: p.id });
              const full = res && res.result;
              if (full && full.id && String(full.id) === id) setDetail({ ...full, at: p.at || '' });
            } catch { /* 界面动作失败静默：不弹红条（用户明确要求） */ }
          },
          style: { borderBottom: `1px solid ${COLOR.line}` },
        },
          h('div', { style: { display: 'flex', alignItems: 'center', gap: 6, padding: '5px 0', fontSize: 14, cursor: 'pointer' } },
            h('span', { style: { flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, shorten(p.goal || p.id || '', 44)),
            h(Small, null, `${p.done || 0}/${p.steps || 0} 步 · ${badge(p.status)}`),
            extra || null),
          open ? rowDetail(detail) : null);
      };
      const active = plans.active;
      const queued = plans.queued || [];
      const recent = plans.recent || [];
      /* 历史总数取服务端给的全量数（含归档源）：展开/收起两种状态都显示它，绝不让"收起"把数字吞掉。 */
      const historyTotal = (plans && plans.recentTotal) || recent.length;
      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
        h('div', { style: { fontSize: 15.5, fontWeight: 700 } }, '当前执行'),
        active ? (() => {
          /* 原来是"一行字"，用户要的「现在」页信息（阶段/进度/暂停/最近动作）全在这儿——
           * 这一块完整代替「现在」版面，计划页因此成为唯一主页。 */
          const livePlan = data.plan || active;
          const live = ['approved', 'check-failed', 'awaiting-acceptance'].includes(livePlan.status);
          const halted = !!data.halted;
          const currentStep = data.current || null;
          const lastAct = (data.activity && data.activity[0]) || null;
          const progress = data.progress || { done: 0, total: 0 };
          const checks = data.checks || { passed: 0, total: 0 };
          const preApprovalChanged = Array.isArray(livePlan.preApprovalChanges) ? livePlan.preApprovalChanges : [];
          const head = data.stopped ? '已终止（不会再执行）'
            : (halted ? '已暂停（AI 已被拦住）' : (currentStep ? currentStep.title : '全部步骤已收口'));
          const awaiting = livePlan.status === 'awaiting-approval';
          const pausedNow = halted && !data.stopped;
          const canStart = awaiting && !halted;
          const canPause = !halted && live;
          const canStop = !data.stopped && !['accepted', 'rejected', 'discarded', 'abandoned'].includes(livePlan.status);
          /* 用户定稿：开始 / 暂停 / 终止 三个按钮按这个顺序排；暂停后中间按钮变「继续」。 */
          const ctl = h('div', { style: { display: 'flex', gap: 6, marginTop: 6, flexWrap: 'wrap' } },
            h(Button, {
              key: 'pause', tone: 'primary', disabled: !!busy || (!canPause && !pausedNow),
              title: pausedNow ? '继续执行这份计划' : (canPause ? '暂停执行' : '执行中的计划才能暂停'),
              onClick: () => onAction(pausedNow ? 'resume' : 'pause', {}),
            }, pausedNow ? '继续' : '暂停'),
            h(Button, {
              key: 'stop', tone: 'danger', disabled: !!busy || !canStop,
              title: canStop ? '终止这份计划（之后要重新 plan）' : '计划已终止',
              onClick: () => onAction('stop', {}),
            }, data.stopped ? '已终止' : '终止'));
          const card = h('div', {
            style: { border: `1px solid ${COLOR.line}`, borderRadius: 12, padding: '10px 12px', background: COLOR.bg2, display: 'flex', flexDirection: 'column', gap: 4 },
          },
            h('div', { style: { fontSize: 16.5, fontWeight: 700, lineHeight: 1.35, color: halted ? COLOR.err : COLOR.text } }, shorten(head, 60)),
            h(Small, null, `状态 ${badge(livePlan.status)} · 阶段 ${data.phase || '—'} · 进度 ${progress.done}/${progress.total} · 检查 ${checks.passed}/${checks.total}`),
            h(Small, { style: { marginTop: 1 } },
              `目标：${shorten(livePlan.goal || '（未记录）', 46)}`,
              h('button', {
                title: '改计划目标（待批准时会保留待批准，需重新点「开始」）',
                onClick: () => { setGoalEditOpen(!goalEditOpen); setGoalDraft(livePlan.goal || ''); },
                style: { marginLeft: 6, border: 'none', background: 'transparent', color: COLOR.brand, cursor: 'pointer', fontSize: 12 },
              }, '改目标')),
            livePlan.needsReconfirm ? h(Small, { style: { color: COLOR.warn } }, '⚠ 计划在待批准期间被修改过：核对后点「开始」。') : null,
            goalEditOpen ? h('div', { style: { display: 'flex', gap: 6, alignItems: 'center', marginTop: 4 } },
              h('input', { value: goalDraft, onChange: (event) => setGoalDraft(event.target.value), style: { ...INPUT_STYLE, flex: 1 } }),
              h(Button, {
                tone: 'primary', disabled: !!busy || !goalDraft.trim(),
                onClick: async () => {
                  const res = await onAction('editPlan', { planId: livePlan.id, goal: goalDraft.trim(), note: '面板改目标' });
                  if (res) setGoalEditOpen(false);
                },
              }, '保存'),
              h(Button, { disabled: !!busy, onClick: () => setGoalEditOpen(false) }, '取消')) : null,
            livePlan.approveNote ? h(Small, { style: { color: COLOR.muted } }, `批准备注：${shorten(livePlan.approveNote, 80)}`) : null,
            data.root ? h(Small, { title: data.root }, `目录：${shorten(data.root, 70)}`) : null,
            ctl,
            data.stopped ? h(Small, { style: { color: COLOR.err } }, '计划已终止：重新 plan 开新计划')
              : (!awaiting && !live && !halted ? h(Small, null, '计划当前不在执行状态（等批准或已收口）') : null),
            lastAct ? h('div', { style: { borderTop: `1px dashed ${COLOR.line}`, paddingTop: 5, marginTop: 3 } },
              h(Small, null, `最近动作 · ${ago(lastAct.at)}`),
              h('div', { style: { fontSize: 13.5, marginTop: 1 } }, shorten(lastAct.line, 80))) : null,
            row(active, null));
          /* 批准核对放在当前执行卡下面：计划表/自检/备注/退回都在这一区，不再进「待审」。 */
          return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
            card,
            awaiting
              ? h('div', {
                style: {
                  border: `1px solid ${COLOR.brand}`, borderRadius: 12, padding: '9px 11px',
                  background: 'color-mix(in srgb, var(--dsw-alias-brand-primary, #2f6bff) 5%, transparent)',
                  display: 'flex', flexDirection: 'column', gap: 3,
                },
              },
                h('div', { style: { fontSize: 14.5, fontWeight: 700, color: COLOR.brand } }, '还没开始：等待 DSH 原生审批卡确认'),
                h(Small, null, '计划审批、退回和验收都在 DSH 对话里完成；这里只用于核对和准备。'),
                preApprovalChanged.length
                  ? h(Small, { style: { color: COLOR.warn } }, `⚠ 计划创建后有 ${preApprovalChanged.length} 个计划文件被改动（可能 AI 已在准备阶段改过）：批准前先看 git diff，确认这些改动是你要的。`)
                  : null,
                h('div', { style: { display: 'flex', gap: 6, alignItems: 'center', marginTop: 2 } },
                  h(Button, { disabled: !!busy, onClick: () => onAction('reviewPlan', { planId: livePlan.id }) }, '让 AI 核对计划'),
                  h(Small, null, '（只唤醒 AI 核对/完善，不改计划状态）')))
              : null);
        })() : h(Small, null, '还没有活动计划'),
        h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: 4 } },
          h('div', { style: { fontSize: 15.5, fontWeight: 700 } }, `排队中（${queued.length}）`),
          queued.length > 3 ? h('button', { onClick: () => setShowAll(!showAll), style: { border: 'none', background: 'transparent', color: COLOR.brand, cursor: 'pointer', fontSize: 13 } }, showAll ? '收起' : '展开更多') : null),
        queued.length
          ? (showAll ? queued : queued.slice(0, 3)).map((p, index) => {
            const order = queued.map((x) => x.id);
            const movePlan = (delta) => {
              const to = index + delta;
              if (to < 0 || to >= order.length) return;
              const next = order.slice();
              next.splice(to, 0, next.splice(index, 1)[0]);
              onAction('reorderPlans', { order: next });
            };
            /* 编辑框挂在被点的排队行下面（不放到列表末尾），并把后续行往下顶。 */
            const editor = editId === p.id ? h('div', {
              style: { border: `1px solid ${COLOR.brand}`, borderRadius: 10, padding: '8px 10px', margin: '0 0 8px 14px', background: COLOR.bg, display: 'flex', flexDirection: 'column', gap: 8 },
            },
              h(Small, { style: { fontWeight: 700, color: COLOR.text } }, `编辑排队计划 ${editId}（文件范围不在这里改）`),
              h('div', { style: { display: 'flex', flexDirection: 'column', gap: 3 } },
                h(Small, null, '目标'),
                h('input', { value: editGoal, onChange: (event) => setEditGoal(event.target.value), style: INPUT_STYLE })),
              editSteps.length
                ? editSteps.map((step, stepIndex) => h('div', { key: step.id, style: { borderTop: `1px solid ${COLOR.line}`, paddingTop: 6, display: 'flex', flexDirection: 'column', gap: 4 } },
                    h('div', { style: { fontSize: 12.5, fontWeight: 650 } }, step.id),
                    h('input', {
                      value: step.title, placeholder: '步骤标题', style: INPUT_STYLE,
                      onChange: (event) => setEditSteps(editSteps.map((item, itemIndex) => (itemIndex === stepIndex ? { ...item, title: event.target.value } : item))),
                    }),
                    h('textarea', {
                      value: step.desc, rows: 2, placeholder: '这一步改什么（可选，上限 2000 字）', style: { ...INPUT_STYLE, minHeight: 44, resize: 'vertical' },
                      onChange: (event) => setEditSteps(editSteps.map((item, itemIndex) => (itemIndex === stepIndex ? { ...item, desc: event.target.value } : item))),
                    }),
                    step.descTruncated ? h(Small, { style: { color: COLOR.warn } }, '⚠ 这条说明可能是旧版本在 300 字处截断的，请补全后保存') : null))
                : h(Small, null, '正在读取步骤…'),
              h('div', { style: { display: 'flex', gap: 6 } },
                h(Button, { tone: 'primary', disabled: !!busy || !editValid, onClick: saveQueuedEdit }, '保存'),
                h(Button, { disabled: !!busy, onClick: () => setEditId('') }, '取消')))
              : null;
            return h('div', { key: p.id },
              row(p,
                /* 按钮区统一挡掉冒泡：点「编辑/激活/删除」不再顺带展开行详情。 */
                h('span', { onClick: (event) => { if (event && event.stopPropagation) event.stopPropagation(); }, style: { display: 'flex', gap: 4, alignItems: 'center' } },
                  h('button', { title: '上移', disabled: !!busy || index === 0, onClick: () => movePlan(-1), style: { border: `1px solid ${COLOR.line}`, background: COLOR.bg2, borderRadius: 5, width: 18, height: 18, padding: 0, cursor: 'pointer', fontSize: 12, color: COLOR.text } }, '↑'),
                  h('button', { title: '下移', disabled: !!busy || index === order.length - 1, onClick: () => movePlan(1), style: { border: `1px solid ${COLOR.line}`, background: COLOR.bg2, borderRadius: 5, width: 18, height: 18, padding: 0, cursor: 'pointer', fontSize: 12, color: COLOR.text } }, '↓'),
                  h(Button, { disabled: !!busy, onClick: () => openQueuedEditor(p) }, editId === p.id ? '收起' : '编辑'),
                  h(Button, { disabled: !!busy, onClick: () => onAction('activate', { planId: p.id }) }, '激活'),
                  h(Button, { tone: 'danger', disabled: !!busy, onClick: () => onAction('delete', { planId: p.id }) }, '删除'))),
              editor);
          })
          : h(Small, null, '没有排队的计划'),
        h('button', {
          onClick: () => { setShowHistory(!showHistory); if (!showHistory) setHistoryShown(10); },
          /* 与「当前执行」「排队中（N）」同款标题字号/颜色：历史是复盘唯一入口，不该看起来像次要脚注。 */
          title: showHistory ? '收起历史' : '展开历史',
          style: { border: 'none', background: 'transparent', color: COLOR.text, cursor: 'pointer', fontSize: 15.5, fontWeight: 700, textAlign: 'left', padding: 0, marginTop: 4 },
        }, showHistory ? `历史（${historyTotal}）· 收起` : `历史（${historyTotal}）`),
        showHistory ? recent.slice(0, historyShown).map((p) => row(p, h(Small, null, String(p.at || '').slice(5, 16)))) : null,
        showHistory && recent.length > historyShown
          ? h('button', {
              onClick: () => setHistoryShown(historyShown + 10),
              style: { border: 'none', background: 'transparent', color: COLOR.brand, cursor: 'pointer', fontSize: 12.5, textAlign: 'left', padding: 0 },
            }, `加载更多（还有 ${recent.length - historyShown} 条）`)
          : null);
    }

    function ProgressBody(props) {
      const { data } = props;
      /* 进度已交给 DSH 对话里的并行进度条；这里只留项目地图，不再堆放步骤/预算/审批。 */
      const map = data.map || null;
      const hasMap = (data.explain && data.explain.mind && (data.explain.mind.nodes || []).length)
        || (data.explain && data.explain.cards && (data.explain.cards.files || []).length)
        || (map && map.nodes && map.nodes.length);
      return h('div', { style: { display: 'flex', flexDirection: 'column', minHeight: 0, height: '100%' } },
        hasMap
          ? h(MindMap, { data, onAction: props.onAction })
          : h(Small, null, '还没有图谱数据：先让 AI 用 pairforge(graph) 写一份项目图谱'));
    }

    const MAP_STROKE = { done: COLOR.ok, current: COLOR.brand, pending: COLOR.line2, reopened: COLOR.warn, fail: COLOR.err, skipped: COLOR.idle, superseded: COLOR.idle };
    const MAP_DOT = { done: COLOR.ok, current: COLOR.brand, pending: COLOR.muted, reopened: COLOR.warn, fail: COLOR.err, skipped: COLOR.idle, superseded: COLOR.idle };
    const MAP_FILL = { done: 'rgba(22,163,74,.10)', fail: 'rgba(220,38,38,.10)', reopened: 'rgba(217,119,6,.10)', current: 'rgba(47,107,255,.08)' };
    const EDGE_STYLE = {
      relate: { stroke: COLOR.warn, width: 1.6, dash: 'none' },
      cochange: { stroke: COLOR.line2, width: 1, dash: '4 3' },
    };


    function DirectivesBody(props) {
      const { data, onAction, busy } = props;
      const [text, setText] = useState('');
      const directives = data.directives || [];
      const add = () => {
        const value = text.trim();
        if (!value || busy) return;
        onAction('directive:add', { text: value });
        setText('');
      };
      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
        directives.length
          ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
            directives.map((directive) => h('div', { key: directive.id, style: {
              borderRadius: 8, border: `1px solid ${directive.status === 'maybe-violated' ? COLOR.warn : COLOR.line}`,
              background: directive.status === 'maybe-violated' ? 'color-mix(in srgb, var(--dsw-alias-state-warn-primary, #d97706) 8%, transparent)' : COLOR.bg2,
              padding: '6px 8px', fontSize: 14,
            } },
            h('div', { style: { display: 'flex', gap: 6, alignItems: 'flex-start' } },
              h('span', { style: { flex: 1, color: COLOR.text } }, directive.text),
              h('button', {
                onClick: () => onAction('directive:remove', { id: directive.id }), disabled: !!busy, title: '删除这条约束',
                style: { border: 'none', background: 'transparent', color: COLOR.muted, cursor: 'pointer', fontSize: 15.5, lineHeight: 1 },
              }, '×')),
            directive.status === 'maybe-violated' ? h('div', { style: { marginTop: 2, fontSize: 12.5, color: COLOR.warn } }, `⚠ ${directive.note}`) : null,
            )))
          : h(Small, null, '暂无约束'),
        h('div', { style: { display: 'flex', gap: 6 } },
          h('input', {
            value: text, placeholder: '给 AI 的方向/约束…', disabled: !!busy,
            onChange: (event) => setText(event.target.value),
            onKeyDown: (event) => { if (event.key === 'Enter') add(); },
            style: { flex: 1, minWidth: 0, border: `1px solid ${COLOR.line2}`, borderRadius: 8, padding: '5px 8px', fontSize: 14.5, background: COLOR.bg2, color: COLOR.text },
          }),
          h(Button, { tone: 'primary', disabled: !!busy || !text.trim(), onClick: add }, '添加')),
        h(Small, null, '还没有记录约束（AI 不得越界的事，可以在这里记下）'),
      );
    }

    function ActivityBody(props) {
      const { data } = props;
      const lines = data.activity || [];
      if (!lines.length) return h(Small, null, '暂无动作');
      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 3, fontSize: 13 } },
        lines.map((entry, index) => h('div', { key: index, style: { color: COLOR.muted, lineHeight: 1.5 } },
          h('span', { style: { color: COLOR.text, marginRight: 6 } }, ago(entry.at)), shorten(entry.line, 100))));
    }

    function SessionOnlyBody(props) {
      const { data, onAction, busy } = props;
      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 10 } },
        h('div', { style: { fontSize: 17, fontWeight: 700, lineHeight: 1.4 } }, 'AI 已进入 PairForge 管控'),
        h('div', { style: { fontSize: 14.5, color: COLOR.muted, lineHeight: 1.6 } },
          (data && data.message) || '本会话已被接管，但还没有项目状态：AI 需要先 init / plan，你批准之后它才能改文件。'),
        h('div', { style: { display: 'flex', gap: 6 } },
          h(Button, { tone: 'primary', disabled: !!busy, onClick: () => onAction('release', {}) }, '释放本会话（不用插件管）')),
        h(Small, null, '释放后本会话不再受管；点下方「重新接管本会话」，或让 AI 用一次写动作（init / plan / directive / budget…）可恢复接管'));
    }

    /* ---------- 项目图谱：功能 → 文件夹 → 文件 + 真实依赖（点节点看细节，不摆说明文字） ---------- */

    const GRAPH_KIND = {
      cap: { label: '功能', color: COLOR.brand },
      dir: { label: '文件夹', color: COLOR.warn },
      file: { label: '文件', color: COLOR.line2 },
    };


    /* ---------- 三列分层图：功能列 → 文件夹列 → 文件列（归属实线 / 真实依赖虚线） ---------- */


    /* ---------- 文件树地图（进度页唯一视图）：分层列 + 正交无共线 + 状态色 + 目录解释 ---------- */

    const STATUS_TONE = { ok: COLOR.ok, brand: COLOR.brand, muted: COLOR.muted, err: COLOR.err, warn: COLOR.warn };

    function FileTreeMap(props) {
      const { data } = props;
      const explain = (data && data.explain) || {};
      const layout = explain.layered || null;
      const drift = explain.drift || { total: 0 };
      const [selected, setSelected] = useState('');
      if (!layout) return h('div', { style: { padding: 14, fontSize: 13, color: COLOR.muted } }, '还没有文件树数据');
      const byId = {};
      for (const node of layout.nodes) byId[node.id] = node;
      const node = selected ? byId[selected] : null;
      const capsOfFile = (id) => layout.routes.filter((route) => route.kind === 'owns' && route.from === id).map((route) => (byId[route.to] || {}).label).filter(Boolean);
      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8, minHeight: 0, height: '100%' } },
        h('div', { style: { display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap', fontSize: 12 } },
          h('span', { style: { color: COLOR.muted } }, `文件 ${layout.stats.files} · 目录 ${layout.stats.dirs} · 功能 ${layout.stats.caps} · 连线 ${layout.stats.edges}${layout.overlapFree ? ' · 零重叠' : ` · ${layout.stats.overlaps} 重叠`}${layout.cardFree ? ' · 不穿卡' : ` · ${layout.stats.cardCrossings} 穿卡`}`),
          layout.stats.unlabeledFiles ? h('span', { style: { color: COLOR.warn } }, `${layout.stats.unlabeledFiles} 个文件缺说明`) : null,
          explain.due ? h('span', { style: { color: COLOR.warn, border: `1px solid ${COLOR.warn}`, borderRadius: 999, padding: '0 6px' }, title: `上次验收 ${explain.due.plan} 后图谱没更新` }, '图谱待更新（不更新不能开新计划）') : null,
          layout.stats.unlabeledDirs ? h('span', { style: { color: COLOR.warn } }, `${layout.stats.unlabeledDirs} 个目录未写解释`) : null,
          drift.total ? h('span', { style: { color: COLOR.warn, border: `1px solid ${COLOR.warn}`, borderRadius: 999, padding: '0 6px' } }, `${drift.total} 个文件有变动，需更新标注`) : null),
        h('div', { style: { flex: 1, minHeight: 0, overflow: 'auto', border: `1px solid ${COLOR.line}`, borderRadius: 10, background: COLOR.bg } },
          h('svg', { width: layout.width, height: layout.height, viewBox: `0 0 ${layout.width} ${layout.height}`, style: { display: 'block' } },
            layout.routes.map((route, index) => h('path', {
              key: `r${index}`,
              d: `M ${route.points[0].x} ${route.points[0].y} L ${route.points[1].x} ${route.points[1].y} L ${route.points[2].x} ${route.points[2].y} L ${route.points[3].x} ${route.points[3].y}`,
              fill: 'none',
              stroke: STATUS_TONE[route.color] || COLOR.muted,
              strokeWidth: route.kind === 'owns' ? 1.1 : 1,
              strokeDasharray: route.kind === 'owns' ? '3 3' : 'none',
              opacity: selected && route.from !== selected && route.to !== selected ? 0.12 : 0.55,
            })),
            layout.nodes.map((item) => h('g', { key: item.id, onClick: () => setSelected(selected === item.id ? '' : item.id), style: { cursor: 'pointer' } },
              h('rect', {
                x: item.x, y: item.y, width: item.w, height: item.h, rx: 5,
                fill: selected === item.id ? COLOR.bg2 : 'transparent',
                stroke: selected === item.id ? COLOR.text : (STATUS_TONE[item.color] || COLOR.line2),
                strokeWidth: selected === item.id ? 1.8 : 1,
              }),
              h('text', { x: item.x + 7, y: item.y + 15, fontSize: 11.5, fill: COLOR.text, fontWeight: item.kind === 'cap' || item.kind === 'dir' ? 600 : 400 },
                `${shorten(item.label, item.kind === 'cap' ? 20 : 30)}${item.needsLabel ? ' ?' : ''}`))))),
        node
          ? h('div', { style: { borderTop: `1px solid ${COLOR.line}`, padding: '6px 10px', fontSize: 12, color: COLOR.muted, display: 'flex', flexDirection: 'column', gap: 2 } },
              h('div', { style: { color: COLOR.text } }, `${node.kind === 'cap' ? '功能' : node.kind === 'dir' ? '文件夹' : '文件'}：${node.path}`),
              node.summary ? h('div', null, node.summary) : (node.kind === 'dir' ? h('div', { style: { color: COLOR.warn } }, '这个目录还没写解释（让 AI 补一段）') : null),
              node.kind === 'file' && capsOfFile(node.id).length ? h('div', null, `属于功能：${capsOfFile(node.id).join('、')}`) : null)
          : null,
      );
    }

    /* ---------- 思维导图（tidy 布局 + 水平三次贝塞尔 + 缩放/拖拽 + 悬浮小窗说明） ---------- */

    const NODE_TONE = { ok: COLOR.ok, brand: COLOR.brand, muted: COLOR.muted, err: COLOR.err, warn: COLOR.warn };

    function RelationCanvas(props) {
      const { data } = props;
      const explain = (data && data.explain) || {};
      const mind = explain.mind || null;
      const drift = explain.drift || { total: 0 };
      const [zoom, setZoom] = useState(1);
      const [pan, setPan] = useState({ x: 0, y: 0 });
      const [hover, setHover] = useState(null);
      /* 文件↔功能连线默认隐藏：悬停预览，点文件/功能后常驻，再点同一节点隐藏。 */
      const [pinned, setPinned] = useState('');
      const [drag] = useState({ current: null });
      if (!mind) return h('div', { style: { padding: 14, fontSize: 13, color: COLOR.muted } }, '还没有文件树数据');

      /* 坐标与折叠都在服务端算好：这里只渲染，绝不在客户端重排（重排会破坏父居中，线全错位） */
      const visible = mind.nodes;
      /* 折叠集合只有一份真相：服务端存的 mind.folded。从"看得见的 collapsed"反推会丢掉
       * 已折叠父节点下面的子孙 id（展开父节点时子孙自己弹回来，连点两次回不到原状）。 */
      const foldSet = () => (mind.folded && mind.folded.length
        ? mind.folded
        : mind.nodes.filter((item) => item.collapsed).map((item) => item.id)).map(String);
      const sendFold = (ids) => { if (props.onAction) props.onAction('mindFold', { folded: ids }); };
      /* 全部分组一起折起来时，功能列会整列消失——以前用户以为"功能列没接入"。这里明说并给复位入口。 */
      const groupIds = mind.nodes.filter((item) => item.kind === 'capgroup').map((item) => item.id);
      const foldedNow = foldSet();
      const allGroupsFolded = groupIds.length > 0 && groupIds.every((id) => foldedNow.includes(id));
      const pos = (node) => ({ x: node.x, y: node.y });
      /* 功能连线默认不画：只有悬停预览或点击固定某个节点时才亮与它相关的线 */
      const active = pinned || hover;
      const hoverIds = (() => {
        if (!active) return null;
        const ids = new Set([active]);
        for (const link of mind.links || []) {
          if (link.kind === 'tree' && link.from === active) ids.add(link.to);
        }
        return ids;
      })();
      const links = mind.links.filter((link) => (link.kind === 'owns' ? !!hoverIds && (hoverIds.has(link.from) || hoverIds.has(link.to)) : true));
      const byId = new Map(visible.map((node) => [node.id, node]));

      const onWheel = (event) => {
        event.preventDefault();
        setZoom(Math.min(2.4, Math.max(0.6, zoom * (event.deltaY > 0 ? 0.9 : 1.1))));
      };
      const btn = (label, onClick) => h('button', {
        onClick, style: { border: `1px solid ${COLOR.line}`, background: COLOR.bg2, color: COLOR.text, borderRadius: 6, padding: '1px 7px', fontSize: 12, cursor: 'pointer' },
      }, label);

      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6, height: '100%', minHeight: 0 } },
        h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', fontSize: 12 } },
          h('span', { style: { color: COLOR.muted } }, `文件 ${mind.stats.files} · 目录 ${mind.stats.dirs} · 功能 ${mind.stats.caps} · 连线 ${mind.stats.links}`),
          mind.stats.unlabeledFiles ? h('span', { style: { color: COLOR.warn } }, `${mind.stats.unlabeledFiles} 个文件缺说明`) : null,
          drift.total ? h('span', { style: { color: COLOR.warn } }, `${drift.total} 个文件有变动`) : null,
          allGroupsFolded ? h('span', { style: { color: COLOR.warn, border: `1px solid ${COLOR.warn}`, borderRadius: 999, padding: '0 6px' }, title: '所有功能分组都被折起，功能列暂时看不见；点任意分组就能展开' }, '功能列已收起（点分组展开）') : null,
          h('span', { style: { flex: 1 } }),
          btn('－', () => setZoom(Math.max(0.6, zoom - 0.1))),
          btn(`${Math.round(zoom * 100)}%`, () => setZoom(1)),
          btn('＋', () => setZoom(Math.min(2.4, zoom + 0.1))),
          btn('适应', () => { setZoom(1); setPan({ x: 0, y: 0 }); })),
        h('div', {
          style: { flex: 1, minHeight: 0, overflow: 'hidden', border: `1px solid ${COLOR.line}`, borderRadius: 10, background: COLOR.bg, cursor: 'grab' },
          onWheel,
          onMouseDown: (event) => { drag.current = { x: event.clientX, y: event.clientY, px: pan.x, py: pan.y }; },
          onMouseMove: (event) => { if (drag.current) setPan({ x: drag.current.px + (event.clientX - drag.current.x), y: drag.current.py + (event.clientY - drag.current.y) }); },
          onMouseUp: () => { drag.current = null; },
          onMouseLeave: () => { drag.current = null; },
        },
          h('svg', { width: '100%', height: '100%' },
            h('g', { transform: `translate(${pan.x} ${pan.y}) scale(${zoom})` },
              links.map((link, index) => h('path', {
                key: `l${index}`, d: link.d, fill: 'none',
                stroke: NODE_TONE[link.color] || COLOR.muted,
                strokeWidth: link.kind === 'owns' ? 1.1 : 1.4,
                strokeDasharray: link.kind === 'owns' ? '4 3' : 'none',
                strokeLinecap: 'round',
                opacity: active && link.from !== active && link.to !== active ? 0.18 : 0.65,
              })),
              visible.map((node) => {
                const point = pos(node);
                const tone = NODE_TONE[node.color] || COLOR.muted;
                return h('g', {
                  key: node.id,
                  transform: `translate(${point.x} ${point.y})`,
                  onMouseEnter: () => setHover(node.id),
                  onMouseLeave: () => setHover(null),
                  onClick: (event) => {
                    event.stopPropagation();
                    /* 文件/功能：点一下固定相关连线，再点一下隐藏；文件夹/分组仍负责折叠。 */
                    if (node.kind === 'file' || node.kind === 'cap') {
                      setPinned(pinned === node.id ? '' : node.id);
                      setHover(''); /* 点掉固定时即使鼠标还在节点上，也要立刻隐藏 */
                      return;
                    }
                    /* 分组节点永远可点（即使服务端某天又漏了 hasChildren，也能靠 kind 兜住）。 */
                    if (!node.hasChildren && node.kind !== 'capgroup') return;
                    /* 折叠交给服务端重算布局（客户端只发意图，不自己排）。 */
                    const current = foldSet();
                    const at = current.indexOf(node.id);
                    sendFold(at >= 0 ? current.filter((id) => id !== node.id) : [...current, node.id]);
                  },
                  style: { cursor: node.kind === 'file' || node.kind === 'cap' || node.hasChildren || node.kind === 'capgroup' ? 'pointer' : 'default' },
                },
                  h('rect', { x: 0, y: -node.h / 2, width: node.w, height: node.h, rx: 7, fill: hover === node.id || pinned === node.id ? COLOR.bg2 : 'transparent', stroke: tone, strokeWidth: hover === node.id || pinned === node.id ? 1.8 : 1.1 }),
                  h('text', { x: 8, y: 4, fontSize: node.kind === 'cap' ? 12 : 11.5, fill: COLOR.text, fontWeight: node.kind === 'cap' || node.kind === 'dir' ? 650 : 400 },
                    `${shorten(node.label, node.kind === 'cap' ? 18 : 24)}${node.hasChildren ? (node.collapsed ? ' ▸' : ' ▾') : ''}`));
              })),
            hover
              ? (() => {
                const node = byId.get(hover);
                if (!node) return null;
                const point = pos(node);
                const boxW = 280;
                const boxX = Math.max(4, point.x * zoom + pan.x + node.w * zoom + 10);
                const boxY = Math.max(4, point.y * zoom + pan.y + 12);
                return h('foreignObject', { x: boxX, y: boxY, width: boxW, height: 92 },
                  h('div', { style: { background: COLOR.bg2, border: `1px solid ${COLOR.line}`, borderRadius: 8, padding: '7px 9px', fontSize: 12, color: COLOR.text, boxShadow: '0 6px 18px rgba(0,0,0,.18)' } },
                    h('div', { style: { fontWeight: 650, marginBottom: 2 } }, node.path || node.label),
                    h('div', { style: { color: COLOR.muted } }, node.summary || (node.kind === 'dir' ? '这个目录还没写解释' : '暂无说明')),
                    node.kindLabel ? h('div', { style: { color: COLOR.muted, marginTop: 2 } }, `${node.kindLabel}${node.status ? ` · ${node.status}` : ''}`) : null));
              })()
              : null)));
    }

    /* ---------- 项目地图：方案 C · 功能/目录卡片工作台 + 关系画布 ---------- */

    const MAP_FILE_STATUS = {
      done: { label: '已完成', color: COLOR.ok },
      current: { label: '进行中', color: COLOR.brand },
      reopened: { label: '复改中', color: COLOR.warn },
      fail: { label: '检查未通过', color: COLOR.err },
      skipped: { label: '已跳过', color: COLOR.idle },
      superseded: { label: '已作废', color: COLOR.idle },
      pending: { label: '待办', color: COLOR.muted },
    };
    const MAP_IMPACT = {
      touched: { label: '本次改到', color: COLOR.brand },
      neighbour: { label: '邻近功能', color: COLOR.warn },
    };
    const MAP_GLYPHS = {
      search: 'M7 2.5a4.5 4.5 0 103.1 7.8L13.5 14',
      folder: 'M2 4.5h4l1.2 1.5H14v6H2z',
      file: 'M4 2h5l3 3v9H4zM9 2v3h3',
      cap: 'M2.5 8l4.5-4 4.5 4-4.5 4z',
      close: 'M4 4l8 8M12 4l-8 8',
      link: 'M6 10l4-4M7 5l1-1a2.5 2.5 0 014 4l-1 1M9 11l-1 1a2.5 2.5 0 01-4-4l1-1',
    };
    const MAP_VIEW_OPTIONS = [
      { id: 'function', label: '功能' },
      { id: 'directory', label: '目录' },
      { id: 'relation', label: '关系' },
    ];

    function MapGlyph(props) {
      const name = props && props.name ? props.name : 'file';
      const color = props && props.color ? props.color : COLOR.muted;
      const size = props && props.size ? props.size : 14;
      return h('svg', {
        width: size, height: size, viewBox: '0 0 16 16', fill: 'none', stroke: color,
        strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round', style: { flexShrink: 0, display: 'block' },
      }, h('path', { d: MAP_GLYPHS[name] || MAP_GLYPHS.file }));
    }

    function MindMap(props) {
      const { data } = props;
      const explain = (data && data.explain) || {};
      const cards = explain.cards || {};
      const groups = Array.isArray(explain.groups) ? explain.groups : [];
      const rawFiles = Array.isArray(cards.files) ? cards.files : [];
      const dirs = Array.isArray(cards.dirs) ? cards.dirs : [];
      const dirByPath = new Map(dirs.map((dir) => [dir.path, dir]));
      const drift = explain.drift || { total: 0, added: [], changed: [], removed: [] };
      const driftPaths = new Set([...(drift.added || []), ...(drift.changed || []), ...(drift.removed || [])]);
      const impact = explain.impact || null;
      const impactFiles = new Set((impact && impact.changedFiles) || []);
      const checkResults = (data && data.checks && data.checks.results) || [];
      const failedFiles = new Set(checkResults.filter((result) => result && !result.passed && result.dependsOn).map((result) => result.dependsOn));

      const storeKey = `pf-map:${String((data && data.root) || '')}`;
      const saved = loadLocal(storeKey, {}) || {};
      const [view, setView] = useState(MAP_VIEW_OPTIONS.some((item) => item.id === saved.view) ? saved.view : 'function');
      const [query, setQuery] = useState('');
      const [foldedGroups, setFoldedGroups] = useState(Array.isArray(saved.foldedGroups) ? saved.foldedGroups : []);
      const [expandedCaps, setExpandedCaps] = useState(Array.isArray(saved.expandedCaps) ? saved.expandedCaps : []);
      const [attention, setAttention] = useState('');
      const [selected, setSelected] = useState(null);
      useEffect(() => { saveLocal(storeKey, { view, foldedGroups, expandedCaps }); }, [storeKey, view, foldedGroups, expandedCaps]);

      const capList = useMemo(() => groups.flatMap((group) => (group.items || []).map((cap) => ({
        ...cap, group: cap.group || group.group || '未分组',
      }))), [groups]);
      const capByName = useMemo(() => new Map(capList.map((cap) => [cap.name, cap])), [capList]);
      const capById = useMemo(() => new Map(capList.map((cap) => [cap.id, cap])), [capList]);
      const allFiles = useMemo(() => rawFiles.map((file) => ({
        ...file,
        dir: file.dir || '',
        capRefs: (file.caps || []).map((cap) => (typeof cap === 'string'
          ? (capByName.get(cap) || { name: cap, id: '' })
          : cap)),
      })), [rawFiles, capByName]);
      const fileByPath = useMemo(() => new Map(allFiles.map((file) => [file.path, file])), [allFiles]);

      const needle = query.trim();
      const lowerNeedle = needle.toLowerCase();
      const hasFilter = !!needle || !!attention;
      const matches = (parts) => !lowerNeedle || parts.some((part) => String(part || '').toLowerCase().includes(lowerNeedle));
      const fileText = (file) => [file.path, file.name, file.summary, file.kindLabel, ...(file.capRefs || []).map((cap) => cap.name)];
      const capText = (cap) => [cap.name, cap.plain, cap.group, ...(cap.terms || []).flatMap((term) => [term.term, term.means]), ...(cap.files || [])];
      const passAttention = (file) => {
        if (attention === 'unowned') return !(file.capRefs || []).length;
        if (attention === 'drift') return driftPaths.has(file.path);
        if (attention === 'impact') return impactFiles.has(file.path);
        if (attention === 'unlabeled') return !String(file.summary || '').trim();
        if (attention === 'failed') return failedFiles.has(file.path);
        return true;
      };
      const visibleFiles = allFiles.filter((file) => matches(fileText(file)) && passAttention(file));
      const capsForView = groups.map((group) => {
        const items = (group.items || []).map((rawCap) => {
          const cap = capById.get(rawCap.id) || rawCap;
          const capHit = matches(capText(cap));
          const pool = lowerNeedle && capHit ? allFiles.filter(passAttention) : visibleFiles;
          const files = pool.filter((file) => (file.capRefs || []).some((ref) => ref.id === cap.id || ref.name === cap.name));
          const keep = attention === 'unowned' ? false
            : (!attention ? (capHit || !lowerNeedle) : files.length > 0);
          return { cap, files, keep: !!keep && (files.length > 0 || !!lowerNeedle) };
        }).filter((item) => item.keep);
        const fileCount = new Set(items.flatMap((item) => item.files.map((file) => file.path))).size;
        return { group: group.group || '未分组', items, fileCount };
      }).filter((group) => group.items.length);
      const unownedFiles = visibleFiles.filter((file) => !(file.capRefs || []).length);
      const dirGroups = (() => {
        const map = new Map();
        for (const file of visibleFiles) {
          const dir = file.dir || '';
          if (!map.has(dir)) map.set(dir, []);
          map.get(dir).push(file);
        }
        return [...map.entries()]
          .sort((a, b) => (a[0] === '' ? 1 : b[0] === '' ? -1 : a[0].localeCompare(b[0])))
          .map(([dir, files]) => ({ dir, files }));
      })();
      const attentionItems = [
        { id: 'unowned', label: '未归属', count: allFiles.filter((file) => !(file.capRefs || []).length).length, color: COLOR.warn, hint: '没有归属功能的文件' },
        { id: 'drift', label: '图谱漂移', count: drift.total || 0, color: COLOR.warn, hint: '上次扫描后新增/修改/删除的文件' },
        { id: 'impact', label: '本次改动', count: impactFiles.size, color: COLOR.brand, hint: '本次计划触及的文件与邻近功能' },
        { id: 'unlabeled', label: '缺说明', count: allFiles.filter((file) => !String(file.summary || '').trim()).length, color: COLOR.muted, hint: '还没写一句话说明的文件' },
        { id: 'failed', label: '检查未过', count: failedFiles.size, color: COLOR.err, hint: '终检失败且能定位到文件的项' },
      ].filter((item) => item.count > 0 || attention === item.id);

      const chip = (label, color) => h('span', {
        style: {
          display: 'inline-flex', alignItems: 'center', gap: 3, border: `1px solid ${color || COLOR.line}`,
          color: color || COLOR.muted, borderRadius: 999, padding: '0 7px', fontSize: 11, lineHeight: '18px',
          whiteSpace: 'nowrap', background: 'transparent',
        },
      }, label);

      const toggleGroup = (name) => {
        if (hasFilter) return;
        setFoldedGroups((prev) => (prev.includes(name) ? prev.filter((item) => item !== name) : [...prev, name]));
      };
      const selectFile = (path) => setSelected({ kind: 'file', path });
      const selectCap = (cap) => {
        setSelected({ kind: 'cap', id: cap.id });
        if (!hasFilter) setExpandedCaps((prev) => (prev.includes(cap.id) ? prev.filter((item) => item !== cap.id) : [...prev, cap.id]));
      };
      const fileRow = (file, keyPrefix = '') => {
        const meta = MAP_FILE_STATUS[file.status] || MAP_FILE_STATUS.pending;
        const active = selected && selected.kind === 'file' && selected.path === file.path;
        return h('button', {
          key: `${keyPrefix}${file.path}`,
          onClick: () => selectFile(file.path),
          title: file.path,
          style: {
            width: '100%', border: 'none', borderRadius: 8, padding: '5px 7px', cursor: 'pointer', textAlign: 'left',
            display: 'flex', alignItems: 'center', gap: 7, background: active ? 'color-mix(in srgb, var(--dsw-alias-brand-primary, #2f6bff) 10%, transparent)' : 'transparent',
            color: COLOR.text, fontSize: 12.5, fontFamily: 'inherit',
          },
        },
          h('span', { style: { width: 6, height: 6, borderRadius: '50%', background: meta.color, flexShrink: 0 } }),
          h('span', { style: { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace', fontSize: 11.5, color: active ? COLOR.brand : COLOR.muted, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', maxWidth: '48%' } }, shorten(file.path, 42)),
          h('span', { style: { fontSize: 10.5, color: COLOR.muted, border: `1px solid ${COLOR.line}`, borderRadius: 4, padding: '0 4px', whiteSpace: 'nowrap' } }, file.kindLabel || '文件'),
          h('span', { style: { flex: 1, minWidth: 0, color: COLOR.muted, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, shorten(file.summary || '暂无说明', 52)));
      };
      const capCard = (cap, files) => {
        const open = hasFilter || expandedCaps.includes(cap.id);
        const impactMeta = MAP_IMPACT[cap.impact];
        const active = selected && selected.kind === 'cap' && selected.id === cap.id;
        return h('div', {
          key: cap.id,
          style: {
            border: `1px solid ${open || active ? COLOR.brand : COLOR.line}`, borderRadius: 12, background: COLOR.bg,
            padding: '10px 12px', boxShadow: '0 1px 2px rgba(16,24,40,.03)',
          },
        },
          h('button', {
            onClick: () => selectCap(cap),
            style: { width: '100%', border: 'none', background: 'transparent', padding: 0, display: 'flex', alignItems: 'flex-start', gap: 8, cursor: 'pointer', textAlign: 'left', color: COLOR.text, fontFamily: 'inherit' },
          },
            h('span', { style: { marginTop: 1 } }, h(MapGlyph, { name: 'cap', color: active ? COLOR.brand : COLOR.muted, size: 14 })),
            h('span', { style: { flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 3 } },
              h('span', { style: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' } },
                h('span', { style: { fontSize: 13.5, fontWeight: 650, color: COLOR.text } }, cap.name),
                impactMeta ? chip(impactMeta.label, impactMeta.color) : null,
                cap.needsReview ? chip('待校对', COLOR.warn) : null),
              cap.plain ? h('span', { style: { fontSize: 12, color: COLOR.muted, lineHeight: 1.55, overflow: 'hidden', display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical' } }, cap.plain) : null),
            h('span', { style: { fontSize: 11.5, color: COLOR.muted, whiteSpace: 'nowrap', marginTop: 2 } }, `${files.length} 个文件`),
            h('span', { style: { fontSize: 12, color: COLOR.muted, marginTop: 1, width: 10, textAlign: 'center' } }, open ? '▾' : '▸')),
          open ? h('div', { style: { marginTop: 8, paddingTop: 8, borderTop: `1px solid ${COLOR.line}`, display: 'flex', flexDirection: 'column', gap: 2 } },
            files.length ? files.map((file) => fileRow(file, `cap:${cap.id}:`)) : h('div', { style: { fontSize: 12, color: COLOR.muted, padding: '3px 7px' } }, '还没有归属文件')) : null);
      };
      const groupCard = (name, meta, body, keyPrefix = '') => {
        const foldKey = `${keyPrefix}${name}`;
        const open = hasFilter || !foldedGroups.includes(foldKey);
        return h('div', { key: foldKey, style: { border: `1px solid ${COLOR.line}`, borderRadius: 14, background: COLOR.bg2, overflow: 'hidden' } },
          h('button', {
            onClick: () => { if (!hasFilter) toggleGroup(foldKey); },
            style: { width: '100%', border: 'none', background: 'transparent', padding: '9px 12px', display: 'flex', alignItems: 'center', gap: 8, cursor: hasFilter ? 'default' : 'pointer', textAlign: 'left', color: COLOR.text, fontFamily: 'inherit' },
          },
            h('span', { style: { fontSize: 12, color: COLOR.muted } }, open ? '▾' : '▸'),
            h('span', { style: { fontSize: 13.5, fontWeight: 700 } }, name),
            h('span', { style: { fontSize: 11.5, color: COLOR.muted } }, meta),
            h('span', { style: { flex: 1 } })),
          open ? h('div', { style: { padding: '0 10px 10px', display: 'flex', flexDirection: 'column', gap: 8 } }, body) : null);
      };

      const functionBody = () => {
        if (!groups.length && !allFiles.length) return h('div', { style: { border: `1px dashed ${COLOR.line2}`, borderRadius: 14, padding: 18, color: COLOR.muted, fontSize: 13 } }, '还没有地图数据：先让 AI 用 pairforge(graph) 写一份项目图谱。');
        const nodes = [];
        for (const group of capsForView) {
          nodes.push(groupCard(group.group, `${group.items.length} 个功能${group.fileCount ? ` · ${group.fileCount} 个文件` : ''}`, group.items.map((item) => capCard(item.cap, item.files))));
        }
        if (unownedFiles.length) {
          nodes.push(groupCard('未归属文件', `${unownedFiles.length} 个文件`, unownedFiles.map((file) => fileRow(file, 'unowned:'))));
        }
        if (!nodes.length) {
          return h('div', { style: { border: `1px dashed ${COLOR.line2}`, borderRadius: 14, padding: 18, color: COLOR.muted, fontSize: 13 } },
            attention ? '当前关注区没有匹配项，清掉关注区筛选或换个关键词试试。' : `没有找到与“${shorten(query, 20)}”匹配的文件或功能。`);
        }
        return nodes;
      };
      const directoryBody = () => {
        if (!dirGroups.length) {
          return h('div', { style: { border: `1px dashed ${COLOR.line2}`, borderRadius: 14, padding: 18, color: COLOR.muted, fontSize: 13 } },
            attention ? '当前关注区没有匹配的文件，清掉关注区筛选试试。' : '当前没有可显示的文件。');
        }
        return dirGroups.map(({ dir, files }) => {
          const info = dirByPath.get(dir) || {};
          const meta = `${files.length} 个文件${info.summary ? ` · ${shorten(info.summary, 34)}` : ''}`;
          return groupCard(dir || '根目录', meta, files.map((file) => fileRow(file, `dir:${dir}:`)), 'dir:');
        });
      };
      const detailPanel = () => {
        const file = selected && selected.kind === 'file' ? fileByPath.get(selected.path) : null;
        const cap = selected && selected.kind === 'cap' ? capById.get(selected.id) : null;
        if (!file && !cap) return null;
        const panelStyle = {
          width: 320, minWidth: 280, flexShrink: 0, position: 'sticky', top: 0, border: `1px solid ${COLOR.line}`,
          borderRadius: 14, background: COLOR.bg, padding: 13, display: 'flex', flexDirection: 'column', gap: 10,
          boxShadow: '0 2px 10px rgba(16,24,40,.04)',
        };
        const closeBtn = h('button', {
          onClick: () => setSelected(null), title: '关闭详情',
          style: { border: 'none', background: 'transparent', color: COLOR.muted, cursor: 'pointer', padding: 0, fontSize: 16, lineHeight: 1 },
        }, '×');
        if (file) {
          const meta = MAP_FILE_STATUS[file.status] || MAP_FILE_STATUS.pending;
          const caps = file.capRefs || [];
          const linkList = (title, list) => (list && list.length ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 3 } },
            h('div', { style: { fontSize: 11.5, color: COLOR.muted, fontWeight: 600 } }, title),
            ...list.map((path) => h('button', {
              key: path,
              onClick: () => { if (fileByPath.has(path)) selectFile(path); },
              title: fileByPath.has(path) ? `查看 ${path}` : path,
              style: {
                border: 'none', background: 'transparent', padding: 0, textAlign: 'left', cursor: fileByPath.has(path) ? 'pointer' : 'default',
                color: fileByPath.has(path) ? COLOR.brand : COLOR.muted, fontSize: 11.5, fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
                overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
              },
            }, shorten(path, 44)))) : null);
          return h('div', { style: panelStyle },
            h('div', { style: { display: 'flex', alignItems: 'flex-start', gap: 8 } },
              h('div', { style: { flex: 1, minWidth: 0 } },
                h('div', { style: { fontSize: 11.5, color: COLOR.muted, fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace', overflowWrap: 'anywhere' } }, file.path),
                h('div', { style: { marginTop: 4, display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' } },
                  h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 12, color: meta.color } },
                    h('span', { style: { width: 6, height: 6, borderRadius: '50%', background: meta.color } }), meta.label),
                  chip(file.kindLabel || '文件', COLOR.muted),
                  driftPaths.has(file.path) ? chip('图谱变动', COLOR.warn) : null,
                  impactFiles.has(file.path) ? chip('本次改动', COLOR.brand) : null)),
              closeBtn),
            h('div', { style: { fontSize: 12.5, color: COLOR.text, lineHeight: 1.65 } }, file.summary || '暂无一句话说明'),
            caps.length ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 4 } },
              h('div', { style: { fontSize: 11.5, color: COLOR.muted, fontWeight: 600 } }, '归属功能'),
              h('div', { style: { display: 'flex', gap: 5, flexWrap: 'wrap' } }, ...caps.map((item) => h('button', {
                key: item.id || item.name,
                onClick: () => { if (item.id && capById.has(item.id)) { setView('function'); setSelected({ kind: 'cap', id: item.id }); } },
                disabled: !(item.id && capById.has(item.id)),
                style: { border: `1px solid ${COLOR.line}`, background: COLOR.bg2, color: item.id ? COLOR.text : COLOR.muted, borderRadius: 999, padding: '2px 8px', fontSize: 11.5, cursor: item.id ? 'pointer' : 'default', fontFamily: 'inherit' },
              }, item.name)))) : null,
            linkList('依赖（本文件 import）', file.importsOut),
            linkList('被依赖（谁 import 本文件）', file.importsIn));
        }
        const terms = cap.terms || [];
        const files = allFiles.filter((file) => (file.capRefs || []).some((ref) => ref.id === cap.id || ref.name === cap.name));
        const impactMeta = MAP_IMPACT[cap.impact];
        return h('div', { style: panelStyle },
          h('div', { style: { display: 'flex', alignItems: 'flex-start', gap: 8 } },
            h('div', { style: { flex: 1, minWidth: 0 } },
              h('div', { style: { fontSize: 15, fontWeight: 700, color: COLOR.text } }, cap.name),
              h('div', { style: { marginTop: 4, display: 'flex', gap: 6, flexWrap: 'wrap' } },
                chip(cap.group || '未分组', COLOR.muted),
                impactMeta ? chip(impactMeta.label, impactMeta.color) : null,
                cap.needsReview ? chip('待校对', COLOR.warn) : null)),
            closeBtn),
          h('div', { style: { fontSize: 12.5, color: COLOR.text, lineHeight: 1.65 } }, cap.plain || '还没有白话说明'),
          terms.length ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 4 } },
            h('div', { style: { fontSize: 11.5, color: COLOR.muted, fontWeight: 600 } }, '术语'),
            ...terms.map((term, index) => h('div', { key: `${term.term || index}`, style: { fontSize: 12, color: COLOR.text, lineHeight: 1.55 } },
              h('span', { style: { fontWeight: 600 } }, term.term || ''), term.means ? h('span', { style: { color: COLOR.muted } }, ` — ${term.means}`) : null))) : null,
          h('div', { style: { display: 'flex', flexDirection: 'column', gap: 3 } },
            h('div', { style: { fontSize: 11.5, color: COLOR.muted, fontWeight: 600 } }, `归属文件（${files.length}）`),
            ...files.slice(0, 12).map((file) => h('button', {
              key: file.path, onClick: () => selectFile(file.path), title: file.path,
              style: { border: 'none', background: 'transparent', padding: 0, textAlign: 'left', cursor: 'pointer', color: COLOR.brand, fontSize: 11.5, fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
            }, shorten(file.path, 44))),
            files.length > 12 ? h('div', { style: { fontSize: 11, color: COLOR.muted } }, `…还有 ${files.length - 12} 个`) : null));
      };

      const rootStyle = { display: 'flex', flexDirection: 'column', gap: 10, height: '100%', minHeight: 0 };
      const header = h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8, flexShrink: 0 } },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
          h('span', { style: { display: 'flex', alignItems: 'center', gap: 6 } },
            h(MapGlyph, { name: 'cap', color: COLOR.brand, size: 16 }),
            h('span', { style: { fontSize: 15.5, fontWeight: 700, color: COLOR.text } }, '项目地图')),
          h('span', { style: { fontSize: 12, color: COLOR.muted } },
            `${allFiles.length} 个文件 · ${capList.length} 个功能 · ${dirs.length} 个目录`),
          explain.due ? chip('图谱待更新', COLOR.warn) : null,
          h('span', { style: { flex: 1 } }),
          h('div', { style: { display: 'inline-flex', padding: 2, gap: 2, border: `1px solid ${COLOR.line}`, borderRadius: 999, background: COLOR.bg2 } },
            ...MAP_VIEW_OPTIONS.map((option) => h('button', {
              key: option.id, onClick: () => setView(option.id), title: option.id === 'relation' ? '查看完整关系画布' : `按${option.label}查看`,
              style: {
                border: 'none', borderRadius: 999, padding: '3px 10px', cursor: 'pointer', fontSize: 12, fontFamily: 'inherit',
                background: view === option.id ? COLOR.bg : 'transparent', color: view === option.id ? COLOR.brand : COLOR.muted,
                fontWeight: view === option.id ? 650 : 500, boxShadow: view === option.id ? `0 1px 4px color-mix(in srgb, ${COLOR.brand} 18%, transparent)` : 'none',
              },
            }, option.label)))),
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
          h('div', { style: { display: 'flex', alignItems: 'center', gap: 6, flex: '1 1 240px', maxWidth: 420, border: `1px solid ${COLOR.line2}`, borderRadius: 10, background: COLOR.bg, padding: '5px 9px' } },
            h(MapGlyph, { name: 'search', color: COLOR.muted, size: 14 }),
            h('input', {
              value: query, onChange: (event) => setQuery(event.target.value), placeholder: '搜索文件、路径、功能或说明…',
              style: { border: 'none', outline: 'none', background: 'transparent', color: COLOR.text, fontSize: 13, flex: 1, minWidth: 0, fontFamily: 'inherit' },
            }),
            query ? h('button', { onClick: () => setQuery(''), title: '清空搜索', style: { border: 'none', background: 'transparent', color: COLOR.muted, cursor: 'pointer', fontSize: 14, lineHeight: 1, padding: 0 } }, '×') : null),
          attentionItems.length ? h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' } },
            ...attentionItems.map((item) => h('button', {
              key: item.id, onClick: () => setAttention(attention === item.id ? '' : item.id), title: item.hint,
              style: {
                display: 'inline-flex', alignItems: 'center', gap: 4, border: `1px solid ${attention === item.id ? item.color : COLOR.line}`,
                background: attention === item.id ? `color-mix(in srgb, ${item.color} 12%, transparent)` : 'transparent',
                color: attention === item.id ? item.color : COLOR.muted, borderRadius: 999, padding: '3px 8px', fontSize: 11.5,
                cursor: 'pointer', whiteSpace: 'nowrap', fontFamily: 'inherit',
              },
            }, `${item.label} ${item.count}`))) : h('span', { style: { fontSize: 12, color: COLOR.muted } }, '状态良好')));

      const relation = h('div', { style: { flex: 1, minHeight: 0, height: '100%', width: '100%' } },
        h(RelationCanvas, { data, onAction: props.onAction }));
      const cardList = h('div', { style: { flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 10 } },
        view === 'function' ? functionBody() : directoryBody());
      return h('div', { style: rootStyle },
        header,
        h('div', { style: { flex: 1, minHeight: 0, display: 'flex', gap: 12, alignItems: 'flex-start', overflowY: view === 'relation' ? 'hidden' : 'auto', paddingRight: 2 } },
          view === 'relation' ? relation : cardList,
          view === 'relation' ? null : detailPanel()));
    }

    /* ---------- 项目视图：功能大纲树（层级）/ 三列 / 文件树。点文件才看依赖，不摆说明文字 ---------- */

    const KIND_COLOR = {
      代码: COLOR.text, 文档: COLOR.muted, 配置: COLOR.warn, 测试: '#7c3aed', 资源: '#0891b2', 脚本: '#be123c',
    };


    /* 「现在」已并入「计划」的当前执行卡片：不再单独占一个标签，计划页是唯一主页。 */
    const TABS = [
      { id: 'plans', label: '计划' },
      { id: 'map', label: '地图' },
      { id: 'settings', label: '设置' },
    ];

    /* 旧版本的默认页存的是 'now'/'progress'/'decide'：迁移到计划/地图，避免老用户看到空白。 */
    function loadTab(key) {
      const saved = loadLocal(key, 'plans');
      const migrated = saved === 'progress' ? 'map' : (saved === 'decide' || saved === 'now' ? 'plans' : saved);
      return migrated && TABS.some((item) => item.id === migrated) ? migrated : 'plans';
    }

    /* 待审页只算它真正显示的东西：待处理决策 + 验收卡（批准已搬到计划页，不再算进待审红点）。 */
    function decideCount(data) {
      if (!data) return 0;
      let count = (data.decisions && data.decisions.pending ? data.decisions.pending.length : 0);
      if (data.plan && data.plan.status === 'awaiting-acceptance' && count === 0) count += 1;
      return count;
    }

    /* 0.2.0：审批/待审交互已移到 DSH 原生，插件标签不再挂旧红点（避免把用户引回旧入口）。 */
    function pendingCount() {
      return 0;
    }

    /* ---------- 会话探针：不渲染，只把宿主给的 sessionId 交给悬浮窗 ---------- */

    function SessionProbe(props) {
      const id = props && typeof props.sessionId === 'string' ? props.sessionId : '';
      useEffect(() => { if (id) setLiveSession(id); }, [id]);
      return null;
    }

    /* ---------- 会话 id：探针最可靠，其余兜底 ---------- */

    function resolveSessionId(props) {
      const [liveId, setLiveId] = useState(liveSessionId);
      useEffect(() => {
        sessionListeners.add(setLiveId);
        setLiveId(liveSessionId);
        return () => { sessionListeners.delete(setLiveId); };
      }, []);
      const sessions = props && props.useSessions ? props.useSessions((snapshot) => snapshot) : null;
      const currentRaw = sessions && (sessions.current || sessions.currentId || sessions.currentSession || sessions.currentSessionId || sessions.sessionId || sessions.activeSession || sessions.active || sessions.id);
      const currentId = currentRaw && typeof currentRaw === 'object' ? (currentRaw.id || currentRaw.sessionId) : currentRaw;
      return liveId || (typeof currentId === 'string' && currentId) || (props && typeof props.sessionId === 'string' ? props.sessionId : '') || sessionFromUrl() || '';
    }

    /* ---------- 共享数据流：同页面多个面板实例（对话标签 + 侧栏面板）只开一条 ----------
     * 每个会话一份流：未激活时每 2 秒探一次（等 AI 第一次用插件）；激活后开一条 SSE，
     * SSE 断了才退回轮询。实例数不再等于请求数——之前标签 + 侧栏各一条，请求翻倍。 */

    const SHARED_STREAMS = new Map();

    function sharedStream(sessionId) {
      const key = sessionId || 'default';
      const already = SHARED_STREAMS.get(key);
      if (already) { already.hold(); return already; }
      const query = sessionId ? `?session=${encodeURIComponent(sessionId)}` : '';
      const stream = {
        snapshot: { active: null, data: null, error: '', connected: false, token: '', root: '' },
        listeners: new Set(),
        refs: 0,
        source: null,
        timer: null,
      };
      stream.emit = () => { for (const listener of stream.listeners) listener({ ...stream.snapshot }); };
      stream.patch = (next) => { Object.assign(stream.snapshot, next); stream.emit(); };
      /* 快照合并守卫：SSE 心跳帧（{heartbeat:true}）、动作返回的局部对象、短暂出错，
       * 都不许把面板已有的数据打空——否则界面会闪一下"没有数据/同步中"（用户明确说不要这种停顿）。
       * 新快照缺关键字段时保留上一份的值，只有真正的新值才覆盖。 */
      const SNAPSHOT_KEYS = ['root', 'phase', 'plan', 'steps', 'plans', 'decisions', 'progress', 'checks', 'explain', 'map', 'boundaries', 'directives', 'activity', 'goal', 'current', 'reality', 'changes'];
      stream.merge = (next) => {
        const prev = stream.snapshot.data;
        if (!next || next.sessionOnly) return next;
        if (!prev || prev.sessionOnly) return next;
        const merged = { ...prev, ...next };
        for (const key of SNAPSHOT_KEYS) if (next[key] == null && prev[key] != null) merged[key] = prev[key];
        return merged;
      };
      stream.fetchJson = async (url) => {
        const response = await fetch(url, { credentials: 'same-origin' });
        const body = await response.json().catch(() => ({}));
        if (!response.ok || !body.ok) {
          const failure = new Error(body.error || `HTTP ${response.status}`);
          failure.status = response.status;
          throw failure;
        }
        return body;
      };
      stream.load = async () => {
        /* 读不到就用上一份快照兜底：面板绝不退回「正在读取」（宿主做长检查时会阻塞几秒）。
         * 6 秒超时避免请求永远挂着。 */
        const controller = typeof AbortController === 'function' ? new AbortController() : null;
        const abortTimer = controller ? setTimeout(() => controller.abort(), 6000) : null;
        try {
          const response = await fetch(`/pairforge/panel/data${query}`, { credentials: 'same-origin', signal: controller ? controller.signal : undefined });
          const body = await response.json().catch(() => ({}));
          if (!response.ok || !body.ok) throw new Error((body && body.error) || `HTTP ${response.status}`);
          stream.patch({
            data: stream.merge(body.data),
            token: (body.data && body.data.token) || stream.snapshot.token,
            root: (body.data && body.data.root) || stream.snapshot.root,
            error: '',
            stale: false,
          });
        } catch (failure) {
          /* 已经有数据时只标记"稍后同步"，不弹红色错误——红色只留给真正的错误（用户要求）。 */
          if (stream.snapshot.data) stream.patch({ stale: true });
          else stream.patch({ error: failure.message || String(failure), stale: true });
        } finally {
          if (abortTimer) clearTimeout(abortTimer);
        }
      };
      stream.probe = async () => {
        try {
          const body = await stream.fetchJson(`/pairforge/panel/data${query}`);
          stream.patch({
            active: true,
            data: stream.merge(body.data),
            error: '',
            token: (body.data && body.data.token) || stream.snapshot.token,
            root: (body.data && body.data.root) || stream.snapshot.root,
          });
        } catch (failure) {
          stream.patch({
            active: false,
            data: null,
            error: failure && failure.status === 404 ? ''
              : (failure && failure.message ? failure.message : '没连上面板数据：稍后重试（若一直这样，说明面板路由没起来）。'),
          });
        }
      };
      stream.closeStream = () => {
        if (!stream.source) return;
        try { stream.source.close(); } catch { /* 关闭失败无所谓 */ }
        stream.source = null;
      };
      stream.openStream = () => {
        if (stream.source || typeof window.EventSource !== 'function') return;
        let source = null;
        try { source = new window.EventSource(`/pairforge/panel/events${query}`); } catch { source = null; }
        if (!source) { stream.load(); return; }
        stream.source = source;
        source.onopen = () => stream.patch({ connected: true });
        source.onmessage = (event) => {
          try {
            const frame = JSON.parse(event.data);
            /* 心跳帧只是保活：绝不能当快照用，否则 data 变 {heartbeat:true} → 面板闪空。 */
            if (!frame || frame.heartbeat) { stream.patch({ connected: true }); return; }
            if (frame && stream.snapshot.root && frame.root && frame.root !== stream.snapshot.root) return;
            stream.patch({ data: stream.merge(frame), token: (frame && frame.token) || stream.snapshot.token, connected: true, error: '' });
          } catch { /* 忽略坏帧 */ }
        };
        source.onerror = () => { stream.closeStream(); stream.patch({ connected: false }); };
      };
      stream.hold = () => {
        stream.refs += 1;
        if (stream.refs > 1 || stream.timer) return;
        stream.timer = window.setInterval(() => {
          if (stream.snapshot.active !== true) { stream.probe(); return; }
          if (stream.source) return;
          /* 没有 SSE（或被断开）时才轮询补数据，并顺手再尝试开一次流。 */
          stream.load();
          stream.openStream();
        }, 2000);
        stream.probe();
        /* 兜底：8 秒还什么都没拿到，就明说是路由没响应，别让面板永远"正在读取"。 */
        window.setTimeout(() => {
          if (stream.snapshot.active === null && !stream.snapshot.data && !stream.snapshot.error) {
            stream.patch({ error: '面板数据没响应：面板路由可能没注册。在插件面板重载 pairforge，或重启 DSH 再看。' });
          }
        }, 8000);
      };
      stream.drop = () => {
        stream.refs = Math.max(0, stream.refs - 1);
        if (stream.refs > 0) return;
        if (stream.timer) { window.clearInterval(stream.timer); stream.timer = null; }
        stream.closeStream();
        SHARED_STREAMS.delete(key);
      };
      stream.subscribe = (listener) => {
        stream.listeners.add(listener);
        listener({ ...stream.snapshot });
        return () => { stream.listeners.delete(listener); };
      };
      SHARED_STREAMS.set(key, stream);
      /* 新建的流也必须 hold：否则 refs 停在 0，心跳定时器根本不启动，一次 probe 都不发，
       * 面板就会永远停在「正在读取 PairForge 状态…」（0.0.10 真机撞到的就是这个）。
       * 之前只有"复用已有流"那条分支 hold，所以两个面板实例里只有一个能通。 */
      stream.hold();
      return stream;
    }

    /* ---------- 并行进度条：放在 DSH 输入框上方，样式对齐原生 Timeline 的进度条 ---------- */

    function ProgressDock(props) {
      const resolvedSessionId = resolveSessionId(props);
      const sessionId = (props && typeof props.sessionId === 'string' && props.sessionId) || resolvedSessionId;
      const [snap, setSnap] = useState(null);
      const streamRef = useRef(null);
      const [open, setOpen] = useState(false);
      useEffect(() => {
        if (!sessionId) return undefined;
        const stream = sharedStream(sessionId);
        streamRef.current = stream;
        const off = stream.subscribe(setSnap);
        return () => { off(); stream.drop(); streamRef.current = null; };
      }, [sessionId]);
      const data = snap && snap.data;
      const plan = data && data.plan;
      if (!plan) return null;
      const progress = data.progress || { done: 0, total: 0, percent: 0 };
      const steps = data.steps || [];
      const statusLabel = {
        'awaiting-approval': '待批准', approved: '进行中', 'awaiting-acceptance': '待验收',
        'check-failed': '检查未过', accepted: '已完成', rejected: '已退回', queued: '排队',
      }[plan.status] || plan.status || '';
      const current = data.current || null;
      const percent = Math.max(0, Math.min(100, Number(progress.percent) || 0));
      return h('div', { style: { width: '100%', maxWidth: 920, margin: '0 auto', padding: '4px 12px 2px' } },
        h('div', {
          role: 'button', tabIndex: 0,
          onClick: () => setOpen((value) => !value),
          onKeyDown: (event) => { if (event.key === 'Enter' || event.key === ' ') setOpen((value) => !value); },
          title: 'PairForge 计划进度（展开/收起步骤）',
          style: {
            display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer',
            border: `1px solid ${COLOR.line}`, background: COLOR.bg2, borderRadius: 10,
            padding: '5px 10px', fontSize: 12, color: COLOR.muted, minHeight: 30,
          },
        },
          h('span', { style: { fontWeight: 700, color: COLOR.brand } }, 'PairForge'),
          h('span', { style: { color: COLOR.text, fontWeight: 600, maxWidth: 220, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, plan.goal || plan.id),
          h('span', null, statusLabel),
          h('span', { style: { flex: 1, minWidth: 60, height: 5, borderRadius: 999, background: COLOR.bg, overflow: 'hidden' } },
            h('span', { style: { display: 'block', width: `${percent}%`, height: '100%', background: percent >= 100 ? COLOR.ok : COLOR.brand, transition: 'width .3s' } })),
          h('span', { style: { whiteSpace: 'nowrap' } }, `${progress.done || 0}/${progress.total || 0}`),
          h('span', { style: { whiteSpace: 'nowrap' } }, current ? `· ${current.id || ''} ${current.title || ''}`.slice(0, 36) : (open ? '收起' : '展开')),
        ),
        open ? h('div', { style: { border: `1px solid ${COLOR.line}`, borderTop: 'none', borderRadius: '0 0 10px 10px', background: COLOR.bg, padding: '4px 10px 7px', display: 'flex', flexDirection: 'column', gap: 2 } },
          steps.map((step) => {
            const meta = STATUS[step.status] || STATUS.pending;
            return h('div', { key: step.id, style: { display: 'flex', alignItems: 'center', gap: 7, fontSize: 12, padding: '2px 0', color: step.status === 'pending' ? COLOR.muted : COLOR.text } },
              h('span', { style: { width: 6, height: 6, borderRadius: 999, background: meta.color, flexShrink: 0 } }),
              h('span', { style: { fontWeight: 600 } }, step.id),
              h('span', { style: { flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, step.title || ''),
              h('span', { style: { color: meta.color, whiteSpace: 'nowrap' } }, meta.label));
          })) : null);
    }

    /* ---------- 面板主体：侧边栏与悬浮窗共用 ---------- */

    function PanelSurface(props) {
      const { embedded, onClose } = props;
      const sessionId = props.sessionId || resolveSessionId(props);
      const storeKey = (name) => `pairforge.${sessionId || 'default'}.${name}`;
      const [tab, setTab] = useState(() => loadTab(storeKey('tab')));
      /* 数据来自共享流（见 sharedStream）：实例只订阅，自己不再开探测与 SSE。 */
      const [snap, setSnap] = useState(null);
      const [busy, setBusy] = useState(false);
      /* 与进度地图双向联动：点文件跳过去，点地图上的文件跳回来 */
      const [focusFile, setFocusFile] = useState('');
      const [focusPath, setFocusPath] = useState('');
      const streamRef = useRef(null);
      const active = snap ? snap.active : null;
      const data = snap ? snap.data : null;
      const error = snap ? snap.error : '';
      const connected = snap ? snap.connected : false;
      const token = snap ? snap.token : '';

      const query = useCallback(() => (sessionId ? `?session=${encodeURIComponent(sessionId)}` : ''), [sessionId]);

      /* 切换会话：只换标签页；数据由新会话自己的流接管。 */
      useEffect(() => { setTab(loadTab(storeKey('tab'))); }, [sessionId]);
      useEffect(() => { saveLocal(storeKey('tab'), tab); }, [tab, sessionId]);

      const request = useCallback(async (path, init) => {
        const response = await fetch(path, { credentials: 'same-origin', ...init });
        const body = await response.json().catch(() => ({}));
        if (!response.ok || !body.ok) {
          const failure = new Error(body.error || `HTTP ${response.status}`);
          failure.status = response.status;
          throw failure;
        }
        return body;
      }, []);

      /* 订阅共享流：对话标签与侧栏面板合用一条探测 + 一条 SSE，谁最后离开谁关掉。 */
      useEffect(() => {
        if (!sessionId) {
          streamRef.current = null;
          setSnap({ active: false, data: null, error: '还没拿到当前会话：这条面板要绑定到具体会话，稍后会自动重试。', connected: false, token: '', root: '' });
          return undefined;
        }
        const held = sharedStream(sessionId);
        streamRef.current = held;
        const unsubscribe = held.subscribe(setSnap);
        return () => { unsubscribe(); streamRef.current = null; held.drop(); };
      }, [sessionId]);

      /* 动作之后主动拉一次（服务器也会推 SSE 帧，这里只是让回执立刻可见）。 */
      const refresh = useCallback(async () => {
        const held = streamRef.current;
        if (held) await held.load();
      }, []);

      const action = useCallback(async (kind, payload = {}) => {
        setBusy(true);
        try {
          const post = async (tok) => {
            const headers = { 'content-type': 'application/json' };
            if (tok) headers['x-pairforge-token'] = tok;
            return request(`/pairforge/panel/action${query()}`, {
              method: 'POST',
              headers,
              body: JSON.stringify({ session: sessionId, action: kind, payload }),
            });
          };
          let tok = token;
          let body;
          try {
            body = await post(tok);
          } catch (failure) {
            if (failure && failure.status === 403) {
              const fresh = await request(`/pairforge/panel/data${query()}`);
              tok = (fresh.data && fresh.data.token) || tok;
              if (streamRef.current) streamRef.current.patch({ token: tok });
              body = await post(tok);
            } else throw failure;
          }
          /* 结果写回共享流：另一个面板实例同一步看到同一份状态。 */
          if (streamRef.current && body.data) {
            streamRef.current.patch({
              data: streamRef.current.merge(body.data),
              token: (body.data && body.data.token) || tok,
              root: (body.data && body.data.root) || streamRef.current.snapshot.root,
            });
          }
          if (kind === 'release') {
            /* 释放：本地立刻收起；共享流继续每 2 秒探一次，AI 再用一次插件就回来。 */
            if (streamRef.current) streamRef.current.patch({ active: false, data: null, error: '' });
            return;
          }
          if (streamRef.current) {
            /* 动作成功时不弹任何提示：面板状态本身会反映结果。
             * 纯界面动作（折叠/切页/刷新）本来就不唤醒 AI，更不该提示；红色只留给真错误。 */
            streamRef.current.patch({ error: '' });
          }
          return body;
        } catch (failure) {
          /* 纯界面动作（折叠/翻页/看详情）失败不弹红条：它不改项目状态，红了只会吓人（用户明确要求）。
           * 真错误（批准/运行/写入）才显示红色，且必须能修。 */
          const uiOnly = ['mindFold', 'historyPage', 'planDetail', 'explainSave'].includes(String(kind));
          if (uiOnly) {
            if (typeof console !== 'undefined' && console.warn) console.warn('[pairforge] 界面动作失败（已静默）', kind, failure && failure.message);
          } else if (streamRef.current) {
            streamRef.current.patch({ error: failure.message || String(failure) });
          }
        } finally {
          setBusy(false);
        }
      }, [request, query, sessionId, token]);

      const pending = pendingCount(data);

      const header = h('div', {
        style: {
          display: 'flex', alignItems: 'center', gap: 9, padding: '10px 12px',
          borderBottom: `1px solid ${COLOR.line}`, background: COLOR.bg2, flexShrink: 0,
        },
      },
        h('span', { style: { width: 7, height: 7, borderRadius: 999, background: connected ? COLOR.ok : COLOR.warn } }),
        h('span', { style: { fontSize: 15, fontWeight: 700 } }, 'PairForge'),
        h(ProjectPicker, { data, busy, onAction: action }),
        pending ? h('span', { style: { fontSize: 12.5, fontWeight: 700, color: '#fff', background: COLOR.err, borderRadius: 999, padding: '0 6px' } }, pending) : null,
        h('span', { style: { flex: 1 } }),
        h('button', {
          onClick: () => { if (!busy) action('release', {}); }, title: '不再用 PairForge 管本会话',
          style: { border: 'none', background: 'transparent', color: COLOR.muted, cursor: 'pointer', fontSize: 13 },
        }, '释放'),
        embedded ? null : h('button', {
          onClick: onClose, title: '收起',
          style: { border: 'none', background: 'transparent', color: COLOR.muted, cursor: 'pointer', fontSize: 18, lineHeight: 1 },
        }, '—'));

      /* 画廊风格标签：卡片式 + 内联 SVG 小图标（不引外部图标库） */
      const TAB_ICONS = {
        plans: 'M3 4h10M3 8h7M3 12h10',
        now: 'M8 4a4 4 0 100 8 4 4 0 000-8',
        map: 'M2 12l4-4 3 3 5-6',
        settings: 'M8 5.5a2.5 2.5 0 100 5 2.5 2.5 0 000-5M8 2v1.5M8 12.5V14M2 8h1.5M12.5 8H14M3.8 3.8l1 1M11.2 11.2l1 1M12.2 3.8l-1 1M4.8 11.2l-1 1',
      };
      const tabsBar = data && !data.sessionOnly ? h('div', {
        style: { display: 'flex', gap: 6, padding: '8px 10px', borderTop: embedded ? 'none' : `1px solid ${COLOR.line}`, borderBottom: embedded ? `1px solid ${COLOR.line}` : 'none', background: COLOR.bg2, flexShrink: 0 },
      },
        TABS.map((item) => {
          const isActive = tab === item.id;
          /* 审批/进度已交给 DSH 原生，插件不再挂旧红点。 */
          const badge = item.id === 'plans' && data.plan && data.plan.status === 'awaiting-approval' ? 1 : 0;
          return h('button', {
            key: item.id, onClick: () => setTab(item.id),
            title: item.label,
            style: {
              flex: 1, appearance: 'none', cursor: 'pointer', position: 'relative',
              display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 5,
              border: `1px solid ${isActive ? COLOR.brand : COLOR.line}`,
              background: isActive ? COLOR.bg : 'transparent',
              color: isActive ? COLOR.brand : COLOR.muted,
              borderRadius: 10, padding: '6px 4px', fontSize: 12.5, fontWeight: isActive ? 700 : 500,
              boxShadow: isActive ? `0 1px 6px color-mix(in srgb, ${COLOR.brand} 22%, transparent)` : 'none',
              transition: 'background .12s, border-color .12s',
            },
          },
            h('svg', { width: 14, height: 14, viewBox: '0 0 16 16', fill: 'none', stroke: isActive ? COLOR.brand : COLOR.muted, strokeWidth: 1.6, strokeLinecap: 'round' },
              h('path', { d: TAB_ICONS[item.id] || TAB_ICONS.now })),
            h('span', null, item.label),
            badge ? h('span', { style: { marginLeft: 1, fontSize: 11, color: '#fff', background: COLOR.err, borderRadius: 999, padding: '0 4px' } }, badge) : null);
        })) : null;

      const body = h('div', { style: { flex: 1, minHeight: 0, overflowY: 'auto', padding: 14, display: 'flex', flexDirection: 'column', gap: 10 } },
        error ? h('div', { style: { border: `1px solid ${COLOR.err}`, color: COLOR.err, borderRadius: 12, padding: '8px 11px', fontSize: 13.5, background: 'color-mix(in srgb, var(--dsw-alias-state-error-primary, #dc2626) 8%, transparent)' } }, error) : null,
        data && data.corrupt ? h('div', { style: { border: `1px solid ${COLOR.warn}`, color: COLOR.warn, borderRadius: 12, padding: '8px 11px', fontSize: 13.5, background: 'color-mix(in srgb, var(--dsw-alias-state-warn-primary, #d97706) 8%, transparent)' } }, `state.json 读不出来：${data.corruptReason || '解析失败'}（不要当成"没有计划"）`) : null,
        !data && !error ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8, maxWidth: 420 } },
          h('div', { style: { fontSize: 14.5, color: COLOR.muted } }, active === null
            ? '同步中…'
            : '本会话还没用过 PairForge：让 AI 用一次写动作（init / plan / directive / budget…）会接管到本面板，也可以直接点下面重新接管。'),
          active === null ? null : h(Button, { tone: 'primary', disabled: !!busy, onClick: () => action('claim', {}) }, '重新接管本会话')) : null,
        data && data.sessionOnly ? h(SessionOnlyBody, { data, onAction: action, busy }) : null,
        data && !data.sessionOnly && tab === 'map' ? h(ProgressBody, { data, onAction: action, busy, focusFile }) : null,
        data && !data.sessionOnly && tab === 'plans' ? h(PlansBody, { data, onAction: action, busy }) : null,
        data && !data.sessionOnly && tab === 'settings' ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 14 } },
          h(SettingsSection, {
            title: '功能说明（简洁版）',
            body: h('div', { style: { display: 'flex', flexDirection: 'column', gap: 5, fontSize: 13.5, lineHeight: 1.55 } },
              h('div', null, '**审批与提问**：计划批准、退回、待决策、验收都在 DSH 对话里的原生审批/提问卡完成，回答写回 PairForge 状态。'),
              h('div', null, '**进度**：对话输入框上方显示并行进度条，可展开看步骤；详细文件/功能关系看本插件「地图」。'),
              h('div', null, '**计划**：「计划」页负责制定目标和队列顺序；AI 用 plan 建计划，队列按顺序自动交棒。'),
              h('div', null, '**约束/边界**：约束只作提示和审批依据，系统关键路径与账本仍不可直接改；工程文件由 DSH 沙箱兜底。'),
              h('div', null, '**地图**：文件↔功能归属线默认隐藏，点节点显示；未归属文件单独列出，AI 用 graph update 补归属。'))}),
          data.reality && data.reality.divergences.length
            ? h(SettingsSection, {
                title: '计划与现实',
                body: h('div', { style: { display: 'flex', flexDirection: 'column', gap: 2 } },
                  data.reality.divergences.map((entry, index) => h('div', { key: index, style: { fontSize: 14, color: COLOR.err } }, `✕ ${entry.note}`))),
              })
            : null,
          h(SettingsSection, { title: '约束', body: h(DirectivesBody, { data, onAction: action, busy }) }),
          h(SettingsSection, { title: '动作', body: h(ActivityBody, { data }) })) : null,
      );

      return h('div', { style: { display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0, background: COLOR.bg } },
        header,
        embedded ? tabsBar : null,
        body,
        embedded ? null : tabsBar);
    }

    /* ---------- 顶部项目选择器（多项目会话直接切本会话看的项目根） ---------- */

    function ProjectPicker({ data, busy, onAction }) {
      const projects = (data && data.projects) || [];
      const fallback = data && data.root ? String(data.root).split(/[\\/]/).filter(Boolean).pop() : '';
      if (projects.length < 2) {
        const name = (projects[0] && projects[0].name) || fallback;
        return name ? h('span', {
          title: (data && data.root) || name,
          style: { fontSize: 13, color: COLOR.muted, maxWidth: 170, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
        }, name) : null;
      }
      const current = (projects.find((item) => item.current) || projects[0]).path;
      return h('select', {
        title: '切换本会话查看的 PairForge 项目（只改面板看哪个项目，不接管会话）',
        disabled: !!busy,
        value: current,
        onChange: (event) => onAction('switchRoot', { root: event.target.value }),
        style: {
          appearance: 'none', maxWidth: 200, padding: '3px 8px', borderRadius: 8,
          border: `1px solid ${COLOR.line2}`, background: COLOR.bg, color: COLOR.text, fontSize: 13, cursor: 'pointer',
        },
      }, projects.map((item) => h('option', { key: item.path, value: item.path },
        `${item.name}${item.plan ? ` · ${PLAN_STATUS_LABEL[item.plan.status] || item.plan.status}` : ''}`)));
    }

    /* ---------- 会话视图：和「画廊」同一行、同级，占满整个对话区 ---------- */

    /* 设置页里的分区卡片（默认折叠，点标题展开） */
    function SettingsSection(props) {
      const [open, setOpen] = useState(false);
      return h('div', { style: { border: `1px solid ${COLOR.line}`, borderRadius: 10, background: COLOR.bg2, overflow: 'hidden' } },
        h('button', {
          onClick: () => setOpen(!open),
          style: { width: '100%', textAlign: 'left', appearance: 'none', border: 'none', background: 'transparent', cursor: 'pointer', color: COLOR.text, fontSize: 13.5, fontWeight: 650, padding: '9px 11px', display: 'flex', justifyContent: 'space-between', alignItems: 'center' },
        }, h('span', null, props.title), h('span', { style: { color: COLOR.muted, fontSize: 12 } }, open ? '▲' : '▼')),
        open ? h('div', { style: { padding: '0 11px 10px', display: 'flex', flexDirection: 'column', gap: 8 } }, props.body) : null);
    }

    function PairforgeView(props) {
      return h('div', { style: { height: '100%', minHeight: 0, display: 'flex', flexDirection: 'column' } },
        h(PanelSurface, { embedded: true, sessionId: props.sessionId }));
    }

    /*
     * 待审红点：挂在视图标签上（"PairForge ●"）。标签是函数，宿主在每轮对话/状态变化时重渲染。
     * 每 4 秒轻量探一次本会话的 panel 数据，不打扰 AI。
     */
    let pendingBadge = 0;
    let badgeTimer = null;

    function startBadgePoll() {
      if (badgeTimer) return () => {};
      const tick = async () => {
        const sessionId = liveSessionId;
        if (!sessionId) { pendingBadge = 0; return; }
        /* 面板（对话标签或侧栏）已经开着时，共享流里就有现成快照，不再自己发请求。 */
        const held = SHARED_STREAMS.get(sessionId);
        if (held && held.snapshot.data) { pendingBadge = pendingCount(held.snapshot.data); return; }
        try {
          const response = await fetch(`/pairforge/panel/data?session=${encodeURIComponent(sessionId)}`, { credentials: 'same-origin' });
          if (!response.ok) { pendingBadge = 0; return; }
          const body = await response.json().catch(() => ({}));
          pendingBadge = body && body.ok && body.data ? pendingCount(body.data) : 0;
        } catch { pendingBadge = 0; }
      };
      tick();
      badgeTimer = window.setInterval(tick, 4000);
      return () => { window.clearInterval(badgeTimer); badgeTimer = null; };
    }

    return {
      inject: ['slots'],
      /* 自测钩子：只给 test/pf-test.mjs 做"按钮真的接到哪个动作"的渲染级验证。
       * 不注册、不渲染、不改变任何行为；宿主只读 inject/apply。 */
      __components: { PlansBody, DecisionsBody, ApprovalBody, MindMap },
      apply(ctx) {
        /* 进度页"正在改的文件"用呼吸动画提示（内联样式，不引外部 CSS）。 */
        try {
          if (typeof document !== 'undefined' && !document.getElementById('pf-keyframes')) {
            const style = document.createElement('style');
            style.id = 'pf-keyframes';
            style.textContent = '@keyframes pfPulse{0%,100%{opacity:1}50%{opacity:.4}}';
            document.head.appendChild(style);
          }
        } catch { /* 无 DOM 环境跳过 */ }
        /*
         * 会话探针：composer.dock 是 session 作用域，宿主会直接给 `sessionId`。
         * 不渲染任何东西，只把 id 记进模块内（红点轮询与兜底用）。
         */
        ctx.slots.inject('conversation.composer.dock', () => {
          const disposers = [ctx.slots.register({
            name: 'conversation.composer.dock',
            id: 'pairforge-session',
            order: 999,
          }, SessionProbe)];
          disposers.push(startBadgePoll());
          return () => { for (const dispose of disposers) { try { dispose(); } catch { /* ignore */ } } };
        });

        /* 并行进度条：挂到输入卡片上方，不占 DSH 原生 Timeline。 */
        ctx.slots.inject('conversation.input.dock', () => ctx.slots.register({
          name: 'conversation.input.dock',
          id: 'pairforge-progress',
          order: 20,
        }, ProgressDock));

        /*
         * 对话目标视图：与 image-gen 的「画廊」同一行、同级；占满整个对话区，地图更清晰。
         * 标签红点：宿主只在注册时取一次 label，所以徽标变化时用同一 id 重新注册（先释放旧的），
         * 这样"没打开视图时"也能在对话界面的标签上看到 ●。
         */
        ctx.slots.inject('conversation.view', () => {
          let disposeView = null;
          let lastBadge = -1;
          const registerView = () => {
            if (disposeView) { try { disposeView(); } catch { /* ignore */ } disposeView = null; }
            disposeView = ctx.slots.register({
              name: 'conversation.view',
              id: 'pairforge',
              order: 30,
              label: pendingBadge > 0 ? 'PairForge 🔴' : 'PairForge',
            }, PairforgeView);
            lastBadge = pendingBadge > 0 ? 1 : 0;
          };
          registerView();
          const badgeWatch = window.setInterval(() => {
            if ((pendingBadge > 0 ? 1 : 0) !== lastBadge) registerView();
          }, 800);
          return () => {
            window.clearInterval(badgeWatch);
            if (disposeView) { try { disposeView(); } catch { /* ignore */ } }
          };
        });
      },
    };
  },
});
