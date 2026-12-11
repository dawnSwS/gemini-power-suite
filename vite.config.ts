import { defineConfig, type Plugin } from 'vite';
import monkey from 'vite-plugin-monkey';
import { gzipSync } from 'node:zlib';
import pkg from './package.json';

const REPO = 'dawnSwS/gemini-power-suite';
const RELEASE_BASE = `https://github.com/${REPO}/releases/latest/download`;

function gzipInlineCssPlugin(enabled: boolean): Plugin {
  return {
    name: 'gzip-inline-css',
    enforce: 'post',
    transform(code, id) {
      if (!enabled || !id.endsWith('.css?inline')) return null;
      const m = code.match(/export\s+default\s+("(?:\\.|[^"\\])*")\s*;?/);
      if (!m) return null;
      const css: string = JSON.parse(m[1]);
      const b64 = gzipSync(Buffer.from(css, 'utf8'), { level: 9 }).toString('base64');
      // Prefix with 'gz:' so runtime knows to decompress via native DecompressionStream
      return {
        code: `export default ${JSON.stringify('gz:' + b64)};`,
        map: null,
      };
    },
  };
}

export default defineConfig(({ mode }) => {
  const shouldMinify = mode !== 'readable';

  return {
    define: {
      __DEBUG__: JSON.stringify(!shouldMinify),
    },
    build: {
      minify: shouldMinify ? 'terser' : false,
      target: 'es2022',
      cssMinify: shouldMinify,
      emptyOutDir: true,
      terserOptions: shouldMinify
        ? {
            ecma: 2020,
            compress: {
              ecma: 2020,
              passes: 3,
              toplevel: true,
              drop_debugger: true,
              unsafe_arrows: true,
              unsafe_methods: true,
              unsafe_comps: true,
            },
            mangle: {
              toplevel: true,
            },
            format: {
              comments: false,
            },
          }
        : undefined,
    },
    plugins: [
      gzipInlineCssPlugin(shouldMinify),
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
