/** Round-trip text through the user's $VISUAL / $EDITOR. */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

/**
 * Open the editor on a temp file seeded with `initial` and return the saved
 * text, trimmed. An empty result means the user cancelled (git-commit style).
 */
export function editText(initial = ''): string {
  const temp = path.join(tmpdir(), `journal-partner-${process.pid}-${Date.now()}.md`);
  const command = process.env.VISUAL || process.env.EDITOR || 'vi';
  try {
    writeFileSync(temp, initial, 'utf8');
    const result = spawnSync('/bin/sh', ['-c', `${command} "$1"`, 'sh', temp], { stdio: 'inherit' });
    if (result.error) throw result.error;
    return readFileSync(temp, 'utf8').trim();
  } finally {
    if (existsSync(temp)) rmSync(temp, { force: true });
  }
}
