import { defineStyles } from '../design-system/layers.ts'

/*
 * 只读参考文档预览面（Office / PDF）：复用「原稿」主题 tokens 与栏头尺度，
 * 在工作台中央稿纸格内覆盖呈现，不卸载底层 CodeMirror 实例。
 */
defineStyles('dsh.surfaces', 'dsh-reference-preview', `
.dsh-reference-preview {
  display: flex;
  flex-direction: column;
  width: 100%;
  height: 100%;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
  background: var(--dsh-ui-bg);
  color: var(--dsh-ui-text);
}
.shell .editor-cell > .dsh-reference-preview {
  position: absolute;
  inset: 0;
  z-index: var(--dsh-ui-z-base);
}
.dsh-reference-preview__header {
  flex: none;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--dsh-ui-space-3);
  min-height: var(--dsh-ui-header-height);
  padding: var(--dsh-ui-space-2) var(--dsh-ui-space-4);
  border-bottom: 0.5px solid var(--dsh-ui-line);
  background: var(--dsh-ui-bg);
  min-width: 0;
}
.dsh-reference-preview__title-group {
  display: flex;
  align-items: center;
  gap: var(--dsh-ui-space-2);
  min-width: 0;
  flex: 1 1 auto;
}
.dsh-reference-preview__icon {
  display: inline-flex;
  flex: none;
  color: var(--dsh-ui-muted);
}
.dsh-reference-preview__heading {
  display: flex;
  flex-direction: column;
  min-width: 0;
}
.dsh-reference-preview__name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--dsh-ui-text);
  font-size: var(--dsh-ui-text-base);
  font-weight: var(--dsh-ui-weight-medium);
  line-height: var(--dsh-ui-leading-tight);
}
.dsh-reference-preview__path {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--dsh-ui-muted);
  font-size: var(--dsh-ui-text-xs);
  line-height: var(--dsh-ui-leading-tight);
}
.dsh-reference-preview__badge-wrap {
  flex: none;
  display: inline-flex;
  align-items: center;
}
.dsh-reference-preview__actions {
  flex: none;
  display: flex;
  align-items: center;
  gap: var(--dsh-ui-space-2);
}
.dsh-reference-preview__notice {
  flex: none;
  margin: var(--dsh-ui-space-2) var(--dsh-ui-space-4) 0;
}
.dsh-reference-preview__body {
  flex: 1 1 auto;
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  background: var(--dsh-ui-bg);
}
.dsh-reference-preview__stage {
  flex: 1 1 auto;
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  padding: var(--dsh-ui-space-3) var(--dsh-ui-space-4) var(--dsh-ui-space-4);
}
.dsh-reference-preview__frame {
  flex: 1 1 auto;
  width: 100%;
  height: 100%;
  min-width: 0;
  min-height: 0;
  border: 0.5px solid var(--dsh-ui-line);
  border-radius: var(--dsh-ui-radius-lg);
  background: var(--dsh-ui-raised);
}
.dsh-reference-preview__state {
  flex: 1 1 auto;
  min-height: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: var(--dsh-ui-space-3);
  padding: var(--dsh-ui-space-6);
  text-align: center;
}
.dsh-reference-preview__error-box {
  max-width: 34rem;
  width: 100%;
  text-align: start;
}
@media (max-width: 760px) {
  .dsh-reference-preview__header {
    flex-wrap: wrap;
    padding-inline: var(--dsh-ui-space-3);
  }
  .dsh-reference-preview__stage {
    padding: var(--dsh-ui-space-2) var(--dsh-ui-space-3) var(--dsh-ui-space-3);
  }
}
@media (forced-colors: active) {
  .dsh-reference-preview__header {
    border-bottom: 1px solid CanvasText;
  }
  .dsh-reference-preview__frame {
    border: 1px solid CanvasText;
  }
}
`)

/*
 * 预览开启时只隐藏底层稿纸（visibility: hidden + pointer-events: none），
 * 不卸载 EditorColumn 也不改写其 inline display，保持 CodeMirror 滚动与缓冲状态。
 */
defineStyles('dsh.state', 'dsh-reference-preview-state', `
.shell .editor-cell:has(> .dsh-reference-preview) > .editor,
.shell .editor-cell:has(> .dsh-reference-preview) > .editor-stack,
.shell .editor-cell:has(> .dsh-reference-preview) > .empty-paper {
  visibility: hidden;
  pointer-events: none;
}
`)
