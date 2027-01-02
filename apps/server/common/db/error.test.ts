import { join } from 'node:path'
import { DrizzleQueryError, sql, type SQL } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import {
  CheckViolationDbError,
  DbError,
  ForeignKeyViolationDbError,
  NotNullViolationDbError,
  UniqueViolationDbError,
  runMigrate,
  useDb,
} from '@/common/db'
import { extractDbErrorInfo, toDbError } from './error'

/** 只接收实际查询抛出的数据库异常，查询意外成功或抛出其他错误时直接失败。 */
const queryError = async (query: SQL): Promise<DbError> => {
  try {
    await useDb().execute(query)
  } catch (error) {
    if (error instanceof DbError) {
      return error
    }
    throw error
  }
  throw new Error('查询应当失败')
}

describe('数据库异常转换', () => {
  beforeAll(async () => {
    await runMigrate({ migrationsFolder: join(import.meta.dir, '../../drizzle') })
    await useDb().execute(sql`
      create table db_error_test (
        id integer primary key,
        name text not null constraint db_error_test_name_key unique,
        parent_id integer constraint valid_parent references db_error_test(id),
        constraint positive_id check (id > 0)
      )
    `)
    await useDb().execute(sql`insert into db_error_test values (1, 'existing')`)
  })

  afterAll(async () => {
    await useDb().execute(sql`drop table db_error_test`)
  })

  test.each([
    [
      '23502',
      NotNullViolationDbError,
      sql`insert into db_error_test values (2, null)`,
      { column: 'name' },
    ],
    [
      '23503',
      ForeignKeyViolationDbError,
      sql`insert into db_error_test values (3, 'child', 99)`,
      { constraint: 'valid_parent' },
    ],
    [
      '23505',
      UniqueViolationDbError,
      sql`insert into db_error_test values (4, 'existing')`,
      { constraint: 'db_error_test_name_key' },
    ],
    [
      '23514',
      CheckViolationDbError,
      sql`insert into db_error_test values (-1, 'invalid')`,
      { constraint: 'positive_id' },
    ],
  ] as const)(
    '违反约束 %s 时保留表、约束或列以及驱动错误链',
    async (sqlState, ErrorClass, query, fields) => {
      const error = await queryError(query)
      expect(error).toBeInstanceOf(ErrorClass)
      expect(error).toMatchObject({ sqlState, schema: 'public', table: 'db_error_test', ...fields })
      expect(error.cause).toBeInstanceOf(DrizzleQueryError)
      expect(extractDbErrorInfo(error.cause)).toMatchObject({ sqlState, ...fields })
      expect(toDbError(error)).toBe(error)
    },
  )

  test('重复写入时保留冲突详情和原查询消息', async () => {
    const error = await queryError(sql`insert into db_error_test values (5, 'existing')`)
    expect(error.detail).toContain('existing')
    expect(error.cause).toHaveProperty('message', error.message)
  })

  test('除零错误没有专用子类，保留原始 SQLSTATE', async () => {
    const error = await queryError(sql`select 1 / 0`)
    expect(error.constructor).toBe(DbError)
    expect(error.sqlState).toBe('22012')
  })
})

test('Bun.SQL 客户端关闭后查询产生的驱动错误不冒充服务端 SQLSTATE', async () => {
  // Bun.SQL 延迟连接，先关闭再发起查询，不依赖本地 PostgreSQL 服务。
  const client = new Bun.SQL('postgresql://localhost/test')
  await client.close()
  const error = await client`select 1`.catch((e) => e)
  expect(error).toBeInstanceOf(Bun.SQL.PostgresError)
  expect(error.code).toBe('ERR_POSTGRES_CONNECTION_CLOSED')
  expect(extractDbErrorInfo(error)).toBeUndefined()
  expect(toDbError(error)).toBe(error)
})

test('非数据库异常原样返回', () => {
  for (const value of [null, new Error('业务失败')]) {
    expect(extractDbErrorInfo(value)).toBeUndefined()
    expect(toDbError(value)).toBe(value)
  }
})
