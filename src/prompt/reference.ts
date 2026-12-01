export const asPromptJson = (value: unknown) => JSON.stringify(value).replace(/</g, "\\u003c");

/** Rough language-aware estimate. CJK is close to one token per character. */
export function estimateTokens(text: string): number {
  const cjk = text.match(/[\u2e80-\u303f\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\ufe30-\ufe4f\uff00-\uffef\uac00-\ud7af]/gu)?.length ?? 0;
  return Math.ceil(cjk + (Buffer.byteLength(text, "utf8") - cjk * 3) / 4);
}
