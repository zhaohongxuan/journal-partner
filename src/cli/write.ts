/** Read-modify-write with mtime conflict detection and atomic commit. */
import { open, readFile, rename, stat, mkdir } from 'node:fs/promises';
import path from 'node:path';

export interface Snapshot {
  content: string;
  mtimeMs: number | null;
}

export async function readSnapshot(filePath: string): Promise<Snapshot> {
  try {
    const info = await stat(filePath);
    return { content: await readFile(filePath, 'utf8'), mtimeMs: info.mtimeMs };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { content: '', mtimeMs: null };
    }
    throw error;
  }
}

export class ConflictError extends Error {
  constructor(filePath: string) {
    super(`文件在读取后被改动，已中止写入以避免覆盖：${filePath}\n请重试。`);
    this.name = 'ConflictError';
  }
}

/** Commit content only if the file still has the mtime we read. */
export async function commit(filePath: string, content: string, expectedMtimeMs: number | null): Promise<void> {
  let current: number | null = null;
  try {
    current = (await stat(filePath)).mtimeMs;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  if (current !== expectedMtimeMs) throw new ConflictError(filePath);

  const dir = path.dirname(filePath);
  await mkdir(dir, { recursive: true });
  const temp = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${Date.now()}.tmp`);
  const handle = await open(temp, 'w');
  try {
    await handle.writeFile(content, 'utf8');
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(temp, filePath);
}
