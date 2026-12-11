(() => {
  const $ = (id) => document.getElementById(id);
  const KEY_STORAGE = 'wjt-pairing-key';
  const views = ['idle', 'starting', 'code', 'qr', 'connecting', 'connected', 'problem', 'managed', 'locked'];
  const STATUS_LABELS = {
    idle: ['Not linked', 'muted'],
    starting: ['Starting…', 'busy'],
    pairing: ['Waiting for you', 'busy'],
    connecting: ['Reconnecting…', 'busy'],
    connected: ['Online', 'live'],
    logged_out: ['Logged out', 'bad'],
    offline: ['Offline', 'bad'],
    error: ['Needs attention', 'bad'],
    managed: ['Dashboard mode', 'muted'],
    locked: ['Locked', 'muted'],
  };

  let current = null;
  let lastMethod = 'pairing';
  let pollTimer = null;
  let lastLogAt = 0;

  const getKey = () => sessionStorage.getItem(KEY_STORAGE) || '';

  async function api(path, options = {}) {
    const res = await fetch(path, {
      ...options,
      headers: { 'Content-Type': 'application/json', 'x-pairing-key': getKey(), ...(options.headers || {}) },
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
    return data;
  }

  function showNotice(message, tone = 'error') {
    const el = $('notice');
    if (!message) { el.hidden = true; el.textContent = ''; return; }
    el.textContent = message;
    el.dataset.tone = tone;
    el.hidden = false;
  }

  function showView(name) {
    for (const v of views) $(`view-${v}`).hidden = v !== name;
  }

  function setPill(status) {
    const [label, tone] = STATUS_LABELS[status] || [status, 'muted'];
    $('status-text').textContent = label;
    $('status-pill').dataset.tone = tone;
  }

  function renderCode(code) {
    const wrap = $('code-tiles');
    if (wrap.dataset.code === code) return;
    wrap.dataset.code = code;
    wrap.replaceChildren();
    wrap.setAttribute('aria-label', `Pairing code ${code.split('').join(' ')}`);
    let i = 0;
    for (const ch of code) {
      if (ch === '-') {
        const sep = document.createElement('span');
        sep.className = 'code-sep';
        sep.setAttribute('aria-hidden', 'true');
        wrap.append(sep);
        continue;
      }
      const tile = document.createElement('span');
      tile.className = 'code-tile';
      tile.textContent = ch;
      tile.setAttribute('aria-hidden', 'true');
      tile.style.animationDelay = `${i++ * 45}ms`;
      wrap.append(tile);
    }
  }

  function formatAge(ms) {
    const s = Math.max(0, Math.round(ms / 1000));
    return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
  }

  function renderLogs(logs = []) {
    const newest = logs.length ? logs[logs.length - 1].at : 0;
    if (newest === lastLogAt) return;
    lastLogAt = newest;
    const list = $('log-list');
    list.replaceChildren(...logs.slice().reverse().map((entry) => {
      const li = document.createElement('li');
      const time = document.createElement('time');
      const d = new Date(entry.at);
      time.dateTime = d.toISOString();
      time.textContent = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
      li.append(time, document.createTextNode(entry.message));
      return li;
    }));
    if (!logs.length) {
      const li = document.createElement('li');
      li.textContent = 'No activity yet.';
      list.append(li);
    }
  }

  function render(data) {
    current = data;
    const locked = data.passwordRequired && !data.authorized;
    const managed = data.mode === 'dashboard';
    const status = managed ? 'managed' : locked ? 'locked' : data.status;
    setPill(status);

    $('unlock-form').hidden = !locked || managed;
    $('setup').hidden = locked || managed || ['connected', 'connecting'].includes(data.status);
    $('linked-actions').hidden = locked || managed || !['connected', 'connecting'].includes(data.status);
    $('log-panel').hidden = locked || managed;

    if (managed) return showView('managed');
    if (locked) return showView('locked');

    renderLogs(data.logs);

    if (!data.passwordRequired && !['connected'].includes(data.status)) {
      showNotice('Anyone with this page URL can pair a number right now. Set PAIRING_PASSWORD on the server to lock it.', 'warn');
    } else if ($('notice').dataset.tone === 'warn') {
      showNotice('');
    }

    switch (data.status) {
      case 'connected':
        $('connected-number').textContent = [data.name, data.number].filter(Boolean).join(' · ');
        return showView('connected');
      case 'connecting':
        return showView('connecting');
      case 'starting':
        return showView('starting');
      case 'pairing':
        if (data.method === 'qr' && data.qr) {
          $('qr-img').src = data.qr;
          return showView('qr');
        }
        if (data.code) {
          renderCode(data.code);
          $('code-age').textContent = data.codeIssuedAt
            ? `Issued ${formatAge(Date.now() - data.codeIssuedAt)} ago. If WhatsApp says it is wrong or expired, get a new code.`
            : '';
          return showView('code');
        }
        return showView('starting');
      case 'logged_out':
        $('problem-title').textContent = 'Logged out from WhatsApp';
        $('problem-text').textContent = 'This device was removed from Linked devices. Pair again to reconnect the bot.';
        return showView('problem');
      case 'offline':
      case 'error':
        $('problem-title').textContent = 'Connection stopped';
        $('problem-text').textContent = data.error || 'The bot lost its connection to WhatsApp.';
        return showView('problem');
      default:
        return showView('idle');
    }
  }

  async function refresh() {
    try {
      render(await api('/api/status'));
    } catch (e) {
      setPill('offline');
      showNotice('Cannot reach the bot server. Retrying…');
    }
    schedule();
  }

  function schedule() {
    clearTimeout(pollTimer);
    if (document.hidden) return;
    const busy = current && ['starting', 'pairing', 'connecting'].includes(current.status);
    pollTimer = setTimeout(refresh, busy ? 1500 : 5000);
  }

  async function withBusy(button, task) {
    const label = button.textContent;
    button.disabled = true;
    if (button.dataset.busyLabel) button.textContent = button.dataset.busyLabel;
    try {
      await task();
    } catch (e) {
      showNotice(e.message);
    } finally {
      button.disabled = false;
      button.textContent = label;
    }
  }

  async function startPairing(method) {
    showNotice('');
    lastMethod = method;
    const body = { method };
    if (method === 'pairing') {
      const input = $('number-input');
      const number = input.value.replace(/\D/g, '');
      if (number.length < 8 || number.length > 15) {
        input.setAttribute('aria-invalid', 'true');
        input.focus();
        throw new Error('Enter your full number with country code, e.g. 2348012345678.');
      }
      input.removeAttribute('aria-invalid');
      body.number = number;
    }
    await api('/api/pair', { method: 'POST', body: JSON.stringify(body) });
    render({ ...current, status: 'starting', code: null, qr: null });
    refresh();
  }

  function selectTab(tab) {
    for (const t of document.querySelectorAll('.tab')) {
      const active = t === tab;
      t.setAttribute('aria-selected', String(active));
      t.tabIndex = active ? 0 : -1;
      $(t.getAttribute('aria-controls')).hidden = !active;
    }
  }

  document.querySelectorAll('.tab').forEach((tab, index, all) => {
    tab.addEventListener('click', () => selectTab(tab));
    tab.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
      const next = all[(index + (e.key === 'ArrowRight' ? 1 : all.length - 1)) % all.length];
      selectTab(next);
      next.focus();
    });
  });

  $('number-input').addEventListener('input', (e) => {
    const cleaned = e.target.value.replace(/[^\d]/g, '');
    if (cleaned !== e.target.value) e.target.value = cleaned;
  });

  $('pane-pairing').addEventListener('submit', (e) => {
    e.preventDefault();
    withBusy(e.submitter || e.target.querySelector('button'), () => startPairing('pairing'));
  });

  $('pane-qr').addEventListener('submit', (e) => {
    e.preventDefault();
    withBusy(e.submitter || e.target.querySelector('button'), () => startPairing('qr'));
  });

  $('pane-session').addEventListener('submit', (e) => {
    e.preventDefault();
    const sessionId = $('session-input').value.trim();
    withBusy(e.submitter || e.target.querySelector('button'), async () => {
      showNotice('');
      await api('/api/session', { method: 'POST', body: JSON.stringify({ sessionId }) });
      $('session-input').value = '';
      refresh();
    });
  });

  $('unlock-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const key = $('unlock-input').value;
    withBusy(e.target.querySelector('button'), async () => {
      sessionStorage.setItem(KEY_STORAGE, key);
      try {
        await api('/api/auth', { method: 'POST' });
      } catch (err) {
        sessionStorage.removeItem(KEY_STORAGE);
        throw err;
      }
      $('unlock-input').value = '';
      showNotice('');
      refresh();
    });
  });

  document.addEventListener('click', (e) => {
    const button = e.target.closest('[data-action]');
    if (!button) return;
    const action = button.dataset.action;
    withBusy(button, async () => {
      if (action === 'cancel') {
        await api('/api/cancel', { method: 'POST' });
        refresh();
      }
      if (action === 'regenerate') {
        if (lastMethod === 'pairing' && !$('number-input').value) {
          await api('/api/cancel', { method: 'POST' }).catch(() => {});
          showNotice('Enter your number again to get a fresh code.', 'warn');
          refresh();
          return;
        }
        await startPairing(current?.method === 'qr' ? 'qr' : lastMethod);
      }
    });
  });

  $('copy-btn').addEventListener('click', async () => {
    const code = current?.code;
    if (!code) return;
    const button = $('copy-btn');
    try {
      await navigator.clipboard.writeText(code.replace(/-/g, ''));
      button.textContent = 'Copied';
    } catch (e) {
      button.textContent = 'Copy failed';
    }
    setTimeout(() => { button.textContent = 'Copy code'; }, 1600);
  });

  $('logout-btn').addEventListener('click', () => {
    const button = $('logout-btn');
    if (!confirm('Unlink this WhatsApp account and delete the saved session?')) return;
    withBusy(button, async () => {
      await api('/api/logout', { method: 'POST' });
      refresh();
    });
  });

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) refresh();
    else clearTimeout(pollTimer);
  });

  refresh();
})();
