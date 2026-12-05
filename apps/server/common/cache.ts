import { Cache } from '@seepine/cache'
import { BunRedisAdapter } from '@seepine/cache/adapt/bun'
import { FileAdapter } from '@seepine/cache/adapt/file'
import { config } from './config'
import { isMemoryUrl, isRedisUrl } from './utils/is'
import { resolvePath } from './utils/path'

// CACHE_URL 为空或 memory / memory:// 时走内存缓存，为 redis/valkey 连接串时走 Redis，其他值视为文件缓存目录
const createAdapter = () => {
  const { cacheUrl } = config
  if (!cacheUrl || isMemoryUrl(cacheUrl)) {
    return undefined
  }
  if (isRedisUrl(cacheUrl)) {
    return new BunRedisAdapter(cacheUrl)
  }
  return new FileAdapter(resolvePath(cacheUrl))
}

export const cache = new Cache({
  adapter: createAdapter(),
  // 限流等锁上限仅 300ms，默认 100ms 轮询会让同 key 并发大量误杀（实测 20 并发只放行 4 个）；
  // 10ms 下单次等锁最多 30 次 setnx，有界。不调 lockWatchDogSeconds 以免影响长临界区
  lockAcquireIntervalMs: 10,
})
