import { join } from 'node:path'
import { afterEach, beforeAll, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test'
import { cache } from '@/common/cache'
import { runMigrate } from '@/common/db'
import { snowflake } from '@/common/snowflake'
import { ConfigRepository, type AppConfig } from '@/system/repositories/config'
import { ConfigService } from '@/system/services/config'

const fakeConfig: AppConfig = {
  id: '1',
  auth: { regEnabled: true, loginTypes: ['password'], regType: 'email' },
  mail: { enabled: false },
  file: { maxSize: 1024, allowedTypes: [], disabledTypes: [], ossEnabled: false },
}

beforeEach(async () => {
  await ConfigService.clearCache()
})

afterEach(() => {
  mock.restore()
})

/** 用固定配置替换 ConfigRepository.get，并记录查库次数 */
const mockFindConfig = () => {
  let calls = 0
  spyOn(ConfigRepository, 'get').mockImplementation(async () => {
    calls += 1
    return fakeConfig
  })
  return () => calls
}

/** OSS 字段齐全的旧快照：只有它存在时 `ossEnabled: true` 才合法 */
const ossFile: Extract<AppConfig['file'], { ossEnabled: true }> = {
  maxSize: 1024,
  allowedTypes: [],
  disabledTypes: [],
  ossEnabled: true,
  ossEndpoint: 'https://oss.example.com',
  ossBucket: 'bucket',
  ossAccessKeyId: 'id',
  ossSecretAccessKey: 'secret',
  ossRegion: 'cn-hangzhou',
  ossForcePathStyle: false,
  ossDefaultUrlExpiresIn: 3600,
  ossHideFileUrl: false,
}

describe('ConfigService.UpdateBodySchema', () => {
  test('邮件配置只接受 4-8 位验证码', () => {
    expect(ConfigService.UpdateBodySchema.safeParse({ mail: { codeLen: 3 } }).success).toBeFalse()
    expect(ConfigService.UpdateBodySchema.safeParse({ mail: { codeLen: 4 } }).success).toBeTrue()
    expect(ConfigService.UpdateBodySchema.safeParse({ mail: { codeLen: 8 } }).success).toBeTrue()
    expect(ConfigService.UpdateBodySchema.safeParse({ mail: { codeLen: 9 } }).success).toBeFalse()
  })
})

describe('ConfigService.get 缓存', () => {
  test('缓存有效期内的多次读取只查一次库', async () => {
    const calls = mockFindConfig()
    expect(await ConfigService.get()).toEqual(fakeConfig)
    expect(await ConfigService.get()).toEqual(fakeConfig)
    expect(calls()).toBe(1)
  })

  test('清除缓存后重新查库', async () => {
    const calls = mockFindConfig()
    await ConfigService.get()
    await ConfigService.clearCache()
    await ConfigService.get()
    expect(calls()).toBe(2)
  })
})

describe('ConfigService.update 校验与写入', () => {
  beforeAll(async () => {
    // 测试库跨文件共享且可能已被关闭，迁移会重新建立连接；插入配置行依赖雪花 ID
    await runMigrate({ migrationsFolder: join(import.meta.dir, '../../../../drizzle') })
    await snowflake.init()
    await ConfigRepository.ensureInitialized()
  })

  test('并发重置后，基于锁外旧快照通过校验的 patch 不得落库', async () => {
    const before = await ConfigRepository.findFirst()
    // 用例前提：库中 OSS 未启用且无 OSS 字段
    expect(before?.file.ossEnabled).toBeFalse()

    // 模拟并发：锁外读到 OSS 字段齐全的旧快照，锁内读到已被重置的当前值
    let inLock = false
    const realLock: typeof cache.lock = cache.lock.bind(cache)
    spyOn(cache, 'lock').mockImplementation(async (key, fn, timeout) => {
      inLock = true
      try {
        return await realLock(key, fn, timeout)
      } finally {
        inLock = false
      }
    })
    spyOn(ConfigRepository, 'get').mockImplementation(async () => {
      const current = await ConfigRepository.findFirst()
      if (!current) {
        throw new Error('系统配置尚未初始化')
      }
      return inLock ? current : { ...current, file: ossFile }
    })

    // 只开 OSS 开关：基于旧快照合法，基于重置后的当前值缺少 OSS 必填字段
    await expect(ConfigService.update({ file: { ossEnabled: true } })).rejects.toMatchObject({
      status: 422,
    })
    // 库中配置必须保持原样，且仍能通过读取侧校验
    const after = await ConfigRepository.findFirst()
    expect(after).toEqual(before)
    expect(ConfigService.GetRespSchema.safeParse(after).success).toBeTrue()
  })
})
