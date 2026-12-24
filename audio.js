const { execSync, spawn } = require('child_process');

// Names of our virtual PulseAudio devices
const SPEAKER_SINK = 'whatsapp_speaker';     // Chromium sends caller voice here
const MIC_SINK = 'whatsapp_mic_sink';        // We play AI voice into this sink
const MIC_SOURCE = 'whatsapp_mic';           // Chromium uses this as its microphone

// Make sure XDG_RUNTIME_DIR is set (often missing on headless SSH sessions)
function ensureRuntimeDir() {
  if (!process.env.XDG_RUNTIME_DIR && typeof process.getuid === 'function') {
    process.env.XDG_RUNTIME_DIR = `/run/user/${process.getuid()}`;
  }
}

function run(cmd) {
  ensureRuntimeDir();
  return execSync(cmd, {
    encoding: 'utf8',
    env: process.env,
    stdio: ['ignore', 'pipe', 'pipe']
  }).trim();
}

// 1. Auto-start PulseAudio if needed, then create virtual speaker + mic
function setupPulseAudio() {
  try {
    ensureRuntimeDir();

    try {
      run('pactl info');
    } catch {
      console.log('PulseAudio not running — starting it automatically...');
      try { run('pulseaudio --kill'); } catch {}
      run('pulseaudio -D --exit-idle-time=-1');
      execSync('sleep 1');
      run('pactl info');
    }

    const sinks = run('pactl list short sinks');
    const sources = run('pactl list short sources');

    if (!sinks.includes(SPEAKER_SINK)) {
      run(
        `pactl load-module module-null-sink sink_name=${SPEAKER_SINK} sink_properties=device.description=WhatsApp_Speaker`
      );
      console.log(`Created PulseAudio virtual speaker: ${SPEAKER_SINK}`);
    }

    if (!sinks.includes(MIC_SINK)) {
      run(
        `pactl load-module module-null-sink sink_name=${MIC_SINK} sink_properties=device.description=WhatsApp_Mic_Sink`
      );
      console.log(`Created PulseAudio virtual mic sink: ${MIC_SINK}`);
    }

    if (!sources.includes(MIC_SOURCE)) {
      run(
        `pactl load-module module-remap-source master=${MIC_SINK}.monitor source_name=${MIC_SOURCE} source_properties=device.description=WhatsApp_Mic`
      );
      console.log(`Created PulseAudio virtual mic: ${MIC_SOURCE}`);
    }

    console.log('PulseAudio virtual devices ready.');
    return true;
  } catch (err) {
    console.warn('PulseAudio setup skipped (is pulseaudio installed?):', err.message);
    return false;
  }
}

// 2. Real-time capture: stream caller voice (16kHz mono s16le PCM) in 40ms (1280-byte) chunks
function startCallerCapture(onChunk) {
  ensureRuntimeDir();
  const FRAME_BYTES = 1280; // 640 samples * 2 bytes = 40ms at 16kHz (matches Gemini Live gateway)
  let buffer = Buffer.alloc(0);

  const ffmpeg = spawn(
    'ffmpeg',
    [
      '-loglevel', 'error',
      '-f', 'pulse',
      '-i', `${SPEAKER_SINK}.monitor`,
      '-ar', '16000',
      '-ac', '1',
      '-f', 's16le',
      'pipe:1'
    ],
    { env: process.env }
  );

  ffmpeg.stdout.on('data', (data) => {
    buffer = Buffer.concat([buffer, data]);
    while (buffer.length >= FRAME_BYTES) {
      const frame = buffer.subarray(0, FRAME_BYTES);
      buffer = buffer.subarray(FRAME_BYTES);
      onChunk(frame);
    }
  });

  ffmpeg.stderr.on('data', (err) => {
    const msg = err.toString().trim();
    if (msg) console.error('[Audio Capture]', msg);
  });

  return {
    stop() {
      try { ffmpeg.kill('SIGTERM'); } catch {}
    }
  };
}

// 3. Real-time playback: stream 24kHz mono s16le PCM from Gemini Live into WhatsApp's virtual mic
function startAiSpeaker() {
  ensureRuntimeDir();
  let ffmpeg = null;

  function launch() {
    ffmpeg = spawn(
      'ffmpeg',
      [
        '-loglevel', 'error',
        '-f', 's16le',
        '-ar', '24000',
        '-ac', '1',
        '-i', 'pipe:0',
        '-f', 'pulse',
        MIC_SINK
      ],
      { env: process.env }
    );

    ffmpeg.stderr.on('data', (err) => {
      const msg = err.toString().trim();
      if (msg) console.error('[Audio Playback]', msg);
    });

    ffmpeg.stdin.on('error', () => {});
  }

  launch();

  return {
    write(pcmBuffer) {
      if (ffmpeg && ffmpeg.stdin && !ffmpeg.stdin.destroyed) {
        ffmpeg.stdin.write(pcmBuffer);
      }
    },
    // Clear queued AI audio immediately when the caller interrupts
    reset() {
      try { ffmpeg?.kill('SIGKILL'); } catch {}
      launch();
    },
    stop() {
      try { ffmpeg?.stdin?.end(); } catch {}
      try { ffmpeg?.kill('SIGTERM'); } catch {}
      ffmpeg = null;
    }
  };
}

module.exports = {
  SPEAKER_SINK,
  MIC_SOURCE,
  setupPulseAudio,
  startCallerCapture,
  startAiSpeaker
};
