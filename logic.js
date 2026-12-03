/**
 * Pure trigger logic for the Timeline sound-cue plugin.
 *
 * Timeline writes each task-tree update to the Session log as a
 * `plugin:timeline/tree` record whose payload carries the whole tree
 * (`{ version, sessionId, callId, tree }`). This module decides which cue, if
 * any, a new snapshot of one tree should play. It has no Cordis or Node
 * imports so it can be unit-tested directly.
 *
 * The failure cue is a stalled-tree signal: it plays when every unfinished
 * task is blocked, meaning nothing can move without the user. A single
 * blocked task in an otherwise runnable tree stays silent.
 */

/** Defaults used when the Loader row omits a config field. */
export const DEFAULT_CONFIG = Object.freeze({
  /** Play the last-task cue only when the tree has at least this many tasks. */
  minTasks: 3,
  /** Audio file for the last-task cue; relative paths resolve beside this package. */
  lastTaskSound: './sounds/last-task.mp3',
  /** Audio file for the failure cue. */
  failureSound: './sounds/failure.mp3',
  /**
   * Statuses that count as blocked work. The failure cue plays when at least
   * one task is unfinished and every unfinished task has one of these
   * statuses. `blocked` is Timeline's blocked leaf state.
   */
  failureStatuses: Object.freeze(['blocked']),
  /** Stop the currently playing cue before starting the next one. */
  stopPrevious: true,
})

const MAX_TRACKED_TREES = 256

/**
 * Normalise a Loader row config into the fields this plugin reads.
 * @param {unknown} raw - the row's `config` value, possibly undefined.
 * @returns the effective config.
 */
export function normalizeConfig(raw) {
  const input = raw && typeof raw === 'object' ? raw : {}
  const minTasks = Number.isInteger(input.minTasks) && input.minTasks > 0
    ? input.minTasks
    : DEFAULT_CONFIG.minTasks
  const failureStatuses = Array.isArray(input.failureStatuses) && input.failureStatuses.length > 0
    ? [...new Set(input.failureStatuses.filter(value => typeof value === 'string' && value.length > 0))]
    : [...DEFAULT_CONFIG.failureStatuses]
  return {
    minTasks,
    lastTaskSound: typeof input.lastTaskSound === 'string' && input.lastTaskSound.length > 0
      ? input.lastTaskSound
      : DEFAULT_CONFIG.lastTaskSound,
    failureSound: typeof input.failureSound === 'string' && input.failureSound.length > 0
      ? input.failureSound
      : DEFAULT_CONFIG.failureSound,
    failureStatuses,
    stopPrevious: input.stopPrevious === undefined ? DEFAULT_CONFIG.stopPrevious : Boolean(input.stopPrevious),
  }
}

/** One usable task from a snapshot. */
function tasksOf(tree) {
  const out = []
  for (const task of tree.tasks) {
    if (!task || typeof task.id !== 'string' || typeof task.status !== 'string') continue
    // Retired tasks were removed from the plan; they neither count nor fail.
    if (task.status === 'retired') continue
    out.push({ id: task.id, status: task.status })
  }
  return out
}

/**
 * Whether a snapshot is stalled: it has unfinished work, and every unfinished
 * task is blocked.
 * @param tasks - usable tasks of one snapshot (retired entries already dropped).
 * @param failureStatuses - statuses that count as blocked.
 */
function isStalled(tasks, failureStatuses) {
  const unfinished = tasks.filter(task => task.status !== 'done')
  if (unfinished.length === 0) return false
  return unfinished.every(task => failureStatuses.includes(task.status))
}

/**
 * Track trees and decide cues.
 * @param {unknown} rawConfig - the Loader row config.
 */
export function createTracker(rawConfig) {
  const config = normalizeConfig(rawConfig)
  /** @type {Map<string, Map<string, string>>} tree id -> task id -> last status */
  const snapshots = new Map()

  /**
   * Observe one tree snapshot written to the Session.
   * @param {unknown} tree - the `tree` field of a `plugin:timeline/tree` record.
   * @returns {{ cue: 'last-task' | 'failure', treeId: string, tasks: number, lastTaskId: string } | null}
   *   the cue to play, or null when nothing should play.
   */
  function observe(tree) {
    if (!tree || typeof tree !== 'object') return null
    const treeId = typeof tree.id === 'string' ? tree.id : null
    if (!treeId || !Array.isArray(tree.tasks)) return null
    const tasks = tasksOf(tree)
    if (tasks.length === 0) {
      snapshots.set(treeId, new Map())
      trim()
      return null
    }
    const previous = snapshots.get(treeId)
    const next = new Map(tasks.map(task => [task.id, task.status]))
    snapshots.set(treeId, next)
    trim()
    // The first snapshot of a tree is a baseline (history replay or an existing
    // plan): record it, never play for it.
    if (!previous) return null

    const wasStalled = isStalled(
      [...previous].map(([id, status]) => ({ id, status })),
      config.failureStatuses,
    )
    const stalled = isStalled(tasks, config.failureStatuses)
    if (stalled && !wasStalled) {
      return { cue: 'failure', treeId, tasks: tasks.length, lastTaskId: tasks[tasks.length - 1].id }
    }

    const last = tasks[tasks.length - 1]
    if (tasks.length < config.minTasks) return null
    if (last.status !== 'active') return null
    if (previous.get(last.id) === 'active') return null
    return { cue: 'last-task', treeId, tasks: tasks.length, lastTaskId: last.id }
  }

  /** Drop the oldest trees so a long-lived Host does not grow without bound. */
  function trim() {
    while (snapshots.size > MAX_TRACKED_TREES) {
      const oldest = snapshots.keys().next().value
      if (oldest === undefined) return
      snapshots.delete(oldest)
    }
  }

  return { config, observe }
}
