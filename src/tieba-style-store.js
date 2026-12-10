import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

export const TIEBA_FORUMS = ['抗压背锅', '孙笑川'];
export const STYLE_VERSION = 2;
const hash = value => createHash('sha256').update(value).digest('hex');
export class TiebaStyleStore {
  constructor({ databaseFilePath, now = Date.now }) {
    this.file = databaseFilePath; this.now = now;
  }
  open() {
    if (this.db) return this.db;
    mkdirSync(path.dirname(this.file), { recursive: true });
    this.db = new DatabaseSync(this.file);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS tieba_state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS tieba_threads (
        id TEXT PRIMARY KEY, forum TEXT NOT NULL, title TEXT NOT NULL, lane TEXT NOT NULL,
        replies INTEGER NOT NULL DEFAULT 0, page INTEGER NOT NULL DEFAULT 1,
        due INTEGER NOT NULL DEFAULT 0, fetched INTEGER NOT NULL DEFAULT 0,
        coverage TEXT NOT NULL DEFAULT 'queued', failures INTEGER NOT NULL DEFAULT 0, error TEXT NOT NULL DEFAULT '',
        partial_seen INTEGER NOT NULL DEFAULT 0);
      CREATE INDEX IF NOT EXISTS tieba_thread_due ON tieba_threads(forum,lane,due);
      CREATE TABLE IF NOT EXISTS tieba_comments (
        id TEXT PRIMARY KEY, thread TEXT NOT NULL, forum TEXT NOT NULL, parent TEXT NOT NULL,
        context TEXT NOT NULL, text TEXT NOT NULL, digest TEXT NOT NULL, learned TEXT NOT NULL DEFAULT '',
        fetched INTEGER NOT NULL, context_known INTEGER NOT NULL DEFAULT 1);
      CREATE INDEX IF NOT EXISTS tieba_comment_thread ON tieba_comments(thread);
      CREATE TABLE IF NOT EXISTS tieba_cards (
        id TEXT PRIMARY KEY, comment TEXT NOT NULL, digest TEXT NOT NULL, forum TEXT NOT NULL,
        thread TEXT NOT NULL, body TEXT NOT NULL, created INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS tieba_card_forum ON tieba_cards(forum,created);
      CREATE INDEX IF NOT EXISTS tieba_card_comment ON tieba_cards(comment);
      CREATE TABLE IF NOT EXISTS tieba_terms (term TEXT PRIMARY KEY, body TEXT NOT NULL, updated INTEGER NOT NULL);
    `);
    if (!this.db.prepare('PRAGMA table_info(tieba_comments)').all().some(c => c.name === 'learning_version')) {
      this.db.exec('ALTER TABLE tieba_comments ADD COLUMN learning_version INTEGER NOT NULL DEFAULT 1');
    }
    return this.db;
  }
  transaction(fn) {
    const db = this.open(); db.exec('BEGIN IMMEDIATE');
    try { const result = fn(); db.exec('COMMIT'); return result; }
    catch (error) { db.exec('ROLLBACK'); throw error; }
  }
  state(key, fallback = {}) {
    const row = this.open().prepare('SELECT value FROM tieba_state WHERE key=?').get(key);
    return row ? JSON.parse(row.value) : fallback;
  }
  setState(key, value) {
    this.open().prepare('INSERT OR REPLACE INTO tieba_state VALUES (?,?)').run(key, JSON.stringify(value));
  }
  enqueue(forum, threads, lane) {
    if (!TIEBA_FORUMS.includes(forum)) throw new Error('unknown forum');
    const stmt = this.open().prepare(`INSERT INTO tieba_threads(id,forum,title,lane,replies,due) VALUES(?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET title=excluded.title,
      due=CASE WHEN excluded.replies<>tieba_threads.replies AND tieba_threads.coverage<>'queued'
        THEN MIN(tieba_threads.due,?) ELSE tieba_threads.due END, replies=excluded.replies`);
    this.transaction(() => {
      for (const t of threads) stmt.run(String(t.id), forum, String(t.title).slice(0,500), lane,
        Math.max(0, Number(t.replies) || 0), this.now(), this.now());
    });
  }
  nextThread(forum, lane) {
    return this.open().prepare(`SELECT * FROM tieba_threads WHERE forum=? AND lane=? AND due<=?
      ORDER BY due, fetched, id LIMIT 1`).get(forum, lane, this.now());
  }
  savePage(task, page) {
    if (page.forum !== task.forum || String(page.threadId) !== task.id
      || page.page !== task.page || !Array.isArray(page.comments)) throw new Error('tieba page identity mismatch');
    const now = this.now();
    return this.transaction(() => {
      let changed = 0;
      const stmt = this.db.prepare(`INSERT INTO tieba_comments(id,thread,forum,parent,context,text,digest,fetched,context_known)
        VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET parent=excluded.parent,
        context=excluded.context,text=excluded.text,digest=excluded.digest,fetched=excluded.fetched,context_known=excluded.context_known`);
      for (const c of page.comments) {
        if (!c.id || typeof c.text !== 'string' || !c.text.trim() || typeof c.context !== 'string') continue;
        const text = c.text.slice(0,2400), context = c.context.slice(0,2400);
        const digest = hash(JSON.stringify([c.parentId || '', context, text, c.contextKnown !== false]));
        const old = this.db.prepare('SELECT digest FROM tieba_comments WHERE id=?').get(String(c.id));
        if (old?.digest !== digest) {
          changed++;
          this.db.prepare('DELETE FROM tieba_cards WHERE comment=?').run(String(c.id));
        }
        stmt.run(String(c.id), task.id, task.forum, String(c.parentId || ''), context, text, digest, now, c.contextKnown === false ? 0 : 1);
      }
      const more = page.hasMore === true && !page.restricted;
      const partial = Boolean(page.incomplete || page.restricted || (task.page > 1 && task.partial_seen));
      const coverage = page.restricted ? 'restricted' : partial ? 'partial' : more ? 'paging' : 'public-pages';
      this.db.prepare(`UPDATE tieba_threads SET page=?,due=?,fetched=?,coverage=?,partial_seen=?,failures=0,error='' WHERE id=?`)
        .run(more ? task.page + 1 : 1, more ? now : now + 6 * 3600_000, now, coverage, partial ? 1 : 0, task.id);
      return changed;
    });
  }
  failThread(task, reason) {
    const attempts = task.failures + 1;
    this.open().prepare('UPDATE tieba_threads SET failures=?,error=?,due=? WHERE id=?')
      .run(attempts, String(reason).slice(0,300), this.now() + Math.min(24 * 3600_000, 600_000 * 2 ** Math.min(attempts,8)), task.id);
  }
  learningBatch(limit = 12) {
    // Separate the forums during extraction: otherwise the model repeatedly
    // picks the first forum's eight examples and silently discards the other.
    const pending = `context_known=1 AND (digest<>learned OR learning_version<${STYLE_VERSION})`;
    const next = this.state('learningNextForum',0);
    const forum = [TIEBA_FORUMS[next],TIEBA_FORUMS[1-next]].find(value => this.open()
      .prepare(`SELECT 1 FROM tieba_comments WHERE forum=? AND ${pending} LIMIT 1`).get(value));
    if (!forum) return [];
    // Revisit admitted legacy cards before expanding the library. Raw comments
    // and old cards remain available for audit/rollback; only v2 is served.
    return this.open().prepare(`WITH pending AS (SELECT *,
      EXISTS(SELECT 1 FROM tieba_cards WHERE comment=tieba_comments.id) AS revisit,
      ROW_NUMBER() OVER(PARTITION BY thread ORDER BY fetched,id) AS n
      FROM tieba_comments WHERE forum=? AND ${pending})
      SELECT * FROM pending ORDER BY revisit DESC,n,fetched,id LIMIT ?`).all(forum,limit);
  }
  saveLearning(batch, cards) {
    this.transaction(() => {
      const current = batch.filter(row => this.db.prepare('SELECT digest FROM tieba_comments WHERE id=?').get(row.id)?.digest === row.digest);
      for (const row of current) this.db.prepare("DELETE FROM tieba_cards WHERE comment=? AND json_extract(body,'$.schemaVersion')=?")
        .run(row.id,STYLE_VERSION);
      for (const c of cards) {
        const source = batch.find(row => row.id === c.commentId);
        if (!source) throw new Error('unknown learning evidence');
        if (!current.includes(source)) continue; // Edited while model calls were in flight.
        const id = hash(JSON.stringify([source.id, source.digest, STYLE_VERSION, c.mechanism])).slice(0,24);
        const body = { ...c, id, forum: source.forum, thread: source.thread,
          context: source.context, reply: source.text, url: `https://tieba.baidu.com/p/${source.thread}?pid=${source.id}` };
        this.db.prepare('INSERT OR REPLACE INTO tieba_cards VALUES(?,?,?,?,?,?,?)')
          .run(id, source.id, source.digest, source.forum, source.thread, JSON.stringify(body), this.now());
        for (const term of c.terms || []) this.db.prepare('INSERT OR REPLACE INTO tieba_terms VALUES(?,?,?)')
          .run(term.term, JSON.stringify({ ...term, exampleId:id }), this.now());
      }
      for (const row of current) this.db.prepare('UPDATE tieba_comments SET learned=?,learning_version=? WHERE id=? AND digest=?')
        .run(row.digest, STYLE_VERSION, row.id, row.digest);
      if (batch.length) this.setState('learningNextForum',1-TIEBA_FORUMS.indexOf(batch[0].forum));
    });
  }
  candidates(limit = 64) {
    // Balanced audit/API examples only. Runtime recall uses catalogue().
    return this.open().prepare(`WITH ranked AS (SELECT *,ROW_NUMBER() OVER(PARTITION BY thread ORDER BY created DESC,id) AS n
      FROM tieba_cards WHERE json_extract(body,'$.schemaVersion')=${STYLE_VERSION}
        AND digest=(SELECT digest FROM tieba_comments WHERE id=comment)),
      balanced AS (SELECT *,ROW_NUMBER() OVER(PARTITION BY forum ORDER BY n,created DESC,id) AS f FROM ranked)
      SELECT body FROM balanced ORDER BY f,forum LIMIT ?`).all(limit).map(r => JSON.parse(r.body));
  }
  catalogue() {
    // Full reviewed library, stable ordering for model prompt caching. No
    // recency/topic/keyword gate can hide an older reply mechanism.
    return this.open().prepare(`SELECT body FROM tieba_cards WHERE json_extract(body,'$.schemaVersion')=?
      AND digest=(SELECT digest FROM tieba_comments WHERE id=comment) ORDER BY id`)
      .all(STYLE_VERSION).map(r => JSON.parse(r.body));
  }
  vocabulary(limit = 30) {
    return this.open().prepare(`SELECT t.term,t.body,COUNT(DISTINCT c.thread) threads,
      COUNT(DISTINCT c.text) distinctReplies,COUNT(*) occurrences
      FROM tieba_terms t JOIN tieba_comments c ON instr(c.text,t.term)>0
      WHERE EXISTS(SELECT 1 FROM tieba_cards k WHERE k.id=json_extract(t.body,'$.exampleId')
        AND json_extract(k.body,'$.schemaVersion')=${STYLE_VERSION})
      GROUP BY t.term ORDER BY threads DESC,distinctReplies DESC,t.updated DESC LIMIT ?`)
      .all(limit).map(({body,...row}) => ({ ...JSON.parse(body), ...row, countType:'literal substring occurrences',
        recurrent:row.threads >= 3 && row.distinctReplies >= 3 }));
  }
  recordApplication(trace) {
    const date = new Date(this.now() + 8 * 3600_000).toISOString().slice(0, 10);
    const previous = this.state('application', {});
    const report = previous.date === date ? previous : { date, turns: 0, states: {}, selected: 0, injected: 0, reviews: {}, reviewedUsed: 0 };
    report.turns++;
    report.states[trace.status] = (report.states[trace.status] || 0) + 1;
    if (trace.selectedId) report.selected++;
    if (trace.injectedSources?.length) report.injected++;
    if (trace.reviewedUsed === true) report.reviewedUsed = (report.reviewedUsed || 0) + 1;
    if (trace.review) report.reviews[trace.review] = (report.reviews[trace.review] || 0) + 1;
    report.last = { at: this.now(), status: trace.status, selectedId: trace.selectedId,
      injectedSources: trace.injectedSources, review: trace.review, reviewedUsed: trace.reviewedUsed };
    this.setState('application', report);
  }
  status() {
    const db = this.open();
    return { forums:TIEBA_FORUMS.map(forum => ({ forum,
      ...db.prepare(`SELECT COUNT(*) threads,SUM(fetched>0) fetched,SUM(failures>0) failed,
        SUM(coverage IN ('partial','restricted')) incomplete FROM tieba_threads WHERE forum=?`).get(forum),
      ...db.prepare(`SELECT COUNT(*) comments,
        SUM((digest<>learned OR learning_version<${STYLE_VERSION}) AND context_known=1) pending,
        SUM(digest=learned AND learning_version<${STYLE_VERSION} AND context_known=1) relearningPending,
        SUM(context_known=0) unresolved FROM tieba_comments WHERE forum=?`).get(forum),
      cards:db.prepare("SELECT COUNT(*) n FROM tieba_cards WHERE forum=? AND json_extract(body,'$.schemaVersion')=?").get(forum,STYLE_VERSION).n,
      legacyPending:db.prepare(`SELECT COUNT(*) n FROM tieba_comments WHERE forum=? AND context_known=1
        AND learning_version<? AND EXISTS(SELECT 1 FROM tieba_cards WHERE comment=tieba_comments.id)`).get(forum,STYLE_VERSION).n,
      cursors:this.state(`crawl:${forum}`),
    })), styleVersion:STYLE_VERSION, application:this.state('application'), lastRun:this.state('lastRun'), learning:this.state('learning'), coverage:'observed public replies; not full-forum coverage' };
  }
  close() { this.db?.close(); this.db = null; }
}
