import {
  RateLimitError,
  type RateLimitOptions,
  rateLimit as rateLimitHelper,
} from '@pika/rate-limit'
import { HttpError } from '@pika/elysia-plugins'
import { cache } from './cache'
import { log } from './log'

/**
 * 多窗口限流便捷版本（已绑定 server cache，将 `RateLimitError` 转换为 `HttpError`）。
 *
 * @example
 * ```ts
 * await rateLimit({ second: 10, minute: 20, hour: 50, day: 100 }, `send_code:${requestIp}`)
 * ```
 */
export const rateLimit = async (opts: RateLimitOptions, key: string): Promise<void> => {
  try {
    await rateLimitHelper(cache, opts, key)
  } catch (e) {
    if (e instanceof RateLimitError) {
      // 超限与锁获取失败对外都是 429，但锁失败需要记录原因，避免把缓存故障误判为业务超限
      if (e.cause) {
        log.warn({ error: e.cause }, '[rate-limit] lock acquire failed, treated as limited')
      }
      throw new HttpError(e.message, e.status, e.detail)
    }
    throw e
  }
}
