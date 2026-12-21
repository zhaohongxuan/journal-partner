// Bundle the terminal client (including Ink + React) into one ESM file.
// Shared by `npm run build:cli` and the CLI/TUI tests.
import { build } from 'esbuild';
import { chmodSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = new URL('..', import.meta.url);
const packageJson = JSON.parse(readFileSync(fileURLToPath(new URL('package.json', root)), 'utf8'));

// Ink only loads devtools when DEV=true, but the bundled devtools module keeps
// a static import. Replace the (uninstalled) package with an inert stub.
const stubDevtools = {
  name: 'stub-react-devtools-core',
  setup(build) {
    build.onResolve({ filter: /^react-devtools-core$/ }, () => ({ path: 'react-devtools-core', namespace: 'stub' }));
    build.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
      contents: 'export default { initialize() {}, connectToDevTools() {} };',
      loader: 'js',
    }));
  },
};

export function cliBuildOptions(overrides = {}) {
  return {
    entryPoints: [fileURLToPath(new URL('src/cli/main.ts', root))],
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    plugins: [stubDevtools],
    define: {
      'process.env.NODE_ENV': '"production"',
      'process.env.JP_VERSION': JSON.stringify(packageJson.version),
    },
    // Bundled CommonJS dependencies (React) may require Node built-ins.
    banner: { js: 'import { createRequire as __jpCreateRequire } from "node:module"; const require = __jpCreateRequire(import.meta.url);' },
    logLevel: 'warning',
    ...overrides,
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const outfile = fileURLToPath(new URL('dist/cli.mjs', root));
  await build(cliBuildOptions({ outfile }));
  chmodSync(outfile, 0o755);
}
