import { defineConfig } from 'vite';
import monkey from 'vite-plugin-monkey';
import pkg from './package.json';

const REPO = 'dawnSwS/gemini-power-suite';
const RELEASE_BASE = `https://github.com/${REPO}/releases/latest/download`;

export default defineConfig(({ mode }) => {
  const shouldMinify = mode !== 'readable';

  return {
    build: {
      minify: shouldMinify ? 'esbuild' : false,
      target: 'es2022',
      cssMinify: shouldMinify,
      emptyOutDir: true,
    },
    plugins: [
      monkey({
        entry: 'src/main.ts',
        userscript: {
          name: 'Gemini Power Suite',
          namespace: 'https://gemini.google.com/',
          version: pkg.version,
          description:
            'Gemini 增强套件：确认卡片自动允许、防模型自动降级、Ctrl+U/⌘+U 上传快捷键、历史消息与附件增删改',
          author: 'dawnSwS',
          match: ['https://gemini.google.com/*'],
          'run-at': 'document-start',
          noframes: true,
          updateURL: `${RELEASE_BASE}/gemini-power-suite.meta.js`,
          downloadURL: `${RELEASE_BASE}/gemini-power-suite.user.js`,
        },
        build: {
          fileName: shouldMinify
            ? 'gemini-power-suite.user.js'
            : 'gemini-power-suite.readable.user.js',
          metaFileName: true,
        },
      }),
    ],
  };
});
