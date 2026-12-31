import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

const root = fileURLToPath(new URL('.', import.meta.url))

function cssAsTextModule(id: string): string | null {
  const file = id.split('?')[0]
  if (!file.endsWith('.css')) return null
  try {
    return `export default ${JSON.stringify(readFileSync(file, 'utf8'))}`
  } catch {
    return null
  }
}

export default defineConfig({
  plugins: [{
    name: 'css-as-text',
    enforce: 'pre',
    load(id) {
      return cssAsTextModule(id)
    },
    transform(_code, id) {
      return cssAsTextModule(id)
    },
  }],
  resolve: {
    alias: {
      // 官方 primitives 在 Node 里只导出插件 apply；测试用桩补上 deep-view 取用的 Menu。
      '@deepseek-ai/dsh-client-ui-primitives': `${root}packages/dsh-editor-shell/test/support/primitives-shim.tsx`,
      'dsh-manuscript/host-api': `${root}packages/dsh-manuscript/src/host-api.ts`,
      'dsh-manuscript/client/editor-core': `${root}packages/dsh-manuscript/src/client/editor-core/index.ts`,
      'dsh-editor-workbench/contracts': `${root}packages/dsh-editor-workbench/src/contracts.ts`,
      'dsh-editor-workbench/tools': `${root}packages/dsh-editor-workbench/src/tools/tools.ts`,
      'dsh-editor-workbench': `${root}packages/dsh-editor-workbench/src/index.ts`,
      'dsh-editor-workspace-kit/frontmatter': `${root}packages/dsh-editor-workspace-kit/src/frontmatter.ts`,
      'dsh-editor-workspace-kit/natural-order': `${root}packages/dsh-editor-workspace-kit/src/natural-order.ts`,
      'dsh-editor-workspace-kit': `${root}packages/dsh-editor-workspace-kit/src/index.ts`,
      'dsh-editor-seats/tokens': `${root}packages/dsh-editor-seats/src/tokens.ts`,
      'dsh-editor-seats/seat-button': `${root}packages/dsh-editor-seats/src/seat-button.tsx`,
      'dsh-editor-seats': `${root}packages/dsh-editor-seats/src/index.ts`,
      'dsh-editor-shell/seats': `${root}packages/dsh-editor-shell/src/seats.ts`,
      'dsh-editor-novel-kernel/contracts': `${root}packages/dsh-editor-novel-kernel/src/contracts.ts`,
    },
  },
  test: {
    watch: false,
    // deep-view 装在 node_modules 里，需要内联才能让上面的 primitives 别名与源码转换生效。
    server: { deps: { inline: [/@klarkxy\/dsh-deep-view/] } },
    include: [
      'packages/*/src/**/*.spec.{ts,tsx}',
      'packages/*/test/**/*.spec.{ts,tsx}',
      'apps/*/src/**/*.spec.{ts,tsx}',
      'apps/*/test/**/*.spec.{ts,tsx}',
      'scripts/**/*.spec.mjs',
    ],
  },
})
