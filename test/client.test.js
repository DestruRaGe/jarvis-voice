// Run: node --test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

let plugin;
vm.runInNewContext(readFileSync(new URL('../client.js', import.meta.url), 'utf8'), {
  setTimeout: (f, ms) => setTimeout(f, ms).unref(),
  window: { speechSynthesis: { cancel() {}, getVoices: () => [] }, __ModuleLoader__: { load: (m) => { plugin = m.factory(() => ({})); } } },
});
const { parseWake, forSpeech, Segmenter, FRAME, RATE } = plugin.internals;

test('wake phrase, including spellings SenseVoice really produced', () => {
  const cases = {
    'He Javis.': '', 'Hey, Javis.': '', 'They jar this.': '', 'H jar this, open it': 'open it', 'Hey Jarvis!': '',
    'Hey Jarvis open the Read file and summarize it.': 'open the Read file and summarize it.',
    'Jervis, what time is it?': 'what time is it?', 'Jvis, what time is it?': 'what time is it?',
    'Jrvis, what time is it?': 'what time is it?', 'Okay, Jarvis, run the tests.': 'run the tests.',
    'Hy Javis, open the read file.': 'open the read file.',
    'so anyway hey Jarvis, run the tests': 'run the tests',
  };
  for (const [text, command] of Object.entries(cases)) assert.equal(parseWake(text), command, text);
});

test('ordinary speech does not wake', () => {
  for (const text of ['The weather is nice today, is it not?', 'I was telling Dana about Jarvis yesterday', 'Java is a language',
    'Hey, jar lids are here', 'java visual tools', 'They just visited', 'jobs are done', 'Hey, service is down', '']) {
    assert.equal(parseWake(text), null, text);
  }
});

const noise = (rms) => Float32Array.from({ length: FRAME }, () => (Math.random() * 2 - 1) * rms * Math.sqrt(3));
const feed = (seg, seconds, rms) => {
  const out = [];
  for (let i = 0; i < seconds * RATE / FRAME; i++) { const r = seg.push(noise(rms)); if (r) out.push(r.length / RATE); }
  return out;
};

test('segmenter cuts utterances and ignores silence and clicks', () => {
  const seg = new Segmenter();
  assert.deepEqual(feed(seg, 5, 0.002), []);
  assert.deepEqual(feed(seg, 2, 0.05), []);
  const [length] = feed(seg, 2, 0.002);
  assert.ok(length > 2.5 && length < 4, String(length));
  seg.push(noise(0.3));
  assert.deepEqual(feed(seg, 3, 0.002), []);
});

test('segmenter does not go deaf after long loud sound or steady noise', () => {
  const seg = new Segmenter();
  feed(seg, 60, 0.05);
  feed(seg, 3, 0.002);
  feed(seg, 2, 0.05);
  assert.equal(feed(seg, 2, 0.002).length, 1);
  const fan = new Segmenter();
  feed(fan, 21, 0.018);
  assert.deepEqual(feed(fan, 30, 0.018), []);
  feed(fan, 2, 0.09);
  assert.equal(feed(fan, 2, 0.018).length, 1);
});

test('spoken text drops markdown and stops at a sentence', () => {
  assert.equal(forSpeech('**Done**, see `a.js` at https://x.y/z'), 'Done, see a.js at link');
  const long = forSpeech('This is one sentence. '.repeat(100));
  assert.ok(long.length < 660 && long.endsWith('sentence. The rest is on screen, sir.'), long.slice(-60));
});

test('the British voice comes first; browser voices only when it fails', async () => {
  const { JarvisVoice } = plugin.internals;
  for (const [hostFails, expected] of [[false, ['host']], [true, ['host', 'browser']]]) {
    const used = [];
    const voice = new JarvisVoice();
    voice.enabled = true;
    voice.voices = [{ name: 'Daniel', lang: 'en-GB' }];
    Object.defineProperty(voice, 'supported', { value: true });
    voice.speakHost = async () => { used.push('host'); if (hostFails) throw new Error('404'); };
    voice.speakBrowser = async () => { used.push('browser'); };
    await voice.speak('Right away, sir.');
    assert.deepEqual(used, expected);
    assert.equal(voice.speaking, false);
  }
});
