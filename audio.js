const { execSync, spawn } = require('child_process');

// Names of our virtual PulseAudio devices
const SPEAKER_SINK = 'whatsapp_speaker';     // Chromium sends caller voice here
const MIC_SINK = 'whatsapp_mic_sink';        // We play Greeting + AI voice here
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

// 1. Auto-start PulseAudio, create virtual speaker + mic, and set them as defaults for Chromium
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

    // Set defaults so Chromium's audio subprocess always binds to our virtual speaker & mic
    run(`pactl set-default-sink ${SPEAKER_SINK}`);
    run(`pactl set-default-source ${MIC_SOURCE}`);
    run(`pactl set-sink-mute ${SPEAKER_SINK} 0`);
    run(`pactl set-sink-volume ${SPEAKER_SINK} 100%`);
    run(`pactl set-sink-mute ${MIC_SINK} 0`);
    run(`pactl set-sink-volume ${MIC_SINK} 100%`);
    run(`pactl set-source-mute ${MIC_SOURCE} 0`);
    run(`pactl set-source-volume ${MIC_SOURCE} 100%`);

    console.log('PulseAudio virtual devices ready (set as default speaker & mic).');
    return true;
  } catch (err) {
    console.warn('PulseAudio setup skipped (is pulseaudio installed?):', err.message);
    return false;
  }
}

// Compute simple peak loudness of an s16le PCM chunk (0 = silence, >300 = voice)
function getPcmPeak(buf) {
  let peak = 0;
  for (let i = 0; i + 1 < buf.length; i += 2) {
    const val = Math.abs(buf.readInt16LE(i));
    if (val > peak) peak = val;
  }
  return peak;
}

// 2. Real-time capture using native PulseAudio parec (16kHz mono s16le, 40ms frames)
function startCallerCapture(onChunk) {
  ensureRuntimeDir();
  const FRAME_BYTES = 640; // 320 samples * 2 bytes = 20ms at 16kHz (Phonic max is 40ms)
  let buffer = Buffer.alloc(0);
  let lastLevelLog = 0;
  let maxPeakSinceLog = 0;

  const parec = spawn(
    'parec',
    [
      `--device=${SPEAKER_SINK}.monitor`,
      '--rate=16000',
      '--channels=1',
      '--format=s16le',
      '--latency-msec=80'
    ],
    { env: process.env }
  );

  parec.stdout.on('data', (data) => {
    const peak = getPcmPeak(data);
    if (peak > maxPeakSinceLog) maxPeakSinceLog = peak;

    // Log caller audio activity every 3 seconds so you can verify audio is arriving
    if (Date.now() - lastLevelLog > 3000) {
      lastLevelLog = Date.now();
      if (maxPeakSinceLog > 300) {
        console.log(`\n[Audio] Caller voice flowing (peak: ${maxPeakSinceLog})`);
      }
      maxPeakSinceLog = 0;
    }

    buffer = Buffer.concat([buffer, data]);
    while (buffer.length >= FRAME_BYTES) {
      const frame = buffer.subarray(0, FRAME_BYTES);
      buffer = buffer.subarray(FRAME_BYTES);
      onChunk(frame);
    }
  });

  parec.stderr.on('data', (err) => {
    const msg = err.toString().trim();
    if (msg) console.error('[Audio Capture]', msg);
  });

  return {
    stop() {
      try { parec.kill('SIGTERM'); } catch {}
    }
  };
}

// 3. Real-time playback using native PulseAudio pacat (24kHz mono s16le into whatsapp_mic_sink)
function startAiSpeaker() {
  ensureRuntimeDir();
  let pacat = null;

  function launch() {
    pacat = spawn(
      'pacat',
      [
        '--playback',
        `--device=${MIC_SINK}`,
        '--rate=24000',
        '--channels=1',
        '--format=s16le',
        '--latency-msec=150'
      ],
      { env: process.env }
    );

    pacat.stderr.on('data', (err) => {
      const msg = err.toString().trim();
      if (msg) console.error('[Audio Playback]', msg);
    });

    pacat.stdin.on('error', () => {});
  }

  launch();

  return {
    write(pcmBuffer) {
      if (pacat && pacat.stdin && !pacat.stdin.destroyed) {
        pacat.stdin.write(pcmBuffer);
      }
    },
    reset() {
      try { pacat?.kill('SIGKILL'); } catch {}
      launch();
    },
    stop() {
      try { pacat?.stdin?.end(); } catch {}
      try { pacat?.kill('SIGTERM'); } catch {}
      pacat = null;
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
