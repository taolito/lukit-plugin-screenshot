/**
 * 单槽 latest-wins 异步执行器：
 * 在当前任务执行期间收到的新任务仅保留最新一份，完成后立即无缝执行最新任务，
 * 避免并发 IPC 洪泛，也无需 setTimeout 防抖猜测耗时。
 */
export interface LatestRunner<T> {
  enqueue: (job: T) => void;
  cancel: () => void;
  isBusy: () => boolean;
}

export function createLatestRunner<T>(
  run: (job: T, isStale: () => boolean) => Promise<void>
): LatestRunner<T> {
  let inFlight = false;
  let pending: T | null = null;
  let generation = 0;

  const pump = (): void => {
    if (inFlight || pending === null) return;
    const job = pending;
    pending = null;
    inFlight = true;
    const runGen = ++generation;
    const isStale = () => runGen !== generation || pending !== null;

    void Promise.resolve()
      .then(() => run(job, isStale))
      .catch(() => {})
      .finally(() => {
        inFlight = false;
        if (pending !== null) {
          pump();
        }
      });
  };

  return {
    enqueue(job: T) {
      pending = job;
      pump();
    },
    cancel() {
      generation++;
      pending = null;
    },
    isBusy: () => inFlight,
  };
}
