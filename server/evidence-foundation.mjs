// II-P1 证据权威持久化基础（外审令「MC-1B.1-ii 研究结案及生产实施启动令」§四）。
// 纯函数模块：db 句柄注入，无 MCP 暴露面、无启动副作用——memory-server 迁移后初始化，
// 测试直接 import + 自建隔离 DatabaseSync（设计 docs：研究仓 mc0-16 §六）。
// 冻结架构继承：E-1R 四层身份（identity 不含内容哈希）/ conservative manifest 完整绑定 /
// effectiveRevoked 单一判定源（alias 异常 fail-closed）/ 撤销传播单向下游。
import { createHash } from "node:crypto";

const sha256Hex = (s) => createHash("sha256").update(s, "utf8").digest("hex");

// ---------- 身份与编码规范（mc0-16 §三；生产标准，不冻结原型 sha24 截断） ----------
/** Evidence identity：长度前缀结构化编码（workspace/session_id 含任意字节无歧义），sha256 全长 hex。 */
export function encodeEvidenceIdentity(workspace, sessionId, seq) {
  const w = String(workspace);
  const s = String(sessionId);
  const n = Number(seq);
  if (!Number.isSafeInteger(n) || n < 0) throw new Error(`evidence seq must be non-negative safe integer: ${String(seq)}`);
  return sha256Hex(`lm-evidence-v1\u0000${w.length}:${w}\u0000${s.length}:${s}\u0000${String(n)}`);
}
/** L2 内容绑定：截断前原文 sha256 全长 hex。不做 NFKC/空白归一化——与 suppression 的
 *  contentHash（归一化，精确内容防线）语义显式区分（mc0-16 §三.2）。 */
export function evidenceContentHash(rawUtf8) {
  return sha256Hex(Buffer.from(String(rawUtf8), "utf8"));
}
/** 规范编码：entries 按 identity 升序后 JSON.stringify（键序固定 identity→content_hash）。 */
export function canonicalEntriesEncoding(entries) {
  const norm = normalizeEntries(entries);
  return JSON.stringify(norm);
}
function normalizeEntries(entries) {
  if (!Array.isArray(entries)) throw new Error("manifest entries must be an array");
  return entries
    .map((e) => {
      if (typeof e !== "object" || e === null || typeof e.identity !== "string" || typeof e.content_hash !== "string")
        throw new Error("manifest entry must be {identity, content_hash} strings");
      // II-P2 P2-G3 扩展：可选 input_hash（模型输入哈希，与 content_hash=原文绑定成对关联）——
      // 参与规范编码（哈希覆盖）；II-P1 形态（无 input_hash）保持兼容。
      const out = { identity: e.identity, content_hash: e.content_hash };
      if (typeof e.input_hash === "string") out.input_hash = e.input_hash;
      if (Number.isSafeInteger(e.position)) out.position = e.position; // II-P2 最终收口：发言顺序位置绑定（保留原始对话时间顺序，不按 identity 重排）
      return out;
    })
    .sort((a, b) => (a.identity < b.identity ? -1 : a.identity > b.identity ? 1 : 0));
}
/** P3-FIX-2：快照 ID 公式单一事实源导出（createSnapshot 内部公式原样搬出——事务内最终验证重算用，杜绝 inline 漂移）。 */
export function snapshotIdOf(scope, entries) {
  const enc = canonicalEntriesEncoding(entries);
  return sha256Hex(`lm-snapshot-v1\u0000${String(scope)}\u0000${enc}`);
}

/** FIX-II-1 完整绑定校验基准：规范编码覆盖全部绑定字段。 */
export function manifestHashOf({ jobId, epoch, snapshotId, scope, entries }) {
  const payload = JSON.stringify({
    entries: normalizeEntries(entries),
    epoch: Number(epoch),
    job_id: String(jobId),
    scope: String(scope),
    snapshot_id: String(snapshotId),
  });
  return sha256Hex(payload);
}

// ---------- 持久化基础（五表契约见 mc0-16 §二） ----------
export function createEvidenceFoundation(db) {
  const now = () => new Date().toISOString();

  const getEvidence = (identity) => db.prepare("SELECT identity, workspace, session_id, seq, content_hash, revoked, revoked_at, registered_at FROM evidence WHERE identity=?").get(identity) ?? null;

  /** 注册证据（E-1R L1+L2）。同身份同内容幂等；同身份异内容保守拒（可信修订放行关闭）。 */
  function registerEvidence(workspace, sessionId, seq, contentHashRaw) {
    const identity = encodeEvidenceIdentity(workspace, sessionId, seq);
    const existing = getEvidence(identity);
    if (existing) {
      if (existing.content_hash !== contentHashRaw) return { ok: false, reason: "content_drift", identity };
      return { ok: true, identity, created: false };
    }
    db.prepare("INSERT INTO evidence (identity, workspace, session_id, seq, content_hash, revoked, revoked_at, registered_at) VALUES (?,?,?,?,?,0,NULL,?)")
      .run(identity, String(workspace), String(sessionId), Number(seq), contentHashRaw, now());
    return { ok: true, identity, created: true };
  }

  /** 可信 alias 登记（白名单 kind/via；悬空与环 fail-closed 拒——mc0-16 §五）。
   *  P1-FIX-1 单一直接 origin 契约：同 (alias,origin) 幂等；同 alias 不同 origin 冲突拒绝
   *  （数据库 UNIQUE(alias_identity) 约束双保险）；不引入多来源图谱——多证据贡献由 manifest 依赖集合表达。 */
  function registerForkAlias(aliasIdentity, originIdentity, { via = "parentSession-header" } = {}) {
    if (via !== "parentSession-header") return { ok: false, reason: "via_not_enabled" }; // host-lineage-api 未证实（U-6）不启用
    if (aliasIdentity === originIdentity) return { ok: false, reason: "alias_cycle" };
    if (!getEvidence(aliasIdentity) || !getEvidence(originIdentity)) return { ok: false, reason: "alias_dangling" };
    const existing = db.prepare("SELECT origin_identity FROM evidence_alias WHERE alias_identity=?").get(aliasIdentity);
    if (existing) {
      if (existing.origin_identity === originIdentity) return { ok: true, aliasIdentity, originIdentity, idempotent: true }; // 同 (alias,origin) 幂等
      return { ok: false, reason: "alias_origin_conflict", aliasIdentity, existingOrigin: existing.origin_identity }; // P1-FIX-1②：不同 origin 冲突拒
    }
    // 环检测：origin 链不得回到 alias（all() 全量遍历——约束保证单条，防御纵深 P1-FIX-1④）
    const seen = new Set([aliasIdentity]);
    let cur = originIdentity;
    while (cur) {
      if (seen.has(cur)) return { ok: false, reason: "alias_cycle" };
      seen.add(cur);
      const edges = db.prepare("SELECT origin_identity FROM evidence_alias WHERE alias_identity=?").all(cur);
      if (edges.length > 1) return { ok: false, reason: "alias_multi_origin" }; // 异常多 origin 记录保守拒绝（P1-FIX-1④）
      cur = edges[0]?.origin_identity ?? null;
    }
    try {
      db.prepare("INSERT INTO evidence_alias (alias_identity, origin_identity, kind, registered_via, registered_at) VALUES (?,?,?,?,?)")
        .run(aliasIdentity, originIdentity, "fork-seed", via, now());
    } catch (e) {
      if (/unique|constraint/i.test(String(e.message))) return { ok: false, reason: "alias_origin_conflict", aliasIdentity }; // 数据库约束兜底（P1-FIX-1③）
      throw e;
    }
    return { ok: true, aliasIdentity, originIdentity };
  }

  /** 新建路径的逐 entry 权威一致性校验（P1-FIX-3）：Evidence 存在 + content binding 与权威行一致 + 未被感染（effectiveRevoked=false）。 */
  function verifyEntriesAgainstEvidence(entries) {
    for (const e of normalizeEntries(entries)) {
      const row = getEvidence(e.identity);
      if (!row) return { ok: false, reason: "evidence_unregistered", identity: e.identity }; // 未登记的 Evidence ID 拒
      if (row.content_hash !== e.content_hash) return { ok: false, reason: "content_binding_mismatch", identity: e.identity }; // 内容绑定与权威行不一致拒
      const eff = effectiveRevoked(e.identity);
      if (eff.revoked) return { ok: false, reason: "evidence_revoked", identity: e.identity, via: eff.via, failClosed: eff.failClosed }; // 已撤销或经 alias 继承撤销拒
    }
    return { ok: true };
  }

  /** 快照冻结（entries 规范编码 → 内容寻址 id）。同 id 必须完整一致（幂等，历史已冻结记录保留——
   *  幂等路径附带 currentEffectiveRevoked 标记供提交侧消费，不重新赋予提炼资格）；新建路径逐 entry 权威校验（P1-FIX-3）。 */
  function createSnapshot(scope, entries) {
    const enc = canonicalEntriesEncoding(entries);
    const snapshotId = sha256Hex(`lm-snapshot-v1\u0000${String(scope)}\u0000${enc}`);
    const existing = db.prepare("SELECT snapshot_id, scope, entries, snapshot_hash FROM evidence_snapshots WHERE snapshot_id=?").get(snapshotId);
    if (existing) {
      if (existing.entries !== enc || existing.scope !== String(scope)) return { ok: false, reason: "snapshot_conflict", snapshotId };
      const stale = normalizeEntries(entries).some((e) => effectiveRevoked(e.identity).revoked);
      return { ok: true, snapshotId, created: false, currentEffectiveRevoked: stale }; // 历史冻结记录保留；stale=true=不得作为新提炼资格
    }
    const chk = verifyEntriesAgainstEvidence(entries);
    if (!chk.ok) return { ok: false, ...chk };
    db.prepare("INSERT INTO evidence_snapshots (snapshot_id, scope, entries, snapshot_hash, created_at) VALUES (?,?,?,?,?)")
      .run(snapshotId, String(scope), enc, snapshotId, now());
    return { ok: true, snapshotId, created: true, currentEffectiveRevoked: false };
  }

  /** 权威 manifest（conservative：任务×代次 → 快照全量绑定）。空清单拒；重复登记完整一致才幂等（同键已存在时先判冲突——FIX-II-1③）。 */
  function createTrustedManifest(jobId, epoch, snapshotId, scope, entries) {
    const snap = db.prepare("SELECT snapshot_id, scope, entries, snapshot_hash FROM evidence_snapshots WHERE snapshot_id=?").get(snapshotId);
    if (!snap) return { ok: false, reason: "snapshot_unknown", snapshotId };
    const enc = canonicalEntriesEncoding(entries ?? []);
    if (normalizeLen(enc) === 0) return { ok: false, reason: "empty_manifest" }; // 自动提炼不得用无可信证据输入（FIX-II-1⑤）
    const e = Number(epoch);
    if (!Number.isSafeInteger(e) || e < 0) return { ok: false, reason: "epoch_invalid" };
    const hash = manifestHashOf({ jobId, epoch: e, snapshotId, scope, entries });
    const existing = db.prepare("SELECT job_id, epoch, snapshot_id, scope, entries, manifest_hash FROM trusted_manifests WHERE job_id=? AND epoch=?").get(String(jobId), e);
    if (existing) {
      // 同键已存在：先判完整一致（幂等返回实际存储），任何字段不一致 = manifest_conflict（FIX-II-1③ 优先于快照校验）
      const consistent = existing.snapshot_id === String(snapshotId) && existing.scope === String(scope) && existing.entries === enc && existing.manifest_hash === hash;
      if (!consistent) return { ok: false, reason: "manifest_conflict", jobId: String(jobId), epoch: e };
      // 历史冻结记录保留；但遗忘后不得重新赋予合法提炼资格——幂等路径附带当前有效性标记（P1-FIX-3）
      const stale = JSON.parse(enc).some((en) => effectiveRevoked(en.identity).revoked);
      return { ok: true, manifestHash: existing.manifest_hash, created: false, currentEffectiveRevoked: stale };
    }
    if (snap.entries !== enc || snap.scope !== String(scope)) return { ok: false, reason: "evidence_not_in_snapshot", snapshotId };
    const chk = verifyEntriesAgainstEvidence(entries ?? []); // P1-FIX-3：新建授权逐 entry 权威校验（存在/绑定一致/未被感染）
    if (!chk.ok) return { ok: false, ...chk };
    db.prepare("INSERT INTO trusted_manifests (job_id, epoch, snapshot_id, scope, entries, manifest_hash, created_at) VALUES (?,?,?,?,?,?,?)")
      .run(String(jobId), e, String(snapshotId), String(scope), enc, hash, now());
    return { ok: true, manifestHash: hash, created: true, currentEffectiveRevoked: false };
  }
  const normalizeLen = (enc) => { try { return JSON.parse(enc).length; } catch { return -1; } };

  /** effectiveRevoked：自身或 origin 上溯链任一撤销 → true；alias 悬空/环 fail-closed 视为撤销（FIX-II-2 单一判定源）。 */
  function effectiveRevoked(identity) {
    const seen = new Set();
    let cur = identity;
    while (cur) {
      if (seen.has(cur)) return { revoked: true, via: cur, failClosed: "alias_cycle" }; // 环 fail-closed
      seen.add(cur);
      const row = getEvidence(cur);
      if (!row) {
        // III-B 任务 2（差分修正）：identity 无 evidence 行但存在 alias 行 =「alias 注册后 origin 悬空」
        // 形态 → fail-closed（与 read-guard dangling 集一致——外审 FIX-3 判定一致性）；完全不存在
        //（无 evidence 无 alias）保持「未注册」宽容语义（新提交 evidence 校验前态，调用方既有语义）。
        if (cur === identity) {
          const aliasRow = db.prepare("SELECT 1 FROM evidence_alias WHERE alias_identity=?").get(cur);
          if (aliasRow) return { revoked: true, via: cur, failClosed: "alias_dangling" };
        }
        return { revoked: true, via: cur, failClosed: "alias_dangling" }; // 上溯链悬空 fail-closed
      }
      if (row.revoked === 1) return { revoked: true, via: cur, failClosed: null };
      const edges = db.prepare("SELECT origin_identity FROM evidence_alias WHERE alias_identity=?").all(cur);
      if (edges.length > 1) return { revoked: true, via: cur, failClosed: "alias_multi_origin" }; // 异常多 origin fail-closed（P1-FIX-1④）
      cur = edges[0]?.origin_identity ?? null;
    }
    return { revoked: false, via: null, failClosed: null };
  }

  /** 单向下游闭包（含自身）；永不反向（mc0-16 §五）。 */
  function downstreamClosure(identity) {
    const out = [];
    const seen = new Set();
    const stack = [identity];
    while (stack.length) {
      const cur = stack.pop();
      if (seen.has(cur)) continue;
      seen.add(cur);
      out.push(cur);
      for (const row of db.prepare("SELECT alias_identity FROM evidence_alias WHERE origin_identity=?").all(cur)) stack.push(row.alias_identity);
    }
    return out;
  }

  /** 撤销证据（BEGIN IMMEDIATE 单写者形态）：置 revoked + 登记单向下游 pending_invalidations（只登记不清理）。 */
  function revokeEvidence(identity) {
    db.exec("BEGIN IMMEDIATE");
    try {
      const row = getEvidence(identity);
      if (!row) { db.exec("ROLLBACK"); return { ok: false, reason: "evidence_missing", identity }; }
      if (row.revoked === 1) { db.exec("COMMIT"); return { ok: true, identity, alreadyRevoked: true, invalidationRequired: [] }; }
      db.prepare("UPDATE evidence SET revoked=1, revoked_at=? WHERE identity=?").run(now(), identity);
      const closure = downstreamClosure(identity);
      const invalidationRequired = [];
      for (const member of closure) {
        const kind = member === identity ? "self" : "alias-copy";
        db.prepare("INSERT INTO pending_invalidations (revoked_identity, derived_identity, kind, ref, created_at) VALUES (?,?,?,?,?)")
          .run(identity, member, kind, "-", now());
        invalidationRequired.push({ identity: member, kind });
      }
      // III-B（启动令 §三）：撤销事务内**同步物化**记忆级失效位——闭包成员的 deps 派生记忆逐个置
      // invalidated=1（撤销 COMMIT 后读侧立即不可提供，不依赖异步消费者；物理清理仍归 pending 队列异步）。
      const closureParams = closure.map(() => "?").join(",");
      // 纯模块兼容：invalidated 列由 server v5 迁移提供——无列形态（foundation 单测/嵌入）跳过物化（读侧过滤由 server 层负责）
      const hasInvCol = db.prepare("PRAGMA table_info(memories)").all().some((c) => c.name === "invalidated");
      if (hasInvCol) db.prepare(`UPDATE memories SET invalidated = 1 WHERE id IN (
        SELECT DISTINCT d.memory_id FROM memory_evidence_deps d WHERE d.evidence_identity IN (${closureParams})
      ) AND invalidated = 0`).run(...closure);
      // manifest 关联登记：entries 含闭包成员的权威清单（derived kind=manifest-entry）
      const manifests = db.prepare("SELECT job_id, epoch, entries FROM trusted_manifests").all();
      const entryIdentities = new Set(closure);
      for (const m of manifests) {
        let parsed;
        try { parsed = JSON.parse(m.entries); } catch { continue; }
        if (!Array.isArray(parsed)) continue;
        if (parsed.some((e) => entryIdentities.has(e.identity))) {
          const ref = `${m.job_id}|${m.epoch}`;
          if (!invalidationRequired.some((r) => r.kind === "manifest-entry" && r.ref === ref)) {
            db.prepare("INSERT INTO pending_invalidations (revoked_identity, derived_identity, kind, ref, created_at) VALUES (?,?,?,?,?)")
              .run(identity, identity, "manifest-entry", ref, now());
            invalidationRequired.push({ identity, kind: "manifest-entry", ref });
          }
        }
      }
      db.exec("COMMIT");
      return { ok: true, identity, alreadyRevoked: false, invalidationRequired };
    } catch (e) {
      try { db.exec("ROLLBACK"); } catch {}
      return { ok: false, reason: "revoke_tx_failed", error: String(e.message).slice(0, 160) };
    }
  }

  function listPendingInvalidations() {
    return db.prepare("SELECT id, revoked_identity, derived_identity, kind, ref, created_at FROM pending_invalidations ORDER BY id").all();
  }

  return {
    registerEvidence, registerForkAlias, createSnapshot, createTrustedManifest,
    effectiveRevoked, downstreamClosure, revokeEvidence, listPendingInvalidations, getEvidence,
  };
}
