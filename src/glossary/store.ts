import { isDeepStrictEqual } from "node:util";
import { AppError } from "../errors.js";
import { ScopedJsonStore } from "../storage/scoped-json.js";
import { assertRevision, newRevision, recordFields } from "../storage/revisions.js";
import { matchGlossary, normalizeTerm } from "./match.js";
import { GlossaryDraft, GlossaryId, type GlossaryTerm } from "./types.js";

const record = GlossaryDraft.extend({ id: GlossaryId, ...recordFields });
export const GLOSSARY_LIMITS = { max_terms: 200, match_chars: 2_000 };
const aliases = (entry: GlossaryDraft) => [entry.term, ...entry.synonyms].map(normalizeTerm);

export class GlossaryStore {
  private readonly records: ScopedJsonStore<GlossaryTerm>;
  constructor(root: string) {
    this.records = new ScopedJsonStore(root, /^trm_[a-f0-9]{20}$/, "glossary term", record);
  }

  list(scope: string, search = ""): GlossaryTerm[] {
    const needle = normalizeTerm(search.trim());
    return this.records.list(scope).filter(entry => aliases(entry).some(word => word.includes(needle)))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id));
  }

  get(scope: string, id: string): GlossaryTerm {
    const entry = this.records.get(scope, id);
    if (!entry) throw new AppError("NOT_FOUND", "术语不存在。");
    return entry;
  }

  match(scope: string, text: string) {
    return matchGlossary(text, this.records.list(scope));
  }

  create(scope: string, draft: unknown) { return this.save(scope, draft); }

  update(scope: string, id: string, draft: unknown, baseRevision: string) {
    const previous = this.get(scope, id);
    assertRevision(previous, baseRevision);
    return this.save(scope, draft, previous);
  }

  delete(scope: string, id: string, baseRevision: string) {
    const previous = this.get(scope, id);
    assertRevision(previous, baseRevision);
    this.records.remove(scope, id);
    return previous;
  }

  private save(scope: string, draft: unknown, previous?: GlossaryTerm) {
    const value = GlossaryDraft.parse(draft);
    if (previous && isDeepStrictEqual({ ...GlossaryDraft.parse(previous), expression: previous.expression },
      { ...value, expression: value.expression })) return previous;
    const entries = this.records.list(scope);
    if (!previous && entries.length >= GLOSSARY_LIMITS.max_terms) throw new AppError("INVALID_INPUT", "每个连接最多保存 200 条术语。");
    const words = aliases(value), unique = new Set(words);
    if (words.some(word => [...word].length < 2)) throw new AppError("INVALID_INPUT", "术语名和同义词至少需要 2 个字符。");
    if (unique.size !== words.length) throw new AppError("INVALID_INPUT", `术语「${value.term}」的名称或同义词重复。`);
    const conflict = entries.find(entry => entry.id !== previous?.id && aliases(entry).some(word => unique.has(word)));
    if (conflict) throw new AppError("INVALID_INPUT", `名称或同义词与术语「${conflict.term}」重复。`, { id: conflict.id });
    const entry = { ...value, ...newRevision("trm_", previous) };
    this.records.write(scope, entry.id, entry);
    return entry;
  }
}
