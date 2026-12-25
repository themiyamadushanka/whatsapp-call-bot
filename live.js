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

// Phonic real-time speech-to-speech endpoint and settings
const PHONIC_WS_URL = process.env.PHONIC_WS_URL || 'wss://api.phonic.ai/v1/sts/ws';
const PHONIC_PROJECT = process.env.PHONIC_PROJECT || 'main';
const PHONIC_MODEL = process.env.PHONIC_MODEL || 'phonic-latest';
const PHONIC_VOICE_ID = process.env.PHONIC_VOICE_ID || 'sabrina';
const GREETING_TEXT =
  process.env.GREETING_TEXT ||
  'Hello, thank you for calling Omixelo. You are speaking with our AI assistant. How may I assist you today?';

// Load Omixelo company knowledge from omixelo-company-profile.md
const profilePath = path.join(__dirname, 'omixelo-company-profile.md');
const companyProfile = fs.existsSync(profilePath)
  ? fs.readFileSync(profilePath, 'utf8').trim()
  : '';

const SYSTEM_PROMPT = [
  'You are a friendly, professional AI phone assistant for Omixelo.',
  'Keep replies short, natural, and conversational for a phone call.',
  'Use only the company reference below when answering questions about Omixelo, and say clearly if a detail is not listed.',
  'Never read raw markdown symbols or full URLs aloud.',
  companyProfile ? `\nOMIXELO COMPANY REFERENCE:\n${companyProfile}` : ''
]
  .filter(Boolean)
  .join('\n');

let activeWs = null;
let capture = null;
let speaker = null;

// Kept for compatibility with index.js (Phonic plays welcome_message automatically)
async function preloadGreeting() {
  console.log(`[Phonic] Ready — greeting will play via Phonic voice (${PHONIC_VOICE_ID}).`);
  return null;
}

// Start real-time two-way voice bridge directly with Phonic
async function startCallBridge({ onTranscript } = {}) {
  if (activeWs && (activeWs.readyState === WebSocket.CONNECTING || activeWs.readyState === WebSocket.OPEN)) {
    console.log('[Phonic] Already connected — ignoring duplicate start.');
    return;
  }

  stopCallBridge();

  const apiKey = process.env.PHONIC_API_KEY;
  if (!apiKey) {
    console.error('[Phonic] Missing PHONIC_API_KEY! Add it to your .env file.');
    return;
  }

  speaker = audio.startAiSpeaker();

  console.log('[Phonic] Connecting to Phonic real-time voice...');
  const socket = new WebSocket(PHONIC_WS_URL, {
    headers: { Authorization: `Bearer ${apiKey}` },
    perMessageDeflate: false
  });
  activeWs = socket;

  let currentRole = null;
  let currentText = '';

  function logTranscript(role, text) {
    if (!text) return;
    if (role !== currentRole) {
      currentRole = role;
      currentText = text;
      process.stdout.write(`\n[${role === 'user' ? 'Caller' : 'AI'}] ${text}`);
    } else {
      currentText += text;
      process.stdout.write(text);
    }
    if (onTranscript) {
      onTranscript({ role, text: currentText.trim() });
    }
  }

  socket.on('open', () => {
    if (activeWs !== socket) return;
    console.log('[Phonic] WebSocket connected — sending conversation config...');

    const configMsg = {
      type: 'config',
      project: PHONIC_PROJECT,
      model: PHONIC_MODEL,
      voice_id: PHONIC_VOICE_ID,
      input_format: 'pcm_16000',
      output_format: 'pcm_24000',
      default_language: 'en',
      additional_languages: ['si', 'ta'],
      multilingual_mode: 'auto',
      welcome_message: GREETING_TEXT,
      welcome_message_delay_ms: 800,
      is_welcome_message_interruptible: true,
      detect_voicemail_tone: false,
      system_prompt: SYSTEM_PROMPT
    };

    if (process.env.PHONIC_AGENT) {
      configMsg.agent = process.env.PHONIC_AGENT;
    }

    socket.send(JSON.stringify(configMsg));
  });

  socket.on('message', (raw) => {
    if (activeWs !== socket) return;

    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch (err) {
      console.error('[Phonic] Message parse error:', err.message);
      return;
    }

    if (msg.type === 'ready_to_start_conversation') {
      console.log('[Phonic] READY! Streaming caller voice in real time...');
      if (!capture) {
        capture = audio.startCallerCapture((pcmChunk) => {
          if (activeWs === socket && socket.readyState === WebSocket.OPEN && socket.bufferedAmount < 64000) {
            socket.send(
              JSON.stringify({
                type: 'audio_chunk',
                audio: pcmChunk.toString('base64')
              })
            );
          }
        });
      }
      return;
    }

    if (msg.type === 'audio_chunk') {
      if (msg.audio && speaker) {
        speaker.write(Buffer.from(msg.audio, 'base64'));
      }
      if (msg.text) {
        logTranscript('ai', msg.text);
      }
      return;
    }

    if (msg.type === 'input_text' && msg.text) {
      logTranscript('user', msg.text);
      return;
    }

    if (msg.type === 'user_started_speaking' || msg.type === 'interrupted_response') {
      if (speaker) speaker.reset();
      return;
    }

    if (msg.type === 'error') {
      console.error('\n[Phonic] Error:', msg.error?.message || JSON.stringify(msg));
    }
  });

  socket.on('unexpected-response', (_, res) => {
    if (activeWs !== socket) return;
    console.error(`[Phonic] Connection rejected (HTTP ${res.statusCode}). Check PHONIC_API_KEY.`);
    stopCallBridge();
  });

  socket.on('error', (err) => {
    if (activeWs !== socket) return;
    console.error('[Phonic] WebSocket error:', err.message);
  });

  socket.on('close', (code, reason) => {
    if (activeWs !== socket) return;
    const why = reason ? ` (${reason.toString()})` : '';
    console.log(`\n[Phonic] Connection closed (code ${code}${why}).`);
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
    try {
      old.close(1000);
    } catch {}
  }
}

module.exports = { preloadGreeting, startCallBridge, stopCallBridge };
