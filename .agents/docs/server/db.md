# 数据库规范

## Schema

- 按模块在 `src/[moduleName]/schemas/` 中定义，如 `src/system/schemas/user.ts`
- 每个表都必须使用 `baseColumns(t)` 定义标准字段（id、createAt、updateAt 等）
- 导出 Drizzle Schema 转换的 ts 类型，如 `User` 和 `UserInsert`
- 主键使用 `varchar` 类型，日期使用 `dayjsType` 自定义类型
- `drizzle.config.ts` 的 `schema` 使用 glob `./src/*/schemas`，新增模块自动覆盖

## 时间字段

- 日期字段统一用 `dayjsType()`
- 写入与比较统一传 `Dayjs` 对象（来自 `@/common/dayjs` 的 `dayjs()`），禁止存格式化后的本地时间字符串

## Repository

- 按模块在 `src/[moduleName]/repositories/` 中定义，如 `src/system/repositories/user.ts`
- 命名使用 `单数表名 + Repository`（如 `UserRepository`），与 `schemas/<单数表名>.ts` 一一对应
- 导出为抽象类，方法均为静态方法
- 必须包含基础 CRUD 方法
- 通过 `useDb()`（来自 `@/common/db`）获取数据库实例

## 模糊查询

用户输入的模糊查询统一用 `likeEscape` / `ilikeEscape` 转义版，不要使用默认的 `like` / `ilike` 和手拼 `%`：

```ts
import { likeEscape } from '@/common/db/core/like'

.where(likeEscape(user.name, keyword))
```

- `likeEscape` / `ilikeEscape`：包含匹配（`%关键词%`）
- `likeEscapeLeft` / `ilikeEscapeLeft`：后缀匹配（`%关键词`）
- `likeEscapeRight` / `ilikeEscapeRight`：前缀匹配（`关键词%`）

`like` 区分大小写，`ilike` 忽略大小写；关键词中的 `%`、`_`、`\` 按字面量处理；精确匹配用 `eq`。

## 计数

统计总数统一用 `count()`（来自 `@/common/db/core/count`），不要手写 ``sql<number>`count(*)` ``：

```ts
import { count } from '@/common/db/core/count'

const [row] = await useDb().select(count()).from(user).where(where)
const total = Number(row?.count ?? 0)
```

## 时间查询与聚合

按天、按月等聚合查询统一用 `dayjs()` 算出时间边界，再用 `gte` / `lte` 构建 drizzle 条件，不要手写 `sql` 拼接时间字符串：

```ts
import { and, gte, lte } from 'drizzle-orm'
import { dayjs } from '@/common/dayjs'

const startTime = dayjs().startOf('day')
const endTime = dayjs().endOf('day')

const [row] = await useDb()
  .select(count())
  .from(userLoginLog)
  .where(and(gte(userLoginLog.createAt, startTime), lte(userLoginLog.createAt, endTime)))
```

- 天：`dayjs().startOf('day')` / `dayjs().endOf('day')`
- 月：`dayjs().startOf('month')` / `dayjs().endOf('month')`

## 数据库异常

事务内外通过 `useDb()` 或 `tx` 执行查询时，带 SQLSTATE 的数据库错误统一转换为 `DbError` 或其子类。业务层可用 `instanceof UniqueViolationDbError` 等判断约束冲突。业务异常原样抛出，不会因 `cause` 中的数据库错误触发重试。

## 事务

统一用 `withTransaction`（来自 `@/common/db`）开启事务，不要调用 `useDb().transaction()`。

```ts
// 直接使用 tx 操作数据库
await withTransaction(async (tx) => {
  await tx.delete(userPreference).where(eq(userPreference.userId, id))
  await tx.delete(userMultiFactor).where(eq(userMultiFactor.userId, id))
})

// Repository 方法内部用 useDb()，无需传 tx
await withTransaction(async () => {
  await UserRepository.updateById(id, { loginAt: dayjs() })
  await UserLoginLogRepository.save(loginLog)
})
```

### 嵌套与并发

- 嵌套事务只能顺序执行，禁止 `Promise.all`。
- 事务内所有异步操作都要 `await`。
- 需要互斥时，先加锁再开事务，锁包住整个事务。
- 局部回滚：外层 `try/catch` 内层 `withTransaction`。
- 回调结束前必须等完所有嵌套事务。

```ts
// ✅ 互斥：锁包住事务
await cache.lock('key', () =>
  withTransaction(async () => {
    await A()
    await B()
  }),
)

// ✅ 局部回滚
await withTransaction(async () => {
  await A()
  try {
    await withTransaction(async () => {
      await B()
    })
  } catch {
    // B 已回滚，A 仍可提交
  }
})
```

### 事务选项

仅在最外层通过 `withTransaction(fn, options)` 设置：

- `retries`：序列化失败或死锁重试次数，默认 `0`；开启时把邮件等外部操作移到事务外。
- `timeoutMs`：单条 SQL 超时（毫秒），仅 PostgreSQL 生效。
