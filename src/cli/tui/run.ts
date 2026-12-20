/** Mount the Ink app full-screen and resolve with the number of entries written. */
import React from 'react';
import { render } from 'ink';
import { editText } from '../editor';
import { App, type AppProps } from './app';

export type TuiOptions = Omit<AppProps, 'onExit' | 'editText'>;

export async function runTui(options: TuiOptions): Promise<number> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error('交互模式需要终端 TTY（tmux popup / 普通终端都可以）');
  }
  let written = 0;
  const instance = render(
    React.createElement(App, { ...options, editText, onExit: (count: number) => { written = count; } }),
    { exitOnCtrlC: false, alternateScreen: true },
  );
  await instance.waitUntilExit();
  return written;
}
