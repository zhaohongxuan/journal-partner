/** Optional backend: hand capture to the running Obsidian via URL protocol. */
import { spawnSync } from 'node:child_process';

/**
 * Build the protocol URL. Obsidian decodes %XX but does not treat `+` as a
 * space, so encodeURIComponent is required (URLSearchParams would emit `+`).
 */
export function buildObsidianUrl(text: string, timestamp?: string): string {
  const parts = [`text=${encodeURIComponent(text)}`];
  if (timestamp) parts.push(`time=${encodeURIComponent(timestamp)}`);
  return `obsidian://journal-partner?${parts.join('&')}`;
}

/** Open a URL with the OS handler; throws when no handler is available. */
export function openUrl(url: string): void {
  const result = process.platform === 'darwin'
    ? spawnSync('open', [url], { stdio: 'ignore' })
    : process.platform === 'win32'
      ? spawnSync('cmd', ['/c', 'start', '', url], { stdio: 'ignore' })
      : spawnSync('xdg-open', [url], { stdio: 'ignore' });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`无法打开 Obsidian 链接（${result.status}）。请确认 Obsidian 已安装并注册 obsidian:// 协议。`);
}
