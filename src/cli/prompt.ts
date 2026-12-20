/** Windowed TUI built on Blessed's ready-made widgets (no hand-rolled ANSI). */
import blessed from 'blessed';

export interface InteractiveResult {
  text: string;
  task: boolean;
  tags: string[];
}

interface PromptOptions {
  timestamp: string;
  date: string;
  notePath?: string;
  suggestions: string[];
  initialText?: string;
  initialTask?: boolean;
}

/** Full-screen capture form using blessed screen / textarea / list widgets. */
export async function runInteractivePrompt(options: PromptOptions): Promise<InteractiveResult | null> {
  if (!process.stdin.isTTY) {
    throw new Error('交互模式需要终端 TTY（tmux popup / 普通终端都可以）');
  }

  return new Promise<InteractiveResult | null>(resolve => {
    const screen = blessed.screen({
      smartCSR: true,
      fullUnicode: true,
      title: 'jp · Journal',
    });

    const outer = blessed.box({
      parent: screen, top: 0, left: 0, width: '100%', height: '100%',
      border: { type: 'line' },
      style: { border: { fg: 'magenta' } },
    });

    const header = blessed.box({
      parent: outer, top: 0, left: 1, width: '100%-2', height: 1,
      tags: true, style: { fg: 'magenta' },
    });

    const editorPane = blessed.box({
      parent: outer, top: 2, left: 1, width: '66%-2', height: '100%-6',
      border: { type: 'line' }, label: ' 正文 ',
      style: { border: { fg: 'magenta' }, label: { fg: 'magenta' } },
    });
    const editor = blessed.textarea({
      parent: editorPane, top: 0, left: 1, width: '100%-2', height: '100%-2',
      keys: true, mouse: true, inputOnFocus: true,
      style: { fg: 'white', bg: 'default', focus: { bg: 'black' } },
    });

    const tagsPane = blessed.box({
      parent: outer, top: 2, left: '66%', width: '34%-2', height: '100%-6',
      border: { type: 'line' }, label: ' 标签 ',
      style: { border: { fg: 'cyan' }, label: { fg: 'cyan' } },
    });
    const tags = options.suggestions.slice(0, 8);
    const chosen = new Set<number>();
    const tagItems = (): string[] => tags.map((tag, index) =>
      ` ${chosen.has(index) ? '✓' : ' '} ${tag}`);
    const tagList = blessed.list({
      parent: tagsPane, top: 0, left: 1, width: '100%-2', height: '100%-2',
      keys: true, mouse: true, items: tagItems(),
      style: { fg: 'white', selected: { bg: 'cyan', fg: 'black' }, item: { fg: 'white' } },
    });

    const status = blessed.box({
      parent: outer, top: '100%-3', left: 1, width: '100%-2', height: 1, tags: true,
      style: { fg: 'magenta' },
    });
    blessed.box({
      parent: outer, top: '100%-2', left: 1, width: '100%-2', height: 1,
      content: ' Ctrl+S 保存 · Ctrl+T 任务 · Tab 切换窗口 · ↑↓ 选择标签 · Esc 取消',
      style: { fg: 'grey' },
    });

    let task = options.initialTask ?? false;
    let focus: 'editor' | 'tags' = 'editor';
    let settled = false;

    const file = options.notePath
      ? `…/${options.notePath.split('/').slice(-3).join('/')}`
      : `${options.date}.md`;
    const update = (): void => {
      const lines = editor.getValue().split('\n');
      header.setContent(` {magenta}${options.date}  ${options.timestamp}{/}  ${task ? '{bold}● 任务{/}' : '● 备忘'}`);
      const mode = focus === 'editor' ? '编辑' : '选标签';
      status.setContent(
        ` {magenta}${mode}{/}  ${file}   行 ${lines.length},列 ${lines[lines.length - 1].length + 1}   标签 ${chosen.size}   ${options.timestamp}`);
    };

    const finish = (result: InteractiveResult | null): void => {
      if (settled) return;
      settled = true;
      try { screen.destroy(); } catch { /* already gone */ }
      resolve(result);
    };
    const submit = (): void => finish({
      text: editor.getValue().trim(),
      task,
      tags: [...chosen].map(index => tags[index]).filter(Boolean),
    });
    const toggleTask = (): void => { task = !task; update(); };
    const switchFocus = (): void => {
      focus = focus === 'editor' ? 'tags' : 'editor';
      if (focus === 'tags') tagList.focus();
      else editor.focus();
      update();
    };
    const toggleSelectedTag = (): void => {
      const index = (tagList as unknown as { selected: number }).selected;
      if (index < 0 || index >= tags.length) return;
      if (chosen.has(index)) chosen.delete(index);
      else chosen.add(index);
      tagList.setItems(tagItems());
      tagList.select(index);
      update();
    };
    const isCtrl = (key: { ctrl?: boolean; name?: string }, name: string): boolean =>
      Boolean(key?.ctrl && key.name === name);

    editor.setValue(options.initialText ?? '');
    screen.key(['escape', 'C-c'], () => finish(null));
    screen.key(['C-s'], submit);
    screen.key(['C-t'], toggleTask);
    screen.key(['tab'], switchFocus);
    screen.on('keypress', (_char: string, key: { ctrl?: boolean; name?: string }) => {
      if (key?.ctrl && key.name === 's') { submit(); return; }
      if (key?.ctrl && key.name === 't') { toggleTask(); return; }
      if (key?.name === 'tab') { switchFocus(); return; }
      if (key?.name === 'space' && focus === 'tags') {
        toggleSelectedTag();
      }
    });
    tagList.on('keypress', (_char: string, key: { ctrl?: boolean; name?: string }) => {
      if (key?.name === 'tab') { switchFocus(); return; }
      if (isCtrl(key, 's')) { submit(); return; }
      if (isCtrl(key, 't')) { toggleTask(); return; }
      if (key?.name === 'space') toggleSelectedTag();
    });
    editor.on('keypress', (_char: string, key: { ctrl?: boolean; name?: string }) => {
      if (key?.name === 'tab') { switchFocus(); return; }
      if (isCtrl(key, 's')) { submit(); return; }
      if (isCtrl(key, 't')) { toggleTask(); return; }
      if (key?.name === 'space' && focus === 'tags') { toggleSelectedTag(); return; }
      update();
    });

    update();
    editor.focus();
    screen.render();
  });
}
