// Process-local cache only. Blob remains the durable source of truth.
export function createBlobRecordCache({
  read,
  write,
  remove,
  policy,
  maxEntries = 2_000,
  retryMs = 15_000,
  now = Date.now
}) {
  const entries = new Map();
  const pending = new Map();
  let nextPruneAt = 0;
  const copy = value => structuredClone(value);

  function locked(key, action) {
    const previous = pending.get(key) ?? Promise.resolve();
    const task = previous.catch(() => {}).then(action);
    pending.set(key, task);
    const cleanup = () => {
      if (pending.get(key) === task) pending.delete(key);
    };
    task.then(cleanup, cleanup);
    return task;
  }

  function remember(key, entry) {
    const time = now();
    if (time >= nextPruneAt) {
      for (const [candidate, cached] of entries) {
        if (Math.max(cached.staleUntil ?? 0, cached.retryAt ?? 0) <= time) {
          entries.delete(candidate);
        }
      }
      nextPruneAt = time + retryMs;
    }
    entries.delete(key);
    while (entries.size >= maxEntries) entries.delete(entries.keys().next().value);
    entries.set(key, entry);
  }

  function rememberValue(key, value) {
    const options = policy(key);
    const time = now();
    const expiresAt = time + (value === null ? options.negativeTtlMs ?? options.ttlMs : options.ttlMs);
    remember(key, {
      hasValue: true,
      value: copy(value),
      expiresAt,
      staleUntil: expiresAt + (options.staleMs ?? 0),
      retryAt: 0,
      error: null
    });
  }

  function canUseStale(entry, options) {
    return options.allowStale !== false && entry?.hasValue && now() < entry.staleUntil;
  }

  async function load(key, { force = false } = {}) {
    const options = policy(key);
    const entry = entries.get(key);
    if (!force && entry?.hasValue && now() < entry.expiresAt) {
      entries.delete(key);
      entries.set(key, entry);
      return copy(entry.value);
    }
    if (entry?.error && now() < entry.retryAt) {
      if (!force && canUseStale(entry, options)) return copy(entry.value);
      throw entry.error;
    }
    try {
      const value = await read(key);
      rememberValue(key, value);
      return copy(value);
    } catch (error) {
      const failed = { ...entry, error, retryAt: now() + retryMs };
      remember(key, failed);
      if (!force && canUseStale(failed, options)) return copy(failed.value);
      throw error;
    }
  }

  return {
    get(key, options) {
      return locked(key, () => load(key, options));
    },
    set(key, value) {
      const snapshot = copy(value);
      return locked(key, async () => {
        await write(key, snapshot);
        rememberValue(key, snapshot);
        return copy(snapshot);
      });
    },
    delete(key) {
      return locked(key, async () => {
        await remove(key);
        rememberValue(key, null);
      });
    },
    update(key, change) {
      return locked(key, async () => {
        // Mutations must not be based on an old polling cache entry.
        const current = await load(key, { force: true });
        if (current === null) return null;
        const next = await change(current);
        await write(key, next);
        rememberValue(key, next);
        return copy(next);
      });
    },
    count(predicate) {
      let count = 0;
      for (const [key, entry] of entries) {
        if (entry.hasValue && now() < entry.expiresAt && predicate(key, copy(entry.value))) count++;
      }
      return count;
    },
    get size() { return entries.size; }
  };
}
