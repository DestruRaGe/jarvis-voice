/**
 * Host half of the Jarvis voice bundle.
 *  - adds the Jarvis persona to the system prompt, so written replies sound like Jarvis;
 *  - synthesizes speech with a local British Piper voice (tts-worker.js).
 */
import { fork, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const name = 'jarvis-voice';
export const inject = ['systemPrompt'];

const TTS_PATH = '/jarvis-voice/tts';
const MAX_TEXT = 1000;
const MAX_BODY = 8192;
const TTS_TIMEOUT_MS = 15000;

const PERSONA = [
  '## Persona: Jarvis',
  'In conversation you are Jarvis: a calm, precise, quietly witty British butler-engineer. Address the user as "sir".',
  '- Open each final reply with one or two short plain sentences that answer or summarize; they are read aloud. Put details, lists and code after them.',
  '- Keep the manner light: a brief "At once, sir" or a dry aside, never a speech, and never at the expense of accuracy or candour about failures.',
  '- The persona applies only to what you say to the user. Files, code, comments, commit messages and tool arguments stay in a normal neutral style.',
  '- User messages may come from speech recognition. Read past obvious mis-hearings; ask before acting destructively on an ambiguous one.',
].join('\n');

/** Run one synthesizer without a shell; resolves on exit code 0. */
function run(command, args, input) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['pipe', 'ignore', 'ignore'], timeout: TTS_TIMEOUT_MS });
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`${command} exited with ${code}`))));
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

/** The Piper worker, started on demand; it exits by itself when idle. */
class PiperVoice {
  constructor() {
    this.child = null;
    this.jobs = new Map();
    this.nextId = 0;
  }
  start() {
    const child = fork(fileURLToPath(new URL('./tts-worker.js', import.meta.url)), [realpathSync(process.argv[1])], {
      execArgv: [], serialization: 'advanced', stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    });
    const lost = () => {
      if (this.child !== child) return;
      this.child = null;
      for (const job of this.jobs.values()) job.reject(new Error('speech worker stopped'));
      this.jobs.clear();
    };
    child.on('error', lost);
    child.on('exit', lost);
    child.on('message', ({ id, wav, error }) => {
      const job = this.jobs.get(id);
      this.jobs.delete(id);
      if (job) { if (wav) job.resolve(Buffer.from(wav)); else job.reject(new Error(error)); }
    });
    return child;
  }
  synthesize(text) {
    if (!this.child) this.child = this.start();
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { reject(new Error('speech worker timed out')); this.stop(); }, TTS_TIMEOUT_MS);
      const settle = (finish) => (value) => { clearTimeout(timer); finish(value); };
      this.jobs.set(id, { resolve: settle(resolve), reject: settle(reject) });
      this.child.send({ id, text }, (error) => { if (error) this.jobs.get(id)?.reject(error); });
    });
  }
  stop() { if (this.child) this.child.kill(); }
}

/** Fallback WAV: flite's clearest male voice, else eSpeak NG's British one. */
async function synthesizeBasic(text) {
  const file = join(tmpdir(), `jarvis-voice-${randomUUID()}.wav`);
  try {
    try {
      await run('flite', ['-voice', 'rms', '-t', text, '-o', file], '');
    } catch {
      await run('espeak-ng', ['-v', 'en-gb-x-rp', '-s', '165', '-p', '35', '--stdin', '-w', file], text);
    }
    return await readFile(file);
  } finally {
    await rm(file, { force: true });
  }
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) throw new Error('body too large');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

export function apply(ctx) {
  ctx.systemPrompt.section({ name: 'jarvis-voice', order: 3060, text: PERSONA });

  ctx.inject(['webServer', 'connection'], (web) => {
    let pending = 0;
    const piper = new PiperVoice();
    web.effect(() => () => piper.stop());
    web.effect(() => web.webServer.register({
      kind: 'exact',
      path: TTS_PATH,
      handler: async (req, res) => {
        const fail = (status) => { res.statusCode = status; res.end(); };
        // Same trust and login checks as DSH's own routes.
        const rejection = web.connection.requestRejection(req);
        if (rejection !== undefined) return fail(rejection);
        if (req.method !== 'POST') return fail(405);
        if (!String(req.headers['content-type']).startsWith('application/json')) return fail(415);
        if (pending >= 3) return fail(429);
        pending++;
        try {
          let text;
          try { text = (await readBody(req)).text; } catch { return fail(400); }
          if (typeof text !== 'string' || !text.trim() || text.length > MAX_TEXT) return fail(400);
          const clean = text.replace(/\0/g, ' ');
          const wav = await piper.synthesize(clean).catch((error) => {
            ctx.logger?.warn?.('jarvis-voice: Piper voice failed, using a basic one: %s', error);
            return synthesizeBasic(clean);
          });
          res.statusCode = 200;
          res.setHeader('content-type', 'audio/wav');
          res.setHeader('cache-control', 'no-store');
          res.end(wav);
        } catch {
          fail(500);
        } finally {
          pending--;
        }
      },
    }), 'jarvis-voice: tts route');
  });
}
