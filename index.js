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
let activePage = null;
let watcher = null;
let sessionSaved = false;
let callObserverInstalled = false;
let isReloadingQr = false;

app.use(express.static(path.join(__dirname, 'public')));

app.get('/api/status', (req, res) => {
  res.json(state);
});

// Debug endpoint: inspect visible buttons while a call is ringing
app.get('/api/debug', async (req, res) => {
  if (!activePage) return res.json({ error: 'Page not ready yet' });
  try {
    const buttons = await activePage.evaluate(() => {
      return Array.from(document.querySelectorAll('button, [role="button"]'))
        .filter((el) => el.offsetParent !== null)
        .map((el) => ({
          text: (el.textContent || '').trim().slice(0, 60),
          aria: el.getAttribute('aria-label') || '',
          title: el.getAttribute('title') || '',
          testid: el.getAttribute('data-testid') || '',
          icon: el.querySelector('[data-icon]')?.getAttribute('data-icon') || ''
        }));
    });
    res.json({ status: state.status, buttonCount: buttons.length, buttons });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Clear saved session if you ever want to scan a new QR code
app.post('/api/logout', async (req, res) => {
  try {
    if (watcher) clearInterval(watcher);
    if (browser) {
      await browser.close();
      browser = null;
      activePage = null;
    }
    fs.rmSync(SESSION_DIR, { recursive: true, force: true });
    fs.rmSync(STORAGE_FILE, { force: true });
    sessionSaved = false;
    callObserverInstalled = false;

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

// Install an instant MutationObserver inside WhatsApp Web so calls are answered immediately
async function installCallObserver(page) {
  if (callObserverInstalled) return;
  callObserverInstalled = true;

  // Expose a callback so the browser page can notify Node.js the instant a call starts/ends
  await page.exposeFunction('notifyCallState', (event, caller) => {
    if (event === 'answered') {
      console.log(`Incoming call from "${caller}" detected — auto-answered instantly!`);
      state.status = 'in_call';
      state.caller = caller;
      state.message = `In call with ${caller} (auto-answered)`;
      onCallAnswered(caller);
    } else if (event === 'ended' && state.status === 'in_call') {
      console.log('Call ended. Back to waiting for calls.');
      state.status = 'logged_in';
      state.caller = null;
      state.message = 'WhatsApp connected — waiting for calls...';
    }
  });

  await page.evaluate(() => {
    let inCall = false;
    let lastAnswerTime = 0;

    const getLabel = (el) =>
      `${el.textContent || ''} ${el.getAttribute('aria-label') || ''} ${el.getAttribute('title') || ''}`.trim();

    function scanForCall() {
      const buttons = Array.from(document.querySelectorAll('button, [role="button"]'));

      // Check for incoming call popup (Decline/Reject/Ignore + Accept/Answer)
      const hasDecline = buttons.some((el) =>
        el.offsetParent !== null && (
          /\b(decline|reject|ignore)\b/i.test(getLabel(el)) ||
          Boolean(el.querySelector('span[data-icon*="call-decline"], span[data-icon*="call-reject"]'))
        )
      );

      if (hasDecline && Date.now() - lastAnswerTime > 3000) {
        const acceptBtn = buttons.find((el) =>
          el.offsetParent !== null && (
            /\b(accept|answer|join)\b/i.test(getLabel(el)) ||
            Boolean(el.querySelector('span[data-icon*="call-accept"], span[data-icon*="call-answer"], span[data-icon*="phone"]'))
          )
        );

        if (acceptBtn) {
          lastAnswerTime = Date.now();
          inCall = true;
          const container = acceptBtn.closest('[role="dialog"], [data-testid*="call"]');
          let caller = 'Unknown caller';
          if (container) {
            const nameEl = container.querySelector('span[dir="auto"], h1, h2');
            const name = nameEl ? nameEl.textContent.trim() : '';
            if (name && !/wa-wordmark|whatsapp/i.test(name)) caller = name;
          }
          acceptBtn.click();
          window.notifyCallState('answered', caller);
          return;
        }
      }

      // Check if an active call just ended
      if (inCall && Date.now() - lastAnswerTime > 2000) {
        const hasEndBtn = buttons.some((el) =>
          el.offsetParent !== null && (
            /\b(end call|leave call|hang up)\b/i.test(getLabel(el)) ||
            Boolean(el.querySelector('span[data-icon*="call-end"]'))
          )
        );
        if (!hasEndBtn) {
          inCall = false;
          window.notifyCallState('ended', null);
        }
      }
    }

    // Fire immediately whenever WhatsApp Web adds/changes DOM elements
    const observer = new MutationObserver(scanForCall);
    observer.observe(document.body, { childList: true, subtree: true });

    // Run once right away
    scanForCall();
  });

  console.log('Instant call observer installed.');
}

// Check if WhatsApp's "Select/Click to reload QR code" overlay is shown and refresh it
async function reloadExpiredQrIfNeeded(page) {
  if (isReloadingQr) return true;

  const qrExpired = await page.evaluate(() => {
    const bodyText = document.body ? document.body.innerText : '';
    const hasReloadText = /reload qr code/i.test(bodyText);

    const candidates = Array.from(
      document.querySelectorAll('button, [role="button"], span[data-icon*="refresh"]')
    );
    const reloadBtn = candidates.find((el) => {
      const label = `${el.textContent || ''} ${el.getAttribute('aria-label') || ''}`;
      return /reload qr/i.test(label) || (el.getAttribute('data-icon') || '').includes('refresh');
    });

    if (reloadBtn) {
      (reloadBtn.closest('button, [role="button"]') || reloadBtn).click();
      return 'clicked';
    }
    return hasReloadText ? 'reload_page' : false;
  });

  if (!qrExpired) return false;

  isReloadingQr = true;
  state.status = 'loading';
  state.qrImage = null;
  state.message = 'QR expired — loading a fresh QR code...';

  if (qrExpired === 'clicked') {
    console.log('QR code expired — auto-clicked reload button!');
    setTimeout(() => { isReloadingQr = false; }, 3000);
  } else {
    console.log('QR code expired — refreshing WhatsApp Web for a fresh QR...');
    try {
      await page.reload({ waitUntil: 'networkidle2', timeout: 60000 });
    } catch (err) {
      console.error('QR reload error:', err.message);
    } finally {
      isReloadingQr = false;
    }
  }
  return true;
}

// Open WhatsApp Web, reuse saved credentials, and watch for incoming calls
async function startWhatsApp() {
  try {
    // Auto-start PulseAudio and create virtual speaker & mic
    audio.setupPulseAudio();

    const foundSession = hasSavedCredentials();

    // Launch headless Chromium with anti-throttling flags for instant call detection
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
        '--disable-gpu',
        '--disable-extensions',
        '--disable-background-timer-throttling',
        '--disable-renderer-backgrounding',
        '--disable-backgrounding-occluded-windows',
        '--use-fake-ui-for-media-stream',
        '--autoplay-policy=no-user-gesture-required'
      ]
    });

    // Grant microphone, camera, and notifications permissions automatically
    const context = browser.defaultBrowserContext();
    await context.overridePermissions('https://web.whatsapp.com', [
      'microphone',
      'camera',
      'notifications'
    ]);

    const page = await browser.newPage();
    activePage = page;

    await page.setUserAgent(
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/132.0.0.0 Safari/537.36'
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

    // Watch for login / QR code (stops heavy polling once logged in)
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

          // Switch to instant zero-delay MutationObserver and stop polling
          await installCallObserver(page);
          clearInterval(watcher);
          return;
        }

        if (await reloadExpiredQrIfNeeded(page)) {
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
