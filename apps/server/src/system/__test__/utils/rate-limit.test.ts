import { describe, expect, test } from 'bun:test'
import { Cache, CacheAdapter } from '@seepine/cache'
import { getRateLimitTimes, RateLimitError, rateLimit, type RateLimitCache } from '@pika/rate-limit'

/** 模拟 Redis：读写都有真实异步 IO 延迟，用于暴露「读 → 改 → 写」的并发窗口 */
class SlowAdapter extends CacheAdapter {
  private store = new Map<string, unknown>()

  async set<T>(key: string, value: T) {
    await Bun.sleep(1)
    this.store.set(key, value)
  }

  async setnx<T>(key: string, value: T) {
    await Bun.sleep(1)
    // 检查与写入之间不能有 await，才能模拟 Redis SET NX 的原子性
    if (this.store.has(key)) {
      throw new Error('key exists')
    }
    this.store.set(key, value)
  }

  async get<T>(key: string): Promise<T | undefined> {
    await Bun.sleep(1)
    return this.store.get(key) as T | undefined
  }

  async del(key: string) {
    await Bun.sleep(1)
    this.store.delete(key)
  }

  async expire() {}

  async clear() {
    this.store.clear()
  }

  async close() {}
}

const createCache = () => new Cache({ adapter: new SlowAdapter(), lockAcquireIntervalMs: 1 })

describe('rateLimit 并发计数', () => {
  test('并发请求不会因丢计数绕过限流', async () => {
    const cache = createCache()
    // 12 个并发在 300ms 等锁上限内可串行完成（实测约 60ms），留余量避免 CI 抖动误判
    const results = await Promise.allSettled(
      Array.from({ length: 12 }, () => rateLimit(cache, { minute10: 5 }, 'concurrent')),
    )
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(5)
    expect(results.filter((r) => r.status === 'rejected')).toHaveLength(7)
  })

  test('getRateLimitTimes 并发累计不丢失', async () => {
    const cache = createCache()
    const counts = await Promise.all(
      Array.from({ length: 10 }, () => getRateLimitTimes(cache, 'times', 60)),
    )
    expect([...counts].sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
  })
})

describe('rateLimit 降级与兜底', () => {
  test('未提供 lock 时按无锁计数', async () => {
    const store = new Map<string, unknown>()
    const cache: RateLimitCache = {
      get: async <T>(key: string) => store.get(key) as T | undefined,
      set: async (key, value) => {
        store.set(key, value)
      },
    }
    await expect(rateLimit(cache, { minute: 1 }, 'no-lock')).resolves.toBeUndefined()
    await expect(rateLimit(cache, { minute: 1 }, 'no-lock')).rejects.toThrow(RateLimitError)
  })

  test('锁获取失败按超限处理', async () => {
    const cache: RateLimitCache = {
      get: async () => undefined,
      set: async () => undefined,
      lock: () => {
        throw new Error('lock acquire failed')
      },
    }
    await expect(
      rateLimit(cache, { minute: 10, errorMessage: 'RATE_LIMITED' }, 'locked'),
    ).rejects.toThrow('RATE_LIMITED')
  })

  test('等锁超时按超限处理', async () => {
    // 内存模式同样走 Cache.lock，手动持锁让后续请求排队超过默认 300ms 上限
    const cache = new Cache()
    let release!: () => void
    const gate = new Promise<void>((resolve) => (release = resolve))
    const holding = cache.lock('rate-limit:locked', () => gate)
    await Bun.sleep(10)

    await expect(
      rateLimit(cache, { minute: 10, errorMessage: 'RATE_LIMITED' }, 'locked'),
    ).rejects.toThrow('RATE_LIMITED')

    release()
    await holding
  })

  test('lockTimeoutSeconds 可自定义等锁上限', async () => {
    const cache = new Cache()
    let release!: () => void
    const gate = new Promise<void>((resolve) => (release = resolve))
    const holding = cache.lock('rate-limit:custom', () => gate)
    await Bun.sleep(10)

    const start = Date.now()
    await expect(
      rateLimit(cache, { minute: 10, lockTimeoutSeconds: 0.05 }, 'custom'),
    ).rejects.toThrow(RateLimitError)
    // 明显快于默认 300ms 上限，说明自定义值生效
    expect(Date.now() - start).toBeLessThan(250)

    release()
    await holding
  })

  test('lockTimeoutSeconds 为负数时抛错', async () => {
    const cache = createCache()
    await expect(rateLimit(cache, { minute: 10, lockTimeoutSeconds: -1 }, 'bad')).rejects.toThrow(
      "rateLimit: 'lockTimeoutSeconds' must be >= 0, got -1",
    )
  })

  test('多窗口组合命中后拒绝并释放锁', async () => {
    const cache = createCache()
    const opts = { second: 5, minute: 2 }
    await rateLimit(cache, opts, 'multi')
    await rateLimit(cache, opts, 'multi')
    // 第 3、4 次：second 未超，minute 超过 2，逐窗口检查在 minute 处拒绝
    await expect(rateLimit(cache, opts, 'multi')).rejects.toThrow(RateLimitError)
    await expect(rateLimit(cache, opts, 'multi')).rejects.toThrow(RateLimitError)
    // 拒绝发生在 minute 窗口，但 second 已先计数（第 4 次累计为 4）
    const secondData = await cache.get<Record<number, number>>('rate-limit:multi:second')
    expect(Object.values(secondData ?? {}).reduce((sum, n) => sum + n, 0)).toBe(4)
    // 锁已释放：能立即重新获取，而非等到超时
    await expect(cache.lock('rate-limit:multi', () => 'acquired', 0.1)).resolves.toBe('acquired')
  })
})
