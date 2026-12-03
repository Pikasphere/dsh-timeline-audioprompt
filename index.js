/**
 * Timeline audio prompts, browser edition.
 *
 * The Host half listens for Timeline's `plugin:timeline/tree` Session records
 * and decides cues with the pure logic in `logic.js`. It does not play audio
 * itself: it pushes the chosen cue to every open Web page over a Server-Sent
 * Events route and serves the configured audio file over an HTTP route, so the
 * sound comes out of the speaker attached to the browser.
 *
 * The browser half is `client.js`, which owns the EventSource and the Web
 * Audio player. This module is inactive in profiles without a Web server.
 */
import { createReadStream, statSync } from 'node:fs'
import { extname, isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createTracker } from './logic.js'

const PACKAGE_DIR = fileURLToPath(new URL('.', import.meta.url))

/** Server-Sent Events route every open page subscribes to. */
export const EVENTS_PATH = '/timeline-audioprompt/events'

/** Prefix of the audio routes; the Client builds its URL from this plus the cue name. */
export const SOUND_PREFIX = '/timeline-audioprompt/sound/'

/** Cue names this plugin knows, in the order their routes are registered. */
const CUES = ['last-task', 'failure']

/** Media type served per audio extension. */
const MEDIA_TYPES = new Map([
  ['.aac', 'audio/aac'],
  ['.flac', 'audio/flac'],
  ['.m4a', 'audio/mp4'],
  ['.mp3', 'audio/mpeg'],
  ['.oga', 'audio/ogg'],
  ['.ogg', 'audio/ogg'],
  ['.opus', 'audio/ogg'],
  ['.wav', 'audio/wav'],
  ['.weba', 'audio/webm'],
  ['.webm', 'audio/webm'],
])

/** Resolve a configured sound path against this package for relative values. */
function resolveSound(value) {
  return isAbsolute(value) ? value : join(PACKAGE_DIR, value)
}

/** Media type of one audio file, with a safe fallback for unknown extensions. */
function mediaTypeOf(file) {
  return MEDIA_TYPES.get(extname(file).toLowerCase()) ?? 'application/octet-stream'
}

/** Serialize one frame as an SSE data line. */
function sseData(frame) {
  return `data: ${JSON.stringify(frame)}\n\n`
}

/**
 * Answer one audio request with the whole file.
 * @param req - the incoming request; only GET and HEAD are accepted.
 * @param res - response owned here.
 * @param file - absolute audio path.
 */
function serveSound(req, res, file) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { allow: 'GET, HEAD' })
    res.end()
    return
  }
  let size
  try {
    const stat = statSync(file)
    if (!stat.isFile()) throw new Error('not a file')
    size = stat.size
  } catch {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
    res.end('sound file not found\n')
    return
  }
  res.writeHead(200, {
    'content-type': mediaTypeOf(file),
    'content-length': String(size),
    // The page decodes the file once per URL and the Host reads it fresh on
    // every request, so a replaced sound is heard on the next cue.
    'cache-control': 'no-cache',
    'accept-ranges': 'none',
  })
  if (req.method === 'HEAD') {
    res.end()
    return
  }
  const stream = createReadStream(file)
  stream.on('error', () => { res.destroy() })
  stream.pipe(res)
}

export const name = 'timeline-audioprompt'

/** Required services: the Web route registry that carries cues and audio. */
export const inject = ['webServer']

/**
 * Mount cue delivery and audio routes.
 * @param ctx - owning plugin context.
 * @param rawConfig - the Loader row's `config` value.
 */
export function apply(ctx, rawConfig) {
  const tracker = createTracker(rawConfig)
  const { config } = tracker
  const sounds = new Map(CUES.map(cue => [cue, {
    file: resolveSound(cue === 'failure' ? config.failureSound : config.lastTaskSound),
    url: `${SOUND_PREFIX}${cue}`,
  }]))
  /** Open SSE responses, one per page. */
  const pages = new Set()
  /** Warnings already logged, so a repeated cue does not repeat the message. */
  const warned = new Set()

  const warnOnce = (key, message) => {
    if (warned.has(key)) return
    warned.add(key)
    ctx.logger.warn(message)
  }

  function broadcast(frame) {
    const line = sseData(frame)
    for (const res of pages) {
      try {
        res.write(line)
      } catch {
        pages.delete(res)
      }
    }
  }

  /** Serve one page's EventSource connection: open the stream, then push cues. */
  function connect(req, res) {
    if (req.method !== 'GET') {
      res.writeHead(405, { allow: 'GET' })
      res.end()
      return
    }
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    })
    // Comment line on open so the browser's EventSource turns ready even when
    // no cue plays for a while; `retry` shortens the default reconnect delay.
    res.write(`retry: 3000\n\n: connected\n\n`)
    res.write(sseData({ type: 'hello', stopPrevious: config.stopPrevious }))
    pages.add(res)
    const drop = () => { pages.delete(res) }
    res.on('close', drop)
    res.on('error', drop)
  }

  /**
   * Push one cue to every open page.
   * @param cue - decided cue.
   */
  function publish(cue) {
    const sound = sounds.get(cue.cue)
    if (sound === undefined) return
    let size
    try {
      size = statSync(sound.file).size
    } catch {
      warnOnce(`missing:${sound.file}`, `timeline-audioprompt: sound file not found, skipping "${cue.cue}": ${sound.file}`)
      return
    }
    broadcast({
      type: 'cue',
      cue: cue.cue,
      sound: sound.url,
      bytes: size,
      stopPrevious: config.stopPrevious,
      at: Date.now(),
      treeId: cue.treeId,
      tasks: cue.tasks,
      lastTaskId: cue.lastTaskId,
    })
    ctx.logger.info(`timeline-audioprompt: ${cue.cue} cue sent to ${pages.size} page(s) `
      + `(${cue.tasks} tasks, tree ${cue.treeId}, last task ${cue.lastTaskId})`)
  }

  ctx.effect(() => {
    const disposers = [ctx.webServer.register({
      kind: 'exact',
      path: EVENTS_PATH,
      auth: 'anonymous',
      handler: connect,
    })]
    for (const sound of sounds.values()) {
      disposers.push(ctx.webServer.register({
        kind: 'exact',
        path: sound.url,
        auth: 'anonymous',
        handler: (req, res) => { serveSound(req, res, sound.file) },
      }))
    }
    return () => {
      for (const dispose of disposers) {
        try {
          dispose()
        } catch {}
      }
      for (const res of pages) {
        try {
          res.destroy()
        } catch {}
      }
      pages.clear()
    }
  }, 'timeline-audioprompt: cue and audio routes')

  ctx.on('session/event', (_session, event) => {
    if (!event || event.type !== 'plugin:timeline/tree') return
    const tree = event.data && event.data.tree
    const cue = tracker.observe(tree)
    if (cue) publish(cue)
  })
}
