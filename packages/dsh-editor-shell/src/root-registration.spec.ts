import { describe, expect, it } from 'vitest'
import { ROOT_ID, registerRoot } from './root-registration.ts'

describe('root registration', () => {
  it('keeps the private root and declares the extensions dock plus the plugins settings seat', () => {
    let received: unknown
    registerRoot({ slots: { register: (spec) => { received = spec } } } as never, () => null)
    expect(received).toEqual({
      name: 'root',
      id: ROOT_ID,
      priority: -100,
      label: 'DSH 编辑器',
      children: {
        'dsh-editor.official-input': { kind: 'single', scope: 'session' },
        'conversation.chat.markdown.fence': { kind: 'hoc', scope: 'session' },
        'plugins.add.actions': { kind: 'list', scope: 'root' },
        'plugins.tab': { kind: 'list', scope: 'root' },
        'plugins.item': { kind: 'list', scope: 'root' },
        'plugins.bundle.activation': { kind: 'keyed', scope: 'root' },
        'plugins.bundle.config': { kind: 'keyed', scope: 'root' },
        'plugins.row.config': { kind: 'keyed', scope: 'root' },
        'plugins.detail.actions': { kind: 'list', scope: 'root' },
        'plugins.detail.badge': { kind: 'list', scope: 'root' },
        'plugins.detail.section': { kind: 'list', scope: 'root' },
        'rightbar': { kind: 'single', scope: 'root' },
        'shell.overlay': { kind: 'list', scope: 'root' },
        'settings.general.item': { kind: 'list', scope: 'root' },
        'dsh-editor.extensions': { kind: 'list', scope: 'root' },
        'dsh-editor.settings.plugins': { kind: 'list', scope: 'root' },
        'dsh-editor.settings.zhihu': { kind: 'list', scope: 'root' },
        'dsh-editor.sidebar.tools': { kind: 'list', scope: 'root' },
        'dsh-editor.center.overlays': { kind: 'list', scope: 'root' },
        'dsh-editor.chat.events': { kind: 'list', scope: 'root' },
        'dsh-editor.settings.models': { kind: 'list', scope: 'root' },
        'settings.section': { kind: 'list', scope: 'root' },
      },
    })
  })
})
