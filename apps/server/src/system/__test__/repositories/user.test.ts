import { join } from 'node:path'
import { HttpError } from '@pika/elysia-plugins'
import { afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { runMigrate, useDb, withTransaction } from '@/common/db'
import { dayjs } from '@/common/dayjs'
import { snowflake } from '@/common/snowflake'
import { UserRepository } from '@/system/repositories/user'
import { user } from '@/system/schemas/user'

describe('UserRepository 事务', () => {
  let id: string | undefined

  beforeAll(async () => {
    await snowflake.init()
    await runMigrate({ migrationsFolder: join(import.meta.dir, '../../../../drizzle') })
  })

  afterEach(async () => {
    if (id) {
      await useDb().delete(user).where(eq(user.id, id))
      id = undefined
    }
  })

  test.each([true, false])('内层删除用户后业务失败，外层捕获=%s', async (recover) => {
    let attempts = 0
    let businessError: unknown
    const result = await withTransaction(
      async () => {
        attempts++
        const row = await UserRepository.save({ name: '张三', createAt: dayjs() })
        id = row.id
        try {
          await withTransaction(async () => {
            await UserRepository.removeAndClearById(row.id)
            // 删除后后续步骤依赖用户信息，查询抛 404 模拟业务失败
            await UserRepository.findByIdOrThrow(row.id, 404)
          })
        } catch (error) {
          businessError = error
          if (!recover) {
            throw error
          }
        }
        await UserRepository.updateById(row.id, { name: '李四' })
        return 'ok'
      },
      { retries: 2 },
    ).catch((error) => error)
    expect(businessError).toBeInstanceOf(HttpError)
    expect(businessError).toHaveProperty('status', 404)
    expect(result).toBe(recover ? 'ok' : businessError)
    expect(attempts).toBe(1)
    const row = await UserRepository.findById(id!)
    expect(row?.name).toBe(recover ? '李四' : undefined)
  })
})
