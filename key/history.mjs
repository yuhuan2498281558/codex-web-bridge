import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { bad } from '../http.mjs';

const notFound = () => bad(404, '找不到这条对话。', 'thread_missing');
const threadView = row => ({
  id: row.id, title: row.title, updatedAt: Math.floor(row.updated / 1000), archived: Boolean(row.archived),
  model: row.model, ready: true, write: false, download: false, isFork: false,
});
const turnView = row => ({
  id: row.id, status: row.state, model: row.model, error: row.error || undefined,
  messages: [
    { id: row.id + '-u', role: 'user', text: row.prompt },
    ...(row.answer ? [{ id: row.id + '-a', role: 'assistant', text: row.answer }] : []),
  ],
});
function number(value, fallback) {
  if (value == null) return fallback;
  if (!/^[0-9]{1,15}$/.test(value)) throw bad(400, '分页位置无效。');
  return Number(value);
}

export function requestFingerprint(id, { text, model, restore }) {
  return createHash('sha256').update(JSON.stringify([id ?? null, text, model ?? null, Boolean(restore)])).digest('hex');
}

// The HTTP layer supplies owner from its session. All user-facing read and
// mutation paths include that owner, including lookup by a known thread ID.
export class History {
  #db;
  constructor(path) {
    const db = this.#db = new DatabaseSync(path);
    db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=1000; PRAGMA locking_mode=EXCLUSIVE; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;');
    db.exec('CREATE TABLE IF NOT EXISTS threads (' +
      'owner TEXT NOT NULL, id TEXT NOT NULL, title TEXT NOT NULL, model TEXT NOT NULL, updated INTEGER NOT NULL,' +
      'archived INTEGER NOT NULL DEFAULT 0 CHECK(archived IN (0,1)), PRIMARY KEY(owner,id));' +
      'CREATE TABLE IF NOT EXISTS turns (' +
      'n INTEGER PRIMARY KEY, owner TEXT NOT NULL, thread TEXT NOT NULL, id TEXT NOT NULL, ' +
      'request TEXT NOT NULL, fingerprint TEXT NOT NULL, prompt TEXT NOT NULL, answer TEXT NOT NULL DEFAULT \'\', ' +
      'model TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN (\'inProgress\',\'completed\',\'failed\',\'interrupted\')), ' +
      'error TEXT, started INTEGER NOT NULL, finished INTEGER, FOREIGN KEY(owner,thread) REFERENCES threads(owner,id), ' +
      'UNIQUE(owner,id), UNIQUE(owner,request));' +
      'CREATE INDEX IF NOT EXISTS thread_list ON threads(owner,archived,updated DESC);' +
      'CREATE INDEX IF NOT EXISTS turn_list ON turns(owner,thread,n DESC);' +
      'CREATE UNIQUE INDEX IF NOT EXISTS one_active_turn ON turns(owner) WHERE state=\'inProgress\';');
    // A previous process may have exited while streaming. Never replay those
    // prompts or count a partial reply as completed model context.
    db.prepare("UPDATE turns SET state='interrupted',error=?,finished=? WHERE state='inProgress'")
      .run('桥接已重启，这一轮已中断。请先确认用量，再决定是否重新发送。', Date.now());
  }

  close() { this.#db.close(); }

  #atomic(fn) {
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.#db.exec('COMMIT');
      return result;
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  get(owner, id) {
    const row = this.#db.prepare('SELECT id,title,updated,model,archived FROM threads WHERE owner=? AND id=?').get(owner, id);
    if (!row) throw notFound();
    return threadView(row);
  }

  counts(owner) {
    const row = this.#db.prepare('SELECT count(*) AS total,coalesce(sum(archived),0) AS archived FROM threads WHERE owner=?').get(owner);
    return { active: row.total - row.archived, archived: row.archived };
  }

  list(owner, { archived, search, cursor }) {
    const args = [owner, archived ? 1 : 0, search || ''];
    const where = ' FROM threads WHERE owner=? AND archived=? AND instr(lower(title),lower(?))>0';
    const start = number(cursor, 0);
    const { total } = this.#db.prepare('SELECT count(*) AS total' + where).get(...args);
    const rows = this.#db.prepare('SELECT id,title,model,updated,archived' + where +
      ' ORDER BY updated DESC,rowid DESC LIMIT 35 OFFSET ?').all(...args, start);
    return { total, threads: rows.map(threadView), cursor: start + rows.length < total ? String(start + rows.length) : null };
  }

  request(owner, requestId, fingerprint) {
    const prior = this.#db.prepare('SELECT id,thread,model,fingerprint FROM turns WHERE owner=? AND request=?').get(owner, requestId);
    if (!prior) return null;
    if (prior.fingerprint !== fingerprint) throw bad(409, '发送编号与原消息不一致，请刷新对话。', 'request_conflict');
    return { id: prior.thread, turnId: prior.id, model: prior.model, duplicate: true };
  }

  open(owner, thread, { requestId, text, restore }, fingerprint, model) {
    return this.#atomic(() => {
      const prior = this.request(owner, requestId, fingerprint);
      if (prior) return prior;
      const id = thread || randomUUID(), turnId = randomUUID(), now = Date.now();
      if (this.#db.prepare("SELECT 1 FROM turns WHERE owner=? AND state='inProgress'").get(owner)) {
        throw bad(409, '这把 Key 还有一条对话在运行，请先等待或停止它。', 'bridge_busy');
      }
      if (thread) {
        const current = this.get(owner, thread);
        if (current.archived && restore !== true) throw bad(409, '请先恢复归档后继续。', 'archived');
        this.#db.prepare('UPDATE threads SET archived=0,updated=?,model=? WHERE owner=? AND id=?')
          .run(now, model, owner, id);
      } else {
        const title = Array.from(text.trim().replace(/\s+/g, ' ')).slice(0, 80).join('');
        this.#db.prepare('INSERT INTO threads(owner,id,title,model,updated) VALUES (?,?,?,?,?)')
          .run(owner, id, title, model, now);
      }
      this.#db.prepare("INSERT INTO turns(owner,thread,id,request,fingerprint,prompt,model,state,started) VALUES (?,?,?,?,?,?,?,'inProgress',?)")
        .run(owner, id, turnId, requestId, fingerprint, text, model, now);
      return { id, turnId, model };
    });
  }

  edit(owner, id, changes) {
    const current = this.get(owner, id);
    const title = changes.title === undefined ? current.title : changes.title;
    const archived = changes.archived === undefined ? current.archived : changes.archived;
    if (typeof archived !== 'boolean' || typeof title !== 'string' || !title.trim() || Array.from(title).length > 100) {
      throw bad(400, '标题应为 1 到 100 个字，归档状态需有效。');
    }
    if (archived && this.#db.prepare("SELECT 1 FROM turns WHERE owner=? AND thread=? AND state='inProgress'").get(owner, id)) {
      throw bad(409, '请等待当前回复完成后再归档。');
    }
    this.#db.prepare('UPDATE threads SET title=?,archived=?,updated=? WHERE owner=? AND id=?')
      .run(title.trim().replace(/\s+/g, ' '), archived ? 1 : 0, Date.now(), owner, id);
    return this.get(owner, id);
  }

  save(owner, id, turnId, answer, state, error = null) {
    const now = Date.now();
    const result = this.#db.prepare("UPDATE turns SET answer=?,state=?,error=?,finished=? WHERE owner=? AND thread=? AND id=? AND state='inProgress'")
      .run(answer, state, error, state === 'inProgress' ? null : now, owner, id, turnId);
    if (result.changes && state !== 'inProgress') {
      this.#db.prepare('UPDATE threads SET updated=? WHERE owner=? AND id=?').run(now, owner, id);
    }
    return Boolean(result.changes);
  }

  history(owner, { id, cursor, compact }) {
    const thread = this.get(owner, id);
    const limit = compact ? 2 : 20;
    const rows = this.#db.prepare('SELECT n,id,prompt,answer,model,state,error FROM turns ' +
      'WHERE owner=? AND thread=? AND n<? ORDER BY n DESC LIMIT ?')
      .all(owner, id, number(cursor, Number.MAX_SAFE_INTEGER), limit + 1);
    const more = rows.length > limit;
    if (more) rows.pop();
    const running = !cursor && rows[0]?.state === 'inProgress';
    const next = more ? String(rows.at(-1).n) : null;
    return { ...(compact ? {} : { thread, cursor: next }), turns: rows.reverse().map(turnView), running,
      desktopRunning: false, desktopAttached: false };
  }

  context(owner, id) {
    this.get(owner, id);
    const rows = this.#db.prepare("SELECT prompt,answer FROM turns WHERE owner=? AND thread=? AND state='completed' ORDER BY n DESC LIMIT 64")
      .iterate(owner, id);
    const keep = [];
    let remaining = 96_000;
    for (const row of rows) {
      remaining -= row.prompt.length + row.answer.length;
      if (remaining < 0) break;
      keep.push(row);
    }
    return keep.reverse();
  }
}
