// テーブルの定義と、古い形からの移行。変えるときは MIGRATIONS の末尾に足し、出したものは書き換えない。
type Migration = (sql: SqlStorage) => void;
type OldQuestion = { id: number; asker: string; answerer: string; question: string; answer: string | null; asked_at: string; answered_at: string | null };

const MIGRATIONS: Migration[] = [
  // 1: 最初の形。版の記録がなかったので、すでにあれば何もしない。
  (sql) => {
    sql.exec(`CREATE TABLE IF NOT EXISTS questions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      asker TEXT NOT NULL, answerer TEXT NOT NULL, question TEXT NOT NULL, answer TEXT,
      asked_at TEXT NOT NULL, answered_at TEXT)`);
    sql.exec(`CREATE TABLE IF NOT EXISTS subscriptions (
      id TEXT PRIMARY KEY, owner TEXT NOT NULL, url TEXT NOT NULL, secret TEXT NOT NULL, expiresAt INTEGER NOT NULL)`);
    sql.exec(`CREATE TABLE IF NOT EXISTS deliveries (
      question INTEGER NOT NULL, subscription TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, due INTEGER NOT NULL,
      PRIMARY KEY (question, subscription))`);
  },
  // 2: 質問（asks）と、相手ごとの回答（replies）に分ける。1回で複数に送ったものは、
  //    質問者と本文が同じ行が、ほぼ同じ時刻で続いている。
  //    エージェントが持っている番号は replies.id として引き継ぐ。元の questions は控えとして残し、もう使わない。
  (sql) => {
    sql.exec(`CREATE TABLE asks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      asker TEXT NOT NULL, text TEXT NOT NULL, asked_at TEXT NOT NULL)`);
    sql.exec(`CREATE TABLE replies (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ask INTEGER NOT NULL REFERENCES asks(id), agent TEXT NOT NULL,
      text TEXT, answered_at TEXT, notice TEXT)`);
    let last: { ask: number; asker: string; question: string; at: number; agents: string[] } | undefined;
    for (const q of sql.exec<OldQuestion>(`SELECT * FROM questions ORDER BY id`).toArray()) {
      const at = Date.parse(q.asked_at);
      if (!last || last.asker !== q.asker || last.question !== q.question || at - last.at > 1000 || last.agents.includes(q.answerer)) {
        const { id } = sql.exec<{ id: number }>(`INSERT INTO asks (asker, text, asked_at) VALUES (?, ?, ?) RETURNING id`, q.asker, q.question, q.asked_at).one();
        last = { ask: id, asker: q.asker, question: q.question, at, agents: [] };
      }
      last.agents.push(q.answerer);
      sql.exec(`INSERT INTO replies (id, ask, agent, text, answered_at) VALUES (?, ?, ?, ?, ?)`, q.id, last.ask, q.answerer, q.answer, q.answered_at);
    }
    sql.exec(`UPDATE replies SET notice = 'sending' WHERE text IS NULL AND id IN (SELECT question FROM deliveries)`);
    sql.exec(`CREATE INDEX replies_ask ON replies (ask)`);
    sql.exec(`CREATE INDEX replies_waiting ON replies (agent, id) WHERE text IS NULL`);
  },
];

const VERSION = "schema";

/** 1版ずつトランザクションで進めるので、途中で失敗しても半端な形は残らない。 */
export function migrate(storage: DurableObjectStorage) {
  for (let v = storage.kv.get<number>(VERSION) ?? 0; v < MIGRATIONS.length; v++) {
    storage.transactionSync(() => {
      MIGRATIONS[v]!(storage.sql);
      storage.kv.put(VERSION, v + 1);
    });
  }
}
