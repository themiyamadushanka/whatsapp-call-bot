const express = require('express');
const puppeteer = require('puppeteer');
const fs = require('fs');
const path = require('path');
const audio = require('./audio');
const live = require('./live');

const app = express();
const PORT = 3000;

// Where saved login credentials live on disk
const SESSION_DIR = path.join(__dirname, 'session');
const STORAGE_FILE = path.join(__dirname, 'session-storage.json');

// Shared state sent to the localhost webpage (no WhatsApp chats are ever shown)
let state = {
  status: 'starting', // 'starting' | 'loading' | 'qr_ready' | 'logged_in' | 'in_call' | 'error'
  qrImage: null,
  message: 'Launching Chromium...',
  caller: null,
  transcripts: []     // Live real-time Caller & AI speech text during a call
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

// Debug endpoint: inspect visible buttons on WhatsApp Web right now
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
    live.stopCallBridge();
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
      caller: null,
      transcripts: []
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
// Click WhatsApp Web's End Call / Hang Up button when Gemini ends the call professionally
async function hangUpCall(page) {
  if (!page) return;
  try {
    const clicked = await page.evaluate(() => {
      const isVisible = (el) => {
        if (!el) return false;
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      };
      const buttons = Array.from(document.querySelectorAll('button, [role="button"]')).filter(isVisible);
      const endBtn = buttons.find((el) => {
        const label = `${el.textContent || ''} ${el.getAttribute('aria-label') || ''} ${el.getAttribute('title') || ''}`;
        const icon = el.querySelector('[data-icon]')?.getAttribute('data-icon') || '';
        return /\b(end call|leave call|hang up)\b/i.test(label) || /end-call|call-end|ic-call-end/i.test(icon);
      });
      if (endBtn) {
        endBtn.click();
        return true;
      }
      return false;
    });
    if (clicked) {
      console.log('\n[Call] Clicked End Call button automatically.');
    }
  } catch (err) {
    console.error('[Call] Failed to click End Call:', err.message);
  }
}

// Start real-time Gemini Live voice, greeting, and transcript bridge right when a call is answered
function onCallAnswered(caller) {
  console.log(`Starting Gemini Live real-time voice for "${caller}"...`);
  state.transcripts = [];

  live.startCallBridge({ onEndCall: () => hangUpCall(activePage),
                         
    onTranscript: ({ role, text }) => {
      if (!text) return;
      const last = state.transcripts[state.transcripts.length - 1];
      if (last && last.role === role) {
        last.text = text;
      } else {
        state.transcripts.push({ role, text });
        if (state.transcripts.length > 20) state.transcripts.shift();
      }
    }
  });
}

// Install an instant MutationObserver inside WhatsApp Web so every call is answered once and stays live
async function installCallObserver(page) {
  if (callObserverInstalled) return;
  callObserverInstalled = true;

  await page.exposeFunction('notifyCallState', (event, caller, detail) => {
    if (event === 'answered') {
      if (state.status === 'in_call') return;
      console.log(`Incoming call from "${caller}" answered! (clicked: ${detail})`);
      state.status = 'in_call';
      state.caller = caller;
      state.message = `In call with ${caller} (Gemini Live active)`;
      onCallAnswered(caller);
    } else if (event === 'ended' && state.status === 'in_call') {
      console.log('Call ended. Stopping Gemini Live and waiting for next call...');
      live.stopCallBridge();
      state.status = 'logged_in';
      state.caller = null;
      state.message = 'WhatsApp connected — waiting for calls...';
    }
  });

  await page.evaluate(() => {
    let inCall = false;
    let sawActiveCallUI = false;
    let lastAnswerTime = 0;
    let missingCount = 0;

    const isVisible = (el) => {
      if (!el) return false;
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    };

    const getLabel = (el) =>
      `${el.textContent || ''} ${el.getAttribute('aria-label') || ''} ${el.getAttribute('title') || ''}`.trim();

    function extractCallerName(container) {
      if (!container) return 'Unknown caller';
      const lines = (container.innerText || '')
        .split('\n')
        .map((s) => s.trim())
        .filter((s) => s && !/^(accept|decline|reject|ignore|answer|incoming|voice call|video call|whatsapp|wa-wordmark|ic-)/i.test(s));
      return lines[0] || 'Unknown caller';
    }

    function scanForCall() {
      const visibleButtons = Array.from(document.querySelectorAll('button, [role="button"]')).filter(isVisible);

      // 1. Only answer when NOT already in a call
      if (!inCall) {
        const declineBtn = visibleButtons.find((el) =>
          /\b(decline|reject|ignore)\b/i.test(getLabel(el)) ||
          Boolean(el.querySelector('span[data-icon*="decline"], span[data-icon*="reject"]'))
        );

        if (declineBtn && Date.now() - lastAnswerTime > 2000) {
          const callContainer =
            declineBtn.closest('[role="dialog"], [data-testid*="call"]') ||
            declineBtn.parentElement?.parentElement ||
            document.body;

          const containerButtons = Array.from(
            callContainer.querySelectorAll('button, [role="button"]')
          ).filter(isVisible);

          const acceptBtn = containerButtons.find((el) =>
            el !== declineBtn && (
              /\b(accept|answer|join)\b/i.test(getLabel(el)) ||
              Boolean(el.querySelector('span[data-icon*="call-accept"], span[data-icon*="call-answer"], span[data-icon*="ic-call"]'))
            )
          );

          if (acceptBtn) {
            lastAnswerTime = Date.now();
            inCall = true;
            sawActiveCallUI = false;
            missingCount = 0;

            const caller = extractCallerName(callContainer);
            const detail = getLabel(acceptBtn) || acceptBtn.querySelector('[data-icon]')?.getAttribute('data-icon') || 'button';

            acceptBtn.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
            acceptBtn.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
            acceptBtn.click();

            window.notifyCallState('answered', caller, detail);
            return;
          }
        }
        return;
      }

      // 2. While in a call, detect active call controls
      const hasActiveCallControls = visibleButtons.some((el) => {
        const label = getLabel(el);
        const icon = el.querySelector('[data-icon]')?.getAttribute('data-icon') || '';
        return (
          /\b(end call|leave call|hang up|mute|unmute|turn off camera|turn on camera)\b/i.test(label) ||
          /end-call|call-end|ic-call-end|ic-mic|mic-off/i.test(icon)
        );
      });

      if (hasActiveCallControls) {
        sawActiveCallUI = true;
        missingCount = 0;
      } else if (sawActiveCallUI) {
        missingCount++;
        if (missingCount >= 3) {
          inCall = false;
          sawActiveCallUI = false;
          missingCount = 0;
          window.notifyCallState('ended', null, '');
        }
      } else if (Date.now() - lastAnswerTime > 15000) {
        inCall = false;
        missingCount = 0;
        window.notifyCallState('ended', null, '');
      }
    }

    const observer = new MutationObserver(scanForCall);
    observer.observe(document.body, { childList: true, subtree: true });
    setInterval(scanForCall, 500);
    scanForCall();
  });

  console.log('Instant call observer installed.');
}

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

async function startWhatsApp() {
  try {
    audio.setupPulseAudio();
    live.preloadGreeting(); // Pre-generate and cache the Gemini TTS greeting in RAM

    const foundSession = hasSavedCredentials();

    browser = await puppeteer.launch({
      executablePath: getChromiumPath(),
      headless: 'new',
      userDataDir: SESSION_DIR,
      ignoreDefaultArgs: ['--mute-audio'],
      env: {
        ...process.env,
        PULSE_SINK: audio.SPEAKER_SINK,
        PULSE_SOURCE: audio.MIC_SOURCE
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
