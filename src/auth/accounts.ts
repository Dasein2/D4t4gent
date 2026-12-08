import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from "node:crypto";
import { closeSync, mkdirSync, openSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { AppError } from "../errors.js";

export const AccountName = z.string().trim().toLowerCase().regex(/^[a-z0-9][a-z0-9._-]{0,59}$/);
const Password = z.string().min(1).max(256);
export const LoginRequest = z.object({ username: AccountName, password: Password });
export const MIN_PASSWORD_LENGTH = 8;
export const NewPassword = Password.min(MIN_PASSWORD_LENGTH);
export const LOGIN_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const COOKIE_TOKEN = /^[A-Za-z0-9_-]{43}$/;
const LIMIT_WINDOW_MS = 60_000;

export interface AccountIdentity {
  username: string;
  role: "admin" | "user";
  ownerKey: string;
}

interface AccountRow { id: string; username: string; role: AccountIdentity["role"]; salt: string; hash: string }
const identity = (row: Pick<AccountRow, "id" | "username" | "role">): AccountIdentity => ({
  username: row.username, role: row.role,
  // This namespace cannot be constructed by legacy callerKey(), even with a custom caller header.
  ownerKey: `account/${row.id}`,
});
const tokenHash = (token: string) => createHash("sha256").update(token).digest("hex");
const passwordHash = (password: string, salt: string) => new Promise<Buffer>((resolve, reject) => {
  scrypt(password, salt, 32, { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 }, (err, key) =>
    err ? reject(err) : resolve(key));
});

export class AccountStore {
  private readonly db: DatabaseSync;
  private readonly attempts = new Map<string, { count: number; until: number }>();
  private closed = false;
  private inFlight = 0;
  private cleanupAt = 0;
  private readonly dummySalt = randomBytes(16).toString("hex");
  private readonly dummyHash = randomBytes(32);

  constructor(file: string) {
    mkdirSync(dirname(file), { recursive: true });
    closeSync(openSync(file, "a", 0o600));
    this.db = new DatabaseSync(file, { timeout: 5000 });
    try {
      this.db.exec(`
        PRAGMA foreign_keys = ON;
        CREATE TABLE IF NOT EXISTS accounts (
          id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE, role TEXT NOT NULL CHECK (role IN ('admin', 'user')),
          salt TEXT NOT NULL, hash TEXT NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS sessions (
          token_hash TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
          expires_at INTEGER NOT NULL
        ) STRICT;
        CREATE INDEX IF NOT EXISTS sessions_account ON sessions(account_id);
        CREATE INDEX IF NOT EXISTS sessions_expiry ON sessions(expires_at);
        CREATE TABLE IF NOT EXISTS account_groups (
          id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, description TEXT NOT NULL,
          is_system INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS account_group_members (
          group_id TEXT NOT NULL REFERENCES account_groups(id) ON DELETE CASCADE,
          account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
          PRIMARY KEY (group_id, account_id)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS asset_grants (
          asset_id TEXT NOT NULL, principal_type TEXT NOT NULL CHECK (principal_type IN ('account','group')),
          principal_id TEXT NOT NULL, granted_by TEXT NOT NULL, granted_at INTEGER NOT NULL,
          PRIMARY KEY (asset_id, principal_type, principal_id)
        ) STRICT;
        CREATE INDEX IF NOT EXISTS asset_grants_principal ON asset_grants(principal_type, principal_id);
        CREATE TABLE IF NOT EXISTS shared_asset_audit (
          id INTEGER PRIMARY KEY, at INTEGER NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL,
          asset_id TEXT NOT NULL, summary TEXT NOT NULL
        ) STRICT;
      `);
      const now = Date.now();
      this.db.prepare("INSERT OR IGNORE INTO account_groups VALUES ('all', '所有账号', '', 1, ?, ?)").run(now, now);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  close(): void { this.closed = true; this.db.close(); }

  hasAdmin(): boolean { return Boolean(this.db.prepare("SELECT 1 FROM accounts WHERE role = 'admin' LIMIT 1").get()); }

  /** Local operator only. An explicit reset preserves the account ID and revokes all logins. */
  async setPassword(rawName: string, rawPassword: string, mode: "bootstrap" | "add" | "reset", role: "admin" | "user" = "user"): Promise<void> {
    const username = AccountName.parse(rawName);
    const password = NewPassword.parse(rawPassword);
    const salt = randomBytes(16).toString("hex");
    const hash = (await passwordHash(password, salt)).toString("hex");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const current = this.db.prepare("SELECT id FROM accounts WHERE username = ?").get(username) as { id: string } | undefined;
      if (mode === "reset") {
        if (!current) throw new Error("Account not found; use add to create it");
        this.db.prepare("UPDATE accounts SET salt = ?, hash = ? WHERE id = ?").run(salt, hash, current.id);
        this.db.prepare("DELETE FROM sessions WHERE account_id = ?").run(current.id);
      } else if (mode === "add" || !this.hasAdmin()) {
        if (current) throw new Error("Account already exists; use reset to change its password");
        const accountRole = mode === "bootstrap" ? "admin" : role;
        this.db.prepare("INSERT INTO accounts VALUES (?, ?, ?, ?, ?)").run(randomUUID(), username, accountRole, salt, hash);
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  async login(username: string, password: string, peer: string): Promise<{ account: AccountIdentity; token: string }> {
    const now = Date.now();
    if (now >= this.cleanupAt) {
      for (const [key, attempt] of this.attempts) if (attempt.until <= now) this.attempts.delete(key);
      this.db.prepare("DELETE FROM sessions WHERE expires_at <= ?").run(now);
      this.cleanupAt = now + LIMIT_WINDOW_MS;
    }
    const attempt = this.attempts.get(peer);
    if (this.inFlight >= 4 || (!attempt && this.attempts.size >= 10_000) ||
      (attempt && attempt.until > now && attempt.count >= 10)) {
      throw new AppError("LOGIN_RATE_LIMITED", "Too many login attempts; try again in a minute");
    }
    this.attempts.set(peer, attempt && attempt.until > now ? { ...attempt, count: attempt.count + 1 } : { count: 1, until: now + LIMIT_WINDOW_MS });
    this.inFlight++;
    try {
      const lookup = this.db.prepare("SELECT * FROM accounts WHERE username = ?");
      const row = lookup.get(username) as unknown as AccountRow | undefined;
      const actual = await passwordHash(password, row?.salt ?? this.dummySalt);
      const matches = timingSafeEqual(actual, row ? Buffer.from(row.hash, "hex") : this.dummyHash);
      const token = randomBytes(32).toString("base64url");
      // Match the verified hash atomically so a concurrent password reset cannot issue a stale login.
      if (!matches || !row || !this.db.prepare(`
        INSERT INTO sessions SELECT ?, id, ? FROM accounts WHERE id = ? AND hash = ?
      `).run(tokenHash(token), Date.now() + LOGIN_TTL_MS, row.id, row.hash).changes) {
        throw new AppError("UNAUTHORIZED", "Invalid username or password");
      }
      return { account: identity(row), token };
    } finally { this.inFlight--; }
  }

  authenticate(token: string): AccountIdentity | undefined {
    if (this.closed || !COOKIE_TOKEN.test(token)) return undefined;
    const row = this.db.prepare(`
      SELECT accounts.id, username, role FROM sessions JOIN accounts ON accounts.id = account_id
      WHERE token_hash = ? AND expires_at > ?
    `).get(tokenHash(token), Date.now()) as Pick<AccountRow, "id" | "username" | "role"> | undefined;
    return row && identity(row);
  }

  logout(token: string): void {
    if (COOKIE_TOKEN.test(token)) this.db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(tokenHash(token));
  }

  /** List all accounts (admin only). Never returns password hashes. */
  listAccounts(): Array<{ id: string; username: string; role: AccountIdentity["role"]; createdSessions: number }> {
    const accounts = this.db.prepare("SELECT id, username, role FROM accounts ORDER BY role, username").all() as unknown as AccountRow[];
    return accounts.map(account => {
      const sessions = this.db.prepare("SELECT COUNT(*) as count FROM sessions WHERE account_id = ? AND expires_at > ?").get(account.id, Date.now()) as { count: number };
      return { id: account.id, username: account.username, role: account.role, createdSessions: sessions.count };
    });
  }

  /** Delete an account and all its sessions (admin only). */
  deleteAccount(username: string, actor?: string): void {
    this.transaction(() => {
      const account = this.db.prepare("SELECT id, role FROM accounts WHERE username = ?").get(username.toLowerCase()) as Pick<AccountRow, "id" | "role"> | undefined;
      if (!account) throw new AppError("NOT_FOUND", `Account "${username}" not found`);
      if (account.role === "admin") {
        const adminCount = (this.db.prepare("SELECT COUNT(*) as count FROM accounts WHERE role = 'admin'").get() as { count: number }).count;
        if (adminCount <= 1) throw new AppError("FORBIDDEN", "Cannot delete the last administrator account");
      }
      if (actor) {
        const assets = this.db.prepare(`SELECT DISTINCT asset_id FROM asset_grants
          WHERE (principal_type = 'account' AND principal_id = ?) OR (principal_type = 'group' AND principal_id IN
          (SELECT group_id FROM account_group_members WHERE account_id = ?))`).all(account.id, account.id);
        for (const asset of assets) this.auditAsset(actor, "account_deleted", String(asset.asset_id), { accountId: account.id });
      }
      this.db.prepare("DELETE FROM asset_grants WHERE principal_type = 'account' AND principal_id = ?").run(account.id);
      this.db.prepare("DELETE FROM accounts WHERE id = ?").run(account.id);
    });
  }

  private transaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  groups() {
    const groups = this.db.prepare("SELECT * FROM account_groups ORDER BY is_system DESC, name").all();
    const members = this.db.prepare("SELECT account_id FROM account_group_members WHERE group_id = ? ORDER BY account_id");
    return groups.map(group => ({
      id: String(group.id), name: String(group.name), description: String(group.description),
      created_at: Number(group.created_at), updated_at: Number(group.updated_at), is_system: Boolean(group.is_system),
      accountIds: members.all(String(group.id)).map(row => String(row.account_id)),
    }));
  }

  private group(id: string) {
    const row = this.db.prepare("SELECT * FROM account_groups WHERE id = ?").get(id);
    if (!row) throw new AppError("NOT_FOUND", "找不到该账号组");
    if (row.is_system) throw new AppError("FORBIDDEN", "系统账号组为只读");
    return row;
  }

  saveGroup(id: string | undefined, patch: { name?: string; description?: string }) {
    return this.transaction(() => {
      const old = id ? this.group(id) : undefined;
      const name = patch.name ?? String(old?.name ?? "");
      if (!name) throw new AppError("INVALID_INPUT", "请输入账号组名称");
      const groupId = id ?? randomUUID();
      if (this.db.prepare("SELECT 1 FROM account_groups WHERE name = ? AND id <> ?").get(name, groupId)) {
        throw new AppError("INVALID_INPUT", "账号组名称已存在");
      }
      const now = Date.now();
      this.db.prepare(`INSERT INTO account_groups VALUES (?, ?, ?, 0, ?, ?)
        ON CONFLICT(id) DO UPDATE SET name=excluded.name, description=excluded.description, updated_at=excluded.updated_at`)
        .run(groupId, name, patch.description ?? String(old?.description ?? ""), old?.created_at ?? now, now);
      return this.groups().find(group => group.id === groupId)!;
    });
  }

  deleteGroup(id: string, actor: string) {
    this.transaction(() => {
      this.group(id);
      const assets = this.db.prepare("SELECT asset_id FROM asset_grants WHERE principal_type = 'group' AND principal_id = ?").all(id);
      for (const asset of assets) this.auditAsset(actor, "group_deleted", String(asset.asset_id), { groupId: id });
      this.db.prepare("DELETE FROM asset_grants WHERE principal_type = 'group' AND principal_id = ?").run(id);
      this.db.prepare("DELETE FROM account_groups WHERE id = ?").run(id);
    });
  }

  setMembers(id: string, accountIds: string[], actor: string) {
    this.transaction(() => {
      this.group(id);
      for (const accountId of accountIds) {
        if (!this.db.prepare("SELECT 1 FROM accounts WHERE id = ?").get(accountId)) throw new AppError("INVALID_INPUT", "存在无效账号");
      }
      this.db.prepare("DELETE FROM account_group_members WHERE group_id = ?").run(id);
      const insert = this.db.prepare("INSERT INTO account_group_members VALUES (?, ?)");
      for (const accountId of new Set(accountIds)) insert.run(id, accountId);
      this.db.prepare("UPDATE account_groups SET updated_at = ? WHERE id = ?").run(Date.now(), id);
      const assets = this.db.prepare("SELECT asset_id FROM asset_grants WHERE principal_type = 'group' AND principal_id = ?").all(id);
      for (const asset of assets) this.auditAsset(actor, "group_members", String(asset.asset_id), { groupId: id, accountIds });
    });
  }

  grants(assetId: string) {
    const rows = this.db.prepare("SELECT principal_type, principal_id FROM asset_grants WHERE asset_id = ? ORDER BY principal_id").all(assetId);
    return {
      accounts: rows.filter(row => row.principal_type === "account").map(row => String(row.principal_id)),
      groups: rows.filter(row => row.principal_type === "group").map(row => String(row.principal_id)),
    };
  }

  setGrants(assetId: string, grants: ReturnType<AccountStore["grants"]>, actor: string) {
    this.transaction(() => {
      const previous = this.grants(assetId);
      this.deleteGrants(assetId);
      const insert = this.db.prepare("INSERT INTO asset_grants VALUES (?, ?, ?, ?, ?)");
      for (const [type, ids, lookup] of [
        ["account", grants.accounts, this.db.prepare("SELECT 1 FROM accounts WHERE id = ?")],
        ["group", grants.groups, this.db.prepare("SELECT 1 FROM account_groups WHERE id = ?")],
      ] as const) {
        for (const id of new Set(ids)) {
          if (!lookup.get(id)) throw new AppError("INVALID_INPUT", "存在无效授权对象");
          insert.run(assetId, type, id, actor, Date.now());
        }
      }
      this.auditAsset(actor, "grants_updated", assetId, { previous, ...grants });
    });
  }

  deleteGrants(assetId: string) {
    this.db.prepare("DELETE FROM asset_grants WHERE asset_id = ?").run(assetId);
  }

  canUseAsset(owner: string, assetId: string): boolean {
    if (!owner.startsWith("account/")) return false;
    return Boolean(this.db.prepare(`SELECT 1 FROM accounts a WHERE a.id = ? AND
      (a.role = 'admin' OR EXISTS (
        SELECT 1 FROM asset_grants g WHERE g.asset_id = ? AND (
          (g.principal_type = 'account' AND g.principal_id = a.id) OR
          (g.principal_type = 'group' AND (g.principal_id = 'all' OR g.principal_id IN
            (SELECT group_id FROM account_group_members WHERE account_id = a.id)))
        )
      ))`).get(owner.slice("account/".length), assetId));
  }

  auditAsset(actor: string, action: string, assetId: string, summary: Record<string, unknown>) {
    this.db.prepare("INSERT INTO shared_asset_audit (at, actor, action, asset_id, summary) VALUES (?, ?, ?, ?, ?)")
      .run(Date.now(), actor, action, assetId, JSON.stringify(summary));
  }

  assetAudit() {
    return this.db.prepare("SELECT at, actor, action, asset_id, summary FROM shared_asset_audit ORDER BY id DESC LIMIT 200").all()
      .map(row => ({ ...row, summary: JSON.parse(String(row.summary)) }));
  }
}
