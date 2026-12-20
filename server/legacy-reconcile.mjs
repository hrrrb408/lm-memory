// A pre-evidence job identifies a session revision, not a host message.
// Keep these dependencies separate from authenticated evidence identities.
export function reconcileLegacy(db, sourceKey, contentHash) {
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS legacy_source_deps (
        memory_id INTEGER PRIMARY KEY, revocation_key TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS legacy_source_key ON legacy_source_deps(revocation_key);
      CREATE TRIGGER IF NOT EXISTS legacy_source_delete AFTER DELETE ON memories
        BEGIN DELETE FROM legacy_source_deps WHERE memory_id=OLD.id; END;
      CREATE TRIGGER IF NOT EXISTS legacy_source_revoke AFTER INSERT ON meta
        WHEN NEW.key LIKE 'revocation:%'
        BEGIN UPDATE memories SET invalidated=1 WHERE id IN
          (SELECT memory_id FROM legacy_source_deps WHERE revocation_key=NEW.key); END;`);
    const historical = db.prepare(`SELECT p.memory_id,p.session_id,p.revision
      FROM provenance p JOIN memories m ON m.id=p.memory_id
      JOIN extract_jobs j ON j.session_id=p.session_id AND j.revision=p.revision
      WHERE j.legacy_fenced=1 AND j.protocol IS NULL AND length(p.session_id)>0 AND length(p.revision)>0
      AND CASE WHEN json_valid(p.evidence) THEN json_array_length(p.evidence)>0 ELSE 0 END
      AND NOT EXISTS (SELECT 1 FROM memory_evidence_deps WHERE memory_id=m.id)
      AND NOT EXISTS (SELECT 1 FROM legacy_source_deps WHERE memory_id=m.id)`).all();
    const add = db.prepare('INSERT INTO legacy_source_deps VALUES (?,?)');
    for (const p of historical) add.run(p.memory_id,sourceKey(p.session_id,p.revision));
    const invalid = db.prepare(`UPDATE memories SET invalidated=1 WHERE invalidated=0 AND id IN (
      SELECT l.memory_id FROM legacy_source_deps l JOIN meta ON meta.key=l.revocation_key)`).run().changes;

    // Only undo a spurious suppression when the correction itself can be
    // identified. Never remove a pre-existing or ambiguous forget marker.
    const duplicates = db.prepare(`SELECT n.id,n.content,n.updated_at,n.supersedes
      FROM memories n JOIN memories old ON old.id=n.supersedes
      WHERE n.status='active' AND n.invalidated=0 AND n.source='agent-correct'
      AND old.status='superseded' AND old.invalidated=0 AND n.kind=old.kind
      AND n.version=old.version+1 AND n.content=old.content
      AND EXISTS(SELECT 1 FROM suppression WHERE at=n.updated_at)`).all();
    let repaired = 0;
    if (duplicates.length) {
      const counts = new Map();
      for (const {content} of db.prepare('SELECT content FROM memories').iterate()) {
        const key = contentHash(content);
        counts.set(key,(counts.get(key) ?? 0)+1);
      }
      for (const r of duplicates) {
        const key = contentHash(r.content);
        if (counts.get(key)!==2) continue;
        repaired += db.prepare('DELETE FROM suppression WHERE hash=? AND at=?').run(key,r.updated_at).changes;
      }
    }
    db.exec('COMMIT');
    return {linked:historical.length, invalid, repaired};
  } catch (e) { db.exec('ROLLBACK'); throw e; }
}
