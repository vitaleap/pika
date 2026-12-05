import cluster, { type Worker } from 'node:cluster'
import fs from 'node:fs'
import os from 'node:os'
import { log } from '@/common/log'

export const getCpuCount = (): number => {
  try {
    // Try cgroup v1
    const quotaPath = '/sys/fs/cgroup/cpu/cpu.cfs_quota_us'
    const periodPath = '/sys/fs/cgroup/cpu/cpu.cfs_period_us'

    if (fs.existsSync(quotaPath) && fs.existsSync(periodPath)) {
      const quota = Number(fs.readFileSync(quotaPath, 'utf8'))
      const period = Number(fs.readFileSync(periodPath, 'utf8'))

      if (quota > 0 && period > 0) {
        return Math.floor(quota / period)
      }
    }

    // Try cgroup v2
    const maxPath = '/sys/fs/cgroup/cpu.max'
    if (fs.existsSync(maxPath)) {
      const firstLine = fs.readFileSync(maxPath, 'utf8').split('\n')[0]
      if (firstLine) {
        const [quota, period] = firstLine.split(' ')
        if (quota !== 'max') {
          return Math.floor(Number(quota) / Number(period))
        }
      }
    }
  } catch (error: any) {
    console.error('Error reading cgroup info:', error.message)
  }
  // 无 cgroup 信息或未设置 CPU 限额（v1 quota=-1 / v2 quota=max）时，回退到系统可用核数，
  // 避免裸机或未限额容器只启动 1 个进程
  return os.availableParallelism()
}

// worker 启动即崩溃时按指数退避重启，避免「崩溃 → 立即重启」的热循环
const RESTART_BASE_DELAY_MS = 1000
const RESTART_MAX_DELAY_MS = 30_000
// worker 自 fork 后存活超过该时长视为启动成功，重置连续失败计数
const RESTART_STABLE_MS = 60_000
// 连续重启超过该次数后退出主进程，交由编排系统（Docker / K8s）处理
const RESTART_MAX_ATTEMPTS = 10

export const clusterRun = async (callback: () => Promise<any>): Promise<void> => {
  if (!cluster.isPrimary) {
    await callback()
    return
  }

  const cpuCount = getCpuCount()
  if (cpuCount <= 1) {
    await callback()
    return
  }

  // 按 worker 槽位记录连续失败次数与启动时间，避免多进程下共享计数被首轮崩溃耗尽
  const workerStates = new Map<number, { consecutiveFailures: number; startedAt: number }>()

  const forkWorker = (consecutiveFailures = 0) => {
    const worker = cluster.fork()
    workerStates.set(worker.id, { consecutiveFailures, startedAt: Date.now() })
  }

  const exitPrimary = async (context: Record<string, unknown>, message: string) => {
    log.error(context, message)
    // 生产环境日志为异步输出，留出落盘时间再退出
    await Bun.sleep(50)
    process.exit(1)
  }

  // 先注册监听再 fork，避免 worker 在启动阶段崩溃时漏掉重启
  // @ts-expect-error @types/node 24/26 并存，两版 ambient 声明合并后 Cluster 丢失 on 类型
  cluster.on('exit', (worker: Worker, code: number | null, signal: string | null) => {
    const state = workerStates.get(worker.id)
    workerStates.delete(worker.id)
    // worker 自 fork 后存活超过 RESTART_STABLE_MS 视为启动成功，本次崩溃重新从第一次退避开始
    const previousFailures =
      state && Date.now() - state.startedAt < RESTART_STABLE_MS ? state.consecutiveFailures : 0
    const consecutiveFailures = previousFailures + 1

    const context = {
      workerId: worker.id,
      pid: worker.process.pid,
      code,
      signal,
      consecutiveFailures,
    }

    if (consecutiveFailures > RESTART_MAX_ATTEMPTS) {
      void exitPrimary(context, 'cluster worker exited too many times, exiting primary process')
      return
    }

    // 第 n 次重启等待 1s、2s、4s…… 上限 30s
    const delayMs = Math.min(
      RESTART_BASE_DELAY_MS * 2 ** (consecutiveFailures - 1),
      RESTART_MAX_DELAY_MS,
    )
    log.warn({ ...context, delayMs }, 'cluster worker exited, restarting...')

    setTimeout(() => {
      try {
        forkWorker(consecutiveFailures)
      } catch (error: any) {
        void exitPrimary(
          { ...context, error: error?.message },
          'cluster fork failed, exiting primary process',
        )
      }
    }, delayMs)
  })

  for (let i = 0; i < cpuCount; i++) {
    forkWorker()
    await Bun.sleep(100)
  }
}
