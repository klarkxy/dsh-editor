/*
 * deep-view 的 math 视图懒加载依赖 mafs；编辑器卡片只渲染 text/code/diff/
 * disclosure/submit 等节点，不会挂载 math 节点。DSH 客户端模块表里没有
 * mafs，构建期换成本地桩，避免 CJS 顶层 require("mafs") 在加载插件时失败。
 */
type Stub = () => null

export const Mafs: Stub = () => null
export const Coordinates: Stub = () => null
export const Plot: Stub = () => null
export const Point: Stub = () => null
export const Polygon: Stub = () => null
export const Text: Stub = () => null
export const Vector: Stub = () => null
export const useMovablePoint: Stub = () => null
