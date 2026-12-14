export const SLOW_NOTICE_MS = 400;

export function noticeIfSlow<T>(work: Promise<T>, notice: () => void, ms = SLOW_NOTICE_MS): Promise<T> {
  const timer = setTimeout(notice, ms);
  return work.finally(() => clearTimeout(timer));
}

export function oneAtATimeEach<K>(job: (key: K) => Promise<void>) {
  const running = new Map<K, Promise<void>>();
  return (key: K) => {
    const current = running.get(key);
    if (current) return current;
    const started = job(key).finally(() => { running.delete(key); });
    running.set(key, started);
    return started;
  };
}

export function oneAtATime(job: () => Promise<void>) {
  const each = oneAtATimeEach<null>(() => job());
  return () => each(null);
}
