/**
 * 来源资料各自记载时刻（含本地偏移或 UTC），统一折算为毫秒值比较先后；
 * 原始字符串保留在记录里，便于追溯回执依据。
 */
export function toMillis(value) {
  if (value instanceof Date) {
    return value.getTime();
  }
  if (typeof value === 'number') {
    return value;
  }
  if (typeof value !== 'string' || value.length === 0) {
    throw new TypeError('时刻必须是 Date、毫秒数或 ISO 字符串');
  }
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) {
    throw new TypeError('无法解析的时刻：' + value);
  }
  return ms;
}
