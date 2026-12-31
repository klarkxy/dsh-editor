/*
 * deep-view 的 map 视图懒加载依赖 maplibre-gl；编辑器卡片不会挂载 map 节点。
 * DSH 客户端模块表里没有 maplibre-gl，构建期换成本地桩，避免 CJS 顶层
 * require("maplibre-gl") 在加载插件时失败。
 */
export const Map = null
export const NavigationControl = null
export const AttributionControl = null
export const LngLatBounds = null
export const setWorkerUrl = (): void => {}
