/**
 * Piper speech synthesis, confined to a child process: the native engine cannot
 * block or crash DSH, and its memory is freed after a quiet period.
 * argv[2] is DSH's own entry file, whose sherpa-onnx-node is reused.
 */
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const IDLE_MS = 5 * 60 * 1000;
const dir = fileURLToPath(new URL('./models/vits-piper-en_GB-alan-medium/', import.meta.url));
const sherpa = createRequire(process.argv[2])('sherpa-onnx-node');
const tts = new sherpa.OfflineTts({
  model: {
    vits: { model: dir + 'en_GB-alan-medium.onnx', tokens: dir + 'tokens.txt', dataDir: dir + 'espeak-ng-data' },
    numThreads: 2,
    provider: 'cpu',
    debug: 0,
  },
  maxNumSentences: 1,
});

function encodeWave(samples, rate) {
  const wav = Buffer.alloc(44 + samples.length * 2);
  wav.write('RIFF', 0); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(rate, 24); wav.writeUInt32LE(rate * 2, 28);
  wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34);
  wav.write('data', 36); wav.writeUInt32LE(samples.length * 2, 40);
  for (let i = 0; i < samples.length; i++) {
    wav.writeInt16LE(Math.round(Math.max(-1, Math.min(1, samples[i])) * 32767), 44 + i * 2);
  }
  return wav;
}

const quit = () => process.exit(0);
let idle = setTimeout(quit, IDLE_MS);
process.on('disconnect', quit);
process.on('message', ({ id, text }) => {
  clearTimeout(idle);
  try {
    const audio = tts.generate({ text, sid: 0, speed: 1, enableExternalBuffer: false });
    process.send({ id, wav: encodeWave(audio.samples, audio.sampleRate) });
  } catch (error) {
    process.send({ id, error: String(error) });
  }
  idle = setTimeout(quit, IDLE_MS);
});
