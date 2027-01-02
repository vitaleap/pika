import { join } from 'node:path'
import { sql } from 'drizzle-orm'
import { integer, pgTable } from 'drizzle-orm/pg-core'
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { config } from '@/common/config'
import {
  DbError,
  DeadlockDetectedDbError,
  SerializationFailureDbError,
  runMigrate,
  useDb,
  withTransaction,
} from '@/common/db'
import { isPostgresUrl } from '@/common/utils/is'

// 需要至少两个独立连接；仅针对专用 PostgreSQL 测试库运行。
describe.if(isPostgresUrl(config.databaseUrl))('PostgreSQL 多连接事务', () => {
  const counters = pgTable('tx_pg_counter', {
    id: integer('id').primaryKey(),
    value: integer('value').notNull(),
  })
  const increment = (id: number) =>
    useDb().execute(sql`update tx_pg_counter set value = value + 1 where id = ${id}`)
  const values = async () => {
    const rows = await useDb().select().from(counters).orderBy(counters.id)
    return rows.map((row) => row.value)
  }

  beforeAll(async () => {
    await runMigrate({ migrationsFolder: join(import.meta.dir, '../../drizzle') })
    await useDb().execute(
      sql`create table tx_pg_counter (id integer primary key, value integer not null)`,
    )
  })

  beforeEach(async () => {
    await useDb().execute(sql`truncate tx_pg_counter`)
    await useDb().execute(sql`insert into tx_pg_counter values (1, 0), (2, 0)`)
  })

  afterAll(async () => {
    await useDb().execute(sql`drop table tx_pg_counter`)
  })

  test.each([
    ['40001', SerializationFailureDbError],
    ['40P01', DeadlockDetectedDbError],
  ] as const)(
    '两条连接竞争触发 %s，仅失败的一方重试',
    async (state, ErrorClass) => {
      const ready = Promise.withResolvers<void>()
      let attempts = 0
      let arrivals = 0
      const errors: unknown[] = []
      const deadlock = state === '40P01'
      const run = (first: number, second: number) =>
        withTransaction(
          async () => {
            attempts++
            // 死锁：各自先锁一行，再交叉更新；序列化失败：先读同一快照，再更新同一行。
            try {
              if (deadlock) {
                await increment(first)
              } else {
                await values()
              }
              if (++arrivals === 2) ready.resolve()
              await ready.promise
              await increment(deadlock ? second : 1)
            } catch (error) {
              ready.resolve()
              errors.push(error)
              throw error
            }
          },
          {
            isolationLevel: deadlock ? 'read committed' : 'repeatable read',
            retries: 1,
            timeoutMs: 4000,
          },
        )

      await Promise.all([run(1, 2), run(2, 1)])
      expect(errors).toHaveLength(1)
      expect(errors[0]).toBeInstanceOf(ErrorClass)
      expect(errors[0]).toHaveProperty('sqlState', state)
      expect(attempts).toBe(3)
      expect(await values()).toEqual(deadlock ? [2, 2] : [2, 0])
    },
    10000,
  )

  test('保存点回滚后，另一连接可立即更新被回滚的行', async () => {
    const ready = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const owner = withTransaction(async () => {
      const nested = withTransaction(async () => {
        await increment(1)
        throw new Error('撤销行更新')
      })
      await expect(nested).rejects.toThrow('撤销行更新')
      ready.resolve()
      await release.promise
      await increment(2)
    })

    try {
      await Promise.race([ready.promise, owner])
      // 回滚释放子事务取得的锁，其他连接可以立即更新。
      await withTransaction(async (tx) => {
        await tx.execute(sql`select id from tx_pg_counter where id = 1 for update nowait`)
        await increment(1)
      })
      expect(await values()).toEqual([1, 0])
    } finally {
      release.resolve()
      await owner
    }
    expect(await values()).toEqual([1, 1])
  })

  test('语句超时中断当前事务，回滚前置写入而不重试', async () => {
    let attempts = 0
    const error = await withTransaction(
      async (tx) => {
        attempts++
        await increment(1)
        await tx.execute(sql`select pg_sleep(1)`)
      },
      { timeoutMs: 100, retries: 1 },
    ).catch((e) => e)
    expect(error).toBeInstanceOf(DbError)
    expect(error.sqlState).toBe('57014')
    expect(attempts).toBe(1)
    expect(await values()).toEqual([0, 0])
  })
})
