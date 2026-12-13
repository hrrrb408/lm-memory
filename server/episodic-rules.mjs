// rules.mjs — POC-02 边界信号规则引擎（纯规则、无 LLM、零成本）
// 规则与置信度依据：../02-host-signal-boundary-map.md §3（S1–S12 / R1–R9）
// 合并语义：锚定 turn 坐标；「turn t 之前的一个边界」汇聚 R1/R2（上一 turn 终态）、
// R7（end-seed）、R5（时间空档）、R6（resume 头）、R8（外部到达）、R9（steer）；
// R4（compaction）发生在 turn t 首条 assistant 内容之前时并入同一边界，否则独立成界。
// 与设计文档的偏差见 ../04-converter-impl.md「设计与实现偏差」。

export const RULE_CONF = {
  R1: 'high',    // turn/end{completed} 任务完成
  R2: 'medium',  // turn/end{error|blocked|max-tokens|...} 异常收尾（aborted 升 high）
  R4: 'high',    // compaction/summary 宿主换段
  R5: 'high',    // 时间空档 ≥ gapHigh（30–120s 为 medium）
  R6: 'high',    // request/header{resume}
  R7: 'high',    // session/end-seed
  R8: 'low',     // 外部输入到达（佐证）
  R9: 'medium',  // turn 内 steer
};

// primary 平决顺序（同置信度时取靠前者）
const RULE_ORDER = ['R1', 'R6', 'R5', 'R4', 'R7', 'R2', 'R9', 'R8'];

export const DEFAULT_PARAMS = {
  gapHighMs: 120_000, // ≥ 120s → high
  gapMidMs: 30_000,   // ≥ 30s → medium（< 30s 不触发）
  mergeSeqWindow: 3,  // end-seed/arrival 与 turn/start 的合并窗口（seq 距离）
  minToolGroupSize: 2, // R3 群组大小门槛（未达 → 只记证据不产边界）
};

const EXTERNAL_KINDS = new Set(['user', 'team-message', 'agent-message', 'subagent-settled']);

// R1 精化（Phase 4，合成语料暴露的设计缺陷修正）：每个 turn 都以 turn/end{completed} 收尾，
// 朴素 R1 会把「普通 turn 结束」全判成边界（合成语料 1206 turn → ~1182 边界，密度爆炸）。
// 精化：R1 仅在该 turn 的最后一条 assistant 消息含「任务级收尾词汇线索」时成立（零 LLM 词汇规则）。
// 无线索的 turn/end 不再贡献边界证据（其余信号 R5/R6/R7/R8 不受影响）。
const COMPLETION_RE = /(完成|收尾|搞定|到此|到这里|闭环|告一段落)/;

/** turn → 末条 assistant 文本（词法收尾线索用） */
function finalAssistantByTurn(events) {
  const m = new Map();
  for (const e of events) {
    if (e.type === 'assistant/message') {
      const txt = (e.data.message?.content ?? []).filter(b => b?.type === 'text').map(b => b.text).join('');
      const t = e.data.turn;
      m.set(t, ((m.get(t) ?? '') + ' ' + txt));
    }
  }
  return m;
}

/** turn → 该 turn 首条 kind=user 的用户文本（V1 延续话术检测用）。
 *  归因按 seq 区间（user/message 在真实日志与摘要视图里都不带 turn 字段）。 */
function firstUserByTurn(events) {
  const m = new Map();
  let cur = null;
  for (const e of events) {
    if (e.type === 'turn/start') cur = e.data.turn;
    else if (e.type === 'turn/end') cur = null;
    else if (cur != null && e.type === 'user/message' && e.data.source?.kind === 'user' && !m.has(cur)) {
      const txt = (e.data.content ?? []).filter(b => b?.type === 'text').map(b => b.text).join('');
      m.set(cur, txt);
    }
  }
  return m;
}

const CONTINUATION_RE = /(继续刚才|接着说|接着来|回到|还是那个|上次说的|延续)/; // 强话术：裸「继续」在真实语料会误杀新任务边界（Phase 4 实测教训）

/**
 * 规则引擎主入口：events（原始事件数组）→ 候选边界数组。
 * 每个 boundary：{ anchorSeq, turn, rules[], primary, signal, semantic, confidence }
 * turn 坐标语义：「边界位于 turn 开启之前」（segment 分界）。
 */
export function detectBoundaries(events, params = DEFAULT_PARAMS) {
  const p = { ...DEFAULT_PARAMS, ...params };
  // --- 预扫描：turn 结构 / 重启标记 / resume / steer / compaction / 工具群组 ---
  const turns = []; // {turn, startSeq, startTime, endSeq, endTime, endKind, firstAssistantSeq}
  let cur = null;
  for (const e of events) {
    if (e.type === 'turn/start') {
      cur = { turn: e.data.turn, startSeq: e.seq, startTime: e.time, endSeq: null, endTime: null, endKind: null, firstAssistantSeq: null };
      turns.push(cur);
      continue;
    }
    if (!cur) continue;
    if (e.type === 'turn/end') { cur.endSeq = e.seq; cur.endTime = e.time; cur.endKind = e.data.reason?.kind ?? null; cur = null; }
    else if (cur.firstAssistantSeq == null && (e.type === 'assistant/message' || e.type === 'assistant/attempt')) cur.firstAssistantSeq = e.seq;
  }

  const endSeeds = events.filter(e => e.type === 'session/end-seed').map(e => e.seq);
  const resumes = events.filter(e => e.type === 'request/header' && e.data.reason === 'resume');
  const steers = events.filter(e => e.type === 'agent/inbox/spliced' && e.data.target === 'next-step' && (e.data.inserted ?? []).length > 0);
  const compactions = events.filter(e => e.type === 'compaction/summary');
  const toolGroups = buildToolGroups(events);
  const retryNoise = events.filter(e => e.type === 'assistant/attempt' || e.type.startsWith('llm/retry'));

  const out = [];
  const asstByTurn = finalAssistantByTurn(events);
  const userByTurn = firstUserByTurn(events);

  for (let i = 1; i < turns.length; i++) {
    const t = turns[i];
    const prev = turns[i - 1];
    const rules = [];
    const evidence = [];

    // R1/R2：上一 turn 的终态（R1 需任务级收尾线索；R2 异常终态恒成立）
    if (prev.endKind === 'completed') {
      const closeText = asstByTurn.get(prev.turn) ?? '';
      if (COMPLETION_RE.test(closeText)) { rules.push('R1'); evidence.push(`turn/end{completed}@${prev.endSeq}+收尾线索`); }
    } else if (prev.endKind != null) {
      rules.push('R2');
      evidence.push(`turn/end{${prev.endKind}}@${prev.endSeq}`);
    }

    // R7：end-seed 落在上一 turn 结束与本 turn 开始之间
    const seed = endSeeds.find(s => s > (prev.endSeq ?? -1) && s <= t.startSeq);
    if (seed != null) { rules.push('R7'); evidence.push(`session/end-seed@${seed}`); }

    // R5：turn 间时间空档（排除重试噪声：窗口内无 attempt/retry 事件时才成立）
    if (prev.endTime != null && t.startTime != null) {
      const gap = t.startTime - prev.endTime;
      const noisy = retryNoise.some(e => e.seq > (prev.endSeq ?? -1) && e.seq <= t.startSeq);
      if (!noisy && gap >= p.gapMidMs) {
        rules.push('R5');
        evidence.push(`gap ${(gap / 1000).toFixed(0)}s`);
      }
    }

    // R6：本 turn 内、首条 assistant 之前的 resume 头
    const resume = resumes.find(e => e.seq > t.startSeq && (t.firstAssistantSeq == null || e.seq < t.firstAssistantSeq));
    if (resume) { rules.push('R6'); evidence.push(`request/header{resume}@${resume.seq}`); }

    // R8：外部输入到达（非 user 来源的 next-turn arrival）。
    // 窗口 = 间隙 (prev.end, t.start] ∪ turn 内 (t.start, 首条 assistant)——
    // r8:window-fix（确认实验发现并修复，见 08-confirm-run.md 偏差 D1）：
    // 旧实现误用 turns[i+1].startSeq 作上界，把下一过渡的 arrival 泼溅到当前边界（幻影 R8 边界）。
    const extArrival = events.find(e =>
      e.type === 'agent/inbox/spliced' && (e.data.inserted ?? []).length > 0 &&
      ((e.seq > (prev.endSeq ?? -1) && e.seq <= t.startSeq) ||
       (e.seq > t.startSeq && (t.firstAssistantSeq == null || e.seq < t.firstAssistantSeq))) &&
      (e.data.inserted ?? []).some(m => EXTERNAL_KINDS.has(m.source?.kind) && m.source?.kind !== 'user'));
    if (extArrival) { rules.push('R8'); evidence.push(`external-arrival@${extArrival.seq}`); }

    // R9：steer
    const steer = steers.find(e => e.seq > t.startSeq && (t.firstAssistantSeq == null || e.seq < t.firstAssistantSeq));
    if (steer) { rules.push('R9'); evidence.push(`steer@${steer.seq}`); }

    // R4：compaction 发生在本 turn 首条 assistant 之前 → 并入；否则独立成界
    const preStepCompaction = compactions.find(e => e.seq > t.startSeq && (t.firstAssistantSeq == null || e.seq < t.firstAssistantSeq));
    if (preStepCompaction) { rules.push('R4'); evidence.push(`compaction/summary@${preStepCompaction.seq}`); }

    if (rules.length) out.push(assemble(t.startSeq, t.turn, rules, evidence));
  }

  // R4 独立边界（turn 中段、首条 assistant 之后才发生的压缩）
  for (const c of compactions) {
    const owner = turns.filter(t => c.seq > t.startSeq && (t.endSeq == null || c.seq <= t.endSeq)).pop();
    if (!owner) continue;
    const midTurn = owner.firstAssistantSeq != null && c.seq > owner.firstAssistantSeq;
    if (midTurn) out.push({ ...assemble(c.seq, owner.turn, ['R4'], [`compaction/summary@${c.seq}`], 'host-compaction'), standalone: true });
  }

  // R3：工具群组起点（群组大小 ≥ 门槛才产边界；当前语料全 size=1 → 零产出，规则保留）
  for (const g of toolGroups) {
    if (g.size >= p.minToolGroupSize) {
      out.push({ ...assemble(g.startSeq, g.turn, ['R3'], [`tool-group(${g.name})×${g.size}`], 'subtask-burst', 'low'), standalone: true });
    }
  }

  // 稳定排序：anchorSeq 升序
  out.sort((a, b) => a.anchorSeq - b.anchorSeq || a.turn - b.turn);
  return { boundaries: out, diagnostics: { turns: turns.length, endSeeds: endSeeds.length, resumes: resumes.length, compactions: compactions.length, toolGroups: toolGroups.length } };
}

function assemble(anchorSeq, turn, rules, evidence, semanticOverride, confOverride) {
  const primary = [...rules].sort((a, b) =>
    (confRank(RULE_CONF[b]) - confRank(RULE_CONF[a])) || (RULE_ORDER.indexOf(a) - RULE_ORDER.indexOf(b)))[0];
  const confidence = confOverride ?? RULE_CONF[primary];
  const aborted = primary === 'R2' && evidence.join(',').includes('{aborted}');
  const finalConf = aborted ? 'high' : confidence; // aborted（用户打断）升 high——映射表 §3 S2
  return {
    anchorSeq,
    turn,
    rules: [...rules].sort((a, b) => RULE_ORDER.indexOf(a) - RULE_ORDER.indexOf(b)),
    primary,
    signal: evidence.join(' + '),
    semantic: semanticOverride ?? (aborted ? 'user-abort' : SEMANTIC_BY_RULE[primary] ?? 'unknown'),
    confidence: finalConf,
  };
}

const SEMANTIC_BY_RULE = {
  R1: 'task-completion',
  R2: 'abnormal-end',
  R4: 'host-compaction',
  R5: 'time-jump',
  R6: 'time-jump', // resume = 跨进程时间跳跃（映射表 §3 S5）
  R7: 'inherit-seed',
  R8: 'external-arrival',
  R9: 'steer',
  R3: 'subtask-burst',
};

function confRank(c) { return c === 'high' ? 3 : c === 'medium' ? 2 : 1; }

/** 工具群组：同 turn+step 内极大 tool/call 段。 */
function buildToolGroups(events) {
  const groups = [];
  let g = null;
  for (const e of events) {
    if (e.type === 'tool/call') {
      const key = `${e.data.turn}:${e.data.step}`;
      if (!g || g.key !== key) { g = { key, turn: e.data.turn, step: e.data.step, startSeq: e.seq, size: 0, name: e.data.name }; groups.push(g); }
      g.size++;
    } else if (e.type === 'assistant/message') g = null;
  }
  return groups;
}

/**
 * G1 计算：预测边界（turn 坐标）vs gold（turn 坐标数组），±tol 容忍窗贪心就近匹配。
 * 依据 ../01-eval-design.md §3.1。
 */
export function scoreBoundaries(predTurns, goldTurns, tol = 1) {
  const matched = new Set();
  let hits = 0;
  for (const g of [...goldTurns].sort((a, b) => a - b)) {
    let best = null;
    for (const pr of predTurns) {
      if (matched.has(pr)) continue;
      if (Math.abs(pr - g) <= tol && (best == null || Math.abs(pr - g) < Math.abs(best - g))) best = pr;
    }
    if (best != null) { matched.add(best); hits++; }
  }
  const precision = predTurns.length ? hits / predTurns.length : null;
  const recall = goldTurns.length ? hits / goldTurns.length : null;
  const f1 = precision != null && recall != null && (precision + recall) > 0 ? 2 * precision * recall / (precision + recall) : null;
  return {
    hits, precision, recall, f1,
    densityRatio: goldTurns.length ? +(predTurns.length / goldTurns.length).toFixed(3) : null,
    predCount: predTurns.length, goldCount: goldTurns.length,
  };
}

/**
 * 降噪变体（Phase 4 实验项；分析层——不改动转换器输出，评分时按需调用）：
 *   'base'   原样
 *   'v1'     重启同话题降级：边界含 R6/R7 且新 turn 首条 user 消息带延续话术 → 抑制
 *   'v2'     子代理收尾不产界：窗口内无 kind=user arrival 且有 R8(subagent-settled) → 抑制
 * 被抑制的边界保留证据（suppressed:true），评分时排除。
 */
export function applyVariants(boundaries, events, variant) {
  if (!variant || variant === 'base') return boundaries.map(b => ({ ...b, suppressed: false }));
  const userByTurn = firstUserByTurn(events);
  // 每个边界的过渡窗口 = [上一 turn end, 本 turn 首 assistant 之间]：查 arrival 来源
  const spans = [];
  let cur = null;
  for (const e of events) {
    if (e.type === 'turn/start') cur = { turn: e.data.turn, from: e.seq, to: null };
    if (cur) { cur.to = e.seq; if (e.type === 'turn/end') { spans.push(cur); cur = null; } }
  }
  return boundaries.map(b => {
    const spanIdx = spans.findIndex(s => s.turn === b.turn);
    const span = spans[spanIdx];
    let suppressed = false;
    let suppressedBy = null;
    if (span) {
      // 过渡窗口 = (上一 turn end .. 本 turn end]，覆盖「间隙内到达 + turn 内到达」两种 arrival 位置
      const fromSeq = spanIdx > 0 ? spans[spanIdx - 1].to : -1;
      const window = events.filter(e => e.seq > fromSeq && e.seq <= span.to);
      const arrivals = window.filter(e => e.type === 'agent/inbox/spliced' && (e.data.inserted ?? []).length > 0);
      const hasUserArrival = arrivals.some(e => (e.data.inserted ?? []).some(m => m.source?.kind === 'user'));
      const firstUser = userByTurn.get(span.turn) ?? '';
      if ((variant === 'v1' || variant === 'v1+v2') && (b.rules.includes('R6') || b.rules.includes('R7')) && CONTINUATION_RE.test(firstUser)) {
        suppressed = true; suppressedBy = 'v1-continuation';
      }
      if ((variant === 'v2' || variant === 'v1+v2') && !hasUserArrival && arrivals.some(e => (e.data.inserted ?? []).some(m => m.source?.kind === 'subagent-settled'))) {
        suppressed = true; suppressedBy = 'v2-subagent-done';
      }
    }
    return { ...b, suppressed, suppressedBy };
  });
}
