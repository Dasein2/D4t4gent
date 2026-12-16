import { AppError } from "../errors.js";
import type { ConnectionConfig } from "./types.js";

/** Validate against live discovery before any workspace probe or shared-asset publication. */
export function validateScopeSelection(config: ConnectionConfig, visible: string[]): void {
  const { analysisScopes, productionScopes } = config;
  if (!analysisScopes && !productionScopes) return;
  if (config.workspace)
    throw new AppError("INVALID_INPUT", "限定分析范围或按库保护时，请关闭数据库工作区，避免通过持久化对象跨范围读取。");
  if (analysisScopes?.some(name => !visible.includes(name)))
    throw new AppError("SQL_SCOPE_VIOLATION", "部分分析范围已不可见，请重新获取数据库列表");
  if (productionScopes?.some(name => !(analysisScopes ?? visible).includes(name)))
    throw new AppError("SQL_SCOPE_VIOLATION", "请选择分析范围内的生产库");
}
