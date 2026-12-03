/**
 * Browser half of the Timeline sound-cue plugin.
 *
 * The Host half (`index.js`) decides cues and pushes them over
 * `/timeline-audioprompt/events`; it also serves the audio files from
 * `/timeline-audioprompt/sound/<cue>`. This module keeps one EventSource and one Web
 * Audio graph per page, decodes each sound once, and plays the cue on the
 * speaker attached to the browser, so playback works even when the Harness
 * runs on another machine.
 *
 * While a cue plays, a compact player floating at the top of the page offers pause /
 * resume and stop, and the same controls are reachable from any page: pages of
 * one origin elect the page that plays (localStorage claim) and share playback
 * state over a BroadcastChannel, so pressing pause anywhere pauses the sound.
 *
 * The page's autoplay policy keeps a fresh AudioContext suspended until the
 * user interacts. A cue that arrives earlier is queued on the audio clock and
 * starts as soon as the first click or key press resumes the context.
 */
window.__ModuleLoader__.load({
  id: '@local/dsh-timeline-audioprompt',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    /** Cue stream published by the Host half. */
    const EVENTS = '/timeline-audioprompt/events'
    /** Cue stream namespace and channel shared by every page of this origin. */
    const NS = 'timeline-audioprompt'
    const CHANNEL = 'dsh-timeline-audioprompt/player'
    /** Two pages receiving one cue within this window: only the first plays. */
    const CLAIM_KEY = 'dsh-timeline-audioprompt/claim'
    const CLAIM_WINDOW_MS = 250
    /** Suspend the AudioContext after this much silence so the system can idle. */
    const IDLE_SUSPEND_MS = 60000
    /** The playing page re-states playback so other pages can drop a dead owner. */
    const HEARTBEAT_MS = 5000
    const STALE_MS = 15000

    const LABELS = {
      zh: { label: '音效', pause: '暂停音效', resume: '继续播放音效', stop: '停止音效' },
      en: { label: 'Sound cue', pause: 'Pause sound cue', resume: 'Resume sound cue', stop: 'Stop sound cue' },
    }

    /** Fallback copy for an assembly without the locale service. */
    const fallbackT = key => LABELS.zh[key] ?? key

    const CSS = `
.tfx-pill{position:fixed;top:44px;left:50%;transform:translateX(-50%);z-index:1090;
  display:inline-flex;align-items:center;gap:1px;height:28px;padding:0 4px 0 12px;pointer-events:auto;
  border:1px solid var(--dsw-alias-border-l2);border-radius:14px;background:var(--dsw-alias-bg-layer-1);
  box-shadow:var(--dsw-shadow-lv2,0 2px 8px rgba(0,0,0,.14));
  color:var(--dsw-alias-label-secondary);font-size:12px;line-height:1;font-family:inherit;
  animation:tfx-in 140ms ease-out}
@keyframes tfx-in{from{opacity:0;transform:translate(-50%,-4px)}to{opacity:1;transform:translate(-50%,0)}}
.tfx-label{margin-right:3px;max-width:9em;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.tfx-btn{display:inline-grid;place-items:center;width:24px;height:24px;padding:0;border:0;border-radius:50%;
  background:transparent;color:inherit;cursor:pointer;line-height:0}
.tfx-btn:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.tfx-btn:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}
.tfx-btn svg{display:block;width:14px;height:14px}
`

    /**
     * Playback state shared by this page's components and (over the channel) by
     * every other page: `phase`, the cue being played, and the page that owns
     * the sound. The owner is the only page with an audio source.
     */
    let state = { phase: 'idle', cue: null, owner: null }
    const listeners = new Set()
    function setState(next) {
      if (state.phase === next.phase && state.cue === next.cue && state.owner === next.owner) return
      state = next
      for (const listener of listeners) {
        try {
          listener()
        } catch {}
      }
    }
    const store = {
      getState: () => state,
      subscribe: (listener) => {
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
    }

    /** Set by `apply`; the player pill calls through it. */
    let player = null
    /** Diagnostics: how often the pill rendered. */
    let renders = 0

    /** The cue player controls rendered in the frame-wide overlay. */
    function CuePlayer(props) {
      renders += 1
      const snapshot = React.useSyncExternalStore(store.subscribe, store.getState)
      if (snapshot.phase === 'idle') return null
      const t = typeof props.t === 'function' ? props.t : fallbackT
      const playing = snapshot.phase === 'playing'
      const icon = playing
        ? h('svg', { viewBox: '0 0 24 24', 'aria-hidden': true, fill: 'currentColor' }, [
          h('rect', { key: 'a', x: 6, y: 5, width: 4, height: 14, rx: 1 }),
          h('rect', { key: 'b', x: 14, y: 5, width: 4, height: 14, rx: 1 }),
        ])
        : h('svg', { viewBox: '0 0 24 24', 'aria-hidden': true, fill: 'currentColor' },
          h('path', { d: 'M8 5.2v13.6L19 12z' }))
      return h('div', { className: 'tfx-pill', role: 'group', 'aria-label': t('label') },
          h('style', { key: 'style' }, CSS),
          h('span', { key: 'label', className: 'tfx-label' }, t('label')),
          h('button', {
            key: 'toggle',
            type: 'button',
            className: 'tfx-btn',
            'aria-label': playing ? t('pause') : t('resume'),
            title: playing ? t('pause') : t('resume'),
            onClick: () => player?.toggle(),
          }, icon),
          h('button', {
            key: 'stop',
            type: 'button',
            className: 'tfx-btn',
            'aria-label': t('stop'),
            title: t('stop'),
            onClick: () => player?.cancel(),
          }, h('svg', { viewBox: '0 0 24 24', 'aria-hidden': true },
            h('path', {
              d: 'M7 7l10 10M17 7L7 17',
              fill: 'none',
              stroke: 'currentColor',
              strokeWidth: 2,
              strokeLinecap: 'round',
            }))),
      )
    }

    return {
      apply(ctx) {
        const warn = (message) => {
          try {
            ctx.logger.warn(`timeline-audioprompt: ${message}`)
          } catch {}
        }

        const tab = `tab-${Math.random().toString(36).slice(2)}`
        /** Decoded audio per URL, so a cue never downloads twice. */
        const decoded = new Map()
        /** Loaded cues on the audio clock; the owner is the only page filling it. */
        const tracks = []
        /** One page's Web Audio graph, created on the first gesture or cue. */
        let context
        let gain
        let idleTimer
        let heartbeat
        let staleTimer
        let channel

        function suspendWhenIdle() {
          if (idleTimer !== undefined) clearTimeout(idleTimer)
          idleTimer = setTimeout(() => {
            idleTimer = undefined
            if (context && context.state === 'running') context.suspend().catch(() => {})
          }, IDLE_SUSPEND_MS)
        }

        /** Create or resume the page's one AudioContext. */
        function audio() {
          if (!context) {
            const Ctor = window.AudioContext || window.webkitAudioContext
            if (!Ctor) throw new Error('this browser exposes no Web Audio API')
            context = new Ctor({ latencyHint: 'interactive' })
            gain = context.createGain()
            gain.connect(context.destination)
          }
          if (context.state === 'suspended') context.resume().catch(() => {})
          suspendWhenIdle()
          return context
        }

        function load(url) {
          let pending = decoded.get(url)
          if (pending === undefined) {
            pending = fetch(url, { cache: 'force-cache' })
              .then((response) => {
                if (!response.ok) throw new Error(`HTTP ${response.status} from ${url}`)
                return response.arrayBuffer()
              })
              .then((bytes) => audio().decodeAudioData(bytes))
            decoded.set(url, pending)
            pending.catch(() => { decoded.delete(url) })
          }
          return pending
        }

        /** Stop one track without letting its `onended` finish the whole playback. */
        function stopTrack(track) {
          const source = track.source
          track.source = undefined
          if (source === undefined) return
          try {
            source.stop()
          } catch {}
        }

        function startTrack(track) {
          const source = context.createBufferSource()
          source.buffer = track.buffer
          source.connect(gain)
          source.onended = () => {
            if (track.source !== source) return
            track.source = undefined
            const index = tracks.indexOf(track)
            if (index >= 0) tracks.splice(index, 1)
            if (tracks.length === 0) publish('idle')
          }
          track.source = source
          track.startedAt = context.currentTime
          try {
            source.start(0, Math.min(track.offset, Math.max(0, track.buffer.duration - 0.01)))
          } catch (error) {
            track.source = undefined
            const index = tracks.indexOf(track)
            if (index >= 0) tracks.splice(index, 1)
            throw error
          }
        }

        function clearTracks() {
          for (const track of tracks) stopTrack(track)
          tracks.length = 0
        }

        // --- cross-page state ------------------------------------------------

        function send(message) {
          try {
            channel?.postMessage({ ...message, from: tab })
          } catch {}
        }

        function startHeartbeat() {
          if (heartbeat !== undefined) return
          heartbeat = setInterval(() => send({ type: 'state', state }), HEARTBEAT_MS)
        }

        function stopHeartbeat() {
          if (heartbeat === undefined) return
          clearInterval(heartbeat)
          heartbeat = undefined
        }

        function publish(phase, cue = state.cue) {
          const next = phase === 'idle'
            ? { phase, cue: null, owner: null }
            : { phase, cue: cue ?? null, owner: tab }
          setState(next)
          send({ type: 'state', state: next })
          if (phase === 'idle') stopHeartbeat()
          else startHeartbeat()
          armStale()
        }

        /** Drop a playback state whose owning page stopped reporting. */
        function armStale() {
          if (staleTimer !== undefined) {
            clearTimeout(staleTimer)
            staleTimer = undefined
          }
          if (state.phase === 'idle' || state.owner === tab) return
          staleTimer = setTimeout(() => {
            staleTimer = undefined
            if (state.owner !== tab) setState({ phase: 'idle', cue: null, owner: null })
          }, STALE_MS)
        }

        function applyRemote(next) {
          if (!next || typeof next.phase !== 'string') return
          // Another page claimed a cue this page was still playing: keep one
          // speaker per cue.
          if (state.owner === tab && next.owner !== tab) clearTracks()
          setState({
            phase: next.phase === 'playing' || next.phase === 'paused' ? next.phase : 'idle',
            cue: typeof next.cue === 'string' ? next.cue : null,
            owner: typeof next.owner === 'string' ? next.owner : null,
          })
          armStale()
        }

        // --- playback --------------------------------------------------------

        function pause() {
          if (tracks.length === 0 || context === undefined) return
          const now = context.currentTime
          for (const track of tracks) {
            if (track.source === undefined) continue
            track.offset += now - track.startedAt
            stopTrack(track)
          }
          publish('paused')
        }

        function resume() {
          if (tracks.length === 0) return
          try {
            audio()
            for (const track of tracks) {
              if (track.source === undefined) startTrack(track)
            }
            publish('playing')
          } catch (error) {
            warn(`could not resume: ${String(error)}`)
            clearTracks()
            publish('idle')
          }
        }

        function cancel() {
          clearTracks()
          publish('idle')
        }

        async function play(frame) {
          const stream = audio()
          const buffer = await load(frame.sound)
          if (frame.stopPrevious !== false) clearTracks()
          const track = { buffer, offset: 0, startedAt: 0, source: undefined }
          tracks.push(track)
          startTrack(track)
          publish('playing', frame.cue)
        }

        player = {
          toggle() {
            if (state.owner === tab) {
              if (state.phase === 'playing') pause()
              else if (state.phase === 'paused') resume()
              return
            }
            if (state.owner === null) return
            send({ type: 'command', action: state.phase === 'paused' ? 'resume' : 'pause' })
          },
          cancel() {
            if (state.owner === tab) {
              cancel()
              return
            }
            if (state.owner !== null) send({ type: 'command', action: 'stop' })
          },
        }

        /**
         * Claim one cue across every page of this origin: several open pages
         * each receive the frame, but only the first one plays it.
         */
        function claim(frame) {
          const id = `${frame.cue}:${frame.treeId}:${frame.at}`
          const now = Date.now()
          try {
            const raw = localStorage.getItem(CLAIM_KEY) ?? ''
            const cut = raw.lastIndexOf('|')
            if (cut > 0 && raw.slice(0, cut) === id) {
              const at = Number(raw.slice(cut + 1))
              if (Number.isFinite(at) && now - at < CLAIM_WINDOW_MS) return false
            }
            localStorage.setItem(CLAIM_KEY, `${id}|${now}`)
          } catch {}
          return true
        }

        let lastError = null

        /** Diagnostics for the connected page and the plugin's own checks. */
        const debug = {
          phase: () => state.phase,
          owner: () => state.owner === tab,
          lastCue: () => state.cue,
          renders: () => renders,
          audio: () => ({
            tracks: tracks.length,
            sources: tracks.filter(track => track.source !== undefined).length,
            offset: tracks[0]?.offset ?? 0,
            elapsed: tracks[0] === undefined || context === undefined
              ? 0
              : tracks[0].offset + (tracks[0].source === undefined ? 0 : context.currentTime - tracks[0].startedAt),
          }),
          pause: () => player.toggle(),
          stop: () => player.cancel(),
          contextState: () => (context === undefined ? 'none' : context.state),
          lastError: () => lastError,
          unlock: () => {
            try {
              audio()
            } catch (error) {
              lastError = String(error)
            }
          },
        }

        ctx.effect(() => {
          // Creating the context on the first gesture satisfies the autoplay
          // policy; IME composition keys are skipped so typing is untouched.
          const unlock = (event) => {
            if (event && (event.isComposing === true || event.keyCode === 229)) return
            try {
              audio()
            } catch (error) {
              lastError = String(error)
            }
          }
          document.addEventListener('pointerdown', unlock, true)
          document.addEventListener('keydown', unlock, true)

          channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel(CHANNEL) : null
          if (channel !== null) {
            channel.onmessage = (event) => {
              const message = event.data
              if (!message || message.from === tab) return
              if (message.type === 'state') {
                applyRemote(message.state)
                return
              }
              if (message.type === 'command') {
                if (state.owner !== tab) return
                if (message.action === 'pause' && state.phase === 'playing') pause()
                else if (message.action === 'resume' && state.phase === 'paused') resume()
                else if (message.action === 'stop') cancel()
                return
              }
              if (message.type === 'sync') {
                if (state.owner === tab) send({ type: 'state', state })
                return
              }
              if (message.type === 'bye' && state.owner === message.owner) {
                stopHeartbeat()
                setState({ phase: 'idle', cue: null, owner: null })
              }
            }
            // Another page may already be playing when this page loads.
            send({ type: 'sync' })
          }

          const onHide = () => {
            if (state.owner === tab) send({ type: 'bye', owner: tab })
            stopHeartbeat()
          }
          window.addEventListener('pagehide', onHide)

          let failing = false
          const source = new EventSource(EVENTS)
          source.onopen = () => {
            failing = false
          }
          source.onmessage = (message) => {
            let frame
            try {
              frame = JSON.parse(message.data)
            } catch {
              return
            }
            if (!frame || frame.type !== 'cue' || typeof frame.sound !== 'string') return
            if (!claim(frame)) return
            play(frame).catch((error) => {
              lastError = String(error)
              warn(`could not play "${frame.cue}": ${String(error)}`)
            })
          }
          source.onerror = () => {
            if (failing) return
            failing = true
            warn('cue stream interrupted; the browser retries automatically')
          }

          window.__dshTimelineAudioPrompt = debug

          return () => {
            document.removeEventListener('pointerdown', unlock, true)
            document.removeEventListener('keydown', unlock, true)
            window.removeEventListener('pagehide', onHide)
            if (state.owner === tab) send({ type: 'bye', owner: tab })
            try {
              channel?.close()
            } catch {}
            channel = null
            try {
              source.close()
            } catch {}
            stopHeartbeat()
            if (staleTimer !== undefined) clearTimeout(staleTimer)
            clearTracks()
            if (idleTimer !== undefined) clearTimeout(idleTimer)
            for (const pending of decoded.values()) pending.catch(() => {})
            decoded.clear()
            if (context !== undefined) {
              const closing = context
              context = undefined
              closing.close().catch(() => {})
            }
            gain = undefined
            setState({ phase: 'idle', cue: null, owner: null })
            player = null
            if (window.__dshTimelineAudioPrompt === debug) delete window.__dshTimelineAudioPrompt
          }
        }, 'timeline-audioprompt: browser playback')

        // The player pill is optional UI: audio keeps working without slots or
        // the locale service (for example in an assembly with no overlay host).
        ctx.inject(['slots', 'locale'], (scope) => {
          try {
            scope.effect(() => scope.locale.register(NS, LABELS), 'timeline-audioprompt: dictionaries')
            scope.slots.inject('shell.overlay', () => scope.slots.register({
              name: 'shell.overlay',
              id: 'timeline-audioprompt',
              order: 5,
              locale: NS,
            }, CuePlayer))
          } catch (error) {
            warn(`player controls unavailable: ${String(error)}`)
          }
        })
      },
    }
  },
})
