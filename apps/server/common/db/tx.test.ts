import { join } from 'node:path'
import { DrizzleQueryError, sql } from 'drizzle-orm'
import { pgTable, text } from 'drizzle-orm/pg-core'
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { cache } from '@/common/cache'
import {
  DbError,
  DeadlockDetectedDbError,
  NotNullViolationDbError,
  SerializationFailureDbError,
  TransactionClosedError,
  UniqueViolationDbError,
  runMigrate,
  useDb,
  withTransaction,
} from '@/common/db'

const txTest = pgTable('tx_test', { name: text('name').notNull().unique() })
const insert = (name: string) => useDb().insert(txTest).values({ name })
const names = async () => {
  const rows = await useDb().select().from(txTest).orderBy(txTest.name)
  return rows.map((row) => row.name)
}

beforeAll(async () => {
  await runMigrate({ migrationsFolder: join(import.meta.dir, '../../drizzle') })
  await useDb().execute(sql`
    create table tx_test (
      name text not null constraint tx_test_name_key unique
    )
  `)
})

beforeEach(async () => {
  await useDb().execute(sql`truncate tx_test`)
})

afterAll(async () => {
  await useDb().execute(sql`drop table tx_test`)
})

describe('查询与异常转换', () => {
  test('事务外的构造器、预编译和原生查询均转换为数据库异常', async () => {
    const query = useDb()
      .insert(txTest)
      .values({ name: sql`null` })
    await expect(query.execute()).rejects.toThrow(NotNullViolationDbError)
    await expect(query.prepare().execute()).rejects.toThrow(NotNullViolationDbError)
    await expect(
      useDb()
        .execute(sql`insert into tx_test values (null)`)
        .execute(),
    ).rejects.toThrow(NotNullViolationDbError)
  })

  test('事务内就地捕获时已完成转换，边界保留原实例且不重试约束冲突', async () => {
    let attempts = 0
    let caught: unknown
    const error = await withTransaction(
      async () => {
        attempts++
        await insert('duplicate')
        try {
          await insert('duplicate')
        } catch (e) {
          caught = e
          throw e
        }
      },
      { retries: 2 },
    ).catch((e) => e)
    expect(caught).toBeInstanceOf(UniqueViolationDbError)
    expect(error).toBe(caught)
    expect(attempts).toBe(1)
    expect(await names()).toEqual([])
  })

  test('同一层捕获 SQL 异常不能恢复事务，后续写入返回 25P02', async () => {
    const error = await withTransaction(async () => {
      await insert('before')
      await expect(insert('before').execute()).rejects.toThrow(UniqueViolationDbError)
      await insert('after')
    }).catch((e) => e)
    expect(error).toBeInstanceOf(DbError)
    expect(error.sqlState).toBe('25P02')
    expect(await names()).toEqual([])
  })
})

describe('事务作用域与保存点', () => {
  test('显式 tx 与 useDb 共享作用域，不能跨层执行，外层回滚也撤销内层写入', async () => {
    const outside = insert('outside')
    const failure = new Error('外层回滚')
    const task = withTransaction(async (tx) => {
      expect(useDb()).toBe(tx)
      await expect(outside.execute()).rejects.toThrow('跨事务作用域')
      await insert('outer')
      await withTransaction(async (inner) => {
        expect(useDb()).toBe(inner)
        await expect(tx.delete(txTest).execute()).rejects.toThrow('跨事务作用域')
        await insert('inner')
      })
      expect(useDb()).toBe(tx)
      expect(await names()).toEqual(['inner', 'outer'])
      throw failure
    })
    await expect(task).rejects.toBe(failure)
    expect(await names()).toEqual([])
  })

  test('第三层约束冲突只回滚当前保存点，前后兄弟及父级写入均可提交', async () => {
    const result = await withTransaction(async () => {
      await insert('root')
      await withTransaction(async () => {
        await insert('middle')
        await withTransaction(async () => {
          await insert('first')
        })
        await expect(
          withTransaction(async () => {
            await insert('discard')
            await insert('root')
          }),
        ).rejects.toThrow(UniqueViolationDbError)
        await withTransaction(async () => {
          await insert('last')
        })
      })
      await insert('after')
      return 'ok'
    })
    expect(result).toBe('ok')
    expect(await names()).toEqual(['after', 'first', 'last', 'middle', 'root'])
  })

  test.each(['提交', '回滚'])('顶层事务%s后，遗留任务不能查询或再开事务', async (end) => {
    const gate = Promise.withResolvers<void>()
    let late!: Promise<void>
    const task = withTransaction(async (tx) => {
      late = gate.promise.then(async () => {
        expect(useDb).toThrow(TransactionClosedError)
        await expect(tx.delete(txTest).execute()).rejects.toThrow(TransactionClosedError)
        await expect(withTransaction(async () => {})).rejects.toThrow(TransactionClosedError)
      })
      if (end === '回滚') {
        throw new Error('回滚')
      }
    })
    if (end === '回滚') {
      await expect(task).rejects.toThrow('回滚')
    } else {
      await task
    }
    gate.resolve()
    await late
  })

  test.each(['释放', '回滚'])('保存点%s后，迟到任务和已构造的查询不能向外层写入', async (end) => {
    await withTransaction(async () => {
      const gate = Promise.withResolvers<void>()
      let late!: Promise<unknown>
      let escaped!: Array<() => Promise<unknown>>
      const nested = withTransaction(async (tx) => {
        const builder = insert('builder')
        escaped = [() => tx.delete(txTest).execute(), () => builder.execute()]
        late = gate.promise.then(() => insert('late'))
        if (end === '回滚') {
          throw new Error('回滚')
        }
      })
      if (end === '回滚') {
        await expect(nested).rejects.toThrow('回滚')
      } else {
        await nested
      }
      gate.resolve()
      await expect(late).rejects.toThrow(TransactionClosedError)
      for (const execute of escaped) await expect(execute()).rejects.toThrow(TransactionClosedError)
      await insert('outer')
    })
    expect(await names()).toEqual(['outer'])
  })

  test.each(['顶层返回', '中间层抛错'])('%s时漏等子事务，整笔回滚且子任务失效', async (end) => {
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    let child: Promise<void> | undefined
    let lateError: unknown
    const unfinished = async () => {
      child = withTransaction(async () => {
        started.resolve()
        await release.promise
        try {
          await insert('late')
        } catch (error) {
          lateError = error
        }
      })
      await Promise.race([started.promise, child])
      if (end === '中间层抛错') {
        throw new Error('中间层失败')
      }
    }
    const task = withTransaction(async () => {
      await insert('root')
      if (end === '顶层返回') {
        return unfinished()
      }
      await expect(withTransaction(unfinished)).rejects.toThrow('中间层失败')
      expect(useDb).toThrow(TransactionClosedError)
    })
    try {
      await expect(task).rejects.toThrow(TransactionClosedError)
    } finally {
      release.resolve()
      // 根事务已经关闭，驱动清理保存点可能另行报错，验证实际写入处的异常。
      await child?.catch(() => {})
    }
    expect(lateError).toBeInstanceOf(TransactionClosedError)
    expect(await names()).toEqual([])
    await withTransaction(async () => {
      await insert('next')
    })
    expect(await names()).toEqual(['next'])
  })
})

describe('并发与锁', () => {
  test('保存点期间拒绝父级写入和兄弟事务，内层回滚后父级可继续提交', async () => {
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    let called = false
    await withTransaction(async () => {
      const write = insert('parent').prepare()
      const nested = withTransaction(async () => {
        await insert('discard')
        started.resolve()
        await release.promise
        throw new Error('回滚')
      })
      try {
        await Promise.race([started.promise, nested])
        await expect(write.execute()).rejects.toThrow('保存点尚未结束')
        await expect(
          withTransaction(async () => {
            called = true
          }),
        ).rejects.toThrow('不允许并发嵌套')
      } finally {
        release.resolve()
        await expect(nested).rejects.toThrow('回滚')
      }
      await write.execute()
    })
    expect(called).toBe(false)
    expect(await names()).toEqual(['parent'])
  })

  test('Promise.all 并发普通写入与查询共享当前事务，提交后全部可见', async () => {
    await withTransaction(async (tx) => {
      await Promise.all([insert('a'), tx.insert(txTest).values({ name: 'b' })])
      const [implicit, explicit] = await Promise.all([
        names(),
        tx.select().from(txTest).orderBy(txTest.name),
      ])
      expect(implicit).toEqual(['a', 'b'])
      expect(explicit).toEqual([{ name: 'a' }, { name: 'b' }])
    })
    expect(await names()).toEqual(['a', 'b'])
  })

  test('Promise.all 并发插入同一唯一键，失败时所有分支整体回滚', async () => {
    await expect(
      withTransaction(async () => {
        await insert('before')
        await Promise.all([insert('same'), insert('same')])
      }),
    ).rejects.toThrow(UniqueViolationDbError)
    expect(await names()).toEqual([])
  })

  test('Promise.all 并发嵌套被拒绝，等待已启动分支结束后外层可以继续', async () => {
    await withTransaction(async () => {
      const first = withTransaction(async () => {
        await insert('first')
      })
      const second = withTransaction(async () => {
        await insert('second')
      })
      await expect(Promise.all([first, second])).rejects.toThrow('不允许并发嵌套')
      await first
      await insert('outer')
    })
    expect(await names()).toEqual(['first', 'outer'])
  })

  test('锁包住事务时并发分支串行执行，失败分支不影响下一分支', async () => {
    await insert('root')
    const run = (name: string) =>
      cache.lock('db:tx:savepoints', () =>
        withTransaction(async () => {
          await insert(name)
          if (name === 'discard') await insert('root')
        }),
      )
    await Promise.all([expect(run('discard')).rejects.toThrow(UniqueViolationDbError), run('keep')])
    await insert('after')
    expect(await names()).toEqual(['after', 'keep', 'root'])
  })

  test('等锁超时回滚前置写入，超时回调不会补执行', async () => {
    const key = 'db:tx:timeout'
    const release = Promise.withResolvers<void>()
    const holding = cache.lock(key, () => release.promise)
    let called = false
    try {
      await expect(
        withTransaction(async () => {
          await insert('before')
          await cache.lock(
            key,
            () => {
              called = true
            },
            0.05,
          )
        }),
      ).rejects.toThrow(/timed out|timeout/)
    } finally {
      release.resolve()
      await holding
    }
    await cache.lock(key, async () => {
      await insert('next')
    })
    expect(called).toBe(false)
    expect(await names()).toEqual(['next'])
  })

  test('未等待的锁回调在事务结束后获锁，不能将写入降级为普通查询', async () => {
    const key = 'db:tx:late'
    const release = Promise.withResolvers<void>()
    const holding = cache.lock(key, () => release.promise)
    let waiting!: Promise<void>
    try {
      await withTransaction(async () => {
        await insert('committed')
        waiting = cache.lock(key, async () => {
          await insert('late')
        })
      })
    } finally {
      release.resolve()
      await holding
    }
    await expect(waiting).rejects.toThrow(TransactionClosedError)
    expect(await names()).toEqual(['committed'])
  })

  test('事务内排队拿锁后仍使用原事务，锁内写入随外层回滚', async () => {
    const key = 'db:tx:queued'
    const release = Promise.withResolvers<void>()
    const holding = cache.lock(key, () => release.promise)
    const task = withTransaction(async (tx) => {
      await insert('before')
      const waiting = cache.lock(key, async () => {
        // 先检查执行器，避免用普通连接等待当前 PGlite 事务结束。
        expect(useDb()).toBe(tx)
        await insert('locked')
      })
      release.resolve()
      await waiting
      expect(await names()).toEqual(['before', 'locked'])
      throw new Error('锁内写入后回滚')
    })
    try {
      await expect(task).rejects.toThrow(/^锁内写入后回滚$/)
    } finally {
      release.resolve()
      await holding
    }
    expect(await names()).toEqual([])
  })

  test('事务外排队拿锁的写入不会被持锁者回滚', async () => {
    const key = 'db:tx:outside'
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const owner = withTransaction(async (tx) => {
      await cache.lock(key, async () => {
        await tx.insert(txTest).values({ name: 'owner' })
        started.resolve()
        await release.promise
      })
      throw new Error('持锁者回滚')
    })
    await Promise.race([started.promise, owner])
    const waiting = cache.lock(key, async () => {
      await insert('outside')
    })
    release.resolve()
    await Promise.all([expect(owner).rejects.toThrow('持锁者回滚'), waiting])
    expect(await names()).toEqual(['outside'])
  })

  test('并发独立事务中一个回滚，另一个仍能提交已释放的保存点', async () => {
    const run = (name: string) =>
      withTransaction(async () => {
        await insert(name)
        await withTransaction(async () => {
          await insert(`${name}-nested`)
        })
        if (name === 'discard') await insert(name)
      })
    await Promise.all([expect(run('discard')).rejects.toThrow(UniqueViolationDbError), run('keep')])
    expect(await names()).toEqual(['keep', 'keep-nested'])
  })
})

// PGlite 只有一个连接。这里由数据库抛出命名异常，真实竞争另见 tx-postgres.test.ts。
const serializationFailure = sql`do $$ begin raise serialization_failure; end $$`
const deadlockDetected = sql`do $$ begin raise deadlock_detected; end $$`

describe('重试与事务选项', () => {
  test.each([
    ['40001', serializationFailure, SerializationFailureDbError],
    ['40P01', deadlockDetected, DeadlockDetectedDbError],
  ] as const)(
    '嵌套异常 %s 只由最外层重试，旧查询和失败轮次均失效',
    async (state, statement, ErrorClass) => {
      let attempts = 0
      let nestedAttempts = 0
      let previous: ReturnType<typeof insert> | undefined
      await withTransaction(
        async () => {
          attempts++
          if (previous) await expect(previous.execute()).rejects.toThrow(TransactionClosedError)
          previous = insert('stale')
          await insert(`outer-${attempts}`)
          await withTransaction(
            async (tx) => {
              nestedAttempts++
              await insert(`inner-${nestedAttempts}`)
              if (attempts < 3) {
                await tx.execute(statement).catch((error) => {
                  expect(error).toBeInstanceOf(ErrorClass)
                  expect(error.sqlState).toBe(state)
                  throw error
                })
              }
            },
            { retries: 1 },
          )
        },
        { retries: 2 },
      )
      expect(attempts).toBe(3)
      expect(nestedAttempts).toBe(3)
      expect(await names()).toEqual(['inner-3', 'outer-3'])
    },
  )

  test.each([0, 1])('重试上限为 %i 时抛出最后一次查询的原异常，全部写入回滚', async (retries) => {
    let attempts = 0
    let lastError: unknown
    const error = await withTransaction(
      async (tx) => {
        await insert(`attempt-${++attempts}`)
        try {
          await tx.execute(serializationFailure)
        } catch (e) {
          lastError = e
          throw e
        }
      },
      retries ? { retries } : undefined,
    ).catch((e) => e)
    expect(error).toBeInstanceOf(SerializationFailureDbError)
    expect(error).toBe(lastError)
    expect(error.cause).toBeInstanceOf(DrizzleQueryError)
    expect(attempts).toBe(retries + 1)
    expect(await names()).toEqual([])
  })

  test.each(['驱动异常', '已转换的查询异常'])('业务错误包装%s时原样抛出且不重试', async (kind) => {
    let businessError: Error | undefined
    let attempts = 0
    const error = await withTransaction(
      async (tx) => {
        attempts++
        await insert('before')
        try {
          await tx.execute(serializationFailure)
        } catch (e) {
          if (
            !(e instanceof SerializationFailureDbError) ||
            !(e.cause instanceof DrizzleQueryError)
          ) {
            throw e
          }
          const cause = kind === '驱动异常' ? e.cause.cause : e
          expect(cause).toBeInstanceOf(Error)
          businessError = new Error('业务失败', { cause })
          throw businessError
        }
      },
      { retries: 1 },
    ).catch((e) => e)
    expect(attempts).toBe(1)
    expect(error).toBeInstanceOf(Error)
    expect(error).toBe(businessError)
    expect(await names()).toEqual([])
  })

  test('未完成的子事务与可重试异常同时出现时拒绝重试并回滚', async () => {
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    let attempts = 0
    let child: Promise<void> | undefined
    const task = withTransaction(
      async () => {
        attempts++
        await insert('root')
        child = withTransaction(async () => {
          await insert('child')
          started.resolve()
          await release.promise
        })
        await started.promise
        throw new SerializationFailureDbError('serialization failure', { sqlState: '40001' })
      },
      { retries: 2 },
    )
    try {
      await expect(task).rejects.toThrow(TransactionClosedError)
    } finally {
      release.resolve()
      await child?.catch(() => {})
    }
    expect(attempts).toBe(1)
    expect(await names()).toEqual([])
  })

  test.each([0, -1])('timeoutMs 非正数时拒绝执行：%i', async (timeoutMs) => {
    await expect(withTransaction(async () => {}, { timeoutMs })).rejects.toThrow('timeoutMs')
  })

  test.each([-1, 1.5])('retries 非法时拒绝执行：%p', async (retries) => {
    await expect(withTransaction(async () => {}, { retries })).rejects.toThrow('retries')
  })

  test('嵌套调用同样校验非法入参', async () => {
    await withTransaction(async () => {
      await expect(withTransaction(async () => {}, { timeoutMs: 0 })).rejects.toThrow('timeoutMs')
    })
  })
})
