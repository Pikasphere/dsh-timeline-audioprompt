import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createTracker, normalizeConfig, DEFAULT_CONFIG } from '../logic.js'

const task = (id, status) => ({ id, status })

/** A tree snapshot as Timeline stores it. */
function tree(id, tasks) {
  return { id, title: id, description: '', tasks, createdAt: 0 }
}

test('first snapshot of a tree is a baseline and plays nothing', () => {
  const tracker = createTracker({})
  assert.equal(tracker.observe(tree('t1', [task('a', 'done'), task('b', 'active'), task('c', 'pending')])), null)
})

test('fires when the last task of a three-task tree starts', () => {
  const tracker = createTracker({})
  tracker.observe(tree('t1', [task('a', 'active'), task('b', 'pending'), task('c', 'pending')]))
  const cue = tracker.observe(tree('t1', [task('a', 'done'), task('b', 'done'), task('c', 'active')]))
  assert.equal(cue?.cue, 'last-task')
  assert.equal(cue?.tasks, 3)
  assert.equal(cue?.lastTaskId, 'c')
})

test('stays silent below the task threshold', () => {
  const tracker = createTracker({})
  tracker.observe(tree('t1', [task('a', 'active'), task('b', 'pending')]))
  assert.equal(tracker.observe(tree('t1', [task('a', 'done'), task('b', 'active')])), null)
})

test('does not repeat while the last task stays active', () => {
  const tracker = createTracker({})
  tracker.observe(tree('t1', [task('a', 'done'), task('b', 'done'), task('c', 'pending')]))
  assert.equal(tracker.observe(tree('t1', [task('a', 'done'), task('b', 'done'), task('c', 'active')]))?.cue, 'last-task')
  assert.equal(tracker.observe(tree('t1', [task('a', 'done'), task('b', 'done'), task('c', 'active')])), null)
})

test('a single blocked task in a runnable tree stays silent', () => {
  const tracker = createTracker({})
  tracker.observe(tree('t1', [task('a', 'active'), task('b', 'pending'), task('c', 'pending')]))
  // b and c can still move: the tree is not stalled.
  assert.equal(tracker.observe(tree('t1', [task('a', 'blocked'), task('b', 'pending'), task('c', 'pending')])), null)
  assert.equal(tracker.observe(tree('t1', [task('a', 'blocked'), task('b', 'active'), task('c', 'pending')])), null)
})

test('fires only when every unfinished task is blocked', () => {
  const tracker = createTracker({})
  tracker.observe(tree('t1', [task('a', 'active'), task('b', 'pending'), task('c', 'pending')]))
  const cue = tracker.observe(tree('t1', [task('a', 'blocked'), task('b', 'blocked'), task('c', 'blocked')]))
  assert.equal(cue?.cue, 'failure')
  assert.equal(cue?.tasks, 3)
})

test('a done task does not block the stalled signal', () => {
  const tracker = createTracker({})
  tracker.observe(tree('t1', [task('a', 'done'), task('b', 'active'), task('c', 'pending')]))
  const cue = tracker.observe(tree('t1', [task('a', 'done'), task('b', 'blocked'), task('c', 'blocked')]))
  assert.equal(cue?.cue, 'failure')
})

test('does not repeat while every unfinished task stays blocked', () => {
  const tracker = createTracker({})
  tracker.observe(tree('t1', [task('a', 'active'), task('b', 'pending'), task('c', 'pending')]))
  assert.equal(tracker.observe(tree('t1', [task('a', 'blocked'), task('b', 'blocked'), task('c', 'blocked')]))?.cue, 'failure')
  assert.equal(tracker.observe(tree('t1', [task('a', 'blocked'), task('b', 'blocked'), task('c', 'blocked')])), null)
})

test('fires again after the tree recovers and stalls once more', () => {
  const tracker = createTracker({})
  tracker.observe(tree('t1', [task('a', 'active'), task('b', 'pending'), task('c', 'pending')]))
  assert.equal(tracker.observe(tree('t1', [task('a', 'blocked'), task('b', 'blocked'), task('c', 'blocked')]))?.cue, 'failure')
  // One task moves again, so the tree is runnable.
  assert.equal(tracker.observe(tree('t1', [task('a', 'active'), task('b', 'blocked'), task('c', 'blocked')])), null)
  assert.equal(tracker.observe(tree('t1', [task('a', 'blocked'), task('b', 'blocked'), task('c', 'blocked')]))?.cue, 'failure')
})

test('a stalled tree stays silent once every task is done', () => {
  const tracker = createTracker({})
  tracker.observe(tree('t1', [task('a', 'active'), task('b', 'pending')]))
  assert.equal(tracker.observe(tree('t1', [task('a', 'blocked'), task('b', 'blocked')]))?.cue, 'failure')
  assert.equal(tracker.observe(tree('t1', [task('a', 'done'), task('b', 'done')])), null)
})

test('a paused unfinished task keeps the tree from counting as stalled', () => {
  const tracker = createTracker({})
  tracker.observe(tree('t1', [task('a', 'active'), task('b', 'pending'), task('c', 'pending')]))
  assert.equal(tracker.observe(tree('t1', [task('a', 'blocked'), task('b', 'paused'), task('c', 'blocked')])), null)
})

test('a newly added blocked task completes a stalled snapshot', () => {
  const tracker = createTracker({})
  tracker.observe(tree('t1', [task('a', 'done')]))
  const cue = tracker.observe(tree('t1', [task('a', 'done'), task('b', 'blocked')]))
  assert.equal(cue?.cue, 'failure')
})

test('the first snapshot of an already stalled tree is only the baseline', () => {
  const tracker = createTracker({})
  assert.equal(tracker.observe(tree('t1', [task('a', 'blocked'), task('b', 'blocked')])), null)
  assert.equal(tracker.observe(tree('t1', [task('a', 'blocked'), task('b', 'blocked')])), null)
})

test('ignores retired tasks when counting and choosing the last task', () => {
  const tracker = createTracker({})
  tracker.observe(tree('t1', [task('a', 'active'), task('b', 'retired'), task('c', 'pending')]))
  // Two usable tasks: below the default threshold even though one entry is active.
  assert.equal(tracker.observe(tree('t1', [task('a', 'done'), task('b', 'retired'), task('c', 'active')])), null)
})

test('fires when a new last task is added already active', () => {
  const tracker = createTracker({})
  tracker.observe(tree('t1', [task('a', 'active'), task('b', 'pending')]))
  const cue = tracker.observe(tree('t1', [task('a', 'done'), task('b', 'done'), task('c', 'active')]))
  assert.equal(cue?.cue, 'last-task')
})

test('tracks trees independently', () => {
  const tracker = createTracker({})
  tracker.observe(tree('t1', [task('a', 'active'), task('b', 'pending'), task('c', 'pending')]))
  tracker.observe(tree('t2', [task('a', 'active'), task('b', 'pending'), task('c', 'pending')]))
  assert.equal(tracker.observe(tree('t2', [task('a', 'done'), task('b', 'done'), task('c', 'active')]))?.treeId, 't2')
})

test('tolerates malformed snapshots', () => {
  const tracker = createTracker({})
  assert.equal(tracker.observe(undefined), null)
  assert.equal(tracker.observe({}), null)
  assert.equal(tracker.observe({ id: 't1', tasks: 'nope' }), null)
  assert.equal(tracker.observe({ id: 't1', tasks: [{ id: 42, status: 'blocked' }] }), null)
})

test('normalises config and honours a custom threshold', () => {
  const config = normalizeConfig({ minTasks: 1, failureStatuses: ['blocked', 'retired'], stopPrevious: false })
  assert.equal(config.minTasks, 1)
  assert.deepEqual(config.failureStatuses, ['blocked', 'retired'])
  assert.equal(config.stopPrevious, false)
  assert.equal(normalizeConfig({}).minTasks, DEFAULT_CONFIG.minTasks)
})

test('a custom threshold of one fires when the single task starts', () => {
  const tracker = createTracker({ minTasks: 1 })
  tracker.observe(tree('t1', [task('a', 'pending')]))
  assert.equal(tracker.observe(tree('t1', [task('a', 'active')]))?.cue, 'last-task')
})
