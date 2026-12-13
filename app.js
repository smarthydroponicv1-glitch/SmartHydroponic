const socket = io();

// --- Konfigurasi & State Global ---
const LOGIN_FLAG_KEY = 'hydroponic_logged_in_v1';
const PHASE_PROFILES_STORAGE_KEY = 'hydroponic_custom_phase_profiles_v1';
const NOTIF_SETTINGS_KEY = 'hydroponic_notif_settings_v1';
const MAX_DATA_POINTS = 20;

const DEFAULT_PHASE_PROFILES = {
  BIBIT: {
    key: 'BIBIT',
    label: 'Fase Bibit / Semai',
    hstRange: 'HST 0 – 14',
    phMin: 5.8,
    phMax: 6.5,
    ecMin: 0.8,
    ecMax: 1.4,
    tempMin: 22,
    tempMax: 28,
    summary: 'Perakaran awal pada media cocopeat; jaga kelembapan stabil tanpa tergenang dan gunakan dosis nutrisi ringan.'
  },
  VEGETATIF: {
    key: 'VEGETATIF',
    label: 'Fase Vegetatif',
    hstRange: 'HST 15 – 30',
    phMin: 5.5,
    phMax: 6.5,
    ecMin: 1.5,
    ecMax: 2.2,
    tempMin: 22,
    tempMax: 29,
    summary: 'Pertumbuhan daun, batang, dan sulur aktif; pertahankan pH serta EC konsisten untuk pembentukan kanopi.'
  },
  PEMBUNGAAN_PEMBUAHAN: {
    key: 'PEMBUNGAAN_PEMBUAHAN',
    label: 'Fase Pembungaan & Pembuahan',
    hstRange: 'HST 31 – 45',
    phMin: 5.5,
    phMax: 6.5,
    ecMin: 2.0,
    ecMax: 2.6,
    tempMin: 22,
    tempMax: 29,
    summary: 'Muncul bunga, polinasi/seleksi buah, dan pembesaran awal; jaga kestabilan nutrisi agar calon buah tidak rontok.'
  },
  PEMBESARAN_PANEN: {
    key: 'PEMBESARAN_PANEN',
    label: 'Fase Pembesaran & Pematangan Buah',
    hstRange: 'HST 46 – Panen',
    phMin: 5.8,
    phMax: 6.8,
    ecMin: 2.2,
    ecMax: 2.8,
    tempMin: 22,
    tempMax: 30,
    summary: 'Pembesaran buah dan peningkatan kualitas hasil; pantau EC, pH, serta jadwal dosing secara cermat.'
  }
};

const PUMP_DEFAULT_DESC = {
  nutA: 'Kontrol manual pompa nutrisi A',
  nutB: 'Kontrol manual pompa nutrisi B',
  phUp: 'Kontrol manual penaik pH',
  phDown: 'Kontrol manual penurun pH'
};

const DOSE_TO_PUMPS = {
  A: ['nutA'],
  B: ['nutB'],
  AB: ['nutA', 'nutB'],
  PH_UP: ['phUp'],
  PH_DOWN: ['phDown']
};

function cloneDefaultPhases() {
  return JSON.parse(JSON.stringify(DEFAULT_PHASE_PROFILES));
}

let customPhaseProfiles = cloneDefaultPhases();
let currentPhaseState = {
  phaseKey: 'VEGETATIF',
  hss: 20,
  hst: 15,
  notes: 'Pertumbuhan vegetatif awal pada media cocopeat.',
  updatedAt: '-'
};

let activeThresholds = {
  tempMin: 20,
  tempMax: 30,
  phMin: 5.5,
  phMax: 6.8,
  ecMin: 1.0,
  ecMax: 3.0,
  maxDosingVolume: 500
};

let lastHistoryRows = [];
let lastSensorAlertKey = '';
let lastSensorAlertAt = 0;

let isDosingActive = false;
let dosingActivePumps = new Set();
let dosingResetTimer = null;

let isSidebarCollapsed = false;
let isMobileMenuHidden = false;

let unreadNotifCount = 0;
let notifLogs = [];
let notifSettings = {
  toastEnabled: true,
  browserEnabled: false,
  pumpEnabled: true,
  sensorEnabled: true,
  connEnabled: true
};

// --- Login & Keamanan Akun ---
function checkLoginState() {
  const isLoggedIn = sessionStorage.getItem(LOGIN_FLAG_KEY) === 'true';
  const screen = document.getElementById('login-screen');
  if (screen) {
    screen.classList.toggle('hidden', isLoggedIn);
  }
}

async function handleLogin(event) {
  event.preventDefault();
  const usernameEl = document.getElementById('login-username');
  const passwordEl = document.getElementById('login-password');
  const errEl = document.getElementById('login-error-msg');
  const btn = document.getElementById('btn-login-submit');

  const username = usernameEl ? usernameEl.value.trim() : '';
  const password = passwordEl ? passwordEl.value : '';

  if (errEl) errEl.textContent = '';
  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Memeriksa...';
  }

  try {
    const res = await fetch('/api/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password })
    });
    const data = await res.json();

    if (res.ok && data.ok) {
      sessionStorage.setItem(LOGIN_FLAG_KEY, 'true');
      checkLoginState();
      if (passwordEl) passwordEl.value = '';
    } else if (errEl) {
      errEl.textContent = (data && data.message) || 'Username atau password salah.';
    }
  } catch (e) {
    if (errEl) errEl.textContent = 'Gagal terhubung ke server.';
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = 'Masuk';
    }
  }
}

function handleLogout() {
  sessionStorage.removeItem(LOGIN_FLAG_KEY);
  checkLoginState();
}

async function simpanKredensialAkun(event) {
  event.preventDefault();

  const newUsername = (document.getElementById('set-new-username')?.value || '').trim();
  const currentPassword = document.getElementById('set-current-password')?.value || '';
  const newPassword = document.getElementById('set-new-password')?.value || '';
  const confirmPassword = document.getElementById('set-confirm-password')?.value || '';
  const logEl = document.getElementById('account-security-log');
  const btn = document.getElementById('btn-save-credentials');

  if (!newUsername || !currentPassword || !newPassword) {
    if (logEl) logEl.textContent = 'Lengkapi username baru, password saat ini, dan password baru.';
    return;
  }

  if (newPassword !== confirmPassword) {
    if (logEl) logEl.textContent = 'Konfirmasi password baru tidak cocok.';
    triggerNotification('warning', 'Keamanan Akun', 'Konfirmasi password baru tidak cocok.', 'warning');
    return;
  }

  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Menyimpan...';
  }

  try {
    const res = await fetch('/api/change-credentials', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: newUsername,
        currentPassword,
        newPassword
      })
    });
    const data = await res.json();

    if (res.ok && data.ok) {
      if (logEl) {
        logEl.textContent = data.message || 'Username dan password berhasil diperbarui. Mengalihkan ke halaman login...';
      }
      triggerNotification('info', 'Keamanan Akun', 'Username dan password berhasil diperbarui.', 'info');
      document.getElementById('set-current-password').value = '';
      document.getElementById('set-new-password').value = '';
      document.getElementById('set-confirm-password').value = '';

      setTimeout(() => {
        handleLogout();
      }, 1200);
    } else {
      const errMsg = (data && data.message) || 'Gagal memperbarui username atau password.';
      if (logEl) logEl.textContent = errMsg;
      triggerNotification('warning', 'Keamanan Akun', errMsg, 'warning');
    }
  } catch (e) {
    const netMsg = 'Gagal terhubung ke endpoint /api/change-credentials di server.';
    if (logEl) logEl.textContent = netMsg;
    triggerNotification('warning', 'Keamanan Akun', netMsg, 'warning');
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = 'Simpan Username & Password';
    }
  }
}

// --- Sidebar & Navigasi Tab ---
function applySidebarState() {
  const shell = document.getElementById('app-shell');
  const stateLabel = document.getElementById('sidebar-state-label');
  if (!shell) return;
  const isMobile = window.innerWidth <= 900;

  if (isMobile) {
    shell.classList.remove('sidebar-collapsed');
    shell.classList.toggle('mobile-menu-hidden', isMobileMenuHidden);
    if (stateLabel) {
      stateLabel.textContent = isMobileMenuHidden ? 'Menu Disembunyikan' : 'Menu Navigasi';
    }
  } else {
    shell.classList.remove('mobile-menu-hidden');
    shell.classList.toggle('sidebar-collapsed', isSidebarCollapsed);
    if (stateLabel) {
      stateLabel.textContent = isSidebarCollapsed ? '' : 'Menu Navigasi';
    }
  }
}

function toggleSidebar() {
  if (window.innerWidth <= 900) {
    isMobileMenuHidden = !isMobileMenuHidden;
  } else {
    isSidebarCollapsed = !isSidebarCollapsed;
  }
  applySidebarState();
}

window.addEventListener('resize', applySidebarState);

function openTab(tabId, btnElement, headingTitle) {
  document.querySelectorAll('.tab-content').forEach(el => el.classList.remove('active'));
  document.querySelectorAll('.tab-btn').forEach(el => el.classList.remove('active'));

  const targetTab = document.getElementById(tabId);
  if (targetTab) targetTab.classList.add('active');
  if (btnElement) btnElement.classList.add('active');

  const headingEl = document.getElementById('page-heading');
  if (headingTitle && headingEl) headingEl.textContent = headingTitle;

  if (tabId === 'slide4') {
    unreadNotifCount = 0;
    updateUnreadBadge();
  } else if (tabId === 'slide5') {
    loadPhaseEditorForm();
    socket.emit('getSystemSettings');
  }

  if (window.innerWidth <= 900) {
    isMobileMenuHidden = true;
    applySidebarState();
  }
}

// --- Notifikasi ---
function loadNotifSettings() {
  try {
    const saved = JSON.parse(localStorage.getItem(NOTIF_SETTINGS_KEY) || 'null');
    if (saved && typeof saved === 'object') {
      notifSettings = { ...notifSettings, ...saved };
    }
  } catch (e) {}

  const elToast = document.getElementById('notif-toast-enabled');
  const elBrowser = document.getElementById('notif-browser-enabled');
  const elPump = document.getElementById('notif-pump-enabled');
  const elSensor = document.getElementById('notif-sensor-enabled');
  const elConn = document.getElementById('notif-conn-enabled');

  if (elToast) elToast.checked = Boolean(notifSettings.toastEnabled);
  if (elBrowser) elBrowser.checked = Boolean(notifSettings.browserEnabled);
  if (elPump) elPump.checked = Boolean(notifSettings.pumpEnabled);
  if (elSensor) elSensor.checked = Boolean(notifSettings.sensorEnabled);
  if (elConn) elConn.checked = Boolean(notifSettings.connEnabled);
}

function simpanPengaturanNotif() {
  notifSettings = {
    toastEnabled: Boolean(document.getElementById('notif-toast-enabled')?.checked),
    browserEnabled: Boolean(document.getElementById('notif-browser-enabled')?.checked),
    pumpEnabled: Boolean(document.getElementById('notif-pump-enabled')?.checked),
    sensorEnabled: Boolean(document.getElementById('notif-sensor-enabled')?.checked),
    connEnabled: Boolean(document.getElementById('notif-conn-enabled')?.checked)
  };
  try {
    localStorage.setItem(NOTIF_SETTINGS_KEY, JSON.stringify(notifSettings));
  } catch (e) {}
}

async function toggleBrowserNotif(checked) {
  if (!checked) {
    simpanPengaturanNotif();
    return;
  }
  if (!('Notification' in window)) {
    alert('Browser ini tidak mendukung Web Notification.');
    const el = document.getElementById('notif-browser-enabled');
    if (el) el.checked = false;
    simpanPengaturanNotif();
    return;
  }
  if (Notification.permission === 'granted') {
    simpanPengaturanNotif();
  } else if (Notification.permission !== 'denied') {
    const permission = await Notification.requestPermission();
    if (permission === 'granted') {
      simpanPengaturanNotif();
    } else {
      const el = document.getElementById('notif-browser-enabled');
      if (el) el.checked = false;
      simpanPengaturanNotif();
    }
  } else {
    alert('Izin notifikasi browser diblokir. Aktifkan lewat pengaturan situs di browser.');
    const el = document.getElementById('notif-browser-enabled');
    if (el) el.checked = false;
    simpanPengaturanNotif();
  }
}

function updateUnreadBadge() {
  const badge = document.getElementById('notif-unread-badge');
  if (!badge) return;
  badge.textContent = unreadNotifCount > 99 ? '99+' : String(unreadNotifCount);
  badge.style.display = unreadNotifCount > 0 ? 'inline-block' : 'none';
}

function renderNotifHistory() {
  const listEl = document.getElementById('notif-history-list');
  if (!listEl) return;

  if (notifLogs.length === 0) {
    listEl.innerHTML = `<div class="notif-log-item"><span>Belum ada notifikasi tercatat.</span><span class="notif-log-time">-</span></div>`;
    return;
  }

  listEl.innerHTML = notifLogs.map(item => `
    <div class="notif-log-item">
      <div>
        <strong>${item.title}</strong>
        <div class="control-desc">${item.message}</div>
      </div>
      <span class="notif-log-time">${item.time}</span>
    </div>
  `).join('');
}

function tampilkanInlineNotif(title, message, type = 'info', timeStr = '') {
  const popup = document.getElementById('inline-notif-popup');
  if (!popup) return;
  const badge = document.getElementById('inline-notif-badge');
  const titleEl = document.getElementById('inline-notif-title');
  const msgEl = document.getElementById('inline-notif-msg');
  const timeEl = document.getElementById('inline-notif-time');

  popup.classList.remove('pump', 'warning', 'info');
  popup.classList.add(type);

  if (badge) {
    badge.textContent = type === 'pump' ? 'POMPA & DOSING' : type === 'warning' ? 'PERINGATAN' : 'INFO SISTEM';
  }
  if (titleEl) titleEl.textContent = title;
  if (msgEl) msgEl.textContent = message;
  if (timeEl) timeEl.textContent = timeStr ? `Waktu: ${timeStr}` : `Waktu: ${new Date().toLocaleTimeString('id-ID')}`;

  popup.classList.add('show');
}

function tutupInlineNotif() {
  const popup = document.getElementById('inline-notif-popup');
  if (popup) popup.classList.remove('show');
}

function bersihkanRiwayatNotif() {
  notifLogs = [];
  unreadNotifCount = 0;
  updateUnreadBadge();
  renderNotifHistory();
  tutupInlineNotif();
}

function kirimTesNotifikasi() {
  const nowStr = new Date().toLocaleTimeString('id-ID');
  const title = 'Tes Notifikasi Sistem';
  const msg = 'Notifikasi pop-up dan riwayat berfungsi dengan baik.';

  notifLogs.unshift({ title, message: msg, time: nowStr });
  if (notifLogs.length > 50) notifLogs.pop();
  renderNotifHistory();
  tampilkanInlineNotif(title, msg, 'info', nowStr);

  const container = document.getElementById('toast-container');
  if (container) {
    const toast = document.createElement('div');
    toast.className = 'toast-item info';
    toast.innerHTML = `
      <div>
        <div class="toast-title">${title}</div>
        <div class="toast-msg">${msg}</div>
      </div>
      <button class="toast-close" onclick="this.parentElement.remove()">&times;</button>
    `;
    container.appendChild(toast);
    setTimeout(() => { if (toast.parentElement) toast.remove(); }, 4500);
  }

  if ('Notification' in window && Notification.permission === 'granted') {
    try { new Notification(title, { body: msg }); } catch (e) {}
  }
}

function triggerNotification(category, title, message, type = 'info') {
  if (category === 'pump' && !notifSettings.pumpEnabled) return;
  if (category === 'sensor' && !notifSettings.sensorEnabled) return;
  if (category === 'conn' && !notifSettings.connEnabled) return;

  const nowStr = new Date().toLocaleTimeString('id-ID');
  notifLogs.unshift({ title, message, time: nowStr });
  if (notifLogs.length > 50) notifLogs.pop();
  renderNotifHistory();

  const slide4Active = document.getElementById('slide4')?.classList.contains('active');
  if (!slide4Active) {
    unreadNotifCount += 1;
    updateUnreadBadge();
  }

  if (notifSettings.toastEnabled) {
    tampilkanInlineNotif(title, message, type, nowStr);

    const container = document.getElementById('toast-container');
    if (container) {
      const toast = document.createElement('div');
      toast.className = `toast-item ${type}`;
      toast.innerHTML = `
        <div>
          <div class="toast-title">${title}</div>
          <div class="toast-msg">${message}</div>
        </div>
        <button class="toast-close" onclick="this.parentElement.remove()">&times;</button>
      `;
      container.appendChild(toast);
      setTimeout(() => { if (toast.parentElement) toast.remove(); }, 5000);
    }
  }

  if (notifSettings.browserEnabled && 'Notification' in window && Notification.permission === 'granted') {
    try { new Notification(title, { body: message }); } catch (e) {}
  }
}

// --- Fase Tanaman Melon & Live Preview Pengaturan ---
function formatPhaseRangeText(prof) {
  if (!prof) return { phText: '-', ecText: '-', tempText: '-' };
  const hasMinMaxPh = Number.isFinite(Number(prof.phMin)) && Number.isFinite(Number(prof.phMax));
  const hasMinMaxEc = Number.isFinite(Number(prof.ecMin)) && Number.isFinite(Number(prof.ecMax));
  const hasMinMaxTemp = Number.isFinite(Number(prof.tempMin)) && Number.isFinite(Number(prof.tempMax));

  return {
    phText: hasMinMaxPh ? `${Number(prof.phMin)} – ${Number(prof.phMax)}` : (prof.phGuide || '-'),
    ecText: hasMinMaxEc ? `${Number(prof.ecMin)} – ${Number(prof.ecMax)} mS/cm` : (prof.ecGuide || '-'),
    tempText: hasMinMaxTemp ? `${Number(prof.tempMin)} – ${Number(prof.tempMax)} °C` : (prof.tempGuide || '-')
  };
}

function loadCustomPhaseProfiles() {
  customPhaseProfiles = cloneDefaultPhases();
  try {
    const saved = JSON.parse(localStorage.getItem(PHASE_PROFILES_STORAGE_KEY) || 'null');
    if (saved && typeof saved === 'object') {
      Object.keys(customPhaseProfiles).forEach((key) => {
        if (saved[key] && typeof saved[key] === 'object') {
          customPhaseProfiles[key] = { ...customPhaseProfiles[key], ...saved[key] };
        }
      });
    }
  } catch (e) {}
}

function saveCustomPhaseProfiles() {
  try {
    localStorage.setItem(PHASE_PROFILES_STORAGE_KEY, JSON.stringify(customPhaseProfiles));
  } catch (e) {}
}

function getActivePhaseProfile(key) {
  const safeKey = customPhaseProfiles[key] ? key : 'VEGETATIF';
  const prof = customPhaseProfiles[safeKey];
  const ranges = formatPhaseRangeText(prof);
  return {
    ...prof,
    phGuide: ranges.phText,
    ecGuide: ranges.ecText,
    tempGuide: ranges.tempText
  };
}

function loadPhaseEditorForm() {
  const targetEl = document.getElementById('set-phase-target');
  if (!targetEl) return;
  const key = targetEl.value;
  const prof = getActivePhaseProfile(key);

  document.getElementById('set-phase-ph-min').value = prof.phMin ?? 5.5;
  document.getElementById('set-phase-ph-max').value = prof.phMax ?? 6.5;
  document.getElementById('set-phase-ec-min').value = prof.ecMin ?? 1.5;
  document.getElementById('set-phase-ec-max').value = prof.ecMax ?? 2.2;
  document.getElementById('set-phase-temp-min').value = prof.tempMin ?? 22;
  document.getElementById('set-phase-temp-max').value = prof.tempMax ?? 29;
  document.getElementById('set-phase-hst-range').value = prof.hstRange || '';
  document.getElementById('set-phase-summary').value = prof.summary || '';
}

function applyPhaseEditorChanges(persistToStorage = true) {
  const targetEl = document.getElementById('set-phase-target');
  if (!targetEl) return;
  const key = targetEl.value;
  const base = getActivePhaseProfile(key);

  const phMinRaw = parseFloat(document.getElementById('set-phase-ph-min').value);
  const phMaxRaw = parseFloat(document.getElementById('set-phase-ph-max').value);
  const ecMinRaw = parseFloat(document.getElementById('set-phase-ec-min').value);
  const ecMaxRaw = parseFloat(document.getElementById('set-phase-ec-max').value);
  const tempMinRaw = parseFloat(document.getElementById('set-phase-temp-min').value);
  const tempMaxRaw = parseFloat(document.getElementById('set-phase-temp-max').value);
  const hstRangeVal = document.getElementById('set-phase-hst-range').value.trim();
  const summaryVal = document.getElementById('set-phase-summary').value.trim();

  customPhaseProfiles[key] = {
    ...base,
    key,
    phMin: Number.isFinite(phMinRaw) ? phMinRaw : base.phMin,
    phMax: Number.isFinite(phMaxRaw) ? phMaxRaw : base.phMax,
    ecMin: Number.isFinite(ecMinRaw) ? ecMinRaw : base.ecMin,
    ecMax: Number.isFinite(ecMaxRaw) ? ecMaxRaw : base.ecMax,
    tempMin: Number.isFinite(tempMinRaw) ? tempMinRaw : base.tempMin,
    tempMax: Number.isFinite(tempMaxRaw) ? tempMaxRaw : base.tempMax,
    hstRange: hstRangeVal !== '' ? hstRangeVal : base.hstRange,
    summary: summaryVal !== '' ? summaryVal : base.summary
  };

  if (persistToStorage) {
    saveCustomPhaseProfiles();
  }
  renderCropPhaseState(currentPhaseState);
}

function bindLivePhaseEditorListeners() {
  const ids = [
    'set-phase-ph-min',
    'set-phase-ph-max',
    'set-phase-ec-min',
    'set-phase-ec-max',
    'set-phase-temp-min',
    'set-phase-temp-max',
    'set-phase-hst-range',
    'set-phase-summary'
  ];
  ids.forEach((id) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.addEventListener('input', () => applyPhaseEditorChanges(true));
    el.addEventListener('change', () => applyPhaseEditorChanges(true));
  });
}

function resetAcuanSemuaFase() {
  customPhaseProfiles = cloneDefaultPhases();
  localStorage.removeItem(PHASE_PROFILES_STORAGE_KEY);
  loadPhaseEditorForm();
  renderCropPhaseState(currentPhaseState);
  triggerNotification('info', 'Acuan Fase Direset', 'Semua acuan pH, EC, dan suhu fase dikembalikan ke default.', 'info');
}

function previewPhaseGuide() {
  const key = document.getElementById('phase-select')?.value;
  if (!key) return;
  const prof = getActivePhaseProfile(key);
  document.getElementById('phase-summary-text').textContent = prof.summary;
  document.getElementById('phase-hst-range').textContent = prof.hstRange;
  document.getElementById('phase-ph-guide').textContent = prof.phGuide;
  document.getElementById('phase-ec-guide').textContent = prof.ecGuide;
  document.getElementById('phase-temp-guide').textContent = prof.tempGuide;
}

function renderCropPhaseState(payload) {
  if (!payload) return;
  currentPhaseState = { ...currentPhaseState, ...payload };
  const key = currentPhaseState.phaseKey || 'VEGETATIF';
  const prof = getActivePhaseProfile(key);
  const hssVal = Number(currentPhaseState.hss ?? 0);
  const hstVal = Number(currentPhaseState.hst ?? 0);
  const notesVal = currentPhaseState.notes || '-';

  const setText = (id, val) => {
    const el = document.getElementById(id);
    if (el) el.textContent = val;
  };
  const setVal = (id, val) => {
    const el = document.getElementById(id);
    if (el) el.value = val;
  };

  setText('phase-label-text', prof.label);
  setText('phase-hss-text', `HSS ${hssVal}`);
  setText('phase-hst-text', `HST ${hstVal}`);
  setText('phase-hst-range', prof.hstRange);
  setText('phase-summary-text', prof.summary);
  setText('phase-ph-guide', prof.phGuide);
  setText('phase-ec-guide', prof.ecGuide);
  setText('phase-temp-guide', prof.tempGuide);
  setText('phase-notes-display', notesVal);
  setText('phase-updated-at', currentPhaseState.updatedAt || '-');

  setVal('phase-select', key);
  setVal('phase-hss-input', hssVal);
  setVal('phase-hst-input', hstVal);
  setVal('phase-notes-input', currentPhaseState.notes || '');
}

function simpanFaseTanaman() {
  const phaseKey = document.getElementById('phase-select').value;
  const hss = Number(document.getElementById('phase-hss-input').value);
  const hst = Number(document.getElementById('phase-hst-input').value);
  const notes = document.getElementById('phase-notes-input').value.trim();

  socket.emit('updateCropPhase', { phaseKey, hss, hst, notes });
}

socket.on('cropPhaseStatus', (payload) => {
  if (payload && payload.profile && payload.phaseKey) {
    customPhaseProfiles[payload.phaseKey] = {
      ...cloneDefaultPhases()[payload.phaseKey],
      ...payload.profile
    };
    saveCustomPhaseProfiles();
  }
  renderCropPhaseState(payload);
});

socket.on('cropPhaseFeedback', (fb) => {
  const logEl = document.getElementById('phase-status-log');
  if (logEl && fb && fb.message) {
    logEl.textContent = `Status Fase: ${fb.message}`;
  }
});

// --- Pengaturan Sistem ---
function applyMaxVolumeLimit(maxVol) {
  const safeMax = Math.max(1, Math.min(500, Number(maxVol) || 500));
  activeThresholds.maxDosingVolume = safeMax;
  ['vol-a', 'vol-b', 'vol-ph-up', 'vol-ph-down', 'sch-vol', 'sch-vol-a', 'sch-vol-b'].forEach(id => {
    const el = document.getElementById(id);
    if (el) el.max = safeMax;
  });
}

function renderSystemSettings(settings) {
  if (!settings) return;
  activeThresholds = {
    tempMin: Number(settings.tempMin ?? 20),
    tempMax: Number(settings.tempMax ?? 30),
    phMin: Number(settings.phMin ?? 5.5),
    phMax: Number(settings.phMax ?? 6.8),
    ecMin: Number(settings.ecMin ?? 1.0),
    ecMax: Number(settings.ecMax ?? 3.0),
    maxDosingVolume: Number(settings.maxDosingVolume ?? 500)
  };

  if (settings.phaseProfiles && typeof settings.phaseProfiles === 'object') {
    customPhaseProfiles = {
      ...cloneDefaultPhases(),
      ...settings.phaseProfiles
    };
    saveCustomPhaseProfiles();
  } else {
    loadCustomPhaseProfiles();
  }

  renderCropPhaseState(currentPhaseState);
  applyMaxVolumeLimit(activeThresholds.maxDosingVolume);

  const setVal = (id, val) => {
    const el = document.getElementById(id);
    if (el) el.value = val;
  };
  const setText = (id, val) => {
    const el = document.getElementById(id);
    if (el) el.textContent = val;
  };

  setVal('set-temp-min', activeThresholds.tempMin);
  setVal('set-temp-max', activeThresholds.tempMax);
  setVal('set-ph-min', activeThresholds.phMin);
  setVal('set-ph-max', activeThresholds.phMax);
  setVal('set-ec-min', activeThresholds.ecMin);
  setVal('set-ec-max', activeThresholds.ecMax);
  setVal('set-drift-min', Number(settings.phDriftMinSafe ?? 5.5));
  setVal('set-drift-max', Number(settings.phDriftMaxSafe ?? 6.8));
  setVal('set-max-vol', activeThresholds.maxDosingVolume);
  setVal('set-device-id', settings.deviceId || 'ESP32-MELON-01');
  setVal('set-farm-location', settings.farmLocation || 'Kebun Mitra Cocopeat');
  setVal('set-pump-note', settings.pumpEnclosureNote || '');
  setVal('set-calib-note', settings.calibrationNote || '');
  setText('settings-updated-at', settings.updatedAt || '-');

  loadPhaseEditorForm();

  const driftDetail = document.getElementById('drift-lock-detail');
  if (driftDetail) {
    driftDetail.textContent = `Rentang aman pH: ${Number(settings.phDriftMinSafe ?? 5.5)} – ${Number(settings.phDriftMaxSafe ?? 6.8)}. Dosing pH Up/Down akan terkunci otomatis jika pH melewati batas aman.`;
  }

  if (lastHistoryRows.length > 0) {
    renderHistoryRows(lastHistoryRows);
  }
}

function simpanPengaturanSistem() {
  applyPhaseEditorChanges(true);

  const payload = {
    tempMin: Number(document.getElementById('set-temp-min').value),
    tempMax: Number(document.getElementById('set-temp-max').value),
    phMin: Number(document.getElementById('set-ph-min').value),
    phMax: Number(document.getElementById('set-ph-max').value),
    ecMin: Number(document.getElementById('set-ec-min').value),
    ecMax: Number(document.getElementById('set-ec-max').value),
    phDriftMinSafe: Number(document.getElementById('set-drift-min').value),
    phDriftMaxSafe: Number(document.getElementById('set-drift-max').value),
    maxDosingVolume: Number(document.getElementById('set-max-vol').value),
    deviceId: document.getElementById('set-device-id').value.trim(),
    farmLocation: document.getElementById('set-farm-location').value.trim(),
    pumpEnclosureNote: document.getElementById('set-pump-note').value.trim(),
    calibrationNote: document.getElementById('set-calib-note').value.trim(),
    phaseProfiles: customPhaseProfiles
  };

  socket.emit('updateSystemSettings', payload);
}

function muatUlangPengaturanSistem() {
  socket.emit('getSystemSettings');
  const msgEl = document.getElementById('settings-status-msg');
  if (msgEl) {
    msgEl.textContent = 'Memuat ulang pengaturan dari server...';
  }
}

socket.on('systemSettingsStatus', (settings) => {
  renderSystemSettings(settings);
});

socket.on('systemSettingsFeedback', (fb) => {
  const msgEl = document.getElementById('settings-status-msg');
  if (msgEl && fb && fb.message) {
    msgEl.textContent = fb.message;
  }
  if (fb && fb.message) {
    triggerNotification('info', 'Pengaturan Sistem', fb.message, fb.ok ? 'info' : 'warning');
  }
});

// --- Grafik Real-Time ---
let chartTemp, chartPH, chartEC;

function createChart(canvasId, label, color) {
  const el = document.getElementById(canvasId);
  if (!el) return null;
  return new Chart(el.getContext('2d'), {
    type: 'line',
    data: {
      labels: [],
      datasets: [{
        label: label,
        data: [],
        borderColor: color,
        backgroundColor: color + '22',
        borderWidth: 2,
        fill: true,
        tension: 0.35
      }]
    },
    options: {
      responsive: true,
      animation: false,
      scales: { x: { display: true }, y: { beginAtZero: false } }
    }
  });
}

function pushChartData(chart, label, value) {
  if (!chart) return;
  chart.data.labels.push(label);
  chart.data.datasets[0].data.push(value);
  if (chart.data.labels.length > MAX_DATA_POINTS) {
    chart.data.labels.shift();
    chart.data.datasets[0].data.shift();
  }
  chart.update();
}

function periksaAmbangBatasSensor(data) {
  const alerts = [];
  if (Number.isFinite(data.suhuAir) && (data.suhuAir < activeThresholds.tempMin || data.suhuAir > activeThresholds.tempMax)) {
    alerts.push(`Suhu Air ${data.suhuAir}°C (target ${activeThresholds.tempMin}–${activeThresholds.tempMax}°C)`);
  }
  if (Number.isFinite(data.ph) && (data.ph < activeThresholds.phMin || data.ph > activeThresholds.phMax)) {
    alerts.push(`pH ${data.ph} (target ${activeThresholds.phMin}–${activeThresholds.phMax})`);
  }
  if (Number.isFinite(data.ec) && (data.ec < activeThresholds.ecMin || data.ec > activeThresholds.ecMax)) {
    alerts.push(`EC ${data.ec} mS/cm (target ${activeThresholds.ecMin}–${activeThresholds.ecMax} mS/cm)`);
  }

  if (alerts.length === 0) return;

  const alertKey = alerts.join(' | ');
  const now = Date.now();
  if (alertKey !== lastSensorAlertKey || now - lastSensorAlertAt > 60000) {
    lastSensorAlertKey = alertKey;
    lastSensorAlertAt = now;
    triggerNotification('sensor', 'Peringatan Parameter Sensor', alerts.join('; '), 'warning');
  }
}

// --- Status Server & MQTT ---
socket.on('connect', () => {
  const el = document.getElementById('status-text');
  if (el) {
    el.textContent = '● Terhubung';
    el.className = 'status-online';
  }
  triggerNotification('conn', 'Koneksi Server', 'Terhubung ke server backend.', 'info');
});

socket.on('disconnect', () => {
  const el = document.getElementById('status-text');
  if (el) {
    el.textContent = '● Terputus';
    el.className = 'status-offline';
  }
  triggerNotification('conn', 'Koneksi Server Terputus', 'Koneksi ke server backend terputus.', 'warning');
});

let prevMqttConnected = null;
socket.on('mqttStatus', (data) => {
  const el = document.getElementById('mqtt-status');
  const connected = Boolean(data && data.connected);
  if (el) {
    if (connected) {
      el.textContent = '● Connected';
      el.className = 'status-online';
    } else {
      el.textContent = '● Disconnected';
      el.className = 'status-offline';
    }
  }
  if (prevMqttConnected !== null && prevMqttConnected !== connected) {
    triggerNotification(
      'conn',
      'Status MQTT Broker',
      connected ? 'MQTT Broker terhubung kembali.' : 'Koneksi ke MQTT Broker terputus.',
      connected ? 'info' : 'warning'
    );
  }
  prevMqttConnected = connected;
});

socket.on('sensorData', (data) => {
  const tempEl = document.getElementById('val-temp');
  const phEl = document.getElementById('val-ph');
  const ecEl = document.getElementById('val-ec');
  const updEl = document.getElementById('last-update-time');

  if (tempEl) tempEl.textContent = `${data.suhuAir} °C`;
  if (phEl) phEl.textContent = `${data.ph}`;
  if (ecEl) ecEl.textContent = `${data.ec} mS/cm`;
  if (updEl) updEl.textContent = `${data.tanggal} ${data.waktu}`;

  pushChartData(chartTemp, data.waktu, data.suhuAir);
  pushChartData(chartPH, data.waktu, data.ph);
  pushChartData(chartEC, data.waktu, data.ec);

  periksaAmbangBatasSensor(data);
});

// --- pH Drift Lock ---
socket.on('phDriftLockStatus', (status) => {
  if (!status) return;
  const box = document.getElementById('ph-drift-lock-box');
  const badge = document.getElementById('drift-lock-badge');
  const detail = document.getElementById('drift-lock-detail');
  const logEl = document.getElementById('drift-lock-log');
  const btnUnlock = document.getElementById('btn-unlock-drift');

  const minSafe = status.minSafe ?? 5.5;
  const maxSafe = status.maxSafe ?? 6.8;

  if (detail) {
    detail.textContent = `Rentang aman pH: ${minSafe} – ${maxSafe}. Dosing pH Up/Down akan terkunci otomatis jika pH melewati batas aman.`;
  }

  if (status.locked) {
    if (box) box.style.borderLeftColor = '#dc2626';
    if (badge) {
      badge.textContent = 'LOCKED (TERKUNCI)';
      badge.style.color = '#dc2626';
    }
    if (btnUnlock) btnUnlock.disabled = false;
    if (logEl) {
      logEl.textContent = `Status pH Drift Lock: TERKUNCI — ${status.reason || 'pH di luar batas aman'} (${status.updatedAt || '-'}).`;
    }
    triggerNotification('pump', 'pH Drift Lock Aktif', status.reason || 'Dosing pH Up/Down dikunci.', 'warning');
  } else {
    if (box) box.style.borderLeftColor = '#16a34a';
    if (badge) {
      badge.textContent = 'UNLOCKED (AMAN)';
      badge.style.color = '#16a34a';
    }
    if (btnUnlock) btnUnlock.disabled = true;
    if (logEl) {
      logEl.textContent = `Status pH Drift Lock: Aman / Terbuka (${status.reason || 'Siap beroperasi'} • ${status.updatedAt || '-'}).`;
    }
  }
});

function unlockPhDriftLock() {
  socket.emit('unlockPhDriftLock');
}

// --- Kontrol Manual & Sinkronisasi Otomatis Saat Dosing ---
function setActuatorUI(device, isOn, fromDosing = false) {
  const sw = document.getElementById(`sw-${device}`);
  const lamp = document.getElementById(`lamp-${device}`);
  const text = document.getElementById(`text-${device}`);
  const desc = document.getElementById(`desc-${device}`);

  if (sw) {
    sw.checked = Boolean(isOn);
    sw.disabled = Boolean(isDosingActive && !fromDosing);
  }
  if (lamp) lamp.classList.toggle('on', Boolean(isOn));
  if (text) {
    text.textContent = isOn ? 'ON' : 'OFF';
    text.style.color = isOn ? '#16a34a' : '#dc2626';
  }
  if (desc) {
    desc.textContent = fromDosing && isOn
      ? 'Sedang berjalan otomatis oleh proses dosing'
      : (PUMP_DEFAULT_DESC[device] || 'Kontrol manual pompa');
  }
}

function clearDosingPumpSync() {
  if (dosingResetTimer) {
    clearTimeout(dosingResetTimer);
    dosingResetTimer = null;
  }
  dosingActivePumps.forEach((dev) => {
    setActuatorUI(dev, false, false);
  });
  dosingActivePumps.clear();
  isDosingActive = false;

  ['nutA', 'nutB', 'phUp', 'phDown'].forEach((dev) => {
    const sw = document.getElementById(`sw-${dev}`);
    if (sw) sw.disabled = false;
  });
}

function activateDosingPumpSync(pumpList, estimatedMs = 15000) {
  clearDosingPumpSync();
  if (!Array.isArray(pumpList) || pumpList.length === 0) return;

  isDosingActive = true;
  ['nutA', 'nutB', 'phUp', 'phDown'].forEach((dev) => {
    const sw = document.getElementById(`sw-${dev}`);
    if (sw) sw.disabled = true;
  });

  pumpList.forEach((dev) => {
    dosingActivePumps.add(dev);
    setActuatorUI(dev, true, true);
  });

  if (dosingResetTimer) clearTimeout(dosingResetTimer);
  dosingResetTimer = setTimeout(() => {
    clearDosingPumpSync();
  }, Math.max(5000, Number(estimatedMs) || 15000));
}

function syncDosingFromStatusText(rawMsg) {
  const msg = String(rawMsg || '').trim();
  const upper = msg.toUpperCase();
  if (!msg) return;

  if (upper.includes('PROSES_POMPA_SIMULTAN_AB') || upper.includes('DOSE_AB')) {
    activateDosingPumpSync(['nutA', 'nutB'], 25000);
    return;
  }
  if (upper.includes('PROSES_POMPA_A') || upper.includes('DOSE_A')) {
    activateDosingPumpSync(['nutA'], 20000);
    return;
  }
  if (upper.includes('PROSES_POMPA_B') || upper.includes('DOSE_B')) {
    activateDosingPumpSync(['nutB'], 20000);
    return;
  }
  if (upper.includes('PROSES_POMPA_PH_UP') || upper.includes('DOSE_PH_UP')) {
    activateDosingPumpSync(['phUp'], 15000);
    return;
  }
  if (upper.includes('PROSES_POMPA_PH_DOWN') || upper.includes('DOSE_PH_DOWN')) {
    activateDosingPumpSync(['phDown'], 15000);
    return;
  }

  if (
    upper.includes('CAMPUR') ||
    upper.includes('SAMPLING') ||
    upper.includes('STABIL') ||
    upper.includes('JEDA_KRAN') ||
    upper.includes('SELESAI') ||
    upper.includes('IDLE') ||
    upper.includes('STOP') ||
    upper.includes('DIBATALKAN') ||
    upper.includes('UNLOCKED')
  ) {
    clearDosingPumpSync();
  }
}

socket.on('initialActuatorStates', (states) => {
  if (!states) return;
  Object.keys(states).forEach((dev) => {
    if (!dosingActivePumps.has(dev)) {
      setActuatorUI(dev, states[dev], false);
    }
  });
});

function toggleKontrol(device, isChecked) {
  if (isDosingActive) {
    setActuatorUI(device, dosingActivePumps.has(device), dosingActivePumps.has(device));
    return;
  }
  setActuatorUI(device, isChecked, false);
  socket.emit('controlCommand', { device: device, state: isChecked });
  triggerNotification('pump', 'Kontrol Manual Aktuator', `${device} diubah menjadi ${isChecked ? 'ON' : 'OFF'}.`, 'pump');
}

function kirimDosing(pompa) {
  const maxVol = activeThresholds.maxDosingVolume || 500;
  const inputMap = {
    'A': 'vol-a',
    'B': 'vol-b',
    'PH_UP': 'vol-ph-up',
    'PH_DOWN': 'vol-ph-down'
  };
  const vol = Number(document.getElementById(inputMap[pompa]).value);
  if (!Number.isFinite(vol) || vol <= 0 || vol > maxVol) {
    alert(`Masukkan volume dosing antara 1 hingga ${maxVol} mL.`);
    return;
  }

  const pumps = DOSE_TO_PUMPS[pompa] || [];
  activateDosingPumpSync(pumps, vol * 250 + 8000);

  socket.emit('dosingCommand', { pompa: pompa, volume: vol });
}

function kirimDosingSimultanAB() {
  const maxVol = activeThresholds.maxDosingVolume || 500;
  const volA = Number(document.getElementById('vol-a').value);
  const volB = Number(document.getElementById('vol-b').value);
  if (!Number.isFinite(volA) || !Number.isFinite(volB) || volA <= 0 || volB <= 0 || volA > maxVol || volB > maxVol) {
    alert(`Masukkan volume Nutrisi A dan B antara 1 hingga ${maxVol} mL.`);
    return;
  }

  const maxV = Math.max(volA, volB);
  activateDosingPumpSync(['nutA', 'nutB'], maxV * 250 + 8000);

  socket.emit('dosingCommand', { pompa: 'AB', volumeA: volA, volumeB: volB });
}

socket.on('commandFeedback', (res) => {
  const el = document.getElementById('dosing-status-log');
  if (el && res && res.message) {
    el.textContent = `Status Dosing: ${res.message}`;
  }
  if (res && res.ok === false) {
    clearDosingPumpSync();
  }
  if (res && res.message) {
    triggerNotification('pump', 'Status Perintah Dosing', res.message, res.ok ? 'pump' : 'warning');
  }
});

socket.on('dosingStatus', (msg) => {
  const text = typeof msg === 'string'
    ? msg
    : (msg && (msg.status || msg.message || JSON.stringify(msg)));
  const el = document.getElementById('dosing-status-log');
  if (el) {
    el.textContent = `Status Dosing: ${text}`;
  }
  syncDosingFromStatusText(text);
  triggerNotification('pump', 'Status Pompa Dosing', String(text), 'pump');
});

// --- Penjadwalan Dosing Otomatis ---
function toggleScheduleVolumeInputs() {
  const pompa = document.getElementById('sch-pompa')?.value;
  if (!pompa) return;
  const isAB = pompa === 'AB';
  const abWrap = document.getElementById('sch-vol-ab-wrap');
  const singleWrap = document.getElementById('sch-vol-single-wrap');
  if (abWrap) abWrap.style.display = isAB ? 'inline-flex' : 'none';
  if (singleWrap) singleWrap.style.display = isAB ? 'none' : 'inline-flex';
}

function tambahJadwal() {
  const maxVol = activeThresholds.maxDosingVolume || 500;
  const jam = document.getElementById('sch-jam').value;
  const pompa = document.getElementById('sch-pompa').value;

  if (!jam) {
    alert('Pilih jam jadwal terlebih dahulu.');
    return;
  }

  if (pompa === 'AB') {
    const volumeA = Number(document.getElementById('sch-vol-a').value);
    const volumeB = Number(document.getElementById('sch-vol-b').value);
    if (!Number.isFinite(volumeA) || !Number.isFinite(volumeB) || volumeA <= 0 || volumeB <= 0 || volumeA > maxVol || volumeB > maxVol) {
      alert(`Volume Nutrisi A dan B harus antara 1 hingga ${maxVol} mL.`);
      return;
    }
    socket.emit('addSchedule', { jam, pompa, volumeA, volumeB });
  } else {
    const volume = Number(document.getElementById('sch-vol').value);
    if (!Number.isFinite(volume) || volume <= 0 || volume > maxVol) {
      alert(`Volume harus antara 1 hingga ${maxVol} mL.`);
      return;
    }
    socket.emit('addSchedule', { jam, pompa, volume });
  }
}

function toggleJadwal(id, enabled) {
  socket.emit('toggleSchedule', { id, enabled });
}

function hapusJadwal(id) {
  socket.emit('deleteSchedule', { id });
}

function formatPumpLabel(pompa) {
  const map = {
    'AB': 'Nutrisi A & B (Simultan)',
    'A': 'Nutrisi A',
    'B': 'Nutrisi B',
    'PH_UP': 'pH Up',
    'PH_DOWN': 'pH Down'
  };
  return map[pompa] || pompa;
}

socket.on('schedulesList', (list) => {
  const tbody = document.getElementById('schedule-tbody');
  const statusEl = document.getElementById('schedule-status-log');
  if (statusEl) {
    statusEl.textContent = `Status Penjadwalan: ${Array.isArray(list) ? list.length : 0} jadwal tersimpan.`;
  }
  if (!tbody) return;

  if (!Array.isArray(list) || list.length === 0) {
    tbody.innerHTML = `<tr><td colspan="6">Belum ada jadwal dosing tersimpan.</td></tr>`;
    return;
  }

  tbody.innerHTML = list.map(sch => {
    const volText = sch.pompa === 'AB'
      ? `A: ${sch.volumeA} mL | B: ${sch.volumeB} mL`
      : `${sch.volume} mL`;

    return `
      <tr>
        <td><strong>${sch.jam}</strong></td>
        <td>${formatPumpLabel(sch.pompa)}</td>
        <td>${volText}</td>
        <td>
          <label class="switch" style="transform: scale(0.85);">
            <input type="checkbox" ${sch.enabled ? 'checked' : ''} onchange="toggleJadwal(${sch.id}, this.checked)">
            <span class="slider"></span>
          </label>
          <span style="font-size: 12px; font-weight: 600; margin-left: 4px;">${sch.enabled ? 'Aktif' : 'Nonaktif'}</span>
        </td>
        <td>${sch.lastTriggeredDate || '-'}</td>
        <td><button class="btn-del" onclick="hapusJadwal(${sch.id})">Hapus</button></td>
      </tr>
    `;
  }).join('');
});

socket.on('scheduleFeedback', (fb) => {
  const statusEl = document.getElementById('schedule-status-log');
  if (statusEl && fb && fb.message) {
    statusEl.textContent = `Status Penjadwalan: ${fb.message}`;
  }
  if (fb && fb.message) {
    triggerNotification('pump', 'Penjadwalan Dosing', fb.message, fb.ok ? 'info' : 'warning');
  }
});

socket.on('scheduleExecuted', (ev) => {
  const statusEl = document.getElementById('schedule-status-log');
  if (statusEl && ev && ev.message) {
    statusEl.textContent = `Status Penjadwalan: ${ev.message}`;
  }
  if (ev && ev.pompa && DOSE_TO_PUMPS[ev.pompa]) {
    const estVol = ev.pompa === 'AB'
      ? Math.max(Number(ev.volumeA || 20), Number(ev.volumeB || 20))
      : Number(ev.volume || 20);
    activateDosingPumpSync(DOSE_TO_PUMPS[ev.pompa], estVol * 250 + 8000);
  }
  if (ev && ev.message) {
    triggerNotification('pump', 'Jadwal Dosing Otomatis', ev.message, ev.ok ? 'pump' : 'warning');
  }
});

// --- Riwayat Data, Rata-Rata Parameter & Export CSV ---
function getRowParameterStatus(row) {
  const issues = [];
  const temp = Number(row.suhuAir);
  const ph = Number(row.ph);
  const ec = Number(row.ec);

  if (Number.isFinite(temp) && (temp < activeThresholds.tempMin || temp > activeThresholds.tempMax)) {
    issues.push('Suhu');
  }
  if (Number.isFinite(ph) && (ph < activeThresholds.phMin || ph > activeThresholds.phMax)) {
    issues.push('pH');
  }
  if (Number.isFinite(ec) && (ec < activeThresholds.ecMin || ec > activeThresholds.ecMax)) {
    issues.push('EC');
  }

  if (issues.length === 0) {
    return { text: 'Normal', isAlert: false };
  }
  return { text: `Di luar batas (${issues.join(', ')})`, isAlert: true };
}

function updateHistoryAverages(rows, serverAverages = null) {
  const avgTempEl = document.getElementById('avg-temp');
  const avgPhEl = document.getElementById('avg-ph');
  const avgEcEl = document.getElementById('avg-ec');

  if (!Array.isArray(rows) || rows.length === 0) {
    if (avgTempEl) avgTempEl.textContent = '- °C';
    if (avgPhEl) avgPhEl.textContent = '-';
    if (avgEcEl) avgEcEl.textContent = '- mS/cm';
    return;
  }

  if (serverAverages && typeof serverAverages === 'object') {
    if (avgTempEl) avgTempEl.textContent = serverAverages.suhuAir !== null && serverAverages.suhuAir !== undefined ? `${Number(serverAverages.suhuAir).toFixed(2)} °C` : '- °C';
    if (avgPhEl) avgPhEl.textContent = serverAverages.ph !== null && serverAverages.ph !== undefined ? Number(serverAverages.ph).toFixed(2) : '-';
    if (avgEcEl) avgEcEl.textContent = serverAverages.ec !== null && serverAverages.ec !== undefined ? `${Number(serverAverages.ec).toFixed(2)} mS/cm` : '- mS/cm';
    return;
  }

  let sumTemp = 0, countTemp = 0;
  let sumPh = 0, countPh = 0;
  let sumEc = 0, countEc = 0;

  rows.forEach((r) => {
    const t = Number(r.suhuAir);
    const p = Number(r.ph);
    const e = Number(r.ec);
    if (Number.isFinite(t)) { sumTemp += t; countTemp += 1; }
    if (Number.isFinite(p)) { sumPh += p; countPh += 1; }
    if (Number.isFinite(e)) { sumEc += e; countEc += 1; }
  });

  if (avgTempEl) avgTempEl.textContent = countTemp ? `${(sumTemp / countTemp).toFixed(2)} °C` : '- °C';
  if (avgPhEl) avgPhEl.textContent = countPh ? (sumPh / countPh).toFixed(2) : '-';
  if (avgEcEl) avgEcEl.textContent = countEc ? `${(sumEc / countEc).toFixed(2)} mS/cm` : '- mS/cm';
}

function renderHistoryRows(rows, serverAverages = null) {
  const tbody = document.getElementById('history-tbody');
  lastHistoryRows = Array.isArray(rows) ? rows : [];
  updateHistoryAverages(lastHistoryRows, serverAverages);

  if (!tbody) return;
  tbody.innerHTML = '';

  if (lastHistoryRows.length === 0) {
    tbody.innerHTML = `<tr><td colspan="7">Tidak ada data pada tanggal tersebut.</td></tr>`;
    return;
  }

  lastHistoryRows.forEach((row, index) => {
    const st = getRowParameterStatus(row);
    const statusClass = st.isAlert ? 'param-status-alert' : 'param-status-normal';
    tbody.innerHTML += `
      <tr>
        <td>${index + 1}</td>
        <td>${row.tanggal}</td>
        <td>${row.waktu}</td>
        <td>${row.suhuAir}</td>
        <td>${row.ph}</td>
        <td>${row.ec}</td>
        <td class="${statusClass}">${st.text}</td>
      </tr>
    `;
  });
}

function cariRiwayat() {
  const tanggal = document.getElementById('filter-date')?.value;
  if (!tanggal) {
    alert('Silakan pilih tanggal terlebih dahulu.');
    return;
  }
  socket.emit('getHistoryData', { date: tanggal });
}

socket.on('historyDataResult', (res) => {
  renderHistoryRows(res && res.data ? res.data : [], res && res.averages ? res.averages : null);
});

function exportCSV() {
  const tanggal = document.getElementById('filter-date')?.value;
  const query = tanggal ? `?date=${encodeURIComponent(tanggal)}` : '';
  window.location.href = `/api/export${query}`;
}

// --- Inisialisasi ---
window.addEventListener('DOMContentLoaded', () => {
  chartTemp = createChart('chartTemp', 'Suhu Air (°C)', '#e67e22');
  chartPH = createChart('chartPH', 'Nilai pH', '#2980b9');
  chartEC = createChart('chartEC', 'Pekatan EC (mS/cm)', '#27ae60');

  const filterDateEl = document.getElementById('filter-date');
  if (filterDateEl && !filterDateEl.value) {
    filterDateEl.valueAsDate = new Date();
  }

  checkLoginState();
  loadCustomPhaseProfiles();
  loadNotifSettings();
  updateUnreadBadge();
  renderNotifHistory();
  toggleScheduleVolumeInputs();
  loadPhaseEditorForm();
  bindLivePhaseEditorListeners();
  renderCropPhaseState(currentPhaseState);
  applySidebarState();
});