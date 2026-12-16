if (!process.env.TZ) {
  process.env.TZ = 'Asia/Jakarta';
}

const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const mqtt = require('mqtt');
const sqlite3 = require('sqlite3').verbose();
const path = require('path');
const crypto = require('crypto');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

// Middleware & Static Files (index.html berada di folder 'public') + Anti-cache untuk HTML
app.use(
  express.static(path.join(__dirname, 'public'), {
    setHeaders: (res, filePath) => {
      if (filePath.endsWith('.html')) {
        res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
        res.setHeader('Pragma', 'no-cache');
        res.setHeader('Expires', '0');
      } else {
        res.setHeader('Cache-Control', 'no-cache, must-revalidate');
      }
    }
  })
);
app.use(express.json());

function getLocalDateParts(dateObj = new Date()) {
  const year = dateObj.getFullYear();
  const month = String(dateObj.getMonth() + 1).padStart(2, '0');
  const day = String(dateObj.getDate()).padStart(2, '0');
  const hours = String(dateObj.getHours()).padStart(2, '0');
  const minutes = String(dateObj.getMinutes()).padStart(2, '0');
  const seconds = String(dateObj.getSeconds()).padStart(2, '0');
  return {
    tanggal: `${year}-${month}-${day}`,
    waktu: `${hours}:${minutes}:${seconds}`,
    jamMenit: `${hours}:${minutes}`
  };
}

function isValidNumber(val) {
  return typeof val === 'number' && Number.isFinite(val);
}

// Normalisasi payload sensor utama agar mendukung skema utama maupun alternatif (suhu / ph_soil / ec_soil)
function parseSensorPayload(rawData) {
  if (!rawData || typeof rawData !== 'object') return null;

  const rawTemp = rawData.suhuAir !== undefined ? rawData.suhuAir : rawData.suhu;
  const rawPh = rawData.ph !== undefined ? rawData.ph : rawData.ph_soil;

  let rawEc = rawData.ec !== undefined ? rawData.ec : rawData.ec_soil;
  let ecNum = Number(rawEc);
  if (Number.isFinite(ecNum) && rawData.ec === undefined && rawData.ec_soil !== undefined && ecNum > 20) {
    ecNum = Math.round((ecNum / 1000) * 1000) / 1000;
  }

  const suhuAir = Number(rawTemp);
  const ph = Number(rawPh);
  const ec = ecNum;

  if (!isValidNumber(suhuAir) || !isValidNumber(ph) || !isValidNumber(ec)) {
    return null;
  }

  return { suhuAir, ph, ec };
}

// Normalisasi payload sensor identifikasi tanaman (Soil Moisture + DHT suhu & kelembapan udara)
function parsePlantSensorPayload(rawData) {
  if (!rawData || typeof rawData !== 'object') return null;

  const rawId = rawData.id ?? rawData.plantId ?? rawData.kode ?? rawData.code;
  const id = typeof rawId === 'string' || typeof rawId === 'number'
    ? String(rawId).trim().slice(0, 60)
    : '';
  if (!id) return null;

  const rawBlok = rawData.blok ?? rawData.zone ?? rawData.lokasi ?? 'Blok A - Jalur 1';
  const blok = typeof rawBlok === 'string' && rawBlok.trim()
    ? rawBlok.trim().slice(0, 80)
    : 'Blok A - Jalur 1';

  const rawSoil = rawData.soilMoisture ?? rawData.soil ?? rawData.kelembapanTanah ?? rawData.moisture;
  const rawTemp = rawData.suhuUdara ?? rawData.tempUdara ?? rawData.dhtTemp ?? rawData.temperature ?? rawData.suhu;
  const rawHum = rawData.kelembapanUdara ?? rawData.humUdara ?? rawData.dhtHum ?? rawData.humidity ?? rawData.kelembapan;

  const soilMoisture = rawSoil !== undefined && rawSoil !== null && rawSoil !== '' ? Number(rawSoil) : NaN;
  const suhuUdara = rawTemp !== undefined && rawTemp !== null && rawTemp !== '' ? Number(rawTemp) : NaN;
  const kelembapanUdara = rawHum !== undefined && rawHum !== null && rawHum !== '' ? Number(rawHum) : NaN;

  const hasAnySensor =
    isValidNumber(soilMoisture) ||
    isValidNumber(suhuUdara) ||
    isValidNumber(kelembapanUdara);

  if (!hasAnySensor) {
    return null;
  }

  return {
    id,
    blok,
    soilMoisture: isValidNumber(soilMoisture) ? soilMoisture : null,
    suhuUdara: isValidNumber(suhuUdara) ? suhuUdara : null,
    kelembapanUdara: isValidNumber(kelembapanUdara) ? kelembapanUdara : null
  };
}

// --- Referensi Fase Tanaman Melon ---
const CROP_PHASE_PROFILES = {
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
    phGuide: '5.8 – 6.5',
    ecGuide: '0.8 – 1.4 mS/cm',
    tempGuide: '22 – 28 °C',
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
    phGuide: '5.5 – 6.5',
    ecGuide: '1.5 – 2.2 mS/cm',
    tempGuide: '22 – 29 °C',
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
    phGuide: '5.5 – 6.5',
    ecGuide: '2.0 – 2.6 mS/cm',
    tempGuide: '22 – 29 °C',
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
    phGuide: '5.8 – 6.8',
    ecGuide: '2.2 – 2.8 mS/cm',
    tempGuide: '22 – 30 °C',
    summary: 'Pembesaran buah dan peningkatan kualitas hasil; pantau EC, pH, serta jadwal dosing secara cermat.'
  }
};

function clonePhaseProfiles(src = CROP_PHASE_PROFILES) {
  return JSON.parse(JSON.stringify(src));
}

function sanitizePhaseProfiles(rawProfiles, prevProfiles = clonePhaseProfiles()) {
  const next = clonePhaseProfiles(prevProfiles);
  if (!rawProfiles || typeof rawProfiles !== 'object') return next;

  const num = (val, fallback, min, max, decimals = 2) => {
    const n = Number(val);
    if (!Number.isFinite(n)) return fallback;
    const clamped = Math.min(max, Math.max(min, n));
    const factor = Math.pow(10, decimals);
    return Math.round(clamped * factor) / factor;
  };

  Object.keys(CROP_PHASE_PROFILES).forEach((key) => {
    const base = next[key] || CROP_PHASE_PROFILES[key];
    const incoming = rawProfiles[key];
    if (!incoming || typeof incoming !== 'object') return;

    let phMin = num(incoming.phMin, base.phMin, 0, 14, 2);
    let phMax = num(incoming.phMax, base.phMax, 0, 14, 2);
    if (phMin > phMax) [phMin, phMax] = [phMax, phMin];

    let ecMin = num(incoming.ecMin, base.ecMin, 0, 15, 2);
    let ecMax = num(incoming.ecMax, base.ecMax, 0, 15, 2);
    if (ecMin > ecMax) [ecMin, ecMax] = [ecMax, ecMin];

    let tempMin = num(incoming.tempMin, base.tempMin, 0, 60, 1);
    let tempMax = num(incoming.tempMax, base.tempMax, 0, 60, 1);
    if (tempMin > tempMax) [tempMin, tempMax] = [tempMax, tempMin];

    const hstRange = typeof incoming.hstRange === 'string' && incoming.hstRange.trim()
      ? incoming.hstRange.trim().slice(0, 60)
      : base.hstRange;
    const summary = typeof incoming.summary === 'string' && incoming.summary.trim()
      ? incoming.summary.trim().slice(0, 260)
      : base.summary;

    next[key] = {
      ...base,
      key,
      phMin,
      phMax,
      ecMin,
      ecMax,
      tempMin,
      tempMax,
      hstRange,
      summary,
      phGuide: `${phMin} – ${phMax}`,
      ecGuide: `${ecMin} – ${ecMax} mS/cm`,
      tempGuide: `${tempMin} – ${tempMax} °C`
    };
  });

  return next;
}

// --- Konfigurasi Default Pengaturan Sistem (Tersinkronisasi dengan SQLite) ---
const DEFAULT_SYSTEM_SETTINGS = {
  tempMin: 20,
  tempMax: 30,
  phMin: 5.5,
  phMax: 6.8,
  ecMin: 1.0,
  ecMax: 3.0,
  phDriftMinSafe: 5.5,
  phDriftMaxSafe: 6.8,
  maxDosingVolume: 500,
  deviceId: 'ESP32-MELON-01',
  farmLocation: 'Kebun Mitra Cocopeat',
  pumpEnclosureNote: 'Pompa dipisah di box terpisah + konektor 6-pin GX16 (anti EMI/noise)',
  calibrationNote: 'pH & EC dikalibrasi berkala menggunakan larutan buffer & pH meter',
  phaseProfiles: clonePhaseProfiles(),
  updatedAt: '-'
};

let systemSettings = {
  ...DEFAULT_SYSTEM_SETTINGS,
  phaseProfiles: clonePhaseProfiles()
};

function sanitizeSystemSettings(raw = {}, prev = systemSettings) {
  const num = (val, fallback, min, max, decimals = 2) => {
    const n = Number(val);
    if (!Number.isFinite(n)) return fallback;
    const clamped = Math.min(max, Math.max(min, n));
    const factor = Math.pow(10, decimals);
    return Math.round(clamped * factor) / factor;
  };

  let tempMin = num(raw.tempMin, prev.tempMin, 0, 50, 1);
  let tempMax = num(raw.tempMax, prev.tempMax, 0, 60, 1);
  if (tempMin > tempMax) [tempMin, tempMax] = [tempMax, tempMin];

  let phMin = num(raw.phMin, prev.phMin, 0, 14, 2);
  let phMax = num(raw.phMax, prev.phMax, 0, 14, 2);
  if (phMin > phMax) [phMin, phMax] = [phMax, phMin];

  let ecMin = num(raw.ecMin, prev.ecMin, 0, 10, 2);
  let ecMax = num(raw.ecMax, prev.ecMax, 0, 15, 2);
  if (ecMin > ecMax) [ecMin, ecMax] = [ecMax, ecMin];

  let phDriftMinSafe = num(raw.phDriftMinSafe, prev.phDriftMinSafe, 0, 14, 2);
  let phDriftMaxSafe = num(raw.phDriftMaxSafe, prev.phDriftMaxSafe, 0, 14, 2);
  if (phDriftMinSafe > phDriftMaxSafe) [phDriftMinSafe, phDriftMaxSafe] = [phDriftMaxSafe, phDriftMinSafe];

  const maxDosingVolume = Math.round(num(raw.maxDosingVolume, prev.maxDosingVolume, 1, 500, 0));

  const str = (val, fallback, maxLen = 120) => {
    if (typeof val !== 'string') return fallback;
    return val.trim().slice(0, maxLen);
  };

  let parsedPhaseProfiles = prev.phaseProfiles || clonePhaseProfiles();
  if (typeof raw.phaseProfilesJson === 'string' && raw.phaseProfilesJson.trim()) {
    try {
      parsedPhaseProfiles = sanitizePhaseProfiles(JSON.parse(raw.phaseProfilesJson), parsedPhaseProfiles);
    } catch (e) {}
  }
  if (raw.phaseProfiles && typeof raw.phaseProfiles === 'object') {
    parsedPhaseProfiles = sanitizePhaseProfiles(raw.phaseProfiles, parsedPhaseProfiles);
  }

  return {
    tempMin,
    tempMax,
    phMin,
    phMax,
    ecMin,
    ecMax,
    phDriftMinSafe,
    phDriftMaxSafe,
    maxDosingVolume,
    deviceId: str(raw.deviceId, prev.deviceId, 60) || DEFAULT_SYSTEM_SETTINGS.deviceId,
    farmLocation: str(raw.farmLocation, prev.farmLocation, 100) || DEFAULT_SYSTEM_SETTINGS.farmLocation,
    pumpEnclosureNote: str(raw.pumpEnclosureNote, prev.pumpEnclosureNote, 180),
    calibrationNote: str(raw.calibrationNote, prev.calibrationNote, 180),
    phaseProfiles: parsedPhaseProfiles,
    updatedAt: prev.updatedAt || '-'
  };
}

function emitSystemSettings(target = io) {
  target.emit('systemSettingsStatus', {
    ...systemSettings,
    phaseProfiles: clonePhaseProfiles(systemSettings.phaseProfiles)
  });
}

let currentCropPhase = {
  phaseKey: 'VEGETATIF',
  hss: 20,
  hst: 15,
  notes: 'Pertumbuhan vegetatif awal pada media cocopeat.',
  updatedAt: '-'
};

function buildCropPhasePayload() {
  const activeProfiles = systemSettings.phaseProfiles || CROP_PHASE_PROFILES;
  const profile = activeProfiles[currentCropPhase.phaseKey] || activeProfiles.VEGETATIF;
  return {
    ...currentCropPhase,
    profile,
    availablePhases: Object.values(activeProfiles)
  };
}

function emitCropPhase(target = io) {
  target.emit('cropPhaseStatus', buildCropPhasePayload());
}

// --- Helper Hash Password (scrypt) ---
function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  const derived = crypto.scryptSync(String(password), salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

function verifyPassword(password, storedHash) {
  if (typeof storedHash !== 'string' || !storedHash.includes(':')) return false;
  const [salt, keyHex] = storedHash.split(':');
  if (!salt || !keyHex) return false;
  const derivedBuf = crypto.scryptSync(String(password), salt, 64);
  const keyBuf = Buffer.from(keyHex, 'hex');
  if (derivedBuf.length !== keyBuf.length) return false;
  return crypto.timingSafeEqual(derivedBuf, keyBuf);
}

const DEFAULT_LOGIN_USER = process.env.APP_LOGIN_USER || 'Bulanfarmdosing';
const DEFAULT_LOGIN_PASS = process.env.APP_LOGIN_PASS || 'admin12345';

let authAccount = {
  username: DEFAULT_LOGIN_USER,
  passwordHash: hashPassword(DEFAULT_LOGIN_PASS)
};

// Cache data sensor identifikasi tanaman terakhir per ID (disimpan dengan key asli & uppercase)
const plantSensorLatestCache = new Map();

function savePlantSensorCache(payload) {
  if (!payload || !payload.id) return;
  const normalized = {
    ...payload,
    lastSeenAt: typeof payload.lastSeenAt === 'number' ? payload.lastSeenAt : Date.now()
  };
  plantSensorLatestCache.set(normalized.id, normalized);
  plantSensorLatestCache.set(String(normalized.id).toUpperCase(), normalized);
}

function getPlantSensorCache(plantId) {
  if (!plantId) return null;
  return plantSensorLatestCache.get(plantId) || plantSensorLatestCache.get(String(plantId).toUpperCase()) || null;
}

function emitPlantSensorById(target, plantId) {
  const cleanId = String(plantId || '').trim();
  if (!cleanId) return;

  const cached = getPlantSensorCache(cleanId);
  if (cached) {
    target.emit('plantSensorData', {
      ...cached,
      id: cleanId,
      lastSeenAt: cached.lastSeenAt || Date.now()
    });
    return;
  }

  db.get(
    `SELECT plantId, blok, soilMoisture, suhuUdara, kelembapanUdara, tanggal, waktu
     FROM plant_sensor_logs
     WHERE UPPER(plantId) = UPPER(?)
     ORDER BY id DESC
     LIMIT 1`,
    [cleanId],
    (err, row) => {
      if (err) {
        console.error('Gagal mengambil data sensor tanaman dari SQLite:', err.message);
        return;
      }
      if (!row) return;

      const parsedTime = Date.parse(`${row.tanggal}T${row.waktu}`);
      const payload = {
        id: cleanId,
        blok: row.blok || 'Blok A - Jalur 1',
        soilMoisture: row.soilMoisture !== null && row.soilMoisture !== undefined ? Number(row.soilMoisture) : null,
        suhuUdara: row.suhuUdara !== null && row.suhuUdara !== undefined ? Number(row.suhuUdara) : null,
        kelembapanUdara: row.kelembapanUdara !== null && row.kelembapanUdara !== undefined ? Number(row.kelembapanUdara) : null,
        timestamp: `${row.tanggal} ${row.waktu}`,
        lastSeenAt: Number.isFinite(parsedTime) ? parsedTime : Date.now()
      };
      savePlantSensorCache(payload);
      target.emit('plantSensorData', payload);
    }
  );
}

// 1. Inisialisasi Database SQLite Lokal
const dbFile = path.join(__dirname, 'hydroponic.db');
const db = new sqlite3.Database(dbFile, (err) => {
  if (err) {
    console.error('Gagal terhubung ke database SQLite:', err.message);
    return;
  }

  console.log('Terhubung ke database SQLite lokal.');
  db.serialize(() => {
    db.run(`CREATE TABLE IF NOT EXISTS sensor_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      tanggal TEXT,
      waktu TEXT,
      suhuAir REAL,
      ph REAL,
      ec REAL
    )`, () => {
      db.run(`CREATE INDEX IF NOT EXISTS idx_sensor_logs_tanggal_waktu ON sensor_logs(tanggal, waktu)`);
    });

    db.run(`CREATE TABLE IF NOT EXISTS plant_sensor_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      plantId TEXT NOT NULL,
      blok TEXT DEFAULT '-',
      soilMoisture REAL,
      suhuUdara REAL,
      kelembapanUdara REAL,
      tanggal TEXT,
      waktu TEXT
    )`, () => {
      db.run(`CREATE INDEX IF NOT EXISTS idx_plant_sensor_logs_plant_id ON plant_sensor_logs(plantId, id)`);
    });

    db.run(`CREATE TABLE IF NOT EXISTS dosing_schedules (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      jam TEXT NOT NULL,
      pompa TEXT NOT NULL,
      volume INTEGER DEFAULT 0,
      volumeA INTEGER DEFAULT 0,
      volumeB INTEGER DEFAULT 0,
      enabled INTEGER DEFAULT 1,
      lastTriggeredDate TEXT DEFAULT NULL
    )`);

    db.run(`CREATE TABLE IF NOT EXISTS crop_phase (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      phaseKey TEXT NOT NULL,
      hss INTEGER DEFAULT 0,
      hst INTEGER DEFAULT 0,
      notes TEXT DEFAULT '',
      updatedAt TEXT DEFAULT ''
    )`, () => {
      db.get(`SELECT * FROM crop_phase WHERE id = 1`, [], (rowErr, row) => {
        if (rowErr) {
          console.error('Gagal membaca fase tanaman:', rowErr.message);
          return;
        }
        if (row) {
          currentCropPhase = {
            phaseKey: CROP_PHASE_PROFILES[row.phaseKey] ? row.phaseKey : 'VEGETATIF',
            hss: Number(row.hss) || 0,
            hst: Number(row.hst) || 0,
            notes: row.notes || '',
            updatedAt: row.updatedAt || '-'
          };
        } else {
          const { tanggal, waktu } = getLocalDateParts();
          const initStamp = `${tanggal} ${waktu}`;
          db.run(
            `INSERT INTO crop_phase (id, phaseKey, hss, hst, notes, updatedAt) VALUES (1, ?, ?, ?, ?, ?)`,
            [currentCropPhase.phaseKey, currentCropPhase.hss, currentCropPhase.hst, currentCropPhase.notes, initStamp],
            (insErr) => {
              if (!insErr) currentCropPhase.updatedAt = initStamp;
            }
          );
        }
      });
    });

    db.run(`CREATE TABLE IF NOT EXISTS system_settings (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      tempMin REAL,
      tempMax REAL,
      phMin REAL,
      phMax REAL,
      ecMin REAL,
      ecMax REAL,
      phDriftMinSafe REAL,
      phDriftMaxSafe REAL,
      maxDosingVolume INTEGER,
      deviceId TEXT,
      farmLocation TEXT,
      pumpEnclosureNote TEXT,
      calibrationNote TEXT,
      phaseProfilesJson TEXT,
      updatedAt TEXT
    )`, () => {
      db.run(`ALTER TABLE system_settings ADD COLUMN phaseProfilesJson TEXT`, () => {});

      db.get(`SELECT * FROM system_settings WHERE id = 1`, [], (sErr, row) => {
        if (sErr) {
          console.error('Gagal membaca pengaturan sistem:', sErr.message);
          return;
        }
        if (row) {
          systemSettings = sanitizeSystemSettings(row, {
            ...DEFAULT_SYSTEM_SETTINGS,
            phaseProfiles: clonePhaseProfiles(),
            updatedAt: row.updatedAt || '-'
          });
        } else {
          const { tanggal, waktu } = getLocalDateParts();
          const initStamp = `${tanggal} ${waktu}`;
          systemSettings = {
            ...DEFAULT_SYSTEM_SETTINGS,
            phaseProfiles: clonePhaseProfiles(),
            updatedAt: initStamp
          };
          db.run(
            `INSERT INTO system_settings (
              id, tempMin, tempMax, phMin, phMax, ecMin, ecMax,
              phDriftMinSafe, phDriftMaxSafe, maxDosingVolume,
              deviceId, farmLocation, pumpEnclosureNote, calibrationNote,
              phaseProfilesJson, updatedAt
            ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              systemSettings.tempMin, systemSettings.tempMax,
              systemSettings.phMin, systemSettings.phMax,
              systemSettings.ecMin, systemSettings.ecMax,
              systemSettings.phDriftMinSafe, systemSettings.phDriftMaxSafe,
              systemSettings.maxDosingVolume, systemSettings.deviceId,
              systemSettings.farmLocation, systemSettings.pumpEnclosureNote,
              systemSettings.calibrationNote, JSON.stringify(systemSettings.phaseProfiles),
              systemSettings.updatedAt
            ]
          );
        }
      });
    });

    db.run(`CREATE TABLE IF NOT EXISTS auth_credentials (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      username TEXT NOT NULL,
      passwordHash TEXT NOT NULL,
      updatedAt TEXT DEFAULT ''
    )`, () => {
      db.get(`SELECT * FROM auth_credentials WHERE id = 1`, [], (aErr, row) => {
        if (aErr) {
          console.error('Gagal membaca kredensial login:', aErr.message);
          return;
        }
        if (row && row.username && row.passwordHash) {
          authAccount = {
            username: row.username,
            passwordHash: row.passwordHash
          };
        } else {
          const { tanggal, waktu } = getLocalDateParts();
          const initStamp = `${tanggal} ${waktu}`;
          db.run(
            `INSERT INTO auth_credentials (id, username, passwordHash, updatedAt) VALUES (1, ?, ?, ?)`,
            [authAccount.username, authAccount.passwordHash, initStamp]
          );
        }
      });
    });
  });
});

// Status global aktuator
let actuatorStates = {
  main: false,
  nutA: false,
  nutB: false,
  phUp: false,
  phDown: false
};

let lastSensorUpdate = null;
let lastDosingStatusText = 'Menunggu perintah...';

// --- Status pH Drift Lock ---
let phDriftLock = {
  locked: false,
  reason: '',
  lastPh: null,
  updatedAt: null
};

function emitPhDriftLock(target = io) {
  target.emit('phDriftLockStatus', {
    ...phDriftLock,
    minSafe: systemSettings.phDriftMinSafe,
    maxSafe: systemSettings.phDriftMaxSafe
  });
}

function evaluatePhDriftLock(phValue, waktuStr) {
  if (!isValidNumber(phValue)) return;
  const minSafe = systemSettings.phDriftMinSafe;
  const maxSafe = systemSettings.phDriftMaxSafe;

  if (phValue < minSafe || phValue > maxSafe) {
    const reason = phValue < minSafe
      ? `pH (${phValue}) di bawah batas aman (${minSafe})`
      : `pH (${phValue}) di atas batas aman (${maxSafe})`;

    const justLocked = !phDriftLock.locked || phDriftLock.reason !== reason;
    phDriftLock = {
      locked: true,
      reason,
      lastPh: phValue,
      updatedAt: waktuStr
    };
    if (justLocked) {
      emitPhDriftLock(io);
    }
  } else {
    phDriftLock.lastPh = phValue;
  }
}

function formatScheduleRow(row) {
  return {
    id: row.id,
    jam: row.jam,
    pompa: row.pompa,
    volume: Number(row.volume || 0),
    volumeA: Number(row.volumeA || 0),
    volumeB: Number(row.volumeB || 0),
    enabled: Boolean(row.enabled),
    lastTriggeredDate: row.lastTriggeredDate || '-'
  };
}

function emitSchedulesList(target = io) {
  db.all(`SELECT * FROM dosing_schedules ORDER BY jam ASC, id ASC`, [], (err, rows) => {
    if (err) {
      console.error('Gagal membaca jadwal dosing:', err.message);
      return;
    }
    target.emit('schedulesList', (rows || []).map(formatScheduleRow));
  });
}

// 2. Setup Koneksi MQTT Broker
const mqttBrokerUrl = process.env.MQTT_BROKER_URL || 'wss://broker.emqx.io:8084/mqtt';
const mqttOptions = {
  clientId: process.env.MQTT_CLIENT_ID || ('ServerBackend_' + Math.random().toString(16).slice(2, 10)),
  clean: true,
  reconnectPeriod: 3000
};
if (process.env.MQTT_USERNAME) mqttOptions.username = process.env.MQTT_USERNAME;
if (process.env.MQTT_PASSWORD) mqttOptions.password = process.env.MQTT_PASSWORD;

const mqttClient = mqtt.connect(mqttBrokerUrl, mqttOptions);

function safeMqttPublish(topic, payload) {
  if (!mqttClient || !mqttClient.connected) {
    return { ok: false, message: 'Koneksi ke MQTT Broker belum terhubung.' };
  }
  console.log(`[MQTT Publish] Topic: ${topic} | Payload: ${payload}`);
  mqttClient.publish(topic, payload, { qos: 1 }, (err) => {
    if (err) {
      console.error(`Gagal publish ke topik ${topic}:`, err.message);
    }
  });
  return { ok: true };
}

function setDosingPumpStates(pumpKeys = [], active = true) {
  const allDosingPumps = ['nutA', 'nutB', 'phUp', 'phDown'];
  if (!active) {
    allDosingPumps.forEach((key) => {
      actuatorStates[key] = false;
    });
    return;
  }
  allDosingPumps.forEach((key) => {
    actuatorStates[key] = pumpKeys.includes(key);
  });
}

function applyDosingStatusMessage(msgStr) {
  const cleanMsg = String(msgStr || '').trim();
  const upper = cleanMsg.toUpperCase();
  if (!cleanMsg) return;

  lastDosingStatusText = cleanMsg;
  let stateChanged = false;

  if (upper.includes('PROSES_POMPA_SIMULTAN_AB') || upper.includes('DOSE_AB')) {
    setDosingPumpStates(['nutA', 'nutB'], true);
    stateChanged = true;
  } else if (upper.includes('PROSES_POMPA_A') || upper.includes('DOSE_A')) {
    setDosingPumpStates(['nutA'], true);
    stateChanged = true;
  } else if (upper.includes('PROSES_POMPA_B') || upper.includes('DOSE_B')) {
    setDosingPumpStates(['nutB'], true);
    stateChanged = true;
  } else if (upper.includes('PROSES_POMPA_PH_UP') || upper.includes('DOSE_PH_UP')) {
    setDosingPumpStates(['phUp'], true);
    stateChanged = true;
  } else if (upper.includes('PROSES_POMPA_PH_DOWN') || upper.includes('DOSE_PH_DOWN')) {
    setDosingPumpStates(['phDown'], true);
    stateChanged = true;
  } else if (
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
    setDosingPumpStates([], false);
    stateChanged = true;
  }

  if (stateChanged) {
    io.emit('initialActuatorStates', actuatorStates);
  }
  io.emit('dosingStatus', cleanMsg);
}

function publishDosingPayload(payloadObj) {
  if (!payloadObj || typeof payloadObj !== 'object') {
    return { ok: false, message: 'Payload perintah dosing tidak valid.' };
  }

  if ((payloadObj.pompa === 'PH_UP' || payloadObj.pompa === 'PH_DOWN') && phDriftLock.locked) {
    return {
      ok: false,
      blockedByDriftLock: true,
      message: `Dosing ${payloadObj.pompa} diblokir oleh pH Drift Lock (${phDriftLock.reason}).`
    };
  }

  const maxVol = Number(systemSettings.maxDosingVolume) || 500;

  if (payloadObj.pompa === 'AB') {
    const volA = Number(payloadObj.volumeA);
    const volB = Number(payloadObj.volumeB);
    if (!Number.isFinite(volA) || !Number.isFinite(volB) || volA <= 0 || volB <= 0 || volA > maxVol || volB > maxVol) {
      return { ok: false, message: `Volume dosing AB harus antara 1 - ${maxVol} mL.` };
    }
    const pub = safeMqttPublish('hidroponik/dosing/set', `AB:${volA}:${volB}`);
    if (!pub.ok) return pub;

    setDosingPumpStates(['nutA', 'nutB'], true);
    lastDosingStatusText = `PROSES_POMPA_SIMULTAN_AB (${volA} mL & ${volB} mL)`;
    io.emit('initialActuatorStates', actuatorStates);
    io.emit('dosingStatus', lastDosingStatusText);

    return { ok: true, message: `Perintah dosing AB (${volA} mL & ${volB} mL) dikirim.` };
  }

  if (['A', 'B', 'PH_UP', 'PH_DOWN'].includes(payloadObj.pompa)) {
    const vol = Number(payloadObj.volume);
    if (!Number.isFinite(vol) || vol <= 0 || vol > maxVol) {
      return { ok: false, message: `Volume dosing harus antara 1 - ${maxVol} mL.` };
    }
    const pub = safeMqttPublish('hidroponik/dosing/set', `${payloadObj.pompa}:${vol}`);
    if (!pub.ok) return pub;

    const pumpMap = {
      A: ['nutA'],
      B: ['nutB'],
      PH_UP: ['phUp'],
      PH_DOWN: ['phDown']
    };
    const statusMap = {
      A: `PROSES_POMPA_A (${vol} mL)`,
      B: `PROSES_POMPA_B (${vol} mL)`,
      PH_UP: `PROSES_POMPA_PH_UP (${vol} mL)`,
      PH_DOWN: `PROSES_POMPA_PH_DOWN (${vol} mL)`
    };

    setDosingPumpStates(pumpMap[payloadObj.pompa], true);
    lastDosingStatusText = statusMap[payloadObj.pompa];
    io.emit('initialActuatorStates', actuatorStates);
    io.emit('dosingStatus', lastDosingStatusText);

    return { ok: true, message: `Perintah dosing ${payloadObj.pompa} (${vol} mL) dikirim.` };
  }

  return { ok: false, message: 'Jenis pompa dosing tidak dikenali.' };
}

function buildManualSwitchCommand(device, isOn) {
  const stateStr = isOn ? 'ON' : 'OFF';
  const map = {
    main: `MAIN_${stateStr}`,
    nutA: `A_${stateStr}`,
    nutB: `B_${stateStr}`,
    phUp: `PH_UP_${stateStr}`,
    phDown: `PH_DOWN_${stateStr}`
  };
  return map[device] || `${device.toUpperCase()}_${stateStr}`;
}

mqttClient.on('connect', () => {
  console.log('Backend berhasil terhubung ke Broker MQTT:', mqttBrokerUrl);
  mqttClient.subscribe(
    ['hidroponik/sensor/data', 'hidroponik/dosing/status', 'hidroponik/kontrol/status', 'hidroponik/identifikasi/data'],
    (err) => {
      if (err) {
        console.error('Gagal subscribe topik MQTT:', err.message);
      }
    }
  );
  io.emit('mqttStatus', { connected: true });
});

mqttClient.on('offline', () => {
  io.emit('mqttStatus', { connected: false });
});

mqttClient.on('error', (err) => {
  console.error('MQTT Error:', err.message);
});

mqttClient.on('message', (topic, message) => {
  const msgStr = message.toString().trim();
  console.log(`[MQTT Receive] Topic: ${topic} | Msg: ${msgStr}`);

  if (topic === 'hidroponik/sensor/data') {
    try {
      const data = JSON.parse(msgStr);
      const parsed = parseSensorPayload(data);

      if (!parsed) {
        console.warn('Data sensor tidak valid, dilewati:', msgStr);
        return;
      }

      const { suhuAir, ph, ec } = parsed;
      const { tanggal, waktu } = getLocalDateParts();
      lastSensorUpdate = { tanggal, waktu, suhuAir, ph, ec };

      const query = `INSERT INTO sensor_logs (tanggal, waktu, suhuAir, ph, ec) VALUES (?, ?, ?, ?, ?)`;
      db.run(query, [tanggal, waktu, suhuAir, ph, ec], (err) => {
        if (err) console.error('Gagal menyimpan ke database:', err.message);
      });

      evaluatePhDriftLock(ph, waktu);
      io.emit('sensorData', { tanggal, waktu, suhuAir, ph, ec });
    } catch (e) {
      console.error('Gagal parsing JSON dari MQTT sensor:', e.message);
    }
  } else if (topic === 'hidroponik/identifikasi/data') {
    try {
      const data = JSON.parse(msgStr);
      const parsed = parsePlantSensorPayload(data);

      if (!parsed) {
        console.warn('Data identifikasi tanaman tidak valid, dilewati:', msgStr);
        return;
      }

      const { tanggal, waktu } = getLocalDateParts();
      const nowMs = Date.now();
      const timestamp = `${tanggal} ${waktu}`;
      const prev = getPlantSensorCache(parsed.id);

      const payload = {
        id: parsed.id,
        blok: data.blok || data.zone || data.lokasi || (prev && prev.blok) || parsed.blok,
        soilMoisture: parsed.soilMoisture !== null ? parsed.soilMoisture : (prev ? prev.soilMoisture : null),
        suhuUdara: parsed.suhuUdara !== null ? parsed.suhuUdara : (prev ? prev.suhuUdara : null),
        kelembapanUdara: parsed.kelembapanUdara !== null ? parsed.kelembapanUdara : (prev ? prev.kelembapanUdara : null),
        timestamp,
        lastSeenAt: nowMs
      };

      savePlantSensorCache(payload);

      db.run(
        `INSERT INTO plant_sensor_logs (plantId, blok, soilMoisture, suhuUdara, kelembapanUdara, tanggal, waktu)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [payload.id, payload.blok, payload.soilMoisture, payload.suhuUdara, payload.kelembapanUdara, tanggal, waktu],
        (err) => {
          if (err) console.error('Gagal menyimpan data sensor identifikasi tanaman:', err.message);
        }
      );

      io.emit('plantSensorData', payload);
    } catch (e) {
      console.error('Gagal parsing JSON dari MQTT identifikasi tanaman:', e.message);
    }
  } else if (topic === 'hidroponik/dosing/status') {
    applyDosingStatusMessage(msgStr);
  } else if (topic === 'hidroponik/kontrol/status') {
    try {
      const statusData = JSON.parse(msgStr);
      if (statusData.device && Object.prototype.hasOwnProperty.call(actuatorStates, statusData.device)) {
        actuatorStates[statusData.device] = Boolean(statusData.state);
        io.emit('initialActuatorStates', actuatorStates);
      }
    } catch (e) {
      console.warn('Format kontrol/status bukan JSON:', msgStr);
    }
  }
});

// 3. Scheduler Penjadwalan Dosing Otomatis (Cek Tiap 15 Detik)
const schedulerTimer = setInterval(() => {
  const { tanggal, jamMenit } = getLocalDateParts();

  db.all(
    `SELECT * FROM dosing_schedules WHERE enabled = 1 AND jam = ? AND (lastTriggeredDate IS NULL OR lastTriggeredDate != ?)`,
    [jamMenit, tanggal],
    (err, rows) => {
      if (err) {
        console.error('Gagal mengecek jadwal dosing otomatis:', err.message);
        return;
      }
      if (!rows || rows.length === 0) return;

      rows.forEach((sch) => {
        const result = publishDosingPayload({
          pompa: sch.pompa,
          volume: sch.volume,
          volumeA: sch.volumeA,
          volumeB: sch.volumeB
        });

        db.run(
          `UPDATE dosing_schedules SET lastTriggeredDate = ? WHERE id = ?`,
          [tanggal, sch.id],
          (updErr) => {
            if (updErr) {
              console.error('Gagal memperbarui lastTriggeredDate jadwal:', updErr.message);
            } else {
              emitSchedulesList(io);
            }
          }
        );

        const volInfo = sch.pompa === 'AB'
          ? `A: ${sch.volumeA} mL & B: ${sch.volumeB} mL`
          : `${sch.volume} mL`;
        const execMsg = result.ok
          ? `Jadwal ${sch.jam} (${sch.pompa}, ${volInfo}) dieksekusi pada ${tanggal} ${jamMenit}.`
          : `Jadwal ${sch.jam} (${sch.pompa}) tidak dijalankan: ${result.message}`;

        io.emit('scheduleExecuted', {
          id: sch.id,
          jam: sch.jam,
          pompa: sch.pompa,
          volume: sch.volume,
          volumeA: sch.volumeA,
          volumeB: sch.volumeB,
          ok: result.ok,
          message: execMsg
        });
      });
    }
  );
}, 15000);

// --- Konfigurasi Login + Ubah Kredensial + Rate Limiter Ringan ---
const loginAttempts = new Map();

app.post('/api/login', (req, res) => {
  const ip = req.ip || 'unknown';
  const now = Date.now();
  const record = loginAttempts.get(ip) || { count: 0, resetAt: now + 60000 };

  if (now > record.resetAt) {
    record.count = 0;
    record.resetAt = now + 60000;
  }

  if (record.count >= 10) {
    return res.status(429).json({ ok: false, message: 'Terlalu banyak percobaan login. Coba lagi 1 menit.' });
  }

  const { username, password } = req.body || {};
  if (
    typeof username === 'string' &&
    typeof password === 'string' &&
    username.trim() === authAccount.username &&
    verifyPassword(password, authAccount.passwordHash)
  ) {
    loginAttempts.delete(ip);
    return res.json({ ok: true, username: authAccount.username });
  }

  record.count += 1;
  loginAttempts.set(ip, record);
  return res.status(401).json({ ok: false, message: 'Username atau password salah.' });
});

app.post('/api/change-credentials', (req, res) => {
  const { username, currentPassword, newPassword } = req.body || {};
  const cleanUsername = typeof username === 'string' ? username.trim() : '';

  if (!cleanUsername || cleanUsername.length < 3 || cleanUsername.length > 50) {
    return res.status(400).json({ ok: false, message: 'Username baru harus 3–50 karakter.' });
  }

  if (typeof currentPassword !== 'string' || !verifyPassword(currentPassword, authAccount.passwordHash)) {
    return res.status(401).json({ ok: false, message: 'Password saat ini salah.' });
  }

  if (typeof newPassword !== 'string' || newPassword.length < 6 || newPassword.length > 128) {
    return res.status(400).json({ ok: false, message: 'Password baru minimal 6 karakter.' });
  }

  const nextHash = hashPassword(newPassword);
  const { tanggal, waktu } = getLocalDateParts();
  const stamp = `${tanggal} ${waktu}`;

  db.run(
    `INSERT INTO auth_credentials (id, username, passwordHash, updatedAt) VALUES (1, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET username = excluded.username, passwordHash = excluded.passwordHash, updatedAt = excluded.updatedAt`,
    [cleanUsername, nextHash, stamp],
    (err) => {
      if (err) {
        console.error('Gagal menyimpan kredensial baru:', err.message);
        return res.status(500).json({ ok: false, message: 'Gagal menyimpan username dan password ke database.' });
      }

      authAccount = {
        username: cleanUsername,
        passwordHash: nextHash
      };

      return res.json({
        ok: true,
        username: cleanUsername,
        message: 'Username dan password berhasil diperbarui. Silakan login kembali.'
      });
    }
  );
});

// 4. Endpoint REST API Health Check & Export Data Riwayat ke CSV
app.get('/api/health', (req, res) => {
  const { tanggal, waktu } = getLocalDateParts();
  res.json({
    status: 'ok',
    timestamp: `${tanggal} ${waktu}`,
    timezone: process.env.TZ,
    mqttConnected: Boolean(mqttClient && mqttClient.connected),
    deviceId: systemSettings.deviceId,
    farmLocation: systemSettings.farmLocation,
    lastSensorUpdate,
    lastDosingStatusText,
    actuatorStates
  });
});

function escapeCsvCell(val) {
  const str = String(val ?? '');
  if (/[",\n\r]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

app.get('/api/export', (req, res) => {
  const dateParam = req.query.date;
  const isValidDate = typeof dateParam === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(dateParam);

  const sql = isValidDate
    ? `SELECT id, tanggal, waktu, suhuAir, ph, ec FROM sensor_logs WHERE tanggal = ? ORDER BY waktu ASC`
    : `SELECT id, tanggal, waktu, suhuAir, ph, ec FROM sensor_logs ORDER BY tanggal ASC, waktu ASC`;
  const params = isValidDate ? [dateParam] : [];

  db.all(sql, params, (err, rows) => {
    if (err) {
      return res.status(500).send('Gagal mengambil data untuk ekspor CSV.');
    }

    const header = 'id,tanggal,waktu,suhuAir_C,ph,ec_mS_cm\n';
    const lines = (rows || [])
      .map(r => [r.id, r.tanggal, r.waktu, r.suhuAir, r.ph, r.ec].map(escapeCsvCell).join(','))
      .join('\n');
    const filename = isValidDate ? `sensor_logs_${dateParam}.csv` : 'sensor_logs_all.csv';

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(header + lines);
  });
});

// 5. Setup Socket.io untuk Komunikasi dengan Frontend
io.on('connection', (socket) => {
  console.log('Klien Web terhubung via Socket.io:', socket.id);

  socket.emit('mqttStatus', { connected: Boolean(mqttClient && mqttClient.connected) });
  socket.emit('initialActuatorStates', actuatorStates);
  socket.emit('dosingStatus', lastDosingStatusText);
  emitSystemSettings(socket);
  emitPhDriftLock(socket);
  emitCropPhase(socket);
  if (lastSensorUpdate) {
    socket.emit('sensorData', lastSensorUpdate);
  }
  emitSchedulesList(socket);

  socket.on('getPlantSensorData', (data) => {
    const plantId = data && data.id ? String(data.id).trim() : '';
    if (plantId) {
      emitPlantSensorById(socket, plantId);
    }
  });

  socket.on('getSystemSettings', () => {
    emitSystemSettings(socket);
  });

  socket.on('updateSystemSettings', (raw) => {
    if (!raw || typeof raw !== 'object') return;
    const { tanggal, waktu } = getLocalDateParts();
    const stamp = `${tanggal} ${waktu}`;
    const nextSettings = sanitizeSystemSettings(raw, { ...systemSettings, updatedAt: stamp });
    systemSettings = nextSettings;

    db.run(
      `INSERT INTO system_settings (
        id, tempMin, tempMax, phMin, phMax, ecMin, ecMax,
        phDriftMinSafe, phDriftMaxSafe, maxDosingVolume,
        deviceId, farmLocation, pumpEnclosureNote, calibrationNote,
        phaseProfilesJson, updatedAt
      ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        tempMin = excluded.tempMin,
        tempMax = excluded.tempMax,
        phMin = excluded.phMin,
        phMax = excluded.phMax,
        ecMin = excluded.ecMin,
        ecMax = excluded.ecMax,
        phDriftMinSafe = excluded.phDriftMinSafe,
        phDriftMaxSafe = excluded.phDriftMaxSafe,
        maxDosingVolume = excluded.maxDosingVolume,
        deviceId = excluded.deviceId,
        farmLocation = excluded.farmLocation,
        pumpEnclosureNote = excluded.pumpEnclosureNote,
        calibrationNote = excluded.calibrationNote,
        phaseProfilesJson = excluded.phaseProfilesJson,
        updatedAt = excluded.updatedAt`,
      [
        systemSettings.tempMin, systemSettings.tempMax,
        systemSettings.phMin, systemSettings.phMax,
        systemSettings.ecMin, systemSettings.ecMax,
        systemSettings.phDriftMinSafe, systemSettings.phDriftMaxSafe,
        systemSettings.maxDosingVolume, systemSettings.deviceId,
        systemSettings.farmLocation, systemSettings.pumpEnclosureNote,
        systemSettings.calibrationNote, JSON.stringify(systemSettings.phaseProfiles),
        systemSettings.updatedAt
      ],
      (err) => {
        if (err) {
          console.error('Gagal menyimpan pengaturan sistem:', err.message);
          socket.emit('systemSettingsFeedback', { ok: false, message: 'Gagal menyimpan pengaturan ke database.' });
          return;
        }

        if (isValidNumber(phDriftLock.lastPh)) {
          evaluatePhDriftLock(phDriftLock.lastPh, waktu);
        }

        emitSystemSettings(io);
        emitCropPhase(io);
        emitPhDriftLock(io);
        socket.emit('systemSettingsFeedback', {
          ok: true,
          message: `Pengaturan sistem disimpan (${stamp}).`
        });
      }
    );
  });

  socket.on('getCropPhase', () => {
    emitCropPhase(socket);
  });

  socket.on('updateCropPhase', (data) => {
    if (!data || typeof data !== 'object') return;
    const requestedKey = String(data.phaseKey || '').trim();
    const activeProfiles = systemSettings.phaseProfiles || CROP_PHASE_PROFILES;
    if (!activeProfiles[requestedKey]) {
      socket.emit('cropPhaseFeedback', { ok: false, message: 'Fase tanaman tidak dikenali.' });
      return;
    }

    const hssNum = Number(data.hss);
    const hssVal = Number.isFinite(hssNum) && hssNum >= 0 && hssNum <= 160 ? Math.round(hssNum) : 0;
    const hstNum = Number(data.hst);
    const hstVal = Number.isFinite(hstNum) && hstNum >= 0 && hstNum <= 150 ? Math.round(hstNum) : 0;
    const notesVal = String(data.notes || '').trim().slice(0, 200);
    const { tanggal, waktu } = getLocalDateParts();
    const stamp = `${tanggal} ${waktu}`;

    currentCropPhase = {
      phaseKey: requestedKey,
      hss: hssVal,
      hst: hstVal,
      notes: notesVal,
      updatedAt: stamp
    };

    db.run(
      `INSERT INTO crop_phase (id, phaseKey, hss, hst, notes, updatedAt) VALUES (1, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET phaseKey = excluded.phaseKey, hss = excluded.hss, hst = excluded.hst, notes = excluded.notes, updatedAt = excluded.updatedAt`,
      [currentCropPhase.phaseKey, currentCropPhase.hss, currentCropPhase.hst, currentCropPhase.notes, currentCropPhase.updatedAt],
      (err) => {
        if (err) {
          console.error('Gagal menyimpan fase tanaman:', err.message);
          socket.emit('cropPhaseFeedback', { ok: false, message: 'Gagal menyimpan fase tanaman ke database.' });
          return;
        }
        emitCropPhase(io);
        const label = activeProfiles[requestedKey].label;
        socket.emit('cropPhaseFeedback', {
          ok: true,
          message: `Fase diperbarui ke ${label} (HSS ${hssVal} | HST ${hstVal}).`
        });
      }
    );
  });

  socket.on('getInitialActuatorStates', () => {
    socket.emit('initialActuatorStates', actuatorStates);
    socket.emit('dosingStatus', lastDosingStatusText);
  });

  socket.on('unlockPhDriftLock', () => {
    const { waktu } = getLocalDateParts();
    phDriftLock = {
      locked: false,
      reason: 'Dibuka manual oleh operator',
      lastPh: phDriftLock.lastPh,
      updatedAt: waktu
    };
    emitPhDriftLock(io);
    socket.emit('commandFeedback', {
      ok: true,
      message: 'pH Drift Lock telah dibuka (UNLOCKED). Periksa sensor pH sebelum dosing ulang.'
    });
  });

  socket.on('getSchedules', () => {
    emitSchedulesList(socket);
  });

  socket.on('addSchedule', (data) => {
    if (!data || typeof data !== 'object') return;
    const jam = String(data.jam || '').trim();
    const pompa = String(data.pompa || '').trim();
    const maxVol = Number(systemSettings.maxDosingVolume) || 500;

    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(jam)) {
      socket.emit('scheduleFeedback', { ok: false, message: 'Format jam harus HH:MM (00:00 - 23:59).' });
      return;
    }
    if (!['AB', 'A', 'B', 'PH_UP', 'PH_DOWN'].includes(pompa)) {
      socket.emit('scheduleFeedback', { ok: false, message: 'Jenis pompa tidak valid.' });
      return;
    }

    let vol = 0;
    let volA = 0;
    let volB = 0;

    if (pompa === 'AB') {
      volA = Number(data.volumeA);
      volB = Number(data.volumeB);
      if (!Number.isFinite(volA) || !Number.isFinite(volB) || volA <= 0 || volB <= 0 || volA > maxVol || volB > maxVol) {
        socket.emit('scheduleFeedback', { ok: false, message: `Volume A dan B harus 1 - ${maxVol} mL.` });
        return;
      }
    } else {
      vol = Number(data.volume);
      if (!Number.isFinite(vol) || vol <= 0 || vol > maxVol) {
        socket.emit('scheduleFeedback', { ok: false, message: `Volume harus 1 - ${maxVol} mL.` });
        return;
      }
    }

    db.run(
      `INSERT INTO dosing_schedules (jam, pompa, volume, volumeA, volumeB, enabled) VALUES (?, ?, ?, ?, ?, 1)`,
      [jam, pompa, vol, volA, volB],
      function (err) {
        if (err) {
          console.error('Gagal menambah jadwal dosing:', err.message);
          socket.emit('scheduleFeedback', { ok: false, message: 'Gagal menyimpan jadwal ke database.' });
          return;
        }
        emitSchedulesList(io);
        socket.emit('scheduleFeedback', { ok: true, message: `Jadwal ${jam} (${pompa}) berhasil ditambahkan.` });
      }
    );
  });

  socket.on('toggleSchedule', (data) => {
    const id = Number(data && data.id);
    const enabled = data && data.enabled ? 1 : 0;
    if (!Number.isInteger(id) || id <= 0) return;

    db.run(`UPDATE dosing_schedules SET enabled = ? WHERE id = ?`, [enabled, id], (err) => {
      if (err) {
        console.error('Gagal mengubah status jadwal:', err.message);
        return;
      }
      emitSchedulesList(io);
      socket.emit('scheduleFeedback', {
        ok: true,
        message: `Jadwal #${id} ${enabled ? 'diaktifkan' : 'dinonaktifkan'}.`
      });
    });
  });

  socket.on('deleteSchedule', (data) => {
    const id = Number(data && data.id);
    if (!Number.isInteger(id) || id <= 0) return;

    db.run(`DELETE FROM dosing_schedules WHERE id = ?`, [id], (err) => {
      if (err) {
        console.error('Gagal menghapus jadwal:', err.message);
        return;
      }
      emitSchedulesList(io);
      socket.emit('scheduleFeedback', { ok: true, message: `Jadwal #${id} berhasil dihapus.` });
    });
  });

  socket.on('dosingCommand', (data) => {
    if (!data || typeof data !== 'object') return;
    console.log('Perintah Dosing diterima:', data);
    const res = publishDosingPayload(data);
    socket.emit('commandFeedback', res);
  });

  socket.on('controlCommand', (data) => {
    if (!data || typeof data !== 'object' || !Object.prototype.hasOwnProperty.call(actuatorStates, data.device)) {
      return;
    }
    const nextState = Boolean(data.state);
    actuatorStates[data.device] = nextState;

    const cmdString = buildManualSwitchCommand(data.device, nextState);
    console.log('Perintah Kontrol Manual:', data.device, nextState, '| Cmd:', cmdString);

    const pubJson = safeMqttPublish('hidroponik/kontrol/manual', JSON.stringify({ device: data.device, state: nextState }));
    safeMqttPublish('hidroponik/dosing/set', cmdString);

    io.emit('initialActuatorStates', actuatorStates);
    if (!pubJson.ok) {
      socket.emit('commandFeedback', {
        ok: false,
        message: `Status lokal diperbarui, namun gagal kirim ke MQTT: ${pubJson.message}`
      });
    }
  });

  socket.on('getHistoryData', (data) => {
    const selectedDate = data && data.date;
    if (!selectedDate || !/^\d{4}-\d{2}-\d{2}$/.test(selectedDate)) {
      socket.emit('historyDataResult', {
        data: [],
        totalRows: 0,
        page: 1,
        pageSize: 200,
        offset: 0,
        averages: null
      });
      return;
    }

    const pageSize = Math.max(10, Math.min(500, Number(data && data.pageSize) || 200));
    const requestedPage = Math.max(1, Number(data && data.page) || 1);

    const summarySql = `
      SELECT
        COUNT(*) AS totalRows,
        AVG(suhuAir) AS suhuAir,
        AVG(ph) AS ph,
        AVG(ec) AS ec
      FROM sensor_logs
      WHERE tanggal = ?
    `;

    db.get(summarySql, [selectedDate], (sumErr, sumRow) => {
      if (sumErr) {
        console.error('Gagal menghitung ringkasan riwayat:', sumErr.message);
        socket.emit('historyDataResult', {
          data: [],
          totalRows: 0,
          page: 1,
          pageSize,
          offset: 0,
          averages: null
        });
        return;
      }

      const totalRows = Number((sumRow && sumRow.totalRows) || 0);
      const totalPages = Math.max(1, Math.ceil(totalRows / pageSize));
      const page = Math.min(requestedPage, totalPages);
      const offset = (page - 1) * pageSize;

      const averages = totalRows > 0 ? {
        suhuAir: sumRow.suhuAir,
        ph: sumRow.ph,
        ec: sumRow.ec
      } : null;

      if (totalRows === 0) {
        socket.emit('historyDataResult', {
          data: [],
          totalRows: 0,
          page: 1,
          pageSize,
          offset: 0,
          averages: null
        });
        return;
      }

      const rowsSql = `
        SELECT id, tanggal, waktu, suhuAir, ph, ec
        FROM sensor_logs
        WHERE tanggal = ?
        ORDER BY waktu DESC, id DESC
        LIMIT ? OFFSET ?
      `;

      db.all(rowsSql, [selectedDate, pageSize, offset], (rowErr, rows) => {
        if (rowErr) {
          console.error('Gagal query database riwayat:', rowErr.message);
          socket.emit('historyDataResult', {
            data: [],
            totalRows,
            page,
            pageSize,
            offset,
            averages
          });
          return;
        }

        socket.emit('historyDataResult', {
          data: rows || [],
          totalRows,
          page,
          pageSize,
          offset,
          averages
        });
      });
    });
  });

  socket.on('disconnect', () => {
    console.log('Klien Web terputus:', socket.id);
  });
});

// Penanganan Shutdown Bersih & Error Tak Terduga
function shutdownGracefully(signal) {
  console.log(`Menerima sinyal ${signal}, menutup server dengan bersih...`);
  clearInterval(schedulerTimer);
  server.close(() => {
    mqttClient.end(false, () => {
      db.close((err) => {
        if (err) console.error('Gagal menutup SQLite:', err.message);
        process.exit(0);
      });
    });
  });
  setTimeout(() => process.exit(1), 5000);
}

process.on('SIGINT', () => shutdownGracefully('SIGINT'));
process.on('SIGTERM', () => shutdownGracefully('SIGTERM'));
process.on('uncaughtException', (err) => {
  console.error('Uncaught Exception:', err);
});
process.on('unhandledRejection', (reason) => {
  console.error('Unhandled Rejection:', reason);
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`Server Smart Hydroponic berjalan di http://localhost:${PORT}`);
});