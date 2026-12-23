---
description: "Say “Hey Jarvis” to prompt the agent, and hear replies aloud."
kind: "package-bundle"
---

# @local/jarvis-voice

Hands-free voice prompting for the open session, with a Jarvis persona and spoken replies. English only.

## Use this package

Enable the Voice input bundle (Plugins → Voice input) for local SenseVoice transcription. A Jarvis bar then appears below the composer, or above it on the New Session page, and the microphone opens.

- Say **"Hey Jarvis, …"** and your command, or say "Hey Jarvis", wait for "Yes, sir?", and speak within 8 seconds. "Never mind" cancels.
- The ear button turns always-on listening off and on. The choice is remembered.
- The mic button (click, speak, click) and holding **Alt+J** record without the wake word. Both also stop current speech.
- The speaker button mutes replies. Only final replies are read, up to about 600 characters, without code blocks.
- The persona is a system prompt section in `index.js`; disabling the plugin removes it.

## How it works

`client.js` detects speech by loudness, and sends each utterance to the local recognizer; text without the wake word is dropped. Recognition never runs back to back, and long unaddressed audio is only checked for its first 4 seconds, to keep CPU load short. The microphone is ignored while Jarvis speaks. One browser tab listens at a time.

Speech comes from `POST /jarvis-voice/tts`, behind DSH's own login check. `tts-worker.js` synthesizes it with the Piper voice "Alan" (British male), using the sherpa-onnx engine that ships with DSH. If that fails, `flite` or `espeak-ng` is used, then the browser's own voices.

The voice lives in `models/vits-piper-en_GB-alan-medium`, unpacked from the `tts-models` release of k2-fsa/sherpa-onnx on GitHub.

Changes to `client.js` need a page refresh; changes to `index.js` or `tts-worker.js` need a DSH restart. Tests: `node --test`.

## Limitations

- Listening needs an open or new session on screen in an open tab.
- Anyone who says "Hey Jarvis" near the microphone can send a prompt.
- Recognition stays on the machine running DSH.
