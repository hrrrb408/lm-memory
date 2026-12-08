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
      return { identity: e.identity, content_hash: e.content_hash };
    })
    .sort((a, b) => (a.identity < b.identity ? -1 : a.identity > b.identity ? 1 : 0));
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

  /** 可信 alias 登记（白名单 kind/via；悬空与环 fail-closed 拒——mc0-16 §五）。 */
  function registerForkAlias(aliasIdentity, originIdentity, { via = "parentSession-header" } = {}) {
    if (via !== "parentSession-header") return { ok: false, reason: "via_not_enabled" }; // host-lineage-api 未证实（U-6）不启用
    if (aliasIdentity === originIdentity) return { ok: false, reason: "alias_cycle" };
    if (!getEvidence(aliasIdentity) || !getEvidence(originIdentity)) return { ok: false, reason: "alias_dangling" };
    // 环检测：origin 链不得回到 alias
    const seen = new Set([aliasIdentity]);
    let cur = originIdentity;
    while (cur) {
      if (seen.has(cur)) return { ok: false, reason: "alias_cycle" };
      seen.add(cur);
      const edge = db.prepare("SELECT origin_identity FROM evidence_alias WHERE alias_identity=?").get(cur);
      cur = edge?.origin_identity ?? null;
    }
    db.prepare("INSERT OR IGNORE INTO evidence_alias (alias_identity, origin_identity, kind, registered_via, registered_at) VALUES (?,?,?,?,?)")
      .run(aliasIdentity, originIdentity, "fork-seed", via, now());
    return { ok: true, aliasIdentity, originIdentity };
  }

  /** 快照冻结（entries 规范编码 → 内容寻址 id）。同 id 必须完整一致（幂等）。 */
  function createSnapshot(scope, entries) {
    const enc = canonicalEntriesEncoding(entries);
    const snapshotId = sha256Hex(`lm-snapshot-v1\u0000${String(scope)}\u0000${enc}`);
    const existing = db.prepare("SELECT snapshot_id, scope, entries, snapshot_hash FROM evidence_snapshots WHERE snapshot_id=?").get(snapshotId);
    if (existing) {
      if (existing.entries !== enc || existing.scope !== String(scope)) return { ok: false, reason: "snapshot_conflict", snapshotId };
      return { ok: true, snapshotId, created: false };
    }
    db.prepare("INSERT INTO evidence_snapshots (snapshot_id, scope, entries, snapshot_hash, created_at) VALUES (?,?,?,?,?)")
      .run(snapshotId, String(scope), enc, snapshotId, now());
    return { ok: true, snapshotId, created: true };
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
      return { ok: true, manifestHash: existing.manifest_hash, created: false };
    }
    if (snap.entries !== enc || snap.scope !== String(scope)) return { ok: false, reason: "evidence_not_in_snapshot", snapshotId };
    db.prepare("INSERT INTO trusted_manifests (job_id, epoch, snapshot_id, scope, entries, manifest_hash, created_at) VALUES (?,?,?,?,?,?,?)")
      .run(String(jobId), e, String(snapshotId), String(scope), enc, hash, now());
    return { ok: true, manifestHash: hash, created: true };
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
        if (cur === identity) return { revoked: false, via: null, failClosed: null }; // 自身不存在=未注册（调用方语义）
        return { revoked: true, via: cur, failClosed: "alias_dangling" }; // 上溯链悬空 fail-closed
      }
      if (row.revoked === 1) return { revoked: true, via: cur, failClosed: null };
      const edge = db.prepare("SELECT origin_identity FROM evidence_alias WHERE alias_identity=?").get(cur);
      cur = edge?.origin_identity ?? null;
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
