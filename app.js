const socket = io();

// --- Konfigurasi & State Global ---
const LOGIN_FLAG_KEY = 'hydroponic_logged_in_v1';
const PHASE_PROFILES_STORAGE_KEY = 'hydroponic_custom_phase_profiles_v1';
const NOTIF_SETTINGS_KEY = 'hydroponic_notif_settings_v1';
const MAX_DATA_POINTS = 20;
const HISTORY_PAGE_SIZE = 200;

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

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

async function safeParseJson(res) {
  try {
    return await res.json();
  } catch (e) {
    return null;
  }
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
  phDriftMinSafe: 5.5,
  phDriftMaxSafe: 6.8,
  maxDosingVolume: 500
};

let lastSensorPayload = null;

let lastHistoryRows = [];
let historyState = {
  date: '',
  page: 1,
  pageSize: HISTORY_PAGE_SIZE,
  totalRows: 0,
  offset: 0,
  averages: null
};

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

// --- State Identifikasi Tanaman (QR + Soil Moisture + DHT via ESP-NOW -> MQTT) ---
let selectedPlantId = '';
let plantSensorCache = {};
let plantIdHistory = [];

// --- Login & Keamanan Akun ---
function checkLoginState() {
  const isLoggedIn = sessionStorage.getItem(LOGIN_FLAG_KEY) === 'true';
  const screen = document.getElementById('login-screen');
  if (screen) {
    screen.classList.toggle('hidden', isLoggedIn);
  }
}

async function handleLogin(event) {
  if (event && typeof event.preventDefault === 'function') {
    event.preventDefault();
  }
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
    const data = await safeParseJson(res);

    if (res.ok && data && data.ok) {
      sessionStorage.setItem(LOGIN_FLAG_KEY, 'true');
      checkLoginState();
      if (passwordEl) passwordEl.value = '';
      cekParameterQrDariUrl();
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
  return false;
}

function handleLogout() {
  sessionStorage.removeItem(LOGIN_FLAG_KEY);
  checkLoginState();
}

async function simpanKredensialAkun(event) {
  if (event && typeof event.preventDefault === 'function') {
    event.preventDefault();
  }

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
    const data = await safeParseJson(res);

    if (res.ok && data && data.ok) {
      if (logEl) {
        logEl.textContent = data.message || 'Username dan password berhasil diperbarui. Mengalihkan ke halaman login...';
      }
      triggerNotification('info', 'Keamanan Akun', 'Username dan password berhasil diperbarui.', 'info');
      const curPassEl = document.getElementById('set-current-password');
      const newPassEl = document.getElementById('set-new-password');
      const confPassEl = document.getElementById('set-confirm-password');
      if (curPassEl) curPassEl.value = '';
      if (newPassEl) newPassEl.value = '';
      if (confPassEl) confPassEl.value = '';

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
  } else if (tabId === 'slide6') {
    renderPlantNodesList();
    if (selectedPlantId) {
      renderPlantDetailCard(selectedPlantId);
    }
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
    const el = document.getElementById('notif-browser-enabled');
    if (el) el.checked = permission === 'granted';
    simpanPengaturanNotif();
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
        <strong>${escapeHtml(item.title)}</strong>
        <div class="control-desc">${escapeHtml(item.message)}</div>
      </div>
      <span class="notif-log-time">${escapeHtml(item.time)}</span>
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
        <div class="toast-title">${escapeHtml(title)}</div>
        <div class="toast-msg">${escapeHtml(msg)}</div>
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
          <div class="toast-title">${escapeHtml(title)}</div>
          <div class="toast-msg">${escapeHtml(message)}</div>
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

// --- Identifikasi Tanaman (QR Code + Soil Moisture + DHT via ESP-NOW -> MQTT) ---
function parseValidSoil(raw) {
  if (raw === undefined || raw === null || raw === '') return NaN;
  const num = Number(raw);
  return Number.isFinite(num) && num >= 0 && num <= 100 ? num : NaN;
}

function parseValidTemp(raw) {
  if (raw === undefined || raw === null || raw === '') return NaN;
  const num = Number(raw);
  return Number.isFinite(num) && num > -100 && num < 100 ? num : NaN;
}

function parseValidHum(raw) {
  if (raw === undefined || raw === null || raw === '') return NaN;
  const num = Number(raw);
  return Number.isFinite(num) && num >= 0 && num <= 100 ? num : NaN;
}

function parseServerTimestampToMs(rawTs) {
  if (typeof rawTs === 'number' && Number.isFinite(rawTs)) return rawTs;
  if (typeof rawTs !== 'string' || !rawTs.trim()) return NaN;
  const isoCandidate = rawTs.trim().replace(' ', 'T');
  const ms = Date.parse(isoCandidate);
  return Number.isFinite(ms) ? ms : NaN;
}

function normalizePlantPayload(payload) {
  if (!payload || typeof payload !== 'object') return null;
  const id = String(payload.id ?? payload.plantId ?? payload.kode ?? payload.code ?? '').trim();
  if (!id) return null;

  const rawSoil = payload.soilMoisture ?? payload.soil;
  const rawTemp = payload.suhuUdara ?? payload.suhu ?? payload.temp;
  const rawHum = payload.kelembapanUdara ?? payload.kelembapan ?? payload.humidity ?? payload.hum;
  const serverMs = parseServerTimestampToMs(payload.lastSeenAt ?? payload.timestamp);

  return {
    id,
    blok: String(payload.blok ?? payload.zone ?? 'Blok A - Jalur 1').trim() || 'Blok A - Jalur 1',
    soilMoisture: parseValidSoil(rawSoil),
    suhuUdara: parseValidTemp(rawTemp),
    kelembapanUdara: parseValidHum(rawHum),
    timestamp: payload.timestamp || payload.waktu || new Date().toLocaleTimeString('id-ID'),
    receivedAtMs: Number.isFinite(serverMs) ? Math.min(Date.now(), serverMs) : Date.now()
  };
}

function getNodeFreshnessStatus(receivedAtMs) {
  if (!receivedAtMs) {
    return { label: 'Menunggu Node', ageText: '-', level: 'idle' };
  }
  const ageSec = Math.max(0, Math.floor((Date.now() - Number(receivedAtMs)) / 1000));
  const ageText = ageSec < 60
    ? `${ageSec} dtk lalu`
    : `${Math.floor(ageSec / 60)} mnt ${ageSec % 60} dtk lalu`;

  if (ageSec <= 15) {
    return { label: 'Live (ESP-NOW)', ageText, level: 'live' };
  }
  if (ageSec <= 30) {
    return { label: 'Jeda / Delay', ageText, level: 'warn' };
  }
  return { label: 'Basi / Node Off', ageText, level: 'stale' };
}

function getSoilMoistureStatus(val) {
  const num = Number(val);
  if (!Number.isFinite(num)) return { text: 'Menunggu data', isAlert: false };
  if (num < 40) return { text: 'Kering (Perlu Siram)', isAlert: true };
  if (num > 80) return { text: 'Terlalu Basah', isAlert: true };
  return { text: 'Ideal / Lembap', isAlert: false };
}

function getPlantActionAdvice(plantId, data) {
  const prof = getActivePhaseProfile(currentPhaseState.phaseKey || 'VEGETATIF');
  const phaseInfo = `Fase ${prof.label} (${prof.hstRange} • Acuan pH ${prof.phGuide}, EC ${prof.ecGuide}).`;

  if (!plantId) {
    return 'Scan QR atau masukkan ID tanaman untuk melihat saran kondisi titik tanam.';
  }
  if (!data || !Number.isFinite(Number(data.soilMoisture))) {
    return `Menunggu data Soil Moisture & DHT untuk ${plantId}. ${phaseInfo}`;
  }

  const soil = Number(data.soilMoisture);
  const dhtErrNote = (!Number.isFinite(Number(data.suhuUdara)) || !Number.isFinite(Number(data.kelembapanUdara)))
    ? ' Catatan: sensor DHT22 sedang bermasalah/NaN pada node, periksa kabel GPIO4/VCC.'
    : '';

  if (soil < 40) {
    return `Media ${plantId} terdeteksi kering (${soil.toFixed(1)}%). Periksa aliran/drip ke titik tanam; ${phaseInfo}${dhtErrNote}`;
  }
  if (soil > 80) {
    return `Media ${plantId} terlalu basah (${soil.toFixed(1)}%). Cek drainase media/cocopeat agar akar tidak jenuh air; ${phaseInfo}${dhtErrNote}`;
  }
  return `Kelembapan media ${plantId} dalam rentang ideal (${soil.toFixed(1)}%). ${phaseInfo}${dhtErrNote}`;
}

function findCachedPlant(plantId) {
  if (!plantId) return null;
  if (plantSensorCache[plantId]) return plantSensorCache[plantId];
  const target = String(plantId).toUpperCase();
  const matchedKey = Object.keys(plantSensorCache).find(k => k.toUpperCase() === target);
  return matchedKey ? plantSensorCache[matchedKey] : null;
}

function getAllUniqueCachedPlants() {
  const seen = new Set();
  const list = [];

  Object.values(plantSensorCache).forEach((item) => {
    if (!item || !item.id) return;
    const upper = String(item.id).toUpperCase();
    if (seen.has(upper)) return;
    seen.add(upper);
    list.push(item);
  });

  return list.sort((a, b) => String(a.id).localeCompare(String(b.id), undefined, { numeric: true }));
}

function renderPlantNodesList() {
  const listEl = document.getElementById('plant-nodes-list');
  if (!listEl) return;

  const nodes = getAllUniqueCachedPlants();
  if (nodes.length === 0) {
    listEl.innerHTML = `<div class="notif-log-item"><span>Belum ada node tanaman terdeteksi (contoh: MLN-A01, MLN-A02).</span><span class="notif-log-time">-</span></div>`;
    return;
  }

  listEl.innerHTML = nodes.map((node) => {
    const isActive = Boolean(selectedPlantId && String(selectedPlantId).toUpperCase() === String(node.id).toUpperCase());
    const soilText = Number.isFinite(Number(node.soilMoisture)) ? `${Number(node.soilMoisture).toFixed(1)}%` : '-';
    const tempText = Number.isFinite(Number(node.suhuUdara)) ? `${Number(node.suhuUdara).toFixed(1)}°C` : 'DHT ERR';
    const humText = Number.isFinite(Number(node.kelembapanUdara)) ? `${Number(node.kelembapanUdara).toFixed(1)}%` : 'DHT ERR';
    const st = getSoilMoistureStatus(node.soilMoisture);
    const fresh = getNodeFreshnessStatus(node.receivedAtMs);
    const freshCls = fresh.level === 'live'
      ? 'param-status-normal'
      : (fresh.level === 'warn' || fresh.level === 'stale' ? 'param-status-alert' : '');

    return `
      <div class="notif-log-item" style="cursor:pointer; ${isActive ? 'background: var(--accent-soft); border-radius: 8px;' : ''}" onclick="pilihDariRiwayatTanaman('${escapeHtml(node.id)}', '${escapeHtml(node.blok)}')">
        <div>
          <strong>${escapeHtml(node.id)}</strong>${isActive ? ' <span class="param-status-normal">(Aktif)</span>' : ''}
          <span class="control-desc">(${escapeHtml(node.blok)})</span>
          <div class="control-desc">Soil: <strong>${escapeHtml(soilText)}</strong> (${escapeHtml(st.text)}) • DHT: ${escapeHtml(tempText)} / ${escapeHtml(humText)}</div>
        </div>
        <div style="text-align:right;">
          <div class="${freshCls}" style="font-size:11.5px;">${escapeHtml(fresh.label)}</div>
          <span class="notif-log-time">${escapeHtml(fresh.ageText)}</span>
        </div>
      </div>
    `;
  }).join('');
}

function upsertPlantIdHistory(entry) {
  if (!entry || !entry.code) return;
  plantIdHistory = plantIdHistory.filter(
    item => String(item.code).toUpperCase() !== String(entry.code).toUpperCase()
  );
  plantIdHistory.unshift(entry);
  if (plantIdHistory.length > 30) plantIdHistory.pop();
  renderPlantIdHistory();
}

function updatePlantFreshnessBadge(data) {
  const freshEl = document.getElementById('plant-node-freshness');
  if (!freshEl) return;

  const status = getNodeFreshnessStatus(data && data.receivedAtMs);
  freshEl.textContent = data && data.receivedAtMs
    ? `${status.label} (${status.ageText})`
    : status.label;

  if (status.level === 'live') {
    freshEl.className = 'param-status-normal';
  } else if (status.level === 'warn' || status.level === 'stale') {
    freshEl.className = 'param-status-alert';
  } else {
    freshEl.className = '';
  }
}

function renderPlantDetailCard(plantId, fallbackZone = '-') {
  const data = findCachedPlant(plantId);
  const selectedZone = document.getElementById('plant-zone-select')?.value || '';
  const setText = (id, val) => {
    const el = document.getElementById(id);
    if (el) el.textContent = val;
  };

  setText('plant-detail-code', plantId || '-');

  const resolvedZone = (data && data.blok) ? data.blok : (fallbackZone || '-');
  const zoneMismatch = Boolean(
    data && data.blok && selectedZone &&
    String(data.blok).trim().toLowerCase() !== String(selectedZone).trim().toLowerCase()
  );
  setText('plant-detail-zone', zoneMismatch ? `${resolvedZone} (Pilihan: ${selectedZone})` : resolvedZone);

  const soilEl = document.getElementById('plant-soil-moisture');
  const soilStatusEl = document.getElementById('plant-soil-status');
  const dhtTempEl = document.getElementById('plant-dht-temp');
  const dhtHumEl = document.getElementById('plant-dht-hum');
  const updatedEl = document.getElementById('plant-detail-time');
  const summaryEl = document.getElementById('plant-detail-summary');
  const adviceEl = document.getElementById('plant-dosing-context');

  updatePlantFreshnessBadge(data);

  if (!data) {
    if (soilEl) soilEl.textContent = '- %';
    if (soilStatusEl) {
      soilStatusEl.textContent = 'Menunggu data';
      soilStatusEl.className = '';
    }
    if (dhtTempEl) dhtTempEl.textContent = '- °C';
    if (dhtHumEl) dhtHumEl.textContent = '- % RH';
    if (updatedEl) updatedEl.textContent = '-';
    if (summaryEl) {
      summaryEl.textContent = plantId
        ? `ID "${plantId}" dipilih. Menunggu data live Soil Moisture & DHT dari node via ESP-NOW & MQTT.`
        : 'Scan QR code pada alat atau masukkan ID tanaman untuk melihat data Soil Moisture & DHT.';
    }
    if (adviceEl) {
      adviceEl.textContent = getPlantActionAdvice(plantId, null);
    }
    return;
  }

  const hasSoil = Number.isFinite(Number(data.soilMoisture));
  const hasTemp = Number.isFinite(Number(data.suhuUdara));
  const hasHum = Number.isFinite(Number(data.kelembapanUdara));

  const st = getSoilMoistureStatus(data.soilMoisture);
  if (soilEl) {
    soilEl.textContent = hasSoil ? `${Number(data.soilMoisture).toFixed(1)} %` : '- %';
  }
  if (soilStatusEl) {
    soilStatusEl.textContent = st.text;
    soilStatusEl.className = st.isAlert ? 'param-status-alert' : 'param-status-normal';
  }
  if (dhtTempEl) {
    dhtTempEl.textContent = hasTemp ? `${Number(data.suhuUdara).toFixed(1)} °C` : 'DHT ERR';
  }
  if (dhtHumEl) {
    dhtHumEl.textContent = hasHum ? `${Number(data.kelembapanUdara).toFixed(1)} % RH` : 'DHT ERR';
  }
  if (updatedEl) {
    updatedEl.textContent = data.timestamp || '-';
  }
  if (summaryEl) {
    const tempSummary = hasTemp ? `${Number(data.suhuUdara).toFixed(1)} °C` : 'DHT ERR';
    const humSummary = hasHum ? `${Number(data.kelembapanUdara).toFixed(1)} % RH` : 'DHT ERR';
    summaryEl.textContent = `Tanaman ${plantId} (${resolvedZone}): Soil Moisture ${soilEl?.textContent} (${st.text}), Suhu Udara ${tempSummary}, Kelembapan Udara ${humSummary}.`;
  }
  if (adviceEl) {
    adviceEl.textContent = getPlantActionAdvice(plantId, data);
  }
}

function renderPlantIdHistory() {
  const listEl = document.getElementById('plant-id-history-list');
  if (!listEl) return;

  if (plantIdHistory.length === 0) {
    listEl.innerHTML = `<div class="notif-log-item"><span>Belum ada data identifikasi.</span><span class="notif-log-time">-</span></div>`;
    return;
  }

  listEl.innerHTML = plantIdHistory.map((item) => `
    <div class="notif-log-item" style="cursor:pointer;" onclick="pilihDariRiwayatTanaman('${escapeHtml(item.code)}', '${escapeHtml(item.zone)}')">
      <div>
        <strong>${escapeHtml(item.code)}</strong> <span class="control-desc">(${escapeHtml(item.zone)})</span>
        <div class="control-desc">Soil: ${escapeHtml(item.soilText)} (${escapeHtml(item.soilStatus || '-')}) • DHT: ${escapeHtml(item.tempText)} / ${escapeHtml(item.humText)}</div>
      </div>
      <span class="notif-log-time">${escapeHtml(item.time)}</span>
    </div>
  `).join('');
}

function pilihDariRiwayatTanaman(code, zone) {
  const codeInput = document.getElementById('plant-code-input');
  const zoneSelect = document.getElementById('plant-zone-select');
  if (codeInput) codeInput.value = code;
  if (zoneSelect && zone) {
    const optionExists = Array.from(zoneSelect.options).some(opt => opt.value.toLowerCase() === String(zone).toLowerCase());
    if (!optionExists) {
      const opt = document.createElement('option');
      opt.value = zone;
      opt.textContent = zone;
      zoneSelect.appendChild(opt);
    }
    zoneSelect.value = zone;
  }
  selectedPlantId = code;
  renderPlantDetailCard(code, zone);
  renderPlantNodesList();
  socket.emit('getPlantSensorData', { id: code });
}

function identifikasikanTanaman() {
  const codeInput = document.getElementById('plant-code-input');
  const zoneSelect = document.getElementById('plant-zone-select');
  const logEl = document.getElementById('plant-id-status-log');

  const code = (codeInput?.value || '').trim();
  const zone = zoneSelect?.value || 'Blok A - Jalur 1';

  if (!code) {
    if (logEl) logEl.textContent = 'Status Identifikasi: Kode QR / ID tanaman masih kosong.';
    return;
  }

  selectedPlantId = code;
  renderPlantDetailCard(code, zone);
  renderPlantNodesList();

  const nowStr = new Date().toLocaleTimeString('id-ID');
  const cached = findCachedPlant(code) || {};
  const st = getSoilMoistureStatus(cached.soilMoisture);
  const soilText = Number.isFinite(Number(cached.soilMoisture)) ? `${Number(cached.soilMoisture).toFixed(1)}%` : '-';
  const tempText = Number.isFinite(Number(cached.suhuUdara)) ? `${Number(cached.suhuUdara).toFixed(1)}°C` : 'DHT ERR';
  const humText = Number.isFinite(Number(cached.kelembapanUdara)) ? `${Number(cached.kelembapanUdara).toFixed(1)}%` : 'DHT ERR';

  if (logEl) {
    logEl.textContent = `Status Identifikasi: Tanaman "${code}" (${zone}) aktif dipantau (${nowStr}).`;
  }

  upsertPlantIdHistory({
    code,
    zone: cached.blok || zone,
    soilText,
    soilStatus: st.text,
    tempText,
    humText,
    time: cached.timestamp || nowStr
  });

  socket.emit('getPlantSensorData', { id: code });
  triggerNotification('info', 'Identifikasi Tanaman', `Tanaman ${code} (${zone}) dipilih.`, 'info');
}

function bersihkanFormIdentifikasi() {
  const codeInput = document.getElementById('plant-code-input');
  const logEl = document.getElementById('plant-id-status-log');
  selectedPlantId = '';
  if (codeInput) {
    codeInput.value = '';
    codeInput.focus();
  }
  renderPlantDetailCard('', '-');
  renderPlantNodesList();
  if (logEl) {
    logEl.textContent = 'Status Identifikasi: Form dibersihkan.';
  }
}

function cekParameterQrDariUrl() {
  const params = new URLSearchParams(window.location.search);
  const tab = (params.get('tab') || '').toLowerCase();
  const plantId = (params.get('id') || params.get('qr') || params.get('kode') || params.get('code') || '').trim();
  const blok = (params.get('blok') || params.get('zone') || '').trim();

  if (tab === 'identifikasi' || plantId) {
    const btnIdentifikasi = document.querySelector('.tab-btn[data-tab="slide6"]');
    openTab('slide6', btnIdentifikasi, 'Identifikasi Tanaman');

    const codeInput = document.getElementById('plant-code-input');
    const zoneSelect = document.getElementById('plant-zone-select');

    if (plantId && codeInput) codeInput.value = plantId;
    if (blok && zoneSelect) {
      const optionExists = Array.from(zoneSelect.options).some(opt => opt.value.toLowerCase() === blok.toLowerCase());
      if (!optionExists) {
        const opt = document.createElement('option');
        opt.value = blok;
        opt.textContent = blok;
        zoneSelect.appendChild(opt);
      }
      zoneSelect.value = blok;
    }
    if (plantId) {
      identifikasikanTanaman();
    }
  }
}

socket.on('plantSensorData', (payload) => {
  const normalized = normalizePlantPayload(payload);
  if (!normalized) return;

  const existing = findCachedPlant(normalized.id);
  const merged = {
    id: normalized.id,
    blok: payload.blok || payload.zone || (existing && existing.blok) || 'Blok A - Jalur 1',
    soilMoisture: Number.isFinite(normalized.soilMoisture) ? normalized.soilMoisture : (existing ? existing.soilMoisture : NaN),
    suhuUdara: Number.isFinite(normalized.suhuUdara) ? normalized.suhuUdara : (existing ? existing.suhuUdara : NaN),
    kelembapanUdara: Number.isFinite(normalized.kelembapanUdara) ? normalized.kelembapanUdara : (existing ? existing.kelembapanUdara : NaN),
    timestamp: normalized.timestamp,
    receivedAtMs: normalized.receivedAtMs
  };

  plantSensorCache[merged.id] = merged;
  plantSensorCache[merged.id.toUpperCase()] = merged;

  renderPlantNodesList();

  const isSelected = selectedPlantId && selectedPlantId.toUpperCase() === merged.id.toUpperCase();
  if (isSelected) {
    const activeCode = selectedPlantId || merged.id;
    renderPlantDetailCard(activeCode, merged.blok);

    const st = getSoilMoistureStatus(merged.soilMoisture);
    upsertPlantIdHistory({
      code: activeCode,
      zone: merged.blok,
      soilText: Number.isFinite(Number(merged.soilMoisture)) ? `${Number(merged.soilMoisture).toFixed(1)}%` : '-',
      soilStatus: st.text,
      tempText: Number.isFinite(Number(merged.suhuUdara)) ? `${Number(merged.suhuUdara).toFixed(1)}°C` : 'DHT ERR',
      humText: Number.isFinite(Number(merged.kelembapanUdara)) ? `${Number(merged.kelembapanUdara).toFixed(1)}%` : 'DHT ERR',
      time: merged.timestamp
    });
  }
});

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

  const setVal = (id, val) => {
    const el = document.getElementById(id);
    if (el) el.value = val;
  };

  setVal('set-phase-ph-min', prof.phMin ?? 5.5);
  setVal('set-phase-ph-max', prof.phMax ?? 6.5);
  setVal('set-phase-ec-min', prof.ecMin ?? 1.5);
  setVal('set-phase-ec-max', prof.ecMax ?? 2.2);
  setVal('set-phase-temp-min', prof.tempMin ?? 22);
  setVal('set-phase-temp-max', prof.tempMax ?? 29);
  setVal('set-phase-hst-range', prof.hstRange || '');
  setVal('set-phase-summary', prof.summary || '');
}

function applyPhaseEditorChanges(persistToStorage = true) {
  const targetEl = document.getElementById('set-phase-target');
  if (!targetEl) return;
  const key = targetEl.value;
  const base = getActivePhaseProfile(key);

  const phMinRaw = parseFloat(document.getElementById('set-phase-ph-min')?.value);
  const phMaxRaw = parseFloat(document.getElementById('set-phase-ph-max')?.value);
  const ecMinRaw = parseFloat(document.getElementById('set-phase-ec-min')?.value);
  const ecMaxRaw = parseFloat(document.getElementById('set-phase-ec-max')?.value);
  const tempMinRaw = parseFloat(document.getElementById('set-phase-temp-min')?.value);
  const tempMaxRaw = parseFloat(document.getElementById('set-phase-temp-max')?.value);
  const hstRangeVal = (document.getElementById('set-phase-hst-range')?.value || '').trim();
  const summaryVal = (document.getElementById('set-phase-summary')?.value || '').trim();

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
  const setText = (id, val) => {
    const el = document.getElementById(id);
    if (el) el.textContent = val;
  };
  setText('phase-summary-text', prof.summary);
  setText('phase-hst-range', prof.hstRange);
  setText('phase-ph-guide', prof.phGuide);
  setText('phase-ec-guide', prof.ecGuide);
  setText('phase-temp-guide', prof.tempGuide);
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

  if (selectedPlantId) {
    renderPlantDetailCard(selectedPlantId);
  }
}

function simpanFaseTanaman() {
  const phaseKey = document.getElementById('phase-select')?.value || 'VEGETATIF';
  const hss = Number(document.getElementById('phase-hss-input')?.value || 0);
  const hst = Number(document.getElementById('phase-hst-input')?.value || 0);
  const notes = (document.getElementById('phase-notes-input')?.value || '').trim();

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
    phDriftMinSafe: Number(settings.phDriftMinSafe ?? 5.5),
    phDriftMaxSafe: Number(settings.phDriftMaxSafe ?? 6.8),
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
  setVal('set-drift-min', activeThresholds.phDriftMinSafe);
  setVal('set-drift-max', activeThresholds.phDriftMaxSafe);
  setVal('set-max-vol', activeThresholds.maxDosingVolume);
  setVal('set-device-id', settings.deviceId || 'ESP32-MELON-01');
  setVal('set-farm-location', settings.farmLocation || 'Kebun Mitra Cocopeat');
  setVal('set-pump-note', settings.pumpEnclosureNote || '');
  setVal('set-calib-note', settings.calibrationNote || '');
  setText('settings-updated-at', settings.updatedAt || '-');

  loadPhaseEditorForm();

  const driftDetail = document.getElementById('drift-lock-detail');
  if (driftDetail) {
    driftDetail.textContent = `Rentang aman pH: ${activeThresholds.phDriftMinSafe} – ${activeThresholds.phDriftMaxSafe}. Dosing pH Up/Down akan terkunci otomatis jika pH melewati batas aman.`;
  }

  if (lastSensorPayload) {
    const remainingIssues = collectSensorOutOfRangeAlerts(lastSensorPayload);
    if (remainingIssues.length === 0) {
      lastSensorAlertKey = '';
      tutupInlineNotif();
    }
  }

  if (lastHistoryRows.length > 0) {
    renderHistoryRows(lastHistoryRows, historyState.averages, historyState.offset);
  }
}

function simpanPengaturanSistem() {
  applyPhaseEditorChanges(true);

  const payload = {
    tempMin: Number(document.getElementById('set-temp-min')?.value),
    tempMax: Number(document.getElementById('set-temp-max')?.value),
    phMin: Number(document.getElementById('set-ph-min')?.value),
    phMax: Number(document.getElementById('set-ph-max')?.value),
    ecMin: Number(document.getElementById('set-ec-min')?.value),
    ecMax: Number(document.getElementById('set-ec-max')?.value),
    phDriftMinSafe: Number(document.getElementById('set-drift-min')?.value),
    phDriftMaxSafe: Number(document.getElementById('set-drift-max')?.value),
    maxDosingVolume: Number(document.getElementById('set-max-vol')?.value),
    deviceId: (document.getElementById('set-device-id')?.value || '').trim(),
    farmLocation: (document.getElementById('set-farm-location')?.value || '').trim(),
    pumpEnclosureNote: (document.getElementById('set-pump-note')?.value || '').trim(),
    calibrationNote: (document.getElementById('set-calib-note')?.value || '').trim(),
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
  if (!chart || !Number.isFinite(Number(value))) return;
  chart.data.labels.push(label);
  chart.data.datasets[0].data.push(Number(value));
  if (chart.data.labels.length > MAX_DATA_POINTS) {
    chart.data.labels.shift();
    chart.data.datasets[0].data.shift();
  }
  chart.update();
}

function collectSensorOutOfRangeAlerts(data) {
  if (!data || typeof data !== 'object') return [];
  const alerts = [];
  if (Number.isFinite(Number(data.suhuAir)) && (Number(data.suhuAir) < activeThresholds.tempMin || Number(data.suhuAir) > activeThresholds.tempMax)) {
    alerts.push(`Suhu Air ${Number(data.suhuAir)}°C (target ${activeThresholds.tempMin}–${activeThresholds.tempMax}°C)`);
  }
  if (Number.isFinite(Number(data.ph)) && (Number(data.ph) < activeThresholds.phMin || Number(data.ph) > activeThresholds.phMax)) {
    alerts.push(`pH ${Number(data.ph)} (target ${activeThresholds.phMin}–${activeThresholds.phMax})`);
  }
  if (Number.isFinite(Number(data.ec)) && (Number(data.ec) < activeThresholds.ecMin || Number(data.ec) > activeThresholds.ecMax)) {
    alerts.push(`EC ${Number(data.ec)} mS/cm (target ${activeThresholds.ecMin}–${activeThresholds.ecMax} mS/cm)`);
  }
  return alerts;
}

function periksaAmbangBatasSensor(data) {
  const alerts = collectSensorOutOfRangeAlerts(data);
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
  if (!data || typeof data !== 'object') return;
  lastSensorPayload = data;

  const tempEl = document.getElementById('val-temp');
  const phEl = document.getElementById('val-ph');
  const ecEl = document.getElementById('val-ec');
  const updEl = document.getElementById('last-update-time');

  if (tempEl && Number.isFinite(Number(data.suhuAir))) tempEl.textContent = `${Number(data.suhuAir)} °C`;
  if (phEl && Number.isFinite(Number(data.ph))) phEl.textContent = `${Number(data.ph)}`;
  if (ecEl && Number.isFinite(Number(data.ec))) ecEl.textContent = `${Number(data.ec)} mS/cm`;
  if (updEl && (data.tanggal || data.waktu)) updEl.textContent = `${data.tanggal || ''} ${data.waktu || ''}`.trim();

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

  const minSafe = Number.isFinite(Number(status.minSafe))
    ? Number(status.minSafe)
    : activeThresholds.phDriftMinSafe;
  const maxSafe = Number.isFinite(Number(status.maxSafe))
    ? Number(status.maxSafe)
    : activeThresholds.phDriftMaxSafe;

  activeThresholds.phDriftMinSafe = minSafe;
  activeThresholds.phDriftMaxSafe = maxSafe;

  if (detail) {
    detail.textContent = `Rentang aman pH: ${minSafe} – ${maxSafe}. Dosing pH Up/Down akan terkunci otomatis jika pH melewati batas aman.`;
  }

  const lastPhInfo = Number.isFinite(Number(status.lastPh)) ? `pH terakhir: ${Number(status.lastPh)} • ` : '';

  if (status.locked) {
    if (box) box.style.borderLeftColor = '#dc2626';
    if (badge) {
      badge.textContent = 'LOCKED (TERKUNCI)';
      badge.style.color = '#dc2626';
    }
    if (btnUnlock) btnUnlock.disabled = false;
    if (logEl) {
      logEl.textContent = `Status pH Drift Lock: TERKUNCI — ${status.reason || 'pH di luar batas aman'} (${lastPhInfo}${status.updatedAt || '-'}).`;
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
      logEl.textContent = `Status pH Drift Lock: Aman / Terbuka (${status.reason || 'Siap beroperasi'} • ${lastPhInfo}${status.updatedAt || '-'}).`;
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
    upper.includes('EVALUASI') ||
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
  const vol = Number(document.getElementById(inputMap[pompa])?.value);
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
  const volA = Number(document.getElementById('vol-a')?.value);
  const volB = Number(document.getElementById('vol-b')?.value);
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
  const jam = document.getElementById('sch-jam')?.value;
  const pompa = document.getElementById('sch-pompa')?.value;

  if (!jam) {
    alert('Pilih jam jadwal terlebih dahulu.');
    return;
  }

  if (pompa === 'AB') {
    const volumeA = Number(document.getElementById('sch-vol-a')?.value);
    const volumeB = Number(document.getElementById('sch-vol-b')?.value);
    if (!Number.isFinite(volumeA) || !Number.isFinite(volumeB) || volumeA <= 0 || volumeB <= 0 || volumeA > maxVol || volumeB > maxVol) {
      alert(`Volume Nutrisi A dan B harus antara 1 hingga ${maxVol} mL.`);
      return;
    }
    socket.emit('addSchedule', { jam, pompa, volumeA, volumeB });
  } else {
    const volume = Number(document.getElementById('sch-vol')?.value);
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
        <td><strong>${escapeHtml(sch.jam)}</strong></td>
        <td>${escapeHtml(formatPumpLabel(sch.pompa))}</td>
        <td>${escapeHtml(volText)}</td>
        <td>
          <label class="switch" style="transform: scale(0.85);">
            <input type="checkbox" ${sch.enabled ? 'checked' : ''} onchange="toggleJadwal(${Number(sch.id)}, this.checked)">
            <span class="slider"></span>
          </label>
          <span style="font-size: 12px; font-weight: 600; margin-left: 4px;">${sch.enabled ? 'Aktif' : 'Nonaktif'}</span>
        </td>
        <td>${escapeHtml(sch.lastTriggeredDate || '-')}</td>
        <td><button class="btn-del" onclick="hapusJadwal(${Number(sch.id)})">Hapus</button></td>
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

// --- Riwayat Data, Rata-Rata Parameter, Pagination & Export CSV ---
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

  if (serverAverages && typeof serverAverages === 'object') {
    if (avgTempEl) {
      avgTempEl.textContent = serverAverages.suhuAir !== null && serverAverages.suhuAir !== undefined
        ? `${Number(serverAverages.suhuAir).toFixed(2)} °C`
        : '- °C';
    }
    if (avgPhEl) {
      avgPhEl.textContent = serverAverages.ph !== null && serverAverages.ph !== undefined
        ? Number(serverAverages.ph).toFixed(2)
        : '-';
    }
    if (avgEcEl) {
      avgEcEl.textContent = serverAverages.ec !== null && serverAverages.ec !== undefined
        ? `${Number(serverAverages.ec).toFixed(2)} mS/cm`
        : '- mS/cm';
    }
    return;
  }

  if (!Array.isArray(rows) || rows.length === 0) {
    if (avgTempEl) avgTempEl.textContent = '- °C';
    if (avgPhEl) avgPhEl.textContent = '-';
    if (avgEcEl) avgEcEl.textContent = '- mS/cm';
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

function updateHistoryPaginationUI() {
  const infoEl = document.getElementById('history-page-info');
  const prevBtn = document.getElementById('btn-history-prev');
  const nextBtn = document.getElementById('btn-history-next');

  const totalRows = historyState.totalRows || 0;
  const pageSize = historyState.pageSize || HISTORY_PAGE_SIZE;
  const currentPage = historyState.page || 1;
  const totalPages = Math.max(1, Math.ceil(totalRows / pageSize));

  if (infoEl) {
    if (totalRows === 0) {
      infoEl.textContent = 'Menampilkan 0 data';
    } else {
      const startNum = (currentPage - 1) * pageSize + 1;
      const endNum = Math.min(totalRows, startNum + lastHistoryRows.length - 1);
      infoEl.textContent = `Menampilkan ${startNum}–${endNum} dari ${totalRows} data (Hal ${currentPage}/${totalPages})`;
    }
  }

  if (prevBtn) prevBtn.disabled = currentPage <= 1 || totalRows === 0;
  if (nextBtn) nextBtn.disabled = currentPage >= totalPages || totalRows === 0;
}

function renderHistoryRows(rows, serverAverages = null, startOffset = 0) {
  const tbody = document.getElementById('history-tbody');
  lastHistoryRows = Array.isArray(rows) ? rows : [];
  updateHistoryAverages(lastHistoryRows, serverAverages);
  updateHistoryPaginationUI();

  if (!tbody) return;
  tbody.innerHTML = '';

  if (lastHistoryRows.length === 0) {
    const tr = document.createElement('tr');
    const td = document.createElement('td');
    td.colSpan = 7;
    td.textContent = 'Tidak ada data pada tanggal tersebut.';
    tr.appendChild(td);
    tbody.appendChild(tr);
    return;
  }

  const fragment = document.createDocumentFragment();
  const baseNo = Number(startOffset) || 0;

  lastHistoryRows.forEach((row, index) => {
    const tr = document.createElement('tr');
    const st = getRowParameterStatus(row);

    const cells = [
      String(baseNo + index + 1),
      String(row.tanggal ?? ''),
      String(row.waktu ?? ''),
      String(row.suhuAir ?? ''),
      String(row.ph ?? ''),
      String(row.ec ?? ''),
      st.text
    ];

    cells.forEach((val, colIdx) => {
      const td = document.createElement('td');
      td.textContent = val;
      if (colIdx === 6) {
        td.className = st.isAlert ? 'param-status-alert' : 'param-status-normal';
      }
      tr.appendChild(td);
    });

    fragment.appendChild(tr);
  });

  tbody.appendChild(fragment);
}

function requestHistoryPage(tanggal, page = 1) {
  if (!tanggal) {
    alert('Silakan pilih tanggal terlebih dahulu.');
    return;
  }
  historyState.date = tanggal;
  historyState.page = page;
  socket.emit('getHistoryData', {
    date: tanggal,
    page,
    pageSize: HISTORY_PAGE_SIZE
  });
}

function cariRiwayat() {
  const tanggal = document.getElementById('filter-date')?.value;
  requestHistoryPage(tanggal, 1);
}

function gantiHalamanRiwayat(delta) {
  const tanggal = historyState.date || document.getElementById('filter-date')?.value;
  if (!tanggal) return;
  const nextPage = Math.max(1, (historyState.page || 1) + delta);
  requestHistoryPage(tanggal, nextPage);
}

socket.on('historyDataResult', (res) => {
  historyState = {
    date: historyState.date || (document.getElementById('filter-date')?.value || ''),
    page: Number(res && res.page) || 1,
    pageSize: Number(res && res.pageSize) || HISTORY_PAGE_SIZE,
    totalRows: Number(res && res.totalRows) || 0,
    offset: Number(res && res.offset) || 0,
    averages: res && res.averages ? res.averages : null
  };
  renderHistoryRows(
    res && res.data ? res.data : [],
    historyState.averages,
    historyState.offset
  );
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
  renderPlantIdHistory();
  renderPlantNodesList();
  applySidebarState();
  cekParameterQrDariUrl();

  setInterval(() => {
    renderPlantNodesList();
    if (selectedPlantId) {
      updatePlantFreshnessBadge(findCachedPlant(selectedPlantId));
    }
  }, 5000);
});
