const fs = require("fs");
const path = require("path");
const os = require("os");

const APP_NAME = "ultrarouter";
const LEGACY_APP_NAME = "9router";

function dirFor(name) {
  if (process.platform === "win32") {
    return path.join(process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming"), name);
  }
  return path.join(os.homedir(), `.${name}`);
}

function defaultDir() {
  return dirFor(APP_NAME);
}

function migrateLegacyDataDir(target) {
  const legacy = dirFor(LEGACY_APP_NAME);
  if (target === legacy) return;
  if (fs.existsSync(target) || !fs.existsSync(legacy)) return;
  try {
    fs.cpSync(legacy, target, { recursive: true, force: false, errorOnExist: false });
    console.warn(`[DATA_DIR] Migrated legacy data ${legacy} → ${target}`);
  } catch (error) {
    console.warn(`[DATA_DIR] Legacy data migration failed: ${error.message}`);
  }
}

function getDataDir() {
  const configured = process.env.DATA_DIR;
  if (!configured) {
    const target = defaultDir();
    migrateLegacyDataDir(target);
    return target;
  }
  try {
    fs.mkdirSync(configured, { recursive: true });
    return configured;
  } catch (e) {
    if (e?.code === "EACCES" || e?.code === "EPERM") {
      console.warn(`[DATA_DIR] '${configured}' not writable → fallback ~/.${APP_NAME}`);
      return defaultDir();
    }
    throw e;
  }
}

const DATA_DIR = getDataDir();
const MITM_DIR = path.join(DATA_DIR, "mitm");
try { fs.mkdirSync(MITM_DIR, { recursive: true }); } catch {}

module.exports = { DATA_DIR, MITM_DIR };
