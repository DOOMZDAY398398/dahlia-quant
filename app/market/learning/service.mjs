import crypto from 'node:crypto';

/**
 * 经验教训与学习闭环模块（learning/rules.mjs + service.mjs + store.mjs）
 * 严格遵守规格说明硬规则：
 * 1. 至少 10 笔样本（sampleSize >= 10）才能下结论；
 * 2. 每周最多新增 2 条（MAX_WEEKLY_LESSONS = 2）；
 * 3. 证据类型严格限于 trades / backtest / research / journals / reviews；
 * 4. 最多保留 20 条有效规则（MAX_ACTIVE_LESSONS = 20）；
 * 5. 背后必须挂钩真实证据 ID，做到达莉娅说“上次 X 让我吃了亏”时有据可查。
 */

export const MIN_LESSON_SAMPLE_SIZE = 10;
export const MAX_WEEKLY_LESSONS = 2;
export const MAX_ACTIVE_LESSONS = 20;
export const ALLOWED_EVIDENCE_TYPES = new Set(['trades', 'backtest', 'research', 'journals', 'reviews']);

export class LearningService {
  constructor(db) {
    this.db = db;
  }

  addLesson({
    ruleText,
    category = 'execution',
    sampleSize,
    evidenceType,
    evidenceIds = [],
    nowIso = new Date().toISOString(),
  }) {
    if (!ruleText || typeof ruleText !== 'string' || !ruleText.trim()) {
      return { added: false, reason: 'empty_rule_text' };
    }
    if (!ALLOWED_EVIDENCE_TYPES.has(evidenceType)) {
      return { added: false, reason: `invalid_evidence_type:${evidenceType}` };
    }
    if (!Number.isInteger(sampleSize) || sampleSize < MIN_LESSON_SAMPLE_SIZE) {
      return {
        added: false,
        reason: `insufficient_sample_size:got_${sampleSize}_need_at_least_${MIN_LESSON_SAMPLE_SIZE}`,
      };
    }
    if (!Array.isArray(evidenceIds) || evidenceIds.length === 0) {
      return { added: false, reason: 'missing_evidence_ids' };
    }

    // 检查过去 7 天已新增的规则数量（每周最多 2 条）
    const sevenDaysAgoIso = new Date(new Date(nowIso).getTime() - 7 * 24 * 60 * 60 * 1000).toISOString();
    const recentCountRow = this.db
      .prepare('SELECT COUNT(*) AS cnt FROM market_lessons WHERE created_at >= ?')
      .get(sevenDaysAgoIso);
    if (Number(recentCountRow?.cnt || 0) >= MAX_WEEKLY_LESSONS) {
      return { added: false, reason: `weekly_quota_exceeded:max_${MAX_WEEKLY_LESSONS}_per_week` };
    }

    // 检查当前有效规则数量（最多 20 条）
    const activeCountRow = this.db
      .prepare("SELECT COUNT(*) AS cnt FROM market_lessons WHERE status = 'active'")
      .get();
    if (Number(activeCountRow?.cnt || 0) >= MAX_ACTIVE_LESSONS) {
      return { added: false, reason: `max_active_lessons_reached:max_${MAX_ACTIVE_LESSONS}` };
    }

    const id = `lsn_${crypto.randomUUID().slice(0, 12)}`;
    this.db
      .prepare(
        `INSERT INTO market_lessons
         (id, rule_text, category, sample_size, evidence_type, evidence_ids_json, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 'active', ?)`
      )
      .run(id, ruleText.trim(), category, sampleSize, evidenceType, JSON.stringify(evidenceIds), nowIso);

    return {
      added: true,
      id,
      ruleText: ruleText.trim(),
      category,
      sampleSize,
      evidenceType,
      evidenceIds,
    };
  }

  retireLesson(lessonId, nowIso = new Date().toISOString()) {
    this.db
      .prepare("UPDATE market_lessons SET status = 'retired', retired_at = ? WHERE id = ?")
      .run(nowIso, lessonId);
    return { retired: true, lessonId };
  }

  getActiveLessons() {
    return this.db
      .prepare("SELECT * FROM market_lessons WHERE status = 'active' ORDER BY created_at DESC LIMIT 20")
      .all()
      .map((r) => ({
        id: r.id,
        ruleText: r.rule_text,
        category: r.category,
        sampleSize: Number(r.sample_size),
        evidenceType: r.evidence_type,
        evidenceIds: JSON.parse(r.evidence_ids_json || '[]'),
        createdAt: r.created_at,
      }));
  }
}
