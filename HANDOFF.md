# HANDOFF — Jarvis voice plugin for DeepSeek Harness

**For:** Claude (or any agent) continuing this work.
**Date:** 2026-12-23 · **Prepared by:** the DeepSeek Harness session agent ("lead").
**Working directory:** `/home/steva/Documents/LocalAI`

**TL;DR** — A custom DSH plugin `@local/jarvis-voice` is **installed and enabled** but currently only does manual push-to-talk (mic button / Alt+J). The user's latest requirements are **(1) always-on mic with a "hey Jarvis" wake word** — no clicking, no holding keys — and **(2) the assistant should both SPEAK and WRITE like Jarvis**. An open-source project on GitHub (`shiqi17-go/dsh-jarvis`) matches the feature set almost perfectly but needs adaptation for this machine and DSH version. Three paths are laid out in §6; pick one and execute. §3–§5 contain hard-won technical facts — read them before writing code.

> **UPDATE 2026-12-23 (v1.1.0): Path B is implemented.** §2 and §9 below describe the old build. Corrections found on the way:
> - `ctx.remote` needs `inject: ['remote', 'remote.session']`; `remote.speech` is taken via `ctx.inject(['remote.speech'], …)`. Without it every remote call throws.
> - Every `assistant/message` event has `surfaceOp: 'append'`. It does not mark streaming; skipping it silenced all replies.
> - Speech is synthesized by the Host half (`tts-worker.js`, Piper voice "Alan", v1.2.0). Brave does have a robotic browser voice; it is only a fallback.
> - The persona is a `ctx.systemPrompt.section`, not an `AGENTS.md` block.
> - Tested on an isolated DSH 0.2.2-rc.5 with synthetic audio and a mock model. Not yet tested with the real microphone in Brave.

---

## 1. What the user wants

Original request: *"create a plugin for voice activation and voice prompting something like jarvis but just for prompting, only needs to work in english for now and has to be very fast"* + *"when using the plugin it talks like jarvis too the essentials."*

Latest requirements (2026-12-23, after reviewing the first build):

1. **Always-on listening.** The mic should stay open continuously. The user says *"hey Jarvis"* (or just talks) → the plugin wakes, records the command, transcribes, sends it as the prompt. **No manual click, no Alt+J hold.** Verbatim: *"I wanted to always keep listening for my mic… I just say hey Jarvis and then do that… I don't want it to always be like I have to manually click… that's the only issue I have with this."*
2. **Talk like Jarvis — BOTH ways** (user explicitly chose "Both"):
   - **Spoken replies** — assistant answers read aloud (already implemented via browser TTS).
   - **Jarvis-style written replies** — the assistant writes like Jarvis ("At your service, sir"), i.e. a persona injection, not just TTS.
3. English only, fast, minimal ("prompting only" — voice is an input method; the agent's normal capabilities/approvals stay unchanged).

User's working style (important):
- Casual, direct. Said **"Bro you are overthinking it"** when the agent went deep into slot internals — prefer behavior verification in the real GUI over source spelunking.
- Wants the agent to **do the installation itself** via computer use when possible; but computer use is optional and is currently down (see §7).
- Wants honest reporting of what is verified vs. what needs their browser/mic.
- Already declined a `propose_action` for the voice-input bundle once — **do not offer it again**.

---

## 2. Current state of the custom plugin (`@local/jarvis-voice`)

**Location:** `/home/steva/Documents/LocalAI/jarvis-voice/`

| File | Role |
|---|---|
| `package.json` | `@local/jarvis-voice` v1.0.0; `dsh.bundle.patch: "./cordis.patch.yml"`; `dsh.client: {platform:"web", immediately:true, inject:["@deepseek-ai/dsh-client-ui-conversation"]}` |
| `cordis.patch.yml` | inserts the loader row `jarvis-voice` |
| `index.js` | host half — deliberate no-op (`export function apply() {}`) |
| `client.js` | the whole experience (~630 lines, no build step) |
| `locale/en.json` | meta title/description; runtime EN dict is inline in client.js (`NS = 'jarvis-voice'`) |
| `icon.svg`, `README.md` | done |

**Installed:** profile `web` at `~/.dsh/profiles/web`; `~/.dsh/profiles/web/node_modules/@local/jarvis-voice` is a **symlink** → `/home/steva/Documents/LocalAI/jarvis-voice` (verified in pnpm-lock.yaml). Edits to the repo are served directly — no reinstall needed, but see the refresh rule in §4.

**What it does today:**
- A Jarvis bar docked in slot `conversation.composer.dock` (below the composer): mic button, status text, speaker (mute) toggle, Alt+J hint.
- **Manual activation only**: click mic, or hold **Alt+J** (capture-phase keydown/keyup on `window`) anywhere in the app.
- Recording: `MediaRecorder` → `decodeAudioData` → `OfflineAudioContext` resample to 16 kHz mono → PCM16 WAV (44-byte RIFF) → chunked base64.
- Transcription: `ctx.remote.speech.transcribe({audioBase64, language})` (DSH's built-in speech Remote; SenseVoice local ONNX engine, English).
- `stripWakeWord()` removes leading "jarvis" / "hey jarvis" / "ok jarvis" from the transcript.
- Prompt send: `ctx.remote.session.prompt({requestId, sessionId, mode:'queue', content:[{type:'text',text}], clientTimeZone})`.
- Reply readout: `ctx.remote.$stream({name, open, ended, carrierFailed})` over `session.observeEvent({address:{kind:'session',sessionId}}, signal)`, filtering `event.type === 'assistant/message'`, skipping `surfaceOp==='append'` and `data.interrupted===true`.
- TTS: `window.speechSynthesis`, prefers en-GB male ("google uk english male" / "daniel"), rate 1.05, pitch 0.95, cancel-before-speak, markdown stripped, 1500-char cap. Mute toggle persisted in `localStorage['jarvis-voice:speak']`.
- Phases: idle / listening / transcribing / sending. Graceful degradation when `ctx.remote.speech` is missing: shows "Open Voice input details" via `ctx.get('pluginNavigation')?.openBundle('@deepseek-ai/dsh-experimental-voice-input-bundle')`.

**Status — the one thing NOT yet verified:** the bar has never been seen rendered in the user's browser. A real bug was found and **fixed on disk** (see §3.1): the injected controls never reached the component, so it threw on first render and the slot showed nothing (`active: false`). The fix is confirmed served over HTTP, but the user's browser tab still runs the old code. **First action for anyone continuing: get a page refresh, then verify the bar appears.** Everything else (mic, transcription, TTS) is implemented but unexercised end-to-end.

**Gap vs. the new requirements:** no always-on listening / wake word (§6 paths), no written-persona injection.

---

## 3. Hard-won technical facts (verified — trust these)

### 3.1 The inject-prop convention (this was the bug)
In `dsh-client-ui-renderer/lib/client.js`: `runInject(entry, binding, actions)` → `bindInjectSources(face)` returns the injected object **unchanged** when it has no `hooks`/`keyedHooks`, and the component is rendered as `Comp, {...kit, ...injected, ...slotInjected.props, ...ownerProps, children}` — i.e. **the injected object's top-level members are spread onto props**.

Therefore:
```js
// WRONG (original bug): members spread directly; props.actions is undefined → crash
inject: () => actions
// RIGHT (current, on disk): wrap in one key; component destructures { sessionId, actions }
inject: () => ({ actions })
```
Shipped `VoiceInput` uses `inject: () => actions` and destructures `createRecording`/`transcribe`/`openSettings` directly — consistent with the spread rule. Do not "fix" this back.

### 3.2 Slot layout (current DSH 0.2.2-rc.5, verified live)
- `conversation.composer.dock` — list, session scope, declared by an entry in `conversation.composer.bar`. Occupants: `activity` (order 0), `usage` (order 1), `jarvis-voice` (order 2, mine). Catalog `ownerProps: []`; standardProps include `sessionId`, `inputActions`, `useSession`, `useConversation`, `useChat`, `useInput`, etc.
- `conversation.input.right` — exists (list, session scope, currently empty): "Compact controls before the composer submit action." The GitHub plugin (Path A) puts its mic here.
- `shell` root — **does NOT exist** on 0.2.2-rc.5 (`available: false`). The GitHub plugin's floating window uses `shell.overlay` → **must be adapted** (portal to `document.body`, or dock into `conversation.composer.dock`).

### 3.3 Remotes used (all verified present)
- `ctx.remote.speech.catalog()`, `ctx.remote.speech.transcribe({audioBase64, providerId?, language})` → `RemoteResult<{text, ...}>`
- `ctx.remote.session.prompt({requestId, sessionId, mode:'queue', content:[{type:'text',text}], clientTimeZone})`
- `ctx.remote.$stream({name, open, ended, carrierFailed})` + `session.observeEvent({address:{kind:'session',sessionId}}, signal)`

### 3.4 Client module loading
`window.__ModuleLoader__.load({ id, factory(require) })`, `React.createElement` (no build step), exports `{ inject: [...], apply(ctx) }`, resources via `ctx.effect` / `ctx.on`. Both my plugin and the GitHub plugin use this pattern.

### 3.5 HMR / how client changes reach the browser
- Host `dsh-client-hmr` stat-polls every graph row's client bundle every 500 ms → `ctx.clientModules.rebuilt(id)` (reads `record.meta.clientPath` = the package's `./client` export, recomputes rev) → SSE `/plugins/events` broadcasts `{type:'rebuilt',id,rev}` → browser `entries.reload(id, rev)`.
- **Reload is gated on `this.release.matches`** — ignored while the connected Host serves a different release than the page's boot release. So do NOT promise automatic updates.
- `clientPath` resolves through the profile symlink to the raw `client.js` (no build step), so HMR watches exactly the edited file.
- **Simplest reliable path: refresh the page (Ctrl+R / F5) at http://127.0.0.1:3080.**
- Bundle URL that works (HTTP 200): combo route
  `http://127.0.0.1:3080/plugins/??@local/jarvis-voice/client.js&rev=<rev>`
  The plain forms `/plugins/@local/jarvis-voice/client.js` and `?rev=` return 404. Use the combo route when fetching/probing the bundle.
- Live graph entry (as of 2026-12-23): `{"id":"@local/jarvis-voice","url":"plugins/??@local/jarvis-voice/client.js&rev=2a2d8adfdd66","rev":"2a2d8adfdd66","inject":["@deepseek-ai/dsh-client-ui-conversation"],"immediately":true}`

### 3.6 Verification commands
- Slot tree: `cordis_inspect_query` → `{platform:"client", provider:"Slots", method:"listSubTree", input:{"root":"conversation.composer.dock"}}` → success = `jarvis-voice` occupant `active: true` (after a refresh). `active: false` = component not mounted (the §3.1 bug, or stale page).
- Bundle served: `curl` the combo URL, `grep -c '({ actions })'` → expect 1 (the fix present).
- Syntax: `node --check client.js`.
- SSE channel: `curl -N http://127.0.0.1:3080/plugins/events` → `: connected` + graph frame.

### 3.7 Machine constraints (from persistent memory — respect these)
- The user's machine (Ryzen 5900X) **hard-crashes under sustained heavy AVX inference**. Keep speech work **short and bounded**: cooldown between ASR calls, pause listening while TTS speaks, avoid continuous recognition loops. Browser TTS (`speechSynthesis`) is safe.
- SenseVoice runtime downloads on first use (one-time); the Voice input bundle is already enabled.

---

## 4. Environment

- DSH: `/home/steva/.local/node-v26.14.0-linux-x64/lib/node_modules/@deepseek-ai/dsh/`, version **0.2.2-rc.5**. Server: `node /home/steva/.local/node/bin/dsh web`. Web GUI: **http://127.0.0.1:3080** (Brave on the same machine, TZ Europe/Belgrade).
- Profile: `web` at `~/.dsh/profiles/web`.
- `~/.dsh/AGENTS.md` exists ("Machine notes (added 2026-12-19)" — how to view images/videos). This is the **instruction seam** the GitHub plugin uses for persona injection (managed block; preserves other notes).
- No plugin-market index is configured (`plugin_market list_indexes` → empty), so nothing "official" is installable for Jarvis.
- Session constraints: approval prompts are disabled (do **not** set `sandbox_permissions`); file policy is danger-full-access. Do not start a replacement web server unless asked.
- Computer use: `computer_session action=start shareScreen:true` **timed out twice (300 s)** after the user's PC restart — currently unavailable. The user says it's not required. If you need it, retry `computer_session` once; otherwise work headlessly and ask the user to refresh/test.

---

## 5. GitHub research (done 2026-12-23)

Search: GitHub repos for "jarvis deepseek harness" (23 results). Marketplace: empty. Only one project is a genuine voice-loop match; the rest are skins, pets, dashboards, or wrong-OS.

### 5.1 The strong candidate: `shiqi17-go/dsh-jarvis` v0.7.1
`https://github.com/shiqi17-go/dsh-jarvis` — MIT, JavaScript, **0 stars**, single-author project created/pushed 2026-09-21. Deps: `sherpa-onnx-node ^1.13.7` (native); peerDeps `@deepseek-ai/dsh-settings >=0.1.0-rc.6`, `@deepseek-ai/schemastery >=3.18.1`. `engines.node: ^22.19 || >=24` (user has v26 ✓). `dsh.engines.dsh: >=0.1.1-rc.2` (user has 0.2.2-rc.5 — **built against 0.1.1-rc.2**, see compatibility below).

**Feature set (maps almost 1:1 onto the user's ask):**
- 🎙️ Push-to-talk mic in the composer → local ASR → text enters via the **official** `inputActions.setDraft` + `submit()` pipeline (user sees the transcript before it sends).
- 🛎️ **Always-listening wake-word mode** ("常听"): say the wake word → everything after it is the command. Default wake word is 「先生」("Sir", configurable; legacy 「贾维斯」 accepted). Wake word editable in Settings.
- 🪟 Floating voice window: status light (gray idle / green listening / red recording / blue thinking / orange speaking), transcript, mute, draggable.
- 🔊 **Key-point replies**: the model emits `<!-- speak … -->` per reply; only that brief is read aloud — never a wall of text (fallback: first two sentences, ≤300 chars).
- ⚡ "Ack first, report later": instant spoken acknowledgment ("好的/马上" — Chinese acks) when the user speaks; summary when work lands.
- 🛑 Stop words (停 / 别说了 / 闭嘴 …) halt readout without sending.
- 🔊 **Kokoro neural TTS**, 53 voices with in-place audition (default zh voice `zf_xiaoxiao`; **British male voices exist**, e.g. `bm_george`/`bm_daniel`/`bm_fable` — verify via its `/api/jarvis/voices`).
- 🔒 **100% offline**: sherpa-onnx CPU — SenseVoice ASR (zh/en/ja/ko/yue) + Kokoro TTS. ~570 MB models, downloaded once (default from hf-mirror.com; overridable via `DSH_JARVIS_ASR_BASE` / `DSH_JARVIS_TTS_BASE` / `DSH_JARVIS_ESPEAK_BASE`; model dir via `DSH_JARVIS_MODELS`).
- 🎭 **Persona injection**: the voice-broadcast protocol + Jarvis persona are injected into every session through the official `$DSH_HOME/AGENTS.md` instruction seam — a **managed block** the plugin installs/removes (idempotent, preserves the user's other notes). This is exactly the "written replies like Jarvis" mechanism.
- Architecture: host cordis plugin (`src/index.js`, service, `src/wake.js`, `src/agents-md.js`, TTS plan/speak split) runs sherpa-onnx and registers **loopback-fenced same-origin routes** `/api/jarvis/*`; browser half is a hand-written no-build `client.js` (~69 KB) that records, VAD-segments, wakes, reads replies, renders the floating window. 59 unit/route/service tests (`node --test`); real-model e2e gated behind `DSH_JARVIS_E2E=1`. Security model documented in DESIGN.md §6 (loopback fence, size caps ASR 8 MB/120 s, TTS 600 chars/sentence, no shell, model paths from constants only).

**Always-listening design notes worth borrowing regardless of path (DESIGN.md §12, hard-won):**
- Always-open mic → `ScriptProcessorNode` (4096 frames) → **adaptive noise-floor RMS** detection → segment on 1.6 s silence or 20 s cap → WAV → ASR → wake parse.
- **v0.5.0 "goes deaf" bug:** the noise floor kept adapting *while the assistant spoke*; speaker sound raised the floor above normal speech so the threshold was never reached. Fix: update the floor **only during true silence** (not during speech or TTS playback), cap it at 0.02, self-healing decay; segment ends by wall-clock (1.6 s silence / 20 s cap); 12 s stream watchdog reconnects after device sleep/background freeze.
- **v0.6.0 hardening:** absolute trigger — frames with rms > 0.06 always count as speech (pathological floor can't swallow normal speech); 15 s ASR timeout so one hung request can't lock listening; console diagnostics `listen:segment/empty/asr-error`; "heard content but no wake word" surfaced in the floating window.
- Wake parse (`src/wake.js`, pure function + unit tests, mirrored inside client.js): 9 Chinese homophone spellings of 贾维斯 + prefix stripping (嘿/嗨/喂/hey/hi, allows "Hi贾维斯" written together, rejects "hibernate"-style false positives). Wake word alone → "我在，请讲" (keep listening); wake word + command → official input pipeline + ack.
- Honest limits (their words): always-on requires the browser tab to stay alive; energy VAD false-segments in noisy environments but non-wake speech is ignored (low cost); hardware KWS left as P3.

**Compatibility verdict on THIS machine (checked 2026-12-23):**
| Surface the plugin needs | Status on DSH 0.2.2-rc.5 |
|---|---|
| `conversation.input.right` (mic seat) | ✓ exists (list, session scope, empty) |
| `shell.overlay` (floating window) | ✗ **root `shell` unavailable** — must adapt (portal to body or dock elsewhere) |
| Settings section (`ctx.settings.installSection`) | unverified on rc.5 (built against rc.2) |
| `ctx.webServer.register` routes | unverified on rc.5 |
| `ModuleLoader` client | ✓ same pattern as my plugin |
| OS | **Windows 10+ verified only** — Linux unverified (sherpa-onnx-node ships Linux x64 prebuilds, likely fine, but untested) |
| Language | Chinese-default wake word + zh voices; **English wake word is configurable but the wake parser's homophone list is Chinese** — Latin "jarvis" spellings are not in the 9 variants; English support needs checking/extending in `src/wake.js` |
| Trust | 0-star, single-day, third-party native module running in the host process — **read the code before enabling** |

### 5.2 Other results (not a fit, for the record)
- `CroissanTTs/dsh-harness-jarvis` (10★) — desktop pet / floating orb for DSH Desktop, ⌃⌥J quick chat; not a voice pipeline.
- `PvO038/jarvis-macos` — native macOS assistant (local wake word + Whisper); wrong OS.
- `gh503/jarvis`, `andypaypow/jarvis-local`, `JohannsenLum/jarvis`, `mmy-001/jarvis-os-agent` — generic/other-platform Jarvis-on-DSH projects, no voice loop match.
- Skins/animations/HUDs (not voice): `QIFANAI/dsh-startup-jarvis`, `zjbyxy/dsh-jarvis-startup`, `Vv1989528/dsh-jarvis`, `ph4310822/dsh-edex-jarvis-ui`, `shekkawai/dsh-jarvis-hud`, `dwefwevfe/dsh-jarvis-pet`, `Asif2BD/JARVIS-Mission-Control-DeepSeek`, `William2333ZZ/mywork-deepseekharness`.

---

## 6. Three paths forward (user picks)

### Path A — Adopt + adapt `shiqi17-go/dsh-jarvis`
Most complete feature set for the least new code, but the most integration risk.
1. Clone and **review** `src/*.js` + `client.js` (third party; native module in host process). DESIGN.md §6 documents the security model — verify it matches the code.
2. `npm install` (sherpa-onnx-node Linux x64 prebuild), `npm run models` (~570 MB; override mirror if hf-mirror.com is unreachable, or set `DSH_JARVIS_MODELS`).
3. Adapt for English: extend `src/wake.js` (+ its client mirror) with Latin "jarvis"/"hey jarvis" spellings; set wake word in Settings; pick a **British male Kokoro voice** (`bm_*`) for the Jarvis feel; optionally Englishify the acks ("At your service" etc.).
4. Adapt the floating window for 0.2.2-rc.5 (`shell.overlay` missing → portal to `document.body` or dock into `conversation.composer.dock`).
5. Verify settings section + `webServer.register` + ModuleLoader on rc.5; fix drift as found.
6. Install into profile `web` (repo says `dsh plugin --profile web add dsh-jarvis` "after release", or a local tarball; a symlink into `~/.dsh/profiles/web/node_modules/` like my plugin also works), restart the DSH web server, refresh the page, check console for `[dsh-jarvis]`.
- **Pros:** wake word, neural TTS, persona seam, floating window, acks, stop words — all built and tested.
- **Cons:** 570 MB download, native module, Chinese defaults need English work, version-drift adaptation, Linux unverified, trust review required.

### Path B — Extend the custom plugin to always-on (lean recommendation)
Everything stays on the **already-installed, English-first, zero-download stack** (DSH speech Remote + browser TTS).
1. **Always-on VAD**: keep the mic stream open; `AnalyserNode` RMS with the discipline from §5.1 (noise floor adapts only in true silence, capped; absolute trigger; cooldown between ASR calls to respect §3.7; 15 s timeout; stream watchdog).
2. **Wake parse**: Latin "jarvis" / "hey jarvis" / "ok jarvis" + homophone tolerance; wake-word-only → prompt "Yes, sir?" and keep listening; wake + command → strip and send.
3. **Pause listening while TTS speaks** (`utterance.onstart`/`onend`) to avoid the mic hearing Jarvis.
4. **Written persona**: install a managed block in `~/.dsh/AGENTS.md` (the same seam the GitHub plugin uses) instructing Jarvis-style replies; optionally adopt the `<!-- speak … -->` key-point protocol so TTS reads only the brief, not walls of text.
5. Keep the manual mic button + Alt+J as fallbacks; add an always-on toggle in the bar.
- **Pros:** no new downloads, no native deps, English-first, on the verified installed stack, respects the AVX-crash constraint, directly addresses the user's "only issue."
- **Cons:** browser TTS is less "Jarvis" than Kokoro neural voice; no floating window (bar instead); VAD needs tuning on this mic.

### Path C — Hybrid
Keep the custom plugin's shell, but borrow the GitHub project's **AGENTS.md persona seam** and **speak-marker key-point protocol**; optionally add Kokoro TTS later if the user accepts the model download for a better voice.

**Agent's honest lean:** Path B (or C) delivers exactly the user's stated need fastest and safest on this machine; Path A is the richer experience but carries real adaptation + trust + download costs. Present both, let the user choose.

---

## 7. Verification protocol (any path)

1. **Refresh the page** (Ctrl+R / F5) at http://127.0.0.1:3080 — required for any client change to load (§3.5).
2. Slot query (§3.6): `jarvis-voice` occupant `active: true` → the bar mounts.
3. Browser console: no render errors; mic permission prompt appears on first use.
4. Bar status shows speech provider ready (SenseVoice one-time download on first use).
5. End-to-end: say "hey jarvis, <command>" (Path A/B wake) or click mic (manual) → transcript appears as the prompt → reply arrives → spoken aloud (and, with persona, written in Jarvis style).
6. For Path A additionally: console `[dsh-jarvis]`, floating window status light, Settings → Voice (Jarvis) card.

## 8. File map & memory

- Plugin: `/home/steva/Documents/LocalAI/jarvis-voice/` (this handoff lives inside it).
- Profile symlink: `~/.dsh/profiles/web/node_modules/@local/jarvis-voice`.
- Persona seam target: `~/.dsh/AGENTS.md` (managed block; preserve existing "Machine notes").
- Persistent memory note id `e9bea23f-a134-4894-906e-ab6dd4fd1113` (jarvis-voice summary) — update it when the direction is decided.
- DSH checkout (for source inspection only): `/home/steva/.local/node-v26.14.0-linux-x64/lib/node_modules/@deepseek-ai/dsh/`.

## 9. Known open items

- The bar has never been visually confirmed (needs the refresh in §7 step 1).
- Computer use / screen share is down after the PC restart (`computer_session start` timed out twice); the user says it's not required — retry once if you want visual confirmation, otherwise ask the user.
- Whether `speechSynthesis` in Brave reliably exposes an en-GB male voice — unverified; the code falls back gracefully.
- GitHub plugin's English wake support and Linux/native-module behavior — unverified (see §5.1 verdict).