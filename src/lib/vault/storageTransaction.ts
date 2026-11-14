type Write = readonly [key: string, value: string | null];

function write(key: string, value: string | null): void {
  if (value === null) localStorage.removeItem(key);
  else localStorage.setItem(key, value);
}

/** Synchronous writes with reverse rollback, including a second pass for quota failures. */
export function writeStorage(writes: readonly Write[]): () => void {
  const originals = writes.map(([key]) => localStorage.getItem(key));
  const done: number[] = [];
  const rollback = () => {
    const retry: number[] = [];
    for (const index of [...done].reverse()) {
      const [key, value] = writes[index];
      if (localStorage.getItem(key) !== value) continue;
      try { write(key, originals[index]); } catch { retry.push(index); }
    }
    const failures: unknown[] = [];
    for (const index of retry) {
      try { write(writes[index][0], originals[index]); } catch (error) { failures.push(error); }
    }
    if (failures.length) throw new AggregateError(failures, 'Storage rollback failed');
  };
  try {
    for (let index = 0; index < writes.length; index++) {
      write(...writes[index]);
      done.push(index);
    }
  } catch (error) {
    try { rollback(); } catch (rollbackError) { throw new AggregateError([error, rollbackError], 'Storage write and rollback failed'); }
    throw error;
  }
  return rollback;
}
