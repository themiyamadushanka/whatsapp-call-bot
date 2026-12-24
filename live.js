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

let activeWs = null;
let capture = null;
let speaker = null;

// Start real-time two-way voice bridge between WhatsApp call and Gemini Live
function startCallBridge({ onTranscript } = {}) {
  // Never start a duplicate bridge if one is already connecting or open
  if (activeWs && (activeWs.readyState === WebSocket.CONNECTING || activeWs.readyState === WebSocket.OPEN)) {
    console.log('[Live] Already connected to Gemini Live — ignoring duplicate start.');
    return;
  }

  stopCallBridge();

  const token = process.env.TTS_BEARER_TOKEN;
  if (!token) {
    console.error('[Live] Missing TTS_BEARER_TOKEN! Add it to your .env file.');
    return;
  }

  console.log('[Live] Connecting to Gemini Live gateway...');
  speaker = audio.startAiSpeaker();

  const socket = new WebSocket(LIVE_URL, {
    headers: { Authorization: `Bearer ${token}` },
    perMessageDeflate: false
  });
  activeWs = socket;

  let currentRole = null;
  let currentText = '';

  socket.on('open', () => {
    if (activeWs !== socket) return;
    console.log('[Live] WebSocket connected — waiting for Gemini Live ready...');
  });

  socket.on('message', (data, isBinary) => {
    if (activeWs !== socket) return;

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
            if (activeWs === socket && socket.readyState === WebSocket.OPEN && socket.bufferedAmount < 32000) {
              socket.send(pcmChunk, { binary: true });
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
        if (socket.readyState === WebSocket.OPEN) {
          socket.send(JSON.stringify({ event_type: 'resume' }));
        }
      }
    } catch (err) {
      console.error('[Live] Message parse error:', err.message);
    }
  });

  socket.on('unexpected-response', (_, res) => {
    if (activeWs !== socket) return;
    console.error(`[Live] Gateway rejected connection (HTTP ${res.statusCode}).`);
    stopCallBridge();
  });

  socket.on('error', (err) => {
    if (activeWs !== socket) return;
    console.error('[Live] WebSocket error:', err.message);
  });

  socket.on('close', (code) => {
    if (activeWs !== socket) return;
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
  if (activeWs) {
    const old = activeWs;
    activeWs = null;
    try { old.close(); } catch {}
  }
}

module.exports = { startCallBridge, stopCallBridge };
