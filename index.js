const express = require('express');
const puppeteer = require('puppeteer');
const fs = require('fs');
const path = require('path');
const audio = require('./audio');

const app = express();
const PORT = 3000;

// Where saved login credentials live on disk
const SESSION_DIR = path.join(__dirname, 'session');
const STORAGE_FILE = path.join(__dirname, 'session-storage.json');

// Shared state sent to the localhost webpage (no chats are ever shown)
let state = {
  status: 'starting', // 'starting' | 'loading' | 'qr_ready' | 'logged_in' | 'in_call' | 'error'
  qrImage: null,
  message: 'Launching Chromium...',
  caller: null
};

let browser = null;
let watcher = null;
let sessionSaved = false;

app.use(express.static(path.join(__dirname, 'public')));

app.get('/api/status', (req, res) => {
  res.json(state);
});

// Clear saved session if you ever want to scan a new QR code
app.post('/api/logout', async (req, res) => {
  try {
    if (watcher) clearInterval(watcher);
    if (browser) {
      await browser.close();
      browser = null;
    }
    fs.rmSync(SESSION_DIR, { recursive: true, force: true });
    fs.rmSync(STORAGE_FILE, { force: true });
    sessionSaved = false;

    state = {
      status: 'starting',
      qrImage: null,
      message: 'Session cleared. Restarting for new QR...',
      caller: null
    };

    res.json({ ok: true });
    startWhatsApp();
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Use system Chromium if available, otherwise Puppeteer's bundled Chromium
function getChromiumPath() {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH;
  if (fs.existsSync('/usr/bin/chromium')) return '/usr/bin/chromium';
  return undefined;
}

function hasSavedCredentials() {
  return fs.existsSync(STORAGE_FILE) || fs.existsSync(SESSION_DIR);
}

// Save WhatsApp Web's localStorage to session-storage.json
async function saveLocalStorage(page) {
  const data = await page.evaluate(() => {
    const items = {};
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      items[key] = localStorage.getItem(key);
    }
    return items;
  });

  fs.writeFileSync(STORAGE_FILE, JSON.stringify(data, null, 2));
  console.log('Saved localStorage credentials to session-storage.json');
}

// Restore saved localStorage before web.whatsapp.com loads
async function restoreLocalStorage(page) {
  if (!fs.existsSync(STORAGE_FILE)) return;

  const savedData = JSON.parse(fs.readFileSync(STORAGE_FILE, 'utf8'));
  await page.evaluateOnNewDocument((items) => {
    for (const [key, value] of Object.entries(items)) {
      localStorage.setItem(key, value);
    }
  }, savedData);

  console.log('Restored saved localStorage credentials.');
}

// Runs right after a call is auto-answered (ready for STT -> Reply -> TTS)
async function onCallAnswered(caller) {
  console.log(`Audio pipeline ready for call with "${caller}".`);
  // Next step:
  // 1. await audio.recordCallerAudio('./caller.wav', 5);  // Catch caller voice
  // 2. const text = await speechToText('./caller.wav');   // Convert voice -> text
  // 3. const replyFile = await textToSpeech(replyText);   // Convert reply -> audio
  // 4. await audio.speakToCaller(replyFile);              // Play into virtual mic
}

// Look for an incoming call's Accept/Answer button and click it automatically
async function checkAndAnswerCall(page) {
  const result = await page.evaluate(() => {
    const acceptSelectors = [
      'button[aria-label*="Accept" i]',
      'button[aria-label*="Answer" i]',
      'div[role="button"][aria-label*="Accept" i]',
      'div[role="button"][aria-label*="Answer" i]',
      'span[data-icon="call-accept"]',
      'span[data-icon="call-answer"]'
    ];

    for (const sel of acceptSelectors) {
      const el = document.querySelector(sel);
      if (el) {
        const btn = el.closest('button, [role="button"]') || el;
        const dialog = btn.closest('[role="dialog"], [data-testid*="call"]') || document.body;
        const nameEl = dialog.querySelector('span[dir="auto"], h1, h2');
        const caller = nameEl ? nameEl.textContent.trim() : 'Unknown caller';

        btn.click();
        return { answered: true, caller };
      }
    }

    const endCallBtn = document.querySelector(
      'button[aria-label*="End call" i], div[role="button"][aria-label*="End call" i], span[data-icon="call-end"]'
    );

    return { answered: false, inCall: Boolean(endCallBtn) };
  });

  if (result.answered) {
    console.log(`Incoming call from "${result.caller}" detected — auto-answered!`);
    state.status = 'in_call';
    state.caller = result.caller;
    state.message = `In call with ${result.caller} (auto-answered)`;
    onCallAnswered(result.caller);
  } else if (result.inCall) {
    state.status = 'in_call';
    state.message = state.caller
      ? `In call with ${state.caller} (auto-answered)`
      : 'In call (auto-answered)';
  } else if (state.status === 'in_call') {
    console.log('Call ended. Back to waiting for calls.');
    state.status = 'logged_in';
    state.caller = null;
    state.message = 'WhatsApp connected — waiting for calls...';
  }
}

// Open WhatsApp Web, reuse saved credentials, and watch for incoming calls
async function startWhatsApp() {
  try {
    // Create virtual PulseAudio speaker & mic before launching Chromium
    audio.setupPulseAudio();

    const foundSession = hasSavedCredentials();

    // Launch headless Chromium routed to our PulseAudio virtual speaker & mic
    browser = await puppeteer.launch({
      executablePath: getChromiumPath(),
      headless: 'new',
      userDataDir: SESSION_DIR,
      env: {
        ...process.env,
        PULSE_SINK: audio.SPEAKER_SINK,   // Caller's voice goes here
        PULSE_SOURCE: audio.MIC_SOURCE    // Chromium's mic listens here
      },
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--use-fake-ui-for-media-stream',
        '--autoplay-policy=no-user-gesture-required'
      ]
    });

    // Grant microphone permission automatically for web.whatsapp.com
    const context = browser.defaultBrowserContext();
    await context.overridePermissions('https://web.whatsapp.com', ['microphone']);

    const page = await browser.newPage();

    await page.setUserAgent(
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'
    );
    await page.setViewport({ width: 1280, height: 800 });

    if (foundSession) {
      await restoreLocalStorage(page);
      state.message = 'Saved credentials found! Connecting to WhatsApp...';
    } else {
      state.message = 'Opening web.whatsapp.com...';
    }

    state.status = 'loading';
    console.log('Opening https://web.whatsapp.com ...');

    await page.goto('https://web.whatsapp.com', {
      waitUntil: 'networkidle2',
      timeout: 60000
    });

    // Watch every 1 second for login, QR code, or incoming calls
    watcher = setInterval(async () => {
      if (!browser) {
        clearInterval(watcher);
        return;
      }

      try {
        const isLoggedIn = await page.$('#pane-side');
        if (isLoggedIn) {
          if (!sessionSaved) {
            await saveLocalStorage(page);
            sessionSaved = true;
            console.log('WhatsApp connected — waiting for calls...');
          }

          if (state.status !== 'in_call') {
            state.status = 'logged_in';
            state.qrImage = null;
            state.message = 'WhatsApp connected — waiting for calls...';
          }

          await checkAndAnswerCall(page);
          return;
        }

        // Auto-click WhatsApp's "Select to reload QR code" overlay if QR timed out
        const reloaded = await page.evaluate(() => {
          const buttons = Array.from(document.querySelectorAll('button, [role="button"]'));
          const reloadBtn = buttons.find((el) =>
            /reload qr/i.test(el.textContent || el.getAttribute('aria-label') || '')
          );
          if (reloadBtn) {
            reloadBtn.click();
            return true;
          }
          return false;
        });

        if (reloaded) {
          console.log('QR code timed out — auto-clicked reload!');
          state.status = 'loading';
          state.qrImage = null;
          state.message = 'Reloading fresh QR code...';
          return;
        }

        const qrCanvas =
          (await page.$('canvas[aria-label*="QR"]')) ||
          (await page.$('div[data-ref] canvas')) ||
          (await page.$('canvas'));

        if (qrCanvas) {
          const base64 = await qrCanvas.screenshot({ encoding: 'base64' });
          state.status = 'qr_ready';
          state.qrImage = `data:image/png;base64,${base64}`;
          state.message = 'Scan this QR code with WhatsApp on your phone.';
          return;
        }

        state.status = 'loading';
        state.message = foundSession
          ? 'Restoring saved credentials...'
          : 'Waiting for WhatsApp QR code...';
      } catch (err) {
        console.error('Watcher error:', err.message);
      }
    }, 1000);
  } catch (err) {
    console.error('Failed to start WhatsApp:', err.message);
    state.status = 'error';
    state.message = `Error: ${err.message}`;
  }
}

app.listen(PORT, () => {
  console.log(`Server running at http://localhost:${PORT}`);
  startWhatsApp();
});
