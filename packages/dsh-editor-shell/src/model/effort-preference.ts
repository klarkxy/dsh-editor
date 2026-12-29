/**
 * Client-side memory for explicit reasoning-effort selections, keyed by
 * `(provider, model)` route.
 *
 * Host `selectModel` persists `{ provider, model, reasoningEffort? }` as the
 * session/default selection. When a user switches models from the picker, a
 * bare `{ provider, model }` pick clears `reasoningEffort` unless we re-attach
 * the last confirmed explicit effort supported by the destination model.
 *
 * Invariants:
 * - Only confirmed `ok: true` selections update memory.
 * - Choosing default (`reasoningEffort: undefined`) explicitly clears the
 *   route's entry so the model follows its adapter default.
 * - A remembered effort is re-attached only when the destination route's
 *   catalog explicitly advertises that effort id.
 * - Reads never mutate; memory is page-lifetime only (no disk persistence).
 */

export interface EffortRoute {
  provider: string
  model: string
}

export interface EffortSelection extends EffortRoute {
  reasoningEffort?: string
}

export interface RouteReasoning {
  efforts?: readonly string[]
}

export type EffortSelectResult = { ok: boolean; error?: unknown } | undefined

export type EffortSelectFn = (selection: EffortSelection) => Promise<EffortSelectResult> | EffortSelectResult

const routeCacheKey = (route: EffortRoute): string => JSON.stringify([route.provider, route.model])

export class EffortPreference {
  private readonly efforts = new Map<string, string>()

  effortFor(route: EffortRoute): string | undefined {
    return this.efforts.get(routeCacheKey(route))
  }

  remember(route: EffortRoute, effort: string | undefined): void {
    const key = routeCacheKey(route)
    if (effort === undefined) this.efforts.delete(key)
    else this.efforts.set(key, effort)
  }

  resolve(route: EffortRoute, reasoning: RouteReasoning | undefined): string | undefined {
    const effort = this.efforts.get(routeCacheKey(route))
    if (effort === undefined) return undefined
    return reasoning?.efforts?.includes(effort) ? effort : undefined
  }

  /**
   * Submit helper for a model pick: re-attaches the remembered effort when no
   * explicit effort is passed and the destination route still advertises it,
   * then updates memory only on `ok: true`.
   *
   * Do not route an explicit "Default" clear through `submit`; submit
   * `{ provider, model }` directly and call `remember(route, undefined)` on
   * `ok: true`.
   */
  async submit(
    selection: EffortSelection,
    reasoning: RouteReasoning | undefined,
    select: EffortSelectFn,
  ): Promise<EffortSelectResult> {
    const effort = selection.reasoningEffort ?? this.resolve(selection, reasoning)
    const intent: EffortSelection = effort === undefined
      ? { provider: selection.provider, model: selection.model }
      : { provider: selection.provider, model: selection.model, reasoningEffort: effort }
    const result = await select(intent)
    if (result?.ok !== true) return result
    this.remember(intent, intent.reasoningEffort)
    return result
  }
}

/** Shared page-lifetime effort memory so remounting ModelPicker across rollovers keeps preferences. */
export const sharedEffortPreference = new EffortPreference()
