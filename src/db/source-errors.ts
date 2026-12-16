import { AppError } from "../errors.js";
import type { ConnectionConfig } from "./types.js";

const disconnected = new Set([
  "PROTOCOL_CONNECTION_LOST", "PROTOCOL_ENQUEUE_AFTER_FATAL_ERROR", "PROTOCOL_ENQUEUE_AFTER_QUIT",
  "PROTOCOL_PACKETS_OUT_OF_ORDER", "ECONNRESET", "ECONNREFUSED", "EPIPE", "ENOTCONN", "57P01", "57P02", "57P03",
]);

export function sourceConnectionLost(error: unknown): boolean {
  const e = error as { code?: string; fatal?: boolean; message?: string } | null;
  return Boolean(e && (e.fatal || e.code === "SESSION_UNAVAILABLE" || disconnected.has(e.code ?? "") ||
    /^08\d{3}$/.test(e.code ?? "") || /connection is in closed state|connection terminated(?: unexpectedly)?|client was closed|client has encountered a connection error/i.test(e.message ?? "")));
}

export function sourceError(error: unknown, unavailable?: string): AppError {
  if (unavailable || sourceConnectionLost(error)) return new AppError("SESSION_UNAVAILABLE", unavailable ?? "Database connection was lost. Reconnect before querying again.");
  if (error instanceof AppError) return error;
  const e = error as { code?: string; errno?: number; message?: string } | null;
  const message = e?.message ?? "Unknown source error";
  if (["PROTOCOL_SEQUENCE_TIMEOUT", "ER_QUERY_TIMEOUT", "ER_QUERY_INTERRUPTED", "57014"].includes(e?.code ?? "") || /query.*timed out|statement timeout|query timeout/i.test(message))
    return new AppError("QUERY_TIMEOUT", message);
  if (["ER_BAD_FIELD_ERROR", "ER_NO_SUCH_TABLE", "42703", "42P01"].includes(e?.code ?? "") || /unknown column|unknown table|unresolved column/i.test(message))
    return new AppError("SQL_FIELD_ERROR", message);
  if (["ER_PARSE_ERROR", "ER_SYNTAX_ERROR", "42601", "42883"].includes(e?.code ?? "") || /syntax error|no matching function/i.test(message))
    return new AppError("SQL_DIALECT_ERROR", message);
  if (["ER_DBACCESS_DENIED_ERROR", "ER_TABLEACCESS_DENIED_ERROR", "ER_COLUMNACCESS_DENIED_ERROR", "42501"].includes(e?.code ?? ""))
    return new AppError("SQL_SCOPE_VIOLATION", "Database privileges do not permit this operation");
  return new AppError("INTERNAL_ERROR", `Source operation failed: ${message}`);
}

export function sharedSourceError(error: unknown, config: ConnectionConfig, diagnose?: (code: string, message: string) => void): AppError {
  const normalized = sourceError(error);
  const fields = [`${config.host}:${config.port}`, config.host, String(config.port), config.user, config.ssl?.serverName, config.proxy?.host,
    ...config.ssh?.hops.flatMap(hop => [`${hop.host}:${hop.port}`, hop.host, String(hop.port), hop.username]) ?? []];
  const redact = (message: string, values: (string | undefined)[]) => [...new Set(values)]
    .filter((value): value is string => Boolean(value)).sort((a, b) => b.length - a.length)
    .reduce((text, value) => text.replace(new RegExp(value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi"), "[已隐藏]"), message);
  const secrets = [config.password, config.ssl?.ca, config.ssl?.cert, config.ssl?.key, ...config.ssh?.hops.flatMap(({ auth }) =>
    auth.method === "password" ? [auth.password] : [auth.privateKey, auth.passphrase]) ?? []];
  const message = redact(normalized.message, secrets);
  if (["ASSET_ACCESS_REVOKED", "ASSET_CHANGED", "SESSION_CLOSED"].includes(normalized.code)) return normalized;
  if (["CONNECTION_FAILED", "CONNECTION_TARGET_BLOCKED", "READONLY_UNVERIFIED", "SESSION_UNAVAILABLE",
    "SSH_HOST_KEY_UNPINNED", "SSH_HOST_KEY_MISMATCH", "INTERNAL_ERROR"].includes(normalized.code)) {
    if (message !== "资产连接异常，请联系管理员") {
      console.warn("shared source failure", { code: normalized.code, message });
      try { diagnose?.(normalized.code, message); } catch (error) { console.warn("shared source diagnostic could not be recorded", error); }
    }
    return new AppError(normalized.code === "SESSION_UNAVAILABLE" ? "SESSION_UNAVAILABLE" : "CONNECTION_FAILED", "资产连接异常，请联系管理员");
  }
  return new AppError(normalized.code, redact(message, fields));
}
