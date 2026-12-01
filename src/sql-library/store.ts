import { isDeepStrictEqual } from "node:util";
import { AppError } from "../errors.js";
import { ScopedJsonStore } from "../storage/scoped-json.js";
import { assertRevision, newRevision, recordFields } from "../storage/revisions.js";
import { SqlDraft, SqlLastRun, SqlLibraryId, type SqlItem } from "./types.js";

const record = SqlDraft.extend({ id: SqlLibraryId, ...recordFields, lastRun: SqlLastRun.optional() });
export const SQL_LIBRARY_LIMITS = { max_items: 200, sql_chars: 30_000 };
const summary = ({ sql, ...item }: SqlItem) => ({ ...item, sqlPreview: sql.slice(0, 200) });
const normalize = (value: string) => value.normalize("NFKC").toLowerCase();
type ValidateSql = (sql: string) => void;

export class SqlLibraryStore {
  private readonly records: ScopedJsonStore<SqlItem>;
  constructor(root: string) {
    this.records = new ScopedJsonStore(root, /^sql_[a-f0-9]{20}$/, "SQL library item", record);
  }

  list(scope: string, search = "", group?: string) {
    const records = this.records.list(scope);
    const query = normalize(search.trim());
    const groups = [...new Set(records.map(entry => entry.group))].sort((a, b) => a.localeCompare(b));
    const items = records.filter(entry => (group === undefined || entry.group === group) &&
      [entry.name, entry.description].some(value => normalize(value).includes(query)))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id)).map(summary);
    return { items, groups, limits: SQL_LIBRARY_LIMITS };
  }

  get(scope: string, id: string): SqlItem {
    const entry = this.records.get(scope, id);
    if (!entry) throw new AppError("NOT_FOUND", "SQL 条目不存在。");
    return entry;
  }

  create(scope: string, draft: unknown, validate: ValidateSql) {
    return this.save(scope, SqlDraft.parse(draft), validate);
  }

  update(scope: string, id: string, draft: unknown, baseRevision: string, validate: ValidateSql) {
    const previous = this.get(scope, id);
    assertRevision(previous, baseRevision);
    return this.save(scope, { ...SqlDraft.parse(draft), source: previous.source }, validate, previous);
  }

  delete(scope: string, id: string, baseRevision: string) {
    const previous = this.get(scope, id);
    assertRevision(previous, baseRevision);
    this.records.remove(scope, id);
    return previous;
  }

  recordRun(scope: string, executed: SqlItem, lastRun: SqlLastRun): void {
    const current = this.records.get(scope, executed.id);
    // Deletion or a SQL edit during execution must not resurrect or annotate a different query.
    if (!current || current.revision !== executed.revision || current.sql !== executed.sql || (current.lastRun && current.lastRun.at > lastRun.at)) return;
    this.records.write(scope, current.id, { ...current, lastRun });
  }

  private save(scope: string, value: SqlDraft, validate: ValidateSql, previous?: SqlItem) {
    const sqlChanged = previous?.sql !== value.sql;
    if (previous && isDeepStrictEqual({ ...SqlDraft.parse(previous), source: previous.source }, value)) return previous;
    if (sqlChanged) validate(value.sql);
    const entries = this.records.list(scope);
    const duplicate = entries.find(entry => entry.id !== previous?.id && entry.sql === value.sql);
    if (duplicate) throw new AppError("INVALID_INPUT", "相同 SQL 已存在。", { item: summary(duplicate) });
    if (!previous && entries.length >= SQL_LIBRARY_LIMITS.max_items) throw new AppError("INVALID_INPUT", "每个连接最多保存 200 条 SQL。");
    const entry = { ...value, ...newRevision("sql_", previous), lastRun: sqlChanged ? undefined : previous?.lastRun };
    this.records.write(scope, entry.id, entry);
    return entry;
  }
}
