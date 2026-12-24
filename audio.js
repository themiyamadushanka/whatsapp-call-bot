const { execSync, spawn } = require('child_process');

// Names of our virtual PulseAudio devices
const SPEAKER_SINK = 'whatsapp_speaker';     // Chromium sends caller voice here
const MIC_SINK = 'whatsapp_mic_sink';        // We play TTS audio into this sink
const MIC_SOURCE = 'whatsapp_mic';           // Chromium uses this as its microphone

// Make sure XDG_RUNTIME_DIR is set (often missing on headless SSH sessions)
function ensureRuntimeDir() {
  if (!process.env.XDG_RUNTIME_DIR && typeof process.getuid === 'function') {
    process.env.XDG_RUNTIME_DIR = `/run/user/${process.getuid()}`;
  }
}

// Helper: run a shell command with XDG_RUNTIME_DIR set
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

    // Start PulseAudio daemon automatically if it isn't running yet
    try {
      run('pactl info');
    } catch {
      console.log('PulseAudio not running — starting it automatically...');
      try { run('pulseaudio --kill'); } catch {}
      run('pulseaudio -D --exit-idle-time=-1');
      // Give the daemon a brief moment to open its socket
      execSync('sleep 1');
      run('pactl info');
    }

    const sinks = run('pactl list short sinks');
    const sources = run('pactl list short sources');

    // Virtual Speaker: captures what the caller says in Chromium
    if (!sinks.includes(SPEAKER_SINK)) {
      run(
        `pactl load-module module-null-sink sink_name=${SPEAKER_SINK} sink_properties=device.description=WhatsApp_Speaker`
      );
      console.log(`Created PulseAudio virtual speaker: ${SPEAKER_SINK}`);
    }

    // Virtual Mic Sink: receives our TTS audio
    if (!sinks.includes(MIC_SINK)) {
      run(
        `pactl load-module module-null-sink sink_name=${MIC_SINK} sink_properties=device.description=WhatsApp_Mic_Sink`
      );
      console.log(`Created PulseAudio virtual mic sink: ${MIC_SINK}`);
    }

    // Virtual Mic Source: feeds MIC_SINK audio into Chromium as a real microphone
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

// 2. Record caller's voice from Chromium's virtual speaker into a 16kHz mono WAV (for STT)
function recordCallerAudio(outputWavPath, seconds = 5) {
  ensureRuntimeDir();
  return new Promise((resolve, reject) => {
    const ffmpeg = spawn('ffmpeg', [
      '-y',
      '-f', 'pulse',
      '-i', `${SPEAKER_SINK}.monitor`,
      '-t', String(seconds),
      '-ar', '16000',
      '-ac', '1',
      outputWavPath
    ], { env: process.env });

    ffmpeg.on('close', (code) => {
      if (code === 0) resolve(outputWavPath);
      else reject(new Error(`ffmpeg record exited with code ${code}`));
    });
    ffmpeg.on('error', reject);
  });
}

// 3. Play a TTS audio file (.wav or .mp3) into Chromium's virtual microphone
function speakToCaller(audioFilePath) {
  ensureRuntimeDir();
  return new Promise((resolve, reject) => {
    const ffmpeg = spawn('ffmpeg', [
      '-re',
      '-i', audioFilePath,
      '-f', 'pulse',
      MIC_SINK
    ], { env: process.env });

    ffmpeg.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`ffmpeg play exited with code ${code}`));
    });
    ffmpeg.on('error', reject);
  });
}

module.exports = {
  SPEAKER_SINK,
  MIC_SOURCE,
  setupPulseAudio,
  recordCallerAudio,
  speakToCaller
};
