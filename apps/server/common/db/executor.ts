import { PgAsyncDatabase } from 'drizzle-orm/pg-core/async/db'
import { PgAsyncSession, type PgAsyncPreparedQuery } from 'drizzle-orm/pg-core/async/session'
import type { PreparedQueryConfig } from 'drizzle-orm/pg-core/session'
import { toDbError } from './error'
import type { Db, DbExecutor } from './type'

/**
 * 只装饰业务查询，不修改驱动会话。PGlite 的父子事务共享会话，
 * 但各自的构造器和预编译查询必须始终绑定创建它们的作用域。
 */
class ExecutorSession extends PgAsyncSession {
  constructor(
    private readonly source: PgAsyncSession,
    private readonly checkScope: () => void,
  ) {
    super(source['dialect'])
  }

  override prepareQuery<T extends PreparedQueryConfig>(
    ...args: Parameters<PgAsyncSession['prepareQuery']>
  ): PgAsyncPreparedQuery<T> {
    const prepared = this.source.prepareQuery<T>(...args)
    const execute = prepared.execute.bind(prepared)
    prepared.execute = async (values) => {
      // 惰性查询可能在事务结束后才被 await，必须在执行时检查。
      this.checkScope()
      try {
        return await execute(values)
      } catch (error) {
        throw toDbError(error)
      }
    }
    return prepared
  }

  /** 沿用源驱动的方言、字段映射和 Bun.SQL 的模板查询模式。 */
  asExecutor(db: Db): DbExecutor {
    return new PgAsyncDatabase(this.dialect, this, db._.relations, false, db.tagged)
  }

  override transaction(): never {
    throw new Error('[db] 请使用 withTransaction 开启事务')
  }
}

export const createExecutor = (db: Db, checkScope: () => void): DbExecutor =>
  new ExecutorSession(db._.session, checkScope).asExecutor(db)
