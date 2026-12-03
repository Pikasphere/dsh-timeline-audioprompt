# Timeline audio prompts (browser playback)

Plays an audio file in the **browser page** when a Timeline task tree reaches a
notable state. The Host half decides every cue and serves the audio, but the
sound comes out of the speaker attached to the browser, so it works when the
Harness runs on another machine or inside a container.

## When it plays

- **Last task starts**: the tree has at least `minTasks` (default 3) tasks and
  the last task in the tree's display order changes to `active`.
- **Tree stalls**: at least one task is unfinished and **every** unfinished task
  is blocked (a status in `failureStatuses`, default `blocked`). One blocked task
  in an otherwise runnable tree stays silent; a paused or pending task also
  keeps the cue quiet, because the tree can still move.

Each cue plays once per state change. The first snapshot of a tree (for example
a plan restored when a session is opened) only establishes the baseline, so
nothing plays for work that was already there. Retired tasks are ignored.

## How it works

1. The Host listens for Timeline's `plugin:timeline/tree` Session records and
   decides the cue with `logic.js` (the same pure logic it always used).
2. It pushes the cue as a Server-Sent Events frame on `/timeline-audioprompt/events`
   to every open page.
3. It serves the configured audio file from `/timeline-audioprompt/sound/last-task` and
   `/timeline-audioprompt/sound/failure`.
4. `client.js` (the browser half) keeps one `EventSource` and one Web Audio
   graph, downloads and decodes each sound once, and plays the cue.
5. When several pages of the same origin are open, only the first one that
   receives a cue plays it, so the sound is not doubled.

No system audio player is involved, so `pw-play`, `paplay`, and `ffplay` are no
longer required.

## Controls

While a cue plays, a compact player floats at the top of the page (the frame
overlay, below the header) with two buttons:

- **Pause / resume** (`⏸` / `▶`) stops the track where it is and continues from
  the same offset. Pausing does not drop the cue, so resuming is always possible.
- **Stop** (`✕`) cancels the playback and removes the player.

Playback state is shared by every page of the same origin over a
`BroadcastChannel`, so the player is visible in each open page and pause, resume,
or stop from any of them controls the one page that owns the sound. A page that
plays only starts after winning the per-cue claim, and a page that loses its
claim stops its own audio. The owning page re-states its state every few seconds
so a page that is closed abruptly does not leave a dead player behind.

## Configuration

The Loader row `timeline-audioprompt` accepts:

| Field | Default | Meaning |
| --- | --- | --- |
| `minTasks` | `3` | Minimum number of tasks before the last-task cue can play |
| `lastTaskSound` | `./sounds/last-task.mp3` | Audio file for the last-task cue |
| `failureSound` | `./sounds/failure.mp3` | Audio file for the failure cue |
| `failureStatuses` | `['blocked']` | Statuses that count as blocked work; the failure cue plays when every unfinished task has one |
| `stopPrevious` | `true` | Stop the playing cue when the next one starts |

Relative sound paths resolve against this package directory, so the shipped
files can be replaced in place. Absolute paths are used as they are. MP3, WAV,
Ogg/Opus, FLAC, M4A, AAC, and WebM are served with their media type; an unknown
extension is served as `application/octet-stream`, which the browser's decoder
usually still accepts when the bytes are a supported codec.

## Browser requirements and limits

- The Web page must be open to hear a cue. A Harness started headless or in a
  terminal has no speaker; the plugin stays inactive without a Web server.
- Browsers block audio until the page has seen a user gesture. The first click
  or key press unlocks playback; a cue that arrives earlier is queued and plays
  as soon as the page is unlocked.
- The controls live in the frame-wide overlay, so they appear on any page of the
  Web UI, including the session list or an empty session; they disappear again
  when playback stops. Audio keeps playing when you switch pages; keep the
  window open to hear the rest of a cue.
- Playback is page-side, so a page must be open to hear a cue. With several
  pages of the same origin open, the first one to receive a cue plays it and
  the others stay silent, so the sound is not doubled.
- Cues fire for every session's trees, including forked and resumed sessions
  once they record a task update.
- Only `plugin:timeline/tree` records from Timeline trigger cues. Disabling
  Timeline leaves this plugin loaded but silent; it has no effect on the agent
  or the conversation.

## Shipped audio

`sounds/last-task.mp3` (110 s) and `sounds/failure.mp3` (80 s) are offline
copies of the audio tracks behind

- last-task: [Bilibili BV1QC3G6DEKX](https://www.bilibili.com/video/BV1QC3G6DEKX) ("雨爱" 新宿决战版)
- failure: [Bilibili BV16XdHYGExU](https://www.bilibili.com/video/BV16XdHYGExU) (《关羽之歌》)

The raw AAC streams fetched from the public API are kept as mp3 files under
`sounds/originals/`. Both files were loudness-normalized to -16 LUFS with
ffmpeg. `tools/fetch-bilibili-audio.py` (stdlib only, ffmpeg for the convert)
re-downloads either track:

```sh
python3 tools/fetch-bilibili-audio.py BV1QC3G6DEKX sounds/yuai.mp3
```

To use different audio, overwrite the two mp3 files or set `lastTaskSound`
and `failureSound` to absolute paths in the plugin's config (**Plugins** →
the bundle row).

## Tests

```sh
node --test tests/*.test.js
```

`tests/logic.test.js` covers the cue decisions. `tests/plugin.test.js` mounts
the Host half on a stub Cordis context, serves its routes on a local HTTP
server, and checks the SSE frames, the audio bytes and media types, HEAD and
method handling, and the missing-file warning.

## 中文说明

任务树至少有 3 个任务时，最后一个任务开始执行（状态变为 `active`）会在浏览器里
播放 `sounds/last-task.mp3`；当树里所有**未完成**任务全部变为 `blocked`（整棵树卡住、
无法自行推进）时播放 `sounds/failure.mp3`——只有个别任务 blocked 而还有任务能继续时
不会响，paused/pending 的未完成任务也会让这条判定保持安静。

声音由浏览器页面播放，不再使用宿主机的 `pw-play`/`paplay`/`ffplay`：宿主通过
`/timeline-audioprompt/events`（SSE）把提示推给页面，并经由
`/timeline-audioprompt/sound/last-task`、`/timeline-audioprompt/sound/failure` 提供音频，页面用 Web Audio
播放。因此 Harness 跑在别的机器或容器里也能听到声音，但**必须打开 Web 页面**；
浏览器要求先有一次点击或按键才能出声，之前的提示会排队、解锁后补播。多个标签页同时
打开时同一提示只响一次，各页面的播放状态通过 `BroadcastChannel` 同步——播放时页面顶部
会出现一个小播放条，可以**暂停/继续**（从暂停处接着放）或**停止**（取消本次播放），在
任何一个页面点都作用于真正出声的那个页面。随包的音频是
[雨爱（BV1QC3G6DEKX）](https://www.bilibili.com/video/BV1QC3G6DEKX) 和
[关羽之歌（BV16XdHYGExU）](https://www.bilibili.com/video/BV16XdHYGExU) 的离线副本，
原始流保存在 `sounds/originals/`，可用
`python3 tools/fetch-bilibili-audio.py BV…` 重新下载。可以直接覆盖这两个文件，或在插件
配置里改成绝对路径。首个快照只作为基线，不会为已有计划补放音效。
