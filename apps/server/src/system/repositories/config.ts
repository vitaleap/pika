import { eq } from 'drizzle-orm'
import { cache } from '@/common/cache'
import { useDb } from '@/common/db'
import { config, type Config as DbConfig } from '@/system/schemas/config'

/**
 * 业务运行时配置（auth, mail, file），持久化在数据库中。
 */
export type AppConfig = Pick<DbConfig, 'id' | 'auth' | 'mail' | 'file'>

/**
 * 按组浅合并：只覆盖传入的字段，未传入的组与 id 保持原值。
 */
export const mergeConfig = (current: AppConfig, data: Partial<AppConfig>): AppConfig => {
  return {
    ...current,
    auth: { ...current.auth, ...data.auth },
    mail: { ...current.mail, ...data.mail },
    file: { ...current.file, ...data.file },
  }
}

export abstract class ConfigRepository {
  /** 纯读：取第一条配置记录，不做初始化等副作用 */
  static async findFirst(): Promise<AppConfig | undefined> {
    const rows = await useDb().select().from(config).limit(1)
    return rows[0] as AppConfig | undefined
  }

  /**
   * 幂等：表中无数据时插入空配置，由启动钩子调用，避免在读取路径上隐式写入。
   */
  static async ensureInitialized(): Promise<void> {
    await cache.lock('config:init', async () => {
      const existing = await ConfigRepository.findFirst()
      if (existing) {
        return
      }
      await useDb().insert(config).values({})
    })
  }

  /**
   * 每次直读 DB，读取侧缓存由 ConfigService 负责；未初始化时抛错兜底。
   */
  static async get(): Promise<AppConfig> {
    const existing = await ConfigRepository.findFirst()
    if (!existing) {
      throw new Error('系统配置尚未初始化')
    }
    return existing
  }

  /**
   * 按 id 覆盖写入。
   * 不读取、不合并、不加锁：读改写必须由调用方在同一把锁内完成（见 ConfigService.patch）。
   */
  static async updateById(id: string, data: Omit<AppConfig, 'id'>) {
    await useDb().update(config).set(data).where(eq(config.id, id))
  }
}
