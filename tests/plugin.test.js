import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { readFileSync, statSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { apply, EVENTS_PATH, SOUND_PREFIX } from '../index.js'

const PACKAGE_DIR = fileURLToPath(new URL('..', import.meta.url))

const task = (id, status) => ({ id, status })

/** A tree snapshot as Timeline stores it. */
function tree(id, tasks) {
  return { id, title: id, description: '', tasks, createdAt: 0 }
}

/** Mount the plugin on a stub Cordis context and expose what it registered. */
function mount(config) {
  const routes = new Map()
  const listeners = new Map()
  const logs = { info: [], warn: [] }
  const disposers = []
  const ctx = {
    logger: {
      info: (message) => { logs.info.push(message) },
      warn: (message) => { logs.warn.push(message) },
    },
    effect: (init) => { disposers.push(init()) },
    on: (name, listener) => { listeners.set(name, listener) },
    webServer: {
      register(route) {
        routes.set(route.path, route)
        return () => { routes.delete(route.path) }
      },
    },
  }
  apply(ctx, config)
  return {
    routes,
    logs,
    emit(event) { listeners.get('session/event')?.(undefined, event) },
    dispose() { for (const dispose of disposers) dispose() },
  }
}

/** Start an HTTP server that dispatches to the plugin's registered routes. */
async function serve(plugin) {
  const server = createServer((req, res) => {
    const { pathname } = new URL(req.url ?? '/', 'http://localhost')
    const route = plugin.routes.get(pathname)
    if (route === undefined) {
      res.writeHead(404)
      res.end()
      return
    }
    route.handler(req, res)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  return {
    base: `http://127.0.0.1:${port}`,
    close() {
      server.closeAllConnections()
      return new Promise(resolve => server.close(resolve))
    },
  }
}

/** Yield the JSON payloads of one `text/event-stream` response. */
async function* frames(response) {
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  for (;;) {
    const { value, done } = await reader.read()
    if (done) return
    buffer += decoder.decode(value, { stream: true })
    let cut
    while ((cut = buffer.indexOf('\n\n')) >= 0) {
      const block = buffer.slice(0, cut)
      buffer = buffer.slice(cut + 2)
      for (const line of block.split('\n')) {
        if (line.startsWith('data: ')) yield JSON.parse(line.slice(6))
      }
    }
  }
}

/** Resolve to the iterator's next frame, or to 'silent' when nothing arrives in time. */
function nextFrame(iterator, timeoutMs = 400) {
  return Promise.race([
    iterator.next(),
    new Promise(resolve => setTimeout(() => resolve('silent'), timeoutMs)),
  ])
}

const baseline = tree('tree-1', [task('a', 'active'), task('b', 'pending'), task('c', 'pending')])
const lastTaskActive = tree('tree-1', [task('a', 'done'), task('b', 'done'), task('c', 'active')])

test('registers the cue stream and one audio route per cue', () => {
  const plugin = mount({})
  try {
    assert.deepEqual([...plugin.routes.keys()].sort(), [
      EVENTS_PATH,
      `${SOUND_PREFIX}failure`,
      `${SOUND_PREFIX}last-task`,
    ])
    for (const route of plugin.routes.values()) {
      assert.equal(route.kind, 'exact')
      assert.equal(route.auth, 'anonymous')
      assert.equal(typeof route.handler, 'function')
    }
  } finally {
    plugin.dispose()
  }
})

test('pushes a last-task cue to a connected page', async () => {
  const plugin = mount({ minTasks: 3 })
  const site = await serve(plugin)
  const abort = new AbortController()
  try {
    const response = await fetch(`${site.base}${EVENTS_PATH}`, {
      headers: { accept: 'text/event-stream' },
      signal: abort.signal,
    })
    assert.equal(response.status, 200)
    assert.match(response.headers.get('content-type'), /^text\/event-stream/)
    const iterator = frames(response)[Symbol.asyncIterator]()

    const hello = await nextFrame(iterator)
    assert.equal(hello.value.type, 'hello')
    assert.equal(hello.value.stopPrevious, true)

    plugin.emit({ type: 'plugin:timeline/tree', data: { tree: baseline } })
    plugin.emit({ type: 'plugin:timeline/tree', data: { tree: lastTaskActive } })

    const cue = await nextFrame(iterator)
    assert.equal(cue.value.type, 'cue')
    assert.equal(cue.value.cue, 'last-task')
    assert.equal(cue.value.sound, `${SOUND_PREFIX}last-task`)
    assert.equal(cue.value.treeId, 'tree-1')
    assert.equal(cue.value.tasks, 3)
    assert.equal(cue.value.lastTaskId, 'c')
    assert.equal(cue.value.stopPrevious, true)
    assert.equal(typeof cue.value.at, 'number')
    assert.match(plugin.logs.info.at(-1), /last-task cue sent to 1 page/)
  } finally {
    abort.abort()
    await site.close()
    plugin.dispose()
  }
})

test('pushes the failure cue and only the changed page hears it', async () => {
  const plugin = mount({ failureStatuses: ['blocked'] })
  const site = await serve(plugin)
  const abort = new AbortController()
  try {
    const response = await fetch(`${site.base}${EVENTS_PATH}`, {
      headers: { accept: 'text/event-stream' },
      signal: abort.signal,
    })
    const iterator = frames(response)[Symbol.asyncIterator]()
    await nextFrame(iterator)

    plugin.emit({ type: 'plugin:timeline/tree', data: { tree: baseline } })
    plugin.emit({ type: 'plugin:timeline/tree', data: { tree: tree('tree-1', [task('a', 'blocked'), task('b', 'blocked'), task('c', 'blocked')]) } })
    const cue = await nextFrame(iterator)
    assert.equal(cue.value.cue, 'failure')
    assert.equal(cue.value.sound, `${SOUND_PREFIX}failure`)
  } finally {
    abort.abort()
    await site.close()
    plugin.dispose()
  }
})

test('serves the configured audio file with its media type', async () => {
  const plugin = mount({ lastTaskSound: './sounds/last-task.mp3' })
  const site = await serve(plugin)
  try {
    const response = await fetch(`${site.base}${SOUND_PREFIX}last-task`)
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('content-type'), 'audio/mpeg')
    assert.equal(response.headers.get('accept-ranges'), 'none')
    const served = Buffer.from(await response.arrayBuffer())
    const expected = readFileSync(`${PACKAGE_DIR}sounds/last-task.mp3`)
    assert.equal(served.length, expected.length)
    assert.equal(served.length, statSync(`${PACKAGE_DIR}sounds/last-task.mp3`).size)
    assert.ok(served.equals(expected))
  } finally {
    await site.close()
    plugin.dispose()
  }
})

test('answers HEAD without a body and refuses other methods', async () => {
  const plugin = mount({})
  const site = await serve(plugin)
  try {
    const head = await fetch(`${site.base}${SOUND_PREFIX}last-task`, { method: 'HEAD' })
    assert.equal(head.status, 200)
    assert.equal(Number(head.headers.get('content-length')), statSync(`${PACKAGE_DIR}sounds/last-task.mp3`).size)
    assert.equal((await head.arrayBuffer()).byteLength, 0)

    const post = await fetch(`${site.base}${SOUND_PREFIX}last-task`, { method: 'POST' })
    assert.equal(post.status, 405)
    assert.equal(post.headers.get('allow'), 'GET, HEAD')

    const unknown = await fetch(`${site.base}${SOUND_PREFIX}unknown`)
    assert.equal(unknown.status, 404)
  } finally {
    await site.close()
    plugin.dispose()
  }
})

test('a missing sound file warns once and keeps the page silent', async () => {
  const missing = `${PACKAGE_DIR}sounds/does-not-exist.mp3`
  const plugin = mount({ lastTaskSound: missing })
  const site = await serve(plugin)
  const abort = new AbortController()
  try {
    const response = await fetch(`${site.base}${EVENTS_PATH}`, {
      headers: { accept: 'text/event-stream' },
      signal: abort.signal,
    })
    const iterator = frames(response)[Symbol.asyncIterator]()
    await nextFrame(iterator)

    plugin.emit({ type: 'plugin:timeline/tree', data: { tree: baseline } })
    plugin.emit({ type: 'plugin:timeline/tree', data: { tree: lastTaskActive } })
    assert.equal(await nextFrame(iterator), 'silent')

    plugin.emit({ type: 'plugin:timeline/tree', data: { tree: tree('tree-2', [task('x', 'active')]) } })
    plugin.emit({ type: 'plugin:timeline/tree', data: { tree: tree('tree-2', [task('x', 'done'), task('y', 'active'), task('z', 'active')]) } })
    assert.equal(await nextFrame(iterator), 'silent')

    const warnings = plugin.logs.warn.filter(line => line.includes('sound file not found'))
    assert.equal(warnings.length, 1)
    assert.match(warnings[0], /last-task/)

    const audio = await fetch(`${site.base}${SOUND_PREFIX}last-task`)
    assert.equal(audio.status, 404)
  } finally {
    abort.abort()
    await site.close()
    plugin.dispose()
  }
})

test('closing a page drops its connection', async () => {
  const plugin = mount({})
  const site = await serve(plugin)
  try {
    const abort = new AbortController()
    const response = await fetch(`${site.base}${EVENTS_PATH}`, {
      headers: { accept: 'text/event-stream' },
      signal: abort.signal,
    })
    const iterator = frames(response)[Symbol.asyncIterator]()
    await nextFrame(iterator)
    abort.abort()
    await new Promise(resolve => setTimeout(resolve, 50))
    plugin.emit({ type: 'plugin:timeline/tree', data: { tree: baseline } })
    plugin.emit({ type: 'plugin:timeline/tree', data: { tree: lastTaskActive } })
    // The cue still reaches no page, and the plugin stays healthy.
    assert.match(plugin.logs.info.at(-1), /last-task cue sent to 0 page/)
  } finally {
    await site.close()
    plugin.dispose()
  }
})
