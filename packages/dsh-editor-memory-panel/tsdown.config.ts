import { fileURLToPath } from 'node:url'
import { defineConfig } from 'tsdown'

const shim = (name: string) => fileURLToPath(new URL(`./src/shims/${name}.ts`, import.meta.url))

export default defineConfig([
  {
    entry: { index: 'src/index.ts' },
    format: ['esm'], dts: true, clean: true, outDir: 'lib', platform: 'node', target: 'node22', sourcemap: true, hash: false,
    deps: { neverBundle: ['@deepseek-ai/cordis'] },
    outExtensions: () => ({ dts: '.d.ts', js: '.js' }),
  },
  {
    entry: { 'client.inner': 'src/client.tsx' }, format: ['cjs'], dts: false, clean: false, outDir: 'lib',
    platform: 'browser', target: 'es2022', sourcemap: true, hash: false,
    /* 客户端插件由 wrap-client 包成单文件交给 DSH 模块加载器：内联动态导入，
       不产出同目录的 require("./*.cjs") 分块。 */
    outputOptions: { codeSplitting: false },
    /* deep-view 的 math/map 视图依赖 mafs / maplibre-gl；本面板卡片不会渲染
       这些节点，构建期替成本地桩，避免 CJS 顶层 require 打到 DSH 模块表。 */
    alias: {
      'mafs': shim('mafs'),
      'maplibre-gl': shim('maplibre-gl'),
    },
    deps: {
      alwaysBundle: [
        'dsh-editor-workbench/contracts',
        'dsh-editor-seats',
        'dsh-editor-seats/seat-button',
        /^@klarkxy\/dsh-deep-view(?:\/|$)/,
        '@dagrejs/dagre',
        '@dagrejs/graphlib',
      ],
      neverBundle: [
        'react',
        'react-dom',
        'react/jsx-runtime',
        // DSH 客户端模块表提供官方 primitives（deep-view widget 只从中取 Menu）。
        '@deepseek-ai/dsh-client-ui-primitives',
      ],
    },
    outExtensions: () => ({ dts: '.d.ts', js: '.cjs' }),
  },
])
