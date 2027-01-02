import { snowflake } from '@/common/snowflake'
import { dayjs } from '@/common/dayjs'
import type { Dayjs } from '@pika/dayjs'
import { sql } from 'drizzle-orm'
import { customType } from 'drizzle-orm/pg-core'
import type { PgColumnsBuilders } from 'drizzle-orm/pg-core/columns/all'

const getCurrentUserId = () => {
  const user = globalThis.ctx?.safeGet('user')
  if (!user?.success || !user.data.sub) {
    return sql<null>`NULL`
  }
  return user.data.sub
}

// 自定义 Dayjs 类型
export const dayjsType = customType<{
  data: Dayjs
  driverData: string
}>({
  dataType() {
    return 'varchar(30)'
  },
  toDriver(value: Dayjs): string {
    return value.toISOString()
  },
  fromDriver(value: string): Dayjs {
    return dayjs(value)
  },
})

/**
 * JSON 类型：以 text 存 JSON 文本，读写时自动序列化/反序列化，不依赖具体数据库的 json 类型。
 * SQL NULL 与 undefined 由 drizzle 在驱动层短路，不会进入 toDriver/fromDriver。
 */
export const jsonType = <T>() =>
  customType<{
    data: T
    driverData: string
  }>({
    dataType: () => 'text',
    toDriver: (value: T) => JSON.stringify(value),
    fromDriver: (value: string) => JSON.parse(value) as T,
  })()

export const baseColumns = (t: PgColumnsBuilders) => ({
  id: t
    .varchar({ length: 20 })
    .primaryKey()
    .notNull()
    .$defaultFn(() => snowflake.nextId()),
  createAt: dayjsType()
    .$defaultFn(() => dayjs())
    .notNull(),
  createId: t.varchar().$defaultFn(() => getCurrentUserId()),
  updateAt: dayjsType()
    .$defaultFn(() => dayjs())
    .$onUpdateFn(() => dayjs())
    .notNull(),
  updateId: t
    .varchar()
    .$defaultFn(() => sql<null>`NULL`)
    .$onUpdateFn(() => getCurrentUserId()),
})
