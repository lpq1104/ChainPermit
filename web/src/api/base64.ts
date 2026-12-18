// 契约 A6：证据内容使用严格标准 base64；空串代表零字节文件，省略字段表示缺文件。
// 解码上限 5 MiB，超限 413/PAYLOAD_TOO_LARGE。mock 与页面预检共用同一份校验，避免规则漂移。

import { ApiError } from './types'

export const MAX_EVIDENCE_BYTES = 5 * 1024 * 1024
// 恰好 5 MiB 内容的 base64 字符数上限；先按长度拒绝，避免为超限输入分配大缓冲区。
const MAX_BASE64_CHARS = Math.ceil(MAX_EVIDENCE_BYTES / 3) * 4
const BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/

function payloadTooLarge(): never {
  throw new ApiError({
    code: 'PAYLOAD_TOO_LARGE',
    message: `证据内容超过 5 MiB 上限（${MAX_EVIDENCE_BYTES} 字节）`,
    httpStatus: 413,
  })
}

/** 严格标准 base64 解码：不接受 URL-safe 字符、空白、缺失填充或超限内容。 */
export function decodeStrictBase64(input: string): Uint8Array {
  if (input.length > MAX_BASE64_CHARS) payloadTooLarge()
  if (!BASE64_RE.test(input)) {
    throw new ApiError({ code: 'INVALID_ARGUMENT', message: 'contentBase64 不是严格标准 base64', httpStatus: 400 })
  }
  const binary = atob(input)
  if (binary.length > MAX_EVIDENCE_BYTES) payloadTooLarge()
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
  return bytes
}
