import { protocol } from '@electric-sql/pglite'
import { DrizzleError, DrizzleQueryError } from 'drizzle-orm'

const SQLSTATE_RE = /^[0-9A-Z]{5}$/

export type DbErrorInfo = Pick<
  DbError,
  'sqlState' | 'constraint' | 'schema' | 'table' | 'column' | 'detail'
>

/** 只解包 Drizzle 异常，不能越过业务异常去判断是否重试。 */
export const extractDbErrorInfo = (error: unknown): DbErrorInfo | undefined => {
  while (error instanceof DrizzleQueryError || error instanceof DrizzleError) {
    error = error.cause
  }

  if (
    !(error instanceof Bun.SQL.PostgresError) &&
    !(error instanceof protocol.messages.DatabaseError)
  ) {
    return undefined
  }
  // Bun.SQL 的 code 是驱动自有错误码，SQLSTATE 在 errno 中。
  const sqlState = error instanceof Bun.SQL.PostgresError ? error.errno : error.code
  if (!sqlState || !SQLSTATE_RE.test(sqlState)) {
    return undefined
  }

  const { constraint, schema, table, column, detail } = error
  return { sqlState, constraint, schema, table, column, detail }
}

/** 数据库错误基类，`sqlState` 为归一化后的 PostgreSQL SQLSTATE */
export class DbError extends Error {
  override name = 'DbError'
  readonly sqlState?: string
  readonly constraint?: string
  readonly schema?: string
  readonly table?: string
  readonly column?: string
  /** 驱动返回的详情可能含具体数据，不要直接透出给客户端。 */
  readonly detail?: string

  constructor(message: string, info: DbErrorInfo = {}, options?: ErrorOptions) {
    super(message, options)
    this.sqlState = info.sqlState
    this.constraint = info.constraint
    this.schema = info.schema
    this.table = info.table
    this.column = info.column
    this.detail = info.detail
  }
}

/** 事务回调已经结束，禁止将迟到的查询降级到其他事务或普通连接。 */
export class TransactionClosedError extends DbError {
  override name = 'TransactionClosedError'

  constructor(message = '[db] 事务已结束，不能继续执行数据库操作') {
    super(message)
  }
}

/** 唯一约束冲突（23505） */
export class UniqueViolationDbError extends DbError {
  override name = 'UniqueViolationDbError'
}

/** 外键约束冲突（23503） */
export class ForeignKeyViolationDbError extends DbError {
  override name = 'ForeignKeyViolationDbError'
}

/** 非空约束冲突（23502） */
export class NotNullViolationDbError extends DbError {
  override name = 'NotNullViolationDbError'
}

/** CHECK 约束冲突（23514） */
export class CheckViolationDbError extends DbError {
  override name = 'CheckViolationDbError'
}

/** 序列化失败（40001），可重试 */
export class SerializationFailureDbError extends DbError {
  override name = 'SerializationFailureDbError'
}

/** 死锁（40P01），可重试 */
export class DeadlockDetectedDbError extends DbError {
  override name = 'DeadlockDetectedDbError'
}

const DB_ERROR_CLASSES: Record<string, typeof DbError> = {
  '23502': NotNullViolationDbError,
  '23503': ForeignKeyViolationDbError,
  '23505': UniqueViolationDbError,
  '23514': CheckViolationDbError,
  '40001': SerializationFailureDbError,
  '40P01': DeadlockDetectedDbError,
}

/** 只转换驱动异常，业务异常和已转换的 DbError 原样返回。 */
export const toDbError = (error: unknown): unknown => {
  if (!(error instanceof Error) || error instanceof DbError) {
    return error
  }
  const info = extractDbErrorInfo(error)
  if (!info?.sqlState) {
    return error
  }
  const ErrorClass = DB_ERROR_CLASSES[info.sqlState] ?? DbError
  return new ErrorClass(error.message, info, { cause: error })
}
