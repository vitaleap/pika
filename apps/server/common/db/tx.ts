import { AsyncLocalStorage } from 'node:async_hooks'
import { sql } from 'drizzle-orm'
import type { PgTransactionConfig } from 'drizzle-orm/pg-core/session'
import { config } from '@/common/config'
import { log } from '@/common/log'
import { isPostgresUrl } from '@/common/utils/is'
import { requireDb } from './client'
import { DbError, TransactionClosedError, toDbError } from './error'
import { createExecutor } from './executor'
import type { Db, DbExecutor, Tx } from './type'

type TransactionContext = {
  tx: Tx
  root: { rollbackError?: TransactionClosedError }
  active: boolean
  hasSavepoint: boolean
  executor?: DbExecutor
}

declare global {
  var _dbTxContext: AsyncLocalStorage<TransactionContext> | undefined
}

const txStorage = (globalThis._dbTxContext ??= new AsyncLocalStorage<TransactionContext>())
const executors = new WeakMap<Db, DbExecutor>()

const currentContext = (): TransactionContext | undefined => {
  const context = txStorage.getStore()
  if (context && !context.active) {
    throw new TransactionClosedError()
  }
  if (context?.root.rollbackError) {
    throw context.root.rollbackError
  }
  return context
}

const checkScope = (owner?: TransactionContext): void => {
  if (owner && !owner.active) {
    throw new TransactionClosedError()
  }
  if (currentContext() !== owner) {
    throw new Error('[db] 不允许跨事务作用域使用执行器或查询，请在当前作用域调用 useDb()')
  }
  // 保存点作用于整条连接，父级并发写入也会被子级回滚撤销。
  if (owner?.hasSavepoint) {
    throw new Error('[db] 保存点尚未结束，请等待嵌套事务完成后再执行父级查询')
  }
}

/** 子任务会继承同一上下文引用，每个保存点和重试轮次都独立失效。 */
const runInTransaction = <T>(
  tx: Tx,
  fn: (tx: DbExecutor) => Promise<T>,
  root: TransactionContext['root'],
): Promise<T> => {
  const context: TransactionContext = { tx, root, active: true, hasSavepoint: false }
  return txStorage.run(context, async () => {
    let result: T
    try {
      result = await fn(useDb())
    } finally {
      context.active = false
      // 仍有子保存点时，整轮事务（含迟到的子任务）失效，即使外层捕获了异常。
      if (context.hasSavepoint) {
        root.rollbackError ??= new TransactionClosedError('[db] 事务回调结束时仍有未完成的嵌套事务')
      }
    }
    if (root.rollbackError) {
      throw root.rollbackError
    }
    return result
  })
}

/** 事务内外均使用受保护的执行器，不将驱动的原始事务对象交给业务层。 */
export const useDb = (): DbExecutor => {
  const context = currentContext()
  if (context) {
    context.executor ??= createExecutor(context.tx, () => checkScope(context))
    return context.executor
  }
  const db = requireDb()
  const cached = executors.get(db)
  if (cached) {
    return cached
  }
  const executor = createExecutor(db, checkScope)
  executors.set(db, executor)
  return executor
}

const RETRYABLE_SQL_STATES = new Set(['40001', '40P01'])

export type TransactionOptions = PgTransactionConfig & {
  /** 序列化失败或死锁时的重试次数，默认 0。开启后回调必须可重放。 */
  retries?: number
  /** 单条语句超时（毫秒）。PGlite 不会中断查询，仅 PostgreSQL 生效。 */
  timeoutMs?: number
}

/**
 * 回调参数 `tx` 与当前作用域的 `useDb()` 是同一执行器。
 * 嵌套调用使用保存点，必须串行执行。仅最外层事务应用 `options`。
 */
export const withTransaction = async <T>(
  fn: (tx: DbExecutor) => Promise<T>,
  options: TransactionOptions = {},
): Promise<T> => {
  // 校验先于嵌套分支，避免同一非法入参在嵌套路径下被静默忽略
  const { retries = 0, timeoutMs, ...txConfig } = options
  if (!Number.isInteger(retries) || retries < 0) {
    throw new Error(`[db] retries 必须是非负整数，收到 ${retries}`)
  }
  if (timeoutMs !== undefined && (!Number.isInteger(timeoutMs) || timeoutMs <= 0)) {
    throw new Error(`[db] timeoutMs 必须是正整数（毫秒），收到 ${timeoutMs}`)
  }

  const current = currentContext()
  if (current) {
    // savepoint 上无法设置隔离级别，重试也会让外层事务处于失败态，只能忽略
    if (Object.keys(options).length > 0) {
      log.warn({ options }, '[db] nested withTransaction ignores options')
    }
    if (current.hasSavepoint) {
      throw new Error(
        '[db] 同一父事务下不允许并发嵌套 withTransaction（savepoint 会互相回滚），请改为顺序执行',
      )
    }
    current.hasSavepoint = true
    try {
      return await current.tx.transaction((tx) => runInTransaction(tx, fn, current.root))
    } catch (error) {
      throw toDbError(error)
    } finally {
      current.hasSavepoint = false
    }
  }

  const isPostgres = isPostgresUrl(config.databaseUrl)

  for (let attempt = 0; ; attempt++) {
    const start = Date.now()
    // 每轮独立的根状态，便于在本轮失败时判断是否存在未完成的子事务
    const root: TransactionContext['root'] = {}
    try {
      // 收窄为统一类型，避免两个 driver 的 tx 签名合并
      const db: Db = requireDb()
      const result = await db.transaction(async (tx) => {
        if (timeoutMs && isPostgres) {
          await tx.execute(sql.raw(`SET LOCAL statement_timeout = ${timeoutMs}`))
        }
        return runInTransaction(tx, fn, root)
      }, txConfig)

      const cost = Date.now() - start
      if (cost > 500) {
        log.warn({ cost }, '[db] slow transaction')
      }
      return result
    } catch (error) {
      // 本轮存在未完成的子事务时必须整笔拒绝，不能靠重试掩盖
      if (root.rollbackError) {
        throw root.rollbackError
      }
      const dbError = toDbError(error)
      const state = dbError instanceof DbError ? dbError.sqlState : undefined
      if (attempt >= retries || state === undefined || !RETRYABLE_SQL_STATES.has(state)) {
        throw dbError
      }
      log.warn({ state, attempt }, '[db] retry transaction')
      await Bun.sleep(50 * 2 ** attempt + Math.random() * 50)
    }
  }
}
