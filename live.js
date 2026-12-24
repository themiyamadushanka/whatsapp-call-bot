const WebSocket = require('ws');
const fs = require('fs');
const path = require('path');
const audio = require('./audio');

// Simple .env loader (no extra packages needed)
function loadEnvFile() {
  const envPath = path.join(__dirname, '.env');
  if (!fs.existsSync(envPath)) return;
  const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    const val = trimmed.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
    if (key && !process.env[key]) process.env[key] = val;
  }
}

loadEnvFile();

// Your Render Gemini Live WebSocket gateway
const LIVE_URL =
  process.env.GEMINI_LIVE_URL ||
  'wss://whresponse-gemini-tts.onrender.com/v1/live/general';

let ws = null;
let capture = null;
let speaker = null;

// Start real-time two-way voice bridge between WhatsApp call and Gemini Live
function startCallBridge({ onTranscript } = {}) {
  stopCallBridge(); // Clean up any previous session

  const token = process.env.TTS_BEARER_TOKEN;
  if (!token) {
    console.error('[Live] Missing TTS_BEARER_TOKEN! Add it to your .env file.');
    return;
  }

  console.log('[Live] Connecting to Gemini Live gateway...');
  speaker = audio.startAiSpeaker();

  ws = new WebSocket(LIVE_URL, {
    headers: { Authorization: `Bearer ${token}` },
    perMessageDeflate: false
  });

  // Track live transcript buffers so we can show clean real-time text
  let currentRole = null;
  let currentText = '';

  ws.on('open', () => {
    console.log('[Live] WebSocket connected — waiting for Gemini Live ready...');
  });

  ws.on('message', (data, isBinary) => {
    // 1. Binary frame = 24kHz PCM audio from Gemini Live -> play into virtual mic
    if (isBinary) {
      if (speaker) speaker.write(data);
      return;
    }

    // 2. JSON frame = control events & live transcripts
    try {
      const event = JSON.parse(data.toString());
      const type = event.event_type;

      if (type === 'ready') {
        console.log('[Live] Gemini Live READY! Streaming caller voice in real time...');
        if (!capture) {
          capture = audio.startCallerCapture((pcmChunk) => {
            if (ws && ws.readyState === WebSocket.OPEN && ws.bufferedAmount < 32000) {
              ws.send(pcmChunk, { binary: true });
            }
          });
        }
        return;
      }

      if (type === 'output.transcript.delta' && typeof event.text === 'string') {
        const role = event.source === 'user' ? 'user' : 'ai';

        if (role !== currentRole) {
          currentRole = role;
          currentText = event.text;
          process.stdout.write(`\n[${role === 'user' ? 'Caller' : 'AI'}] ${event.text}`);
        } else {
          currentText += event.text;
          process.stdout.write(event.text);
        }

        if (onTranscript) {
          onTranscript({ role, text: currentText.trim() });
        }
        return;
      }

      if (type === 'output.interrupted') {
        console.log('\n[Live] Caller interrupted AI — clearing AI audio buffer.');
        if (speaker) speaker.reset();
        return;
      }

      if (type === 'resume_needed') {
        console.log('\n[Live] Resuming Gemini Live session...');
        if (ws && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ event_type: 'resume' }));
        }
      }
    } catch (err) {
      console.error('[Live] Message parse error:', err.message);
    }
  });

  ws.on('unexpected-response', (_, res) => {
    console.error(`[Live] Gateway rejected connection (HTTP ${res.statusCode}). Check TTS_BEARER_TOKEN or if another call is active.`);
    stopCallBridge();
  });

  ws.on('error', (err) => {
    console.error('[Live] WebSocket error:', err.message);
  });

  ws.on('close', (code) => {
    console.log(`\n[Live] Gemini Live connection closed (code ${code}).`);
    stopCallBridge();
  });
}

// Stop audio streams and close WebSocket when the WhatsApp call ends
function stopCallBridge() {
  if (capture) {
    capture.stop();
    capture = null;
  }
  if (speaker) {
    speaker.stop();
    speaker = null;
  }
  if (ws) {
    try { ws.close(); } catch {}
    ws = null;
  }
}

module.exports = { startCallBridge, stopCallBridge };
