/**
 * Jarvis voice — browser half of @local/jarvis-voice.
 *
 *  - The microphone stays open while a session is on screen. An energy detector
 *    cuts out utterances; each is transcribed locally by the Host, and only
 *    those addressed to "(hey) Jarvis" are sent to the session.
 *  - The mic button and holding Alt+J record a prompt without the wake word.
 *  - Final assistant replies are read aloud, in a British voice synthesized by
 *    this plugin's Host half; browser voices are the fallback.
 *
 * Recognition requires the optional Voice input bundle (`remote.speech`).
 * English only.
 */
window.__ModuleLoader__.load({
  id: '@local/jarvis-voice',
  factory(require) {
    const React = require('react');
    const { useCallback, useEffect, useRef, useState } = React;
    const h = React.createElement;

    const VOICE_BUNDLE = '@deepseek-ai/dsh-experimental-voice-input-bundle';
    const NS = 'jarvis-voice';
    const SPEAK_KEY = 'jarvis-voice:speak';
    const HOTKEY_LABEL = 'Alt+J';
    const SPEECH_LANGUAGE = 'en';
    const LISTEN_KEY = 'jarvis-voice:listen';
    const LISTEN_LOCK = 'jarvis-voice:listener';
    const TTS_URL = '/jarvis-voice/tts';
    const MAX_SPOKEN_CHARS = 600;

    const RATE = 16000;
    const FRAME = 2048; // 128 ms at 16 kHz
    const ARMED_MS = 8000; // how long "Hey Jarvis" alone waits for the command
    const PROBE_SECONDS = 4; // long unaddressed audio is only checked this far
    const ASR_GAP_MS = 700; // idle time between recognitions; keeps CPU load bursty
    const ASR_TIMEOUT_MS = 30000; // includes a cold model load
    const ECHO_TAIL_MS = 350; // room echo after Jarvis stops speaking

    const EN = {
      ready: 'Jarvis ready',
      standby: 'Say “Hey Jarvis…”',
      hearing: 'Hearing you…',
      armed: 'Yes, sir? Listening for your command…',
      speaking: 'Speaking…',
      starting: 'Opening the microphone…',
      elsewhere: 'Jarvis is listening in another tab',
      heard: 'Heard (no wake word)',
      cancelled: 'Cancelled',
      noVoice: 'Jarvis’s own voice is not loaded. Restart DSH to get it.',
      listenOn: 'Always listening for “Hey Jarvis” (click to turn off)',
      listenOff: 'Always-on listening is off (click to turn on)',
      checking: 'Checking speech…',
      checkFailed: 'Could not read the speech status.',
      noSpeech: 'Speech recognition is not available. Enable the Voice input plugin first.',
      notReady: 'The speech model is not ready yet.',
      openDetails: 'Open Voice input details',
      enableHint: 'Open Plugins, then enable Voice input.',
      listening: 'Listening…',
      transcribing: 'Transcribing…',
      sending: 'Sending…',
      sent: 'Prompt sent',
      empty: 'Nothing heard',
      micUnavailable: 'This browser cannot record audio.',
      micPermission: 'Microphone access was denied. Allow it in your browser and system settings.',
      micFailed: 'Recording failed.',
      speechFailed: 'Speech recognition failed',
      sendFailed: 'Sending the prompt failed',
      speakOn: 'Speak replies (Jarvis voice)',
      speakOff: 'Replies are muted',
      micTitle: 'Talk to Jarvis (or hold Alt+J)',
      aria: 'Jarvis voice control',
    };

    // ---------- audio capture helpers ----------

    /** Encode mono floating-point samples as the canonical PCM16 16 kHz WAV. */
    function encodeWave(samples) {
      const bytes = new Uint8Array(44 + samples.length * 2);
      const view = new DataView(bytes.buffer);
      const text = (at, value) => { for (let i = 0; i < value.length; i++) bytes[at + i] = value.charCodeAt(i); };
      text(0, 'RIFF'); view.setUint32(4, bytes.length - 8, true); text(8, 'WAVE'); text(12, 'fmt ');
      view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
      view.setUint32(24, 16000, true); view.setUint32(28, 32000, true);
      view.setUint16(32, 2, true); view.setUint16(34, 16, true); text(36, 'data');
      view.setUint32(40, samples.length * 2, true);
      for (let i = 0; i < samples.length; i++) {
        const sample = Math.max(-1, Math.min(1, samples[i]));
        view.setInt16(44 + i * 2, Math.round(sample * (sample < 0 ? 32768 : 32767)), true);
      }
      return bytes;
    }

    /** Base64 without a data URL prefix. */
    function toBase64(bytes) {
      let text = '';
      for (let i = 0; i < bytes.length; i += 8192) text += String.fromCharCode(...bytes.subarray(i, i + 8192));
      return btoa(text);
    }

    /** Decode any recorded blob and resample it to the canonical 16 kHz mono WAV. */
    async function blobToWavBase64(blob) {
      const arrayBuffer = await blob.arrayBuffer();
      const Ctor = window.AudioContext || window.webkitAudioContext;
      const context = new Ctor();
      let decoded;
      try {
        decoded = await context.decodeAudioData(arrayBuffer);
      } finally {
        void context.close();
      }
      const rate = 16000;
      const frames = Math.max(1, Math.round(decoded.duration * rate));
      const offline = new OfflineAudioContext(1, frames, rate);
      const source = offline.createBufferSource();
      source.buffer = decoded;
      source.connect(offline.destination);
      source.start();
      const rendered = await offline.startRendering();
      return toBase64(encodeWave(rendered.getChannelData(0)));
    }

    /** One microphone acquisition; stopWavBase64 settles the recording as canonical WAV base64. */
    class Recorder {
      constructor() {
        this.stream = null;
        this.recorder = null;
        this.chunks = [];
      }
      async start() {
        const devices = navigator.mediaDevices;
        if (!devices || typeof devices.getUserMedia !== 'function' || typeof MediaRecorder === 'undefined') {
          const error = new Error('unavailable');
          error.kind = 'unavailable';
          throw error;
        }
        let stream;
        try {
          stream = await devices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true }, video: false });
        } catch (error) {
          if (error instanceof DOMException && error.name === 'NotAllowedError') {
            const denied = new Error('permission');
            denied.kind = 'permission';
            throw denied;
          }
          const failed = new Error('unavailable');
          failed.kind = 'unavailable';
          throw failed;
        }
        this.stream = stream;
        this.chunks = [];
        this.recorder = new MediaRecorder(stream);
        this.recorder.ondataavailable = (event) => { if (event.data && event.data.size > 0) this.chunks.push(event.data); };
        this.recorder.start();
      }
      async stopWavBase64() {
        const recorder = this.recorder;
        if (!recorder) throw new Error('not recording');
        const blob = await new Promise((resolve) => {
          const settle = () => resolve(new Blob(this.chunks, { type: recorder.mimeType || 'audio/webm' }));
          recorder.onstop = settle;
          if (recorder.state === 'recording') recorder.stop();
          else settle();
        });
        this.release();
        return blobToWavBase64(blob);
      }
      release() {
        this.recorder = null;
        if (this.stream) {
          this.stream.getTracks().forEach((track) => track.stop());
          this.stream = null;
        }
        this.chunks = [];
      }
    }

    // ---------- text helpers ----------

    // SenseVoice spells the name many ways: Jarvis, Javis, Jervis, Jvis, Jrvis…
    const NAME = "(?:j[aeiouy]{0,2}r{0,2}[vw][aeiou]{1,2}(?:s+|z|ce|sh)|charvis)";
    // Looser spellings count only right after a greeting.
    const LOOSE_NAME = '(?:' + NAME + '|arvis|jar\\s?(?:this|vis))';
    const GREETING = '(?:hey|hay|hy|hi|he|h|they|ok|okay|hello|yo)';
    const SEP = '[\\s,.:;!?\\u2013\\-]*';
    const WAKE_START = new RegExp('^' + SEP + '(?:' + GREETING + SEP + LOOSE_NAME + '|' + NAME + ')\\b' + SEP, 'i');
    const WAKE_INSIDE = new RegExp('\\b(?:hey|okay|ok)' + SEP + NAME + '\\b' + SEP, 'i');

    /** The command after the wake phrase ('' when only addressed), or null when not addressed. */
    function parseWake(text) {
      const s = String(text || '');
      const match = WAKE_START.exec(s) || WAKE_INSIDE.exec(s);
      return match ? s.slice(match.index + match[0].length).trim() : null;
    }

    /** Drop a leading wake address so "Jarvis, open the file" prompts as "open the file". */
    function stripWakeWord(text) {
      return String(text || '').replace(WAKE_START, '').trim();
    }

    const isCancel = (text) => /^(?:never\s?mind|cancel|forget it|nothing|stop)[\s.!]*$/i.test(text);
    const hasWords = (text) => /[a-z0-9]{2}/i.test(text);

    /**
     * Cuts utterances out of a stream of audio frames by energy.
     * The noise floor adapts only outside speech, so talking never raises it.
     */
    class Segmenter {
      constructor() {
        this.floor = 0.004;
        this.reset();
      }
      reset() {
        this.pre = [];
        this.frames = null;
        this.loud = 0;
        this.quiet = 0;
        this.minimum = Infinity;
      }
      get active() { return !!this.frames && this.loud >= 2; }
      /** Feed one frame; returns a finished utterance or null. */
      push(frame) {
        let sum = 0;
        for (let i = 0; i < frame.length; i++) sum += frame[i] * frame[i];
        const rms = Math.sqrt(sum / frame.length);
        const speech = rms > Math.min(0.06, Math.max(0.006, this.floor * 3));
        if (!this.frames) {
          if (!speech) {
            this.floor = Math.min(0.02, this.floor + (rms - this.floor) * (rms < this.floor ? 0.3 : 0.05));
            this.pre.push(frame);
            if (this.pre.length > 4) this.pre.shift();
            return null;
          }
          this.frames = this.pre;
          this.pre = [];
        }
        this.frames.push(frame);
        this.minimum = Math.min(this.minimum, rms);
        if (speech) { this.loud++; this.quiet = 0; } else this.quiet++;
        const full = this.frames.length * FRAME >= 20 * RATE;
        if (this.quiet < 7 && !full) return null; // 7 frames ≈ 0.9 s
        // Never quiet for 20 s: the "speech" is steady noise, so learn it.
        if (full) this.floor = Math.min(0.02, Math.max(this.floor, this.minimum));
        const frames = this.frames;
        const enough = this.loud >= 3;
        this.reset();
        if (!enough) return null;
        const out = new Float32Array(frames.length * FRAME);
        frames.forEach((f, i) => out.set(f, i * FRAME));
        return out;
      }
    }

    /** Concatenate the text blocks of an assistant message. */
    function messageText(message) {
      const content = message && message.content;
      if (!Array.isArray(content)) return '';
      const parts = [];
      for (const block of content) {
        if (block && block.type === 'text' && typeof block.text === 'string' && block.text.trim()) parts.push(block.text);
      }
      return parts.join('\n').trim();
    }

    /** Reduce markdown to speakable prose; code blocks are skipped, very long replies are cut. */
    function forSpeech(text) {
      let s = String(text || '');
      s = s.replace(/```[\s\S]*?```/g, ' Code block omitted. ');
      s = s.replace(/`([^`\n]+)`/g, '$1');
      s = s.replace(/!\[[^\]]*\]\([^)]*\)/g, '');
      s = s.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1');
      s = s.replace(/^#{1,6}\s+/gm, '');
      s = s.replace(/^\s*[-*+]\s+/gm, '');
      s = s.replace(/^\s*\d+\.\s+/gm, '');
      s = s.replace(/(\*\*|__|~~)([\s\S]+?)\1/g, '$2');
      s = s.replace(/(\*|_)([^*_]+?)\1/g, '$2');
      s = s.replace(/\|/g, ' ');
      s = s.replace(/https?:\/\/\S+/g, 'link');
      s = s.replace(/\s+/g, ' ').trim();
      if (s.length > MAX_SPOKEN_CHARS) {
        s = s.slice(0, MAX_SPOKEN_CHARS);
        const cut = Math.max(s.lastIndexOf('. '), s.lastIndexOf('? '), s.lastIndexOf('! '));
        s = cut > 100 ? s.slice(0, cut + 1) : s.slice(0, s.lastIndexOf(' ')) + '.';
        s += ' The rest is on screen, sir.';
      }
      return s;
    }

    function errorMessage(value) {
      if (value == null) return '';
      if (typeof value === 'string') return value;
      if (typeof value.message === 'string' && value.message) return value.message;
      try { return String(value); } catch { return ''; }
    }

    function randomId() {
      if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
      return 'jarvis-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
    }

    function safeTimeZone() {
      try { return Intl.DateTimeFormat().resolvedOptions().timeZone; } catch { return undefined; }
    }

    /** True when the selected recognizer can transcribe now. */
    function isProviderReady(catalog) {
      if (!catalog || !catalog.selection) return false;
      const provider = (catalog.providers || []).find((p) => p && p.id === catalog.selection.providerId);
      const phase = provider && provider.preparation && provider.preparation.phase;
      return phase === 'ready' || phase === 'standby';
    }

    // ---------- Jarvis voice (browser speech synthesis) ----------

    function readSpeakPreference() {
      try { return localStorage.getItem(SPEAK_KEY) !== '0'; } catch { return true; }
    }

    class JarvisVoice {
      constructor() {
        this.enabled = readSpeakPreference();
        this.voices = [];
        this.speaking = false;
        this.token = 0;
        this.onChange = () => {};
        this.onUnavailable = () => {};
        const synth = window.speechSynthesis;
        if (synth && typeof synth.addEventListener === 'function') {
          synth.addEventListener('voiceschanged', () => { this.voices = synth.getVoices(); });
          this.voices = synth.getVoices();
        }
      }
      get supported() { return typeof window !== 'undefined' && !!window.speechSynthesis; }
      /** Prefer a calm en-GB male voice — the closest built-in stand-in for Jarvis. */
      pickVoice() {
        if (!this.voices.length && window.speechSynthesis) this.voices = window.speechSynthesis.getVoices();
        const voices = this.voices;
        if (!voices.length) return null;
        const named = (names) => voices.find((voice) => names.some((name) => voice.name.toLowerCase().includes(name)));
        return named(['google uk english male', 'daniel'])
          || voices.find((voice) => voice.lang === 'en-GB' && /male/i.test(voice.name))
          || voices.find((voice) => voice.lang === 'en-GB')
          || voices.find((voice) => voice.lang === 'en-US')
          || voices.find((voice) => String(voice.lang).startsWith('en'))
          || null;
      }
      setSpeaking(on) {
        if (this.speaking === on) return;
        this.speaking = on;
        this.onChange(on);
      }
      /** Say text, replacing current speech. Listeners rely on `speaking` always falling back to false. */
      async speak(text) {
        if (!this.enabled) return;
        const clean = forSpeech(text);
        if (!clean) return;
        this.stop();
        const token = this.token;
        this.setSpeaking(true);
        try {
          // A lost end event must not leave the microphone paused forever.
          const limit = new Promise((resolve) => setTimeout(resolve, 20000 + clean.length * 120));
          await Promise.race([this.speakAny(clean, token), limit]);
        } catch {
          if (token === this.token) this.onUnavailable();
        }
        if (token === this.token) this.stop();
      }
      /** The plugin's own British voice first; browser voices only if that fails. */
      async speakAny(text, token) {
        try {
          await this.speakHost(text, token);
        } catch (error) {
          if (token !== this.token) return;
          const voice = this.supported ? this.pickVoice() : null;
          this.onUnavailable();
          if (!voice) return;
          await this.speakBrowser(text, voice);
        }
      }
      speakBrowser(text, voice) {
        return new Promise((resolve) => {
          const utterance = new SpeechSynthesisUtterance(text);
          this.utterance = utterance; // Chromium may drop events of a collected utterance
          utterance.voice = voice;
          utterance.lang = voice.lang || 'en-GB';
          utterance.rate = 1.05;
          utterance.pitch = 0.95;
          utterance.onend = resolve;
          utterance.onerror = resolve;
          window.speechSynthesis.speak(utterance);
        });
      }
      async speakHost(text, token) {
        const response = await fetch(TTS_URL, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ text }),
        });
        if (!response.ok) throw new Error('tts ' + response.status);
        const bytes = await response.arrayBuffer();
        if (!this.context) this.context = new AudioContext();
        await this.context.resume();
        const buffer = await this.context.decodeAudioData(bytes);
        if (token !== this.token) return;
        await new Promise((resolve) => {
          this.source = this.context.createBufferSource();
          this.source.buffer = buffer;
          this.source.connect(this.context.destination);
          this.source.onended = resolve;
          this.source.start();
        });
      }
      stop() {
        this.token++;
        if (this.supported) window.speechSynthesis.cancel();
        if (this.source) { try { this.source.stop(); } catch { /* not started */ } this.source = null; }
        this.setSpeaking(false);
      }
      setEnabled(on) {
        this.enabled = !!on;
        try { localStorage.setItem(SPEAK_KEY, on ? '1' : '0'); } catch { /* private mode */ }
        if (!on) this.stop();
      }
    }

    // ---------- always-on listening ----------

    function readListenPreference() {
      try { return localStorage.getItem(LISTEN_KEY) !== '0'; } catch { return true; }
    }

    /**
     * Owns the open microphone. `deps`: transcribe(base64, signal), ready(),
     * submit(sessionId, text), say(text), speechCount().
     * Modes: off, starting, elsewhere, standby, hearing, armed, working, error.
     */
    class WakeListener {
      constructor(deps) {
        this.deps = deps;
        this.enabled = readListenPreference();
        this.sessionId = null;
        this.mode = 'off';
        this.note = null;
        this.watchers = new Set();
        this.segmenter = new Segmenter();
        this.holds = new Set(); // reasons to ignore the microphone
        this.armedUntil = 0;
        this.generation = 0;
        this.running = false;
        this.busy = false;
        this.waiting = null;
      }
      subscribe(watcher) {
        this.watchers.add(watcher);
        watcher();
        return () => this.watchers.delete(watcher);
      }
      set(mode, note) {
        if (mode === this.mode && note === undefined) return;
        this.mode = mode;
        if (note !== undefined) this.note = note;
        this.watchers.forEach((watcher) => watcher());
      }
      setEnabled(on) {
        this.enabled = on;
        try { localStorage.setItem(LISTEN_KEY, on ? '1' : '0'); } catch { /* private mode */ }
        this.sync();
      }
      attach(sessionId) {
        const owner = this.owner = {};
        this.sessionId = sessionId;
        this.sync();
        return () => {
          // The New Session bar may unmount after its successor below the chat has mounted.
          if (this.owner !== owner) return;
          this.sessionId = null;
          // Switching sessions detaches and attaches at once; keep the microphone then.
          setTimeout(() => this.sync(), 500);
        };
      }
      hold(reason, on) {
        if (on) this.holds.add(reason); else this.holds.delete(reason);
        this.segmenter.reset();
        if (this.armedUntil) this.armedUntil = Date.now() + ARMED_MS;
      }
      sync() {
        const want = this.enabled && !!this.sessionId && this.deps.ready();
        if (want && !this.running) void this.start();
        else if (!want && this.running) this.stop();
      }
      stop() {
        this.running = false;
        this.generation++;
        if (this.abort) this.abort.abort();
        if (this.close) this.close();
        this.close = null;
        this.armedUntil = 0;
        this.waiting = null;
        this.segmenter.reset();
        this.set('off');
      }
      async start() {
        this.running = true;
        const generation = ++this.generation;
        const abort = this.abort = new AbortController();
        this.set('elsewhere');
        const session = async () => {
          while (generation === this.generation) {
            this.set('starting');
            try {
              await this.capture(generation);
            } catch (error) {
              if (generation !== this.generation) return;
              this.set('error', error);
              // Wait for the user to toggle after a refusal; retry other failures.
              if (error && error.name === 'NotAllowedError') return;
            }
            if (generation !== this.generation) return;
            await new Promise((resolve) => setTimeout(resolve, 3000));
          }
        };
        try {
          // One listening tab per browser, or every tab would send the command.
          if (navigator.locks) await navigator.locks.request(LISTEN_LOCK, { signal: abort.signal }, session);
          else await session();
        } catch { /* aborted while waiting for the other tab */ }
      }
      /** Listen until stopped, or until the device goes away. */
      async capture(generation) {
        const stream = await navigator.mediaDevices.getUserMedia({
          audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }, video: false,
        });
        if (generation !== this.generation) { stream.getTracks().forEach((track) => track.stop()); return; }
        const context = new AudioContext({ sampleRate: RATE });
        const source = context.createMediaStreamSource(stream);
        const node = context.createScriptProcessor(FRAME, 1, 1);
        // Autoplay policy may suspend a context created before any gesture.
        const wake = () => { if (context.state === 'suspended') void context.resume(); };
        window.addEventListener('pointerdown', wake, true);
        window.addEventListener('keydown', wake, true);
        let last = Date.now();
        await new Promise((resolve) => {
          this.close = resolve;
          stream.getAudioTracks()[0].onended = resolve;
          node.onaudioprocess = (event) => {
            last = Date.now();
            this.frame(new Float32Array(event.inputBuffer.getChannelData(0)));
          };
          source.connect(node);
          node.connect(context.destination);
          wake();
          this.timer = setInterval(() => {
            // Frames stop after device sleep; reopen then.
            if (context.state === 'running' && Date.now() - last > 12000) resolve();
          }, 4000);
          this.set('standby', null);
        });
        clearInterval(this.timer);
        window.removeEventListener('pointerdown', wake, true);
        window.removeEventListener('keydown', wake, true);
        node.onaudioprocess = null;
        stream.getTracks().forEach((track) => track.stop());
        void context.close();
      }
      frame(samples) {
        if (this.holds.size) return;
        const utterance = this.segmenter.push(samples);
        if (this.armedUntil && Date.now() > this.armedUntil && !this.segmenter.active && !utterance && !this.busy) this.armedUntil = 0;
        if (utterance) {
          const item = { samples: utterance, armed: this.armedUntil > 0, sessionId: this.sessionId };
          if (this.busy) this.waiting = item; else void this.recognize(item);
        }
        this.show();
      }
      show() {
        if (!this.running) return;
        if (this.segmenter.active) this.set('hearing');
        else if (this.working) this.set('working');
        else this.set(this.armedUntil ? 'armed' : 'standby');
      }
      async transcribe(samples) {
        const abort = new AbortController();
        const timer = setTimeout(() => abort.abort(), ASR_TIMEOUT_MS);
        try {
          return (await Promise.race([
            this.deps.transcribe(toBase64(encodeWave(samples)), abort.signal),
            new Promise((_, reject) => {
              abort.signal.addEventListener('abort', () => reject(Object.assign(new Error('timed out'), { kind: 'speechFailed' })));
            }),
          ])).trim();
        } finally {
          clearTimeout(timer);
        }
      }
      async recognize({ samples, armed, sessionId }) {
        const generation = this.generation;
        this.busy = true;
        this.working = armed;
        try {
          const probe = PROBE_SECONDS * RATE;
          let text;
          if (!armed && samples.length > probe * 1.5) {
            const head = await this.transcribe(samples.slice(0, probe));
            text = parseWake(head) === null ? head : await this.transcribe(samples);
          } else text = await this.transcribe(samples);
          if (generation === this.generation && sessionId === this.sessionId) await this.handle(text, armed, sessionId);
        } catch (error) {
          this.armedUntil = 0;
          if (generation === this.generation) this.set(this.mode, { kind: 'error', error });
        }
        this.working = false;
        await new Promise((resolve) => setTimeout(resolve, ASR_GAP_MS));
        this.busy = false;
        const next = this.waiting;
        this.waiting = null;
        if (next && generation === this.generation) void this.recognize({ ...next, armed: next.armed || this.armedUntil > 0 });
      }
      async handle(text, armed, sessionId) {
        if (!hasWords(text)) return;
        const wake = parseWake(text);
        if (wake === null && !armed) { this.set(this.mode, { kind: 'info', key: 'heard', detail: text }); return; }
        const command = wake === null ? text : wake;
        if (!hasWords(command)) {
          this.armedUntil = Date.now() + ARMED_MS;
          this.deps.say('Yes, sir?');
          return;
        }
        this.armedUntil = 0;
        if (isCancel(command)) { this.set(this.mode, { kind: 'info', key: 'cancelled' }); return; }
        this.working = true;
        const spoken = this.deps.speechCount();
        await this.deps.submit(sessionId, command);
        this.set(this.mode, { kind: 'ok', key: 'sent', detail: command });
        // A quick reply may already be playing; do not talk over it.
        if (spoken === this.deps.speechCount()) this.deps.say('Right away, sir.');
      }
    }

    // ---------- icons ----------

    function EarIcon() {
      return h('svg', { viewBox: '0 0 16 16', width: 15, height: 15, 'aria-hidden': true, focusable: false },
        h('circle', { cx: 8, cy: 8, r: 2, fill: 'currentColor' }),
        h('path', { d: 'M4.8 4.8a4.5 4.5 0 0 0 0 6.4M11.2 4.8a4.5 4.5 0 0 1 0 6.4M2.7 2.7a7.5 7.5 0 0 0 0 10.6M13.3 2.7a7.5 7.5 0 0 1 0 10.6', fill: 'none', stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round' }));
    }

    function MicIcon() {
      return h('svg', { viewBox: '0 0 16 16', width: 15, height: 15, 'aria-hidden': true, focusable: false },
        h('rect', { x: 6, y: 1.5, width: 4, height: 8, rx: 2, fill: 'currentColor' }),
        h('path', { d: 'M3.5 8a4.5 4.5 0 0 0 9 0', fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round' }),
        h('path', { d: 'M8 12.5v2', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round' }));
    }

    function SpeakerIcon(muted) {
      return h('svg', { viewBox: '0 0 16 16', width: 15, height: 15, 'aria-hidden': true, focusable: false },
        h('path', { d: 'M2 6h2.5L8 3v10L4.5 10H2z', fill: 'currentColor' }),
        h('path', { d: 'M10.5 5.5a3.5 3.5 0 0 1 0 5', fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round' }),
        h('path', { d: 'M12.5 3.5a6.5 6.5 0 0 1 0 9', fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', opacity: muted ? 0.35 : 0.7 }));
    }

    const CSS = `
.jv-bar{display:flex;align-items:center;gap:8px;padding:4px 2px 2px;font-size:12px;line-height:1.4;color:var(--dsw-alias-label-secondary)}
.jv-status{max-width:210px}
.jv-btn{display:inline-flex;align-items:center;justify-content:center;width:26px;height:26px;padding:0;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);cursor:pointer}
.jv-btn:hover:not(:disabled){border-color:var(--dsw-alias-border-l2)}
.jv-btn:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}
.jv-btn:disabled{opacity:.5;cursor:default}
.jv-btn[data-live="1"]{color:var(--dsw-alias-state-error-primary);border-color:var(--dsw-alias-state-error-primary)}
.jv-btn[data-off="1"]{opacity:.5}
.jv-btn[data-on="1"]{color:var(--dsw-alias-brand-primary);border-color:var(--dsw-alias-brand-primary)}
.jv-dot{width:7px;height:7px;border-radius:50%;background:var(--dsw-alias-state-error-primary);animation:jv-pulse 1s ease-in-out infinite}
@keyframes jv-pulse{0%,100%{opacity:.3}50%{opacity:1}}
.jv-status{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.jv-status[data-kind="error"]{color:var(--dsw-alias-state-error-primary)}
.jv-status[data-kind="warn"]{color:var(--dsw-alias-state-warn-primary)}
.jv-status[data-kind="ok"]{color:var(--dsw-alias-state-success-primary)}
.jv-link{border:0;background:none;padding:0;color:var(--dsw-alias-brand-primary);font:inherit;cursor:pointer;text-decoration:underline}
.jv-hint{flex:0 0 auto;padding:1px 6px;border:1px solid var(--dsw-alias-border-l1);border-radius:6px;opacity:.75;font-size:11px}
`;

    function micErrorText(error, t) {
      const kind = error && error.kind;
      if (kind === 'permission') return t('micPermission');
      if (kind === 'unavailable') return t('micUnavailable');
      return t('micFailed');
    }

    function pipelineErrorText(error, t) {
      const kind = error && error.kind;
      const message = errorMessage(error);
      if (kind === 'noSpeech') return t('noSpeech');
      if (kind === 'speechFailed') return message ? t('speechFailed') + ': ' + message : t('speechFailed');
      if (kind === 'sendFailed') return message ? t('sendFailed') + ': ' + message : t('sendFailed');
      return micErrorText(error, t);
    }

    const LISTEN_STATUS = new Set(['starting', 'elsewhere', 'standby', 'hearing', 'armed']);

    /** Text for a raw getUserMedia failure of the always-on microphone. */
    function micDomErrorText(error, t) {
      return error && error.name === 'NotAllowedError' ? t('micPermission') : t('micUnavailable');
    }

    // ---------- composer bar component ----------

    function JarvisBar(props) {
      const { sessionId, actions } = props;
      const t = typeof props.t === 'function' ? props.t : (key) => EN[key] || key;
      const [phase, setPhase] = useState('idle'); // idle | listening | transcribing | sending
      const [note, setNote] = useState(null); // { kind: 'info' | 'ok' | 'error' | 'warn', text }
      const [speech, setSpeech] = useState(null); // { state: 'missing' | 'error' | 'ok', catalog?, message? }
      const [speakOn, setSpeakOn] = useState(() => actions.isSpeaking());
      const phaseRef = useRef('idle');
      useEffect(() => { phaseRef.current = phase; }, [phase]);
      const heldRef = useRef(false); // Alt+J may be released before the microphone opens
      const speechRef = useRef(null);
      useEffect(() => { speechRef.current = speech; }, [speech]);

      useEffect(() => {
        let live = true;
        const load = () => actions.loadCatalog().then((result) => { if (live) setSpeech(result); });
        void load();
        // The model may still be installing, or the bundle may be enabled later.
        const timer = setInterval(() => {
          const s = speechRef.current;
          if (!s || s.state !== 'ok' || !isProviderReady(s.catalog)) void load();
        }, 5000);
        return () => { live = false; clearInterval(timer); };
      }, [actions]);

      // Read finalized assistant replies aloud while this session's bar is mounted.
      useEffect(() => actions.watchReplies(sessionId, (text) => actions.say(text)), [sessionId, actions]);

      // Never leave the microphone open behind an unmount.
      useEffect(() => () => actions.cancelRecording(), [actions]);

      const listener = actions.listener;
      const [, redraw] = useState(0);
      const speechReady = !!speech && speech.state === 'ok' && isProviderReady(speech.catalog);
      useEffect(() => listener.subscribe(() => {
        redraw((n) => n + 1);
        const n = listener.note;
        if (!n) return;
        listener.note = null;
        if (n.key) setNote({ kind: n.kind, text: t(n.key) + (n.detail ? ': ' + n.detail : '') });
        else setNote({ kind: 'error', text: n.error ? pipelineErrorText(n.error, t) : micDomErrorText(n, t) });
      }), [listener]);
      useEffect(() => actions.watchVoice(() => redraw((n) => n + 1), () => setNote({ kind: 'warn', text: t('noVoice') })), [actions]);
      useEffect(() => (speechReady ? listener.attach(sessionId) : undefined), [listener, sessionId, speechReady]);
      useEffect(() => {
        listener.hold('manual', phase !== 'idle');
        return () => listener.hold('manual', false);
      }, [listener, phase]);

      useEffect(() => {
        return actions.setHotkeyHandlers(() => startRef.current(), () => stopRef.current());
      }, [actions]);

      const start = useCallback(async () => {
        if (phaseRef.current !== 'idle') return;
        const s = speechRef.current;
        if (!s || s.state !== 'ok' || !isProviderReady(s.catalog)) {
          // The hotkey can reach here even while the button is disabled.
          setNote({ kind: 'warn', text: s && s.state === 'ok' ? t('notReady') : t('noSpeech') });
          return;
        }
        actions.hush();
        setNote(null);
        phaseRef.current = 'opening';
        heldRef.current = true;
        listener.hold('manual', true);
        try {
          await actions.startRecording();
          phaseRef.current = 'listening';
          setPhase('listening');
          if (!heldRef.current) void stopRef.current();
        } catch (error) {
          phaseRef.current = 'idle';
          listener.hold('manual', false);
          setPhase('idle');
          setNote({ kind: 'error', text: micErrorText(error, t) });
        }
      }, [actions, listener, t]);

      const stop = useCallback(async () => {
        heldRef.current = false;
        if (phaseRef.current !== 'listening') return;
        phaseRef.current = 'transcribing';
        setPhase('transcribing');
        try {
          const audioBase64 = await actions.finishRecording();
          const transcript = await actions.transcribe(audioBase64);
          const promptText = stripWakeWord(transcript);
          if (!promptText) {
            setPhase('idle');
            setNote({ kind: 'info', text: t('empty') });
            return;
          }
          setPhase('sending');
          await actions.sendPrompt(sessionId, promptText);
          setPhase('idle');
          setNote({ kind: 'ok', text: t('sent') });
        } catch (error) {
          setPhase('idle');
          setNote({ kind: 'error', text: pipelineErrorText(error, t) });
        }
      }, [actions, sessionId, t]);

      // Stable handlers for the global hotkey wiring.
      const startRef = useRef(start);
      const stopRef = useRef(stop);
      useEffect(() => { startRef.current = start; stopRef.current = stop; }, [start, stop]);

      useEffect(() => {
        if (!note) return undefined;
        const id = setTimeout(() => setNote(null), 6000);
        return () => clearTimeout(id);
      }, [note]);

      const toggleSpeak = () => {
        const next = !speakOn;
        setSpeakOn(next);
        actions.setSpeaking(next);
      };

      const openDetails = () => {
        if (!actions.openVoiceDetails()) setNote({ kind: 'info', text: t('enableHint') });
      };

      const onMicClick = () => {
        if (phase === 'listening') { void stop(); return; }
        if (phase !== 'idle') return;
        void start();
      };

      const micDisabled = !speechReady || phase === 'transcribing' || phase === 'sending';
      const listening = phase === 'listening';
      const showDetails = !!speech && !speechReady && actions.canOpenVoiceDetails();

      let statusText;
      let statusKind = 'info';
      if (note) { statusText = note.text; statusKind = note.kind; }
      else if (!speech) statusText = t('checking');
      else if (speech.state === 'missing') { statusText = t('noSpeech'); statusKind = 'warn'; }
      else if (speech.state === 'error') { statusText = t('checkFailed'); statusKind = 'warn'; }
      else if (!speechReady) { statusText = t('notReady'); statusKind = 'warn'; }
      else if (listening) statusText = t('listening');
      else if (phase === 'transcribing') statusText = t('transcribing');
      else if (phase === 'sending') statusText = t('sending');
      else if (actions.voiceActive()) statusText = t('speaking');
      else if (listener.mode === 'working') statusText = t('transcribing');
      else if (listener.mode === 'error') { statusText = t('micPermission'); statusKind = 'warn'; }
      else if (LISTEN_STATUS.has(listener.mode)) statusText = t(listener.mode);
      else statusText = t('ready');

      return h('div', { className: 'jv-bar', role: 'group', 'aria-label': t('aria') },
        h('style', null, CSS),
        h('button', {
          type: 'button', className: 'jv-btn', disabled: micDisabled,
          'data-live': listening ? '1' : undefined,
          'aria-label': t('micTitle'), title: t('micTitle'), onClick: onMicClick,
        }, MicIcon()),
        h('button', {
          type: 'button', className: 'jv-btn', 'data-on': listener.enabled ? '1' : undefined, 'data-off': listener.enabled ? undefined : '1',
          'aria-pressed': listener.enabled, 'aria-label': listener.enabled ? t('listenOn') : t('listenOff'),
          title: listener.enabled ? t('listenOn') : t('listenOff'),
          onClick: () => { listener.setEnabled(!listener.enabled); redraw((n) => n + 1); },
        }, EarIcon()),
        listening ? h('span', { className: 'jv-dot', 'aria-hidden': true }) : null,
        h('span', { className: 'jv-status', 'data-kind': statusKind }, statusText),
        showDetails ? h('button', { type: 'button', className: 'jv-link', onClick: openDetails }, t('openDetails')) : null,
        h('button', {
          type: 'button', className: 'jv-btn', 'data-off': speakOn ? undefined : '1',
          'aria-pressed': speakOn, 'aria-label': speakOn ? t('speakOn') : t('speakOff'),
          title: speakOn ? t('speakOn') : t('speakOff'), onClick: toggleSpeak,
        }, SpeakerIcon(!speakOn)),
        h('span', { className: 'jv-hint' }, HOTKEY_LABEL));
    }

    // ---------- plugin lifecycle ----------

    return {
      internals: { JarvisVoice, parseWake, stripWakeWord, forSpeech, Segmenter, FRAME, RATE },
      inject: ['slots', 'locale', 'remote', 'remote.session'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { en: EN }));

        const voice = new JarvisVoice();
        const recorder = new Recorder();
        let lastCatalog = null;
        // Present only while the Voice input bundle is enabled.
        let speechRemote = null;
        let hotkeyDown = null;
        let hotkeyUp = null;

        const actions = {
          isSpeaking: () => voice.enabled,
          setSpeaking: (on) => voice.setEnabled(on),
          say: (text) => voice.speak(text),
          hush: () => voice.stop(),
          voiceActive: () => voice.speaking,
          watchVoice(changed, unavailable) {
            voiceChanged = changed;
            voice.onUnavailable = unavailable;
            return () => {
              if (voiceChanged !== changed) return;
              voiceChanged = () => {};
              voice.onUnavailable = () => {};
            };
          },
          setHotkeyHandlers(down, up) {
            hotkeyDown = down;
            hotkeyUp = up;
            return () => { if (hotkeyDown === down) hotkeyDown = hotkeyUp = null; };
          },
          cancelRecording: () => recorder.release(),

          async loadCatalog() {
            const speech = speechRemote;
            if (!speech) return { state: 'missing' };
            try {
              const result = await speech.catalog();
              if (result && result.ok) {
                lastCatalog = result.value;
                return { state: 'ok', catalog: result.value };
              }
              return { state: 'error', message: errorMessage(result && result.error) };
            } catch (error) {
              return { state: 'error', message: errorMessage(error) };
            }
          },

          canOpenVoiceDetails: () => {
            const nav = ctx.get('pluginNavigation');
            return !!(nav && typeof nav.openBundle === 'function');
          },
          openVoiceDetails: () => {
            const nav = ctx.get('pluginNavigation');
            if (nav && typeof nav.openBundle === 'function') {
              nav.openBundle(VOICE_BUNDLE);
              return true;
            }
            return false;
          },

          startRecording: () => recorder.start(),
          finishRecording: () => recorder.stopWavBase64(),

          async transcribe(audioBase64, signal) {
            const speech = speechRemote;
            if (!speech) {
              const error = new Error('speech remote missing');
              error.kind = 'noSpeech';
              throw error;
            }
            const request = { audioBase64, language: SPEECH_LANGUAGE };
            if (lastCatalog && lastCatalog.selection && lastCatalog.selection.providerId) {
              request.providerId = lastCatalog.selection.providerId;
            }
            const result = await speech.transcribe(request, signal);
            if (!result || !result.ok) {
              const error = new Error(errorMessage(result && result.error));
              error.kind = 'speechFailed';
              throw error;
            }
            return String(result.value.text || '');
          },

          async sendPrompt(sessionId, text) {
            const session = ctx.remote.session;
            if (!session || typeof session.prompt !== 'function') {
              const error = new Error('session remote missing');
              error.kind = 'sendFailed';
              throw error;
            }
            const result = await session.prompt({
              requestId: randomId(),
              sessionId,
              mode: 'queue',
              content: [{ type: 'text', text }],
              clientTimeZone: safeTimeZone(),
            });
            if (!result || !result.ok) {
              const error = new Error(errorMessage(result && result.error));
              error.kind = 'sendFailed';
              throw error;
            }
          },

          /** Speak finalized assistant messages of one session; returns the cleanup. */
          watchReplies(sessionId, onText) {
            const session = ctx.remote.session;
            if (!session || typeof session.observeEvent !== 'function') return () => {};
            let stream;
            try {
              stream = ctx.remote.$stream({
                name: 'Jarvis replies',
                open: (signal) => session.observeEvent({ address: { kind: 'session', sessionId } }, signal),
                ended: () => new Error('Jarvis reply stream ended'),
                carrierFailed: () => {},
              });
            } catch {
              return () => {};
            }
            let disposed = false;
            const consume = (async () => {
              try {
                for await (const item of stream) {
                  const frame = item.value;
                  item.accept();
                  if (disposed || !frame || frame.type !== 'event') continue;
                  const event = frame.event;
                  if (!event || event.type !== 'assistant/message') continue;
                  if (event.data && event.data.interrupted === true) continue;
                  const message = event.data && event.data.message;
                  // Steps that go on to call tools are progress, not the reply.
                  if (message && Array.isArray(message.content) && message.content.some((b) => b && b.type === 'tool-call')) continue;
                  const text = messageText(message);
                  if (text) onText(text);
                }
              } catch { /* stream ended; spoken replies simply stop */ }
            })();
            return () => {
              disposed = true;
              try { stream.dispose(); } catch { /* already closed */ }
              void consume;
            };
          },
        };

        const listener = actions.listener = new WakeListener({
          ready: () => !!speechRemote,
          transcribe: actions.transcribe,
          submit: actions.sendPrompt,
          say: (text) => { void voice.speak(text); },
          speechCount: () => voice.token,
        });
        // Jarvis must not hear himself.
        let voiceChanged = () => {};
        voice.onChange = (on) => {
          if (on) listener.hold('voice', true);
          else setTimeout(() => { if (!voice.speaking) listener.hold('voice', false); }, ECHO_TAIL_MS);
          voiceChanged();
        };
        ctx.inject(['remote.speech'], (scope) => {
          speechRemote = scope.remote.speech;
          listener.sync();
          scope.effect(() => () => { speechRemote = null; listener.sync(); });
        });

        // The dock exists only once a chat has messages; the New Session page has its own row.
        for (const name of ['conversation.composer.dock', 'conversation.hero.options']) ctx.slots.inject(name, () => ctx.slots.register({
          name,
          id: 'jarvis-voice',
          order: 2,
          locale: NS,
          // The slot spreads the injected object's members onto the component's props,
          // so wrap it in one `actions` key rather than spreading the members themselves.
          inject: () => ({ actions }),
        }, JarvisBar));

        // Hold Alt+J anywhere to talk; release to send.
        ctx.effect(() => {
          let keyHeld = false;
          const isHotkey = (event) => event.altKey && !event.ctrlKey && !event.metaKey
            && !event.shiftKey && (event.key === 'j' || event.key === 'J');
          const onKeyDown = (event) => {
            if (!isHotkey(event) || event.repeat) return;
            event.preventDefault();
            keyHeld = true;
            if (hotkeyDown) hotkeyDown();
          };
          const onKeyUp = (event) => {
            // Alt may be released before J.
            if (event.key !== 'Alt' && event.key !== 'j' && event.key !== 'J') return;
            if (!keyHeld) return;
            keyHeld = false;
            event.preventDefault();
            if (hotkeyUp) hotkeyUp();
          };
          window.addEventListener('keydown', onKeyDown, true);
          window.addEventListener('keyup', onKeyUp, true);
          return () => {
            window.removeEventListener('keydown', onKeyDown, true);
            window.removeEventListener('keyup', onKeyUp, true);
          };
        });

        ctx.effect(() => () => {
          listener.stop();
          recorder.release();
          voice.stop();
        });
      },
    };
  },
});