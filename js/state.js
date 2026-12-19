import { signInAnonymously, onAuthStateChanged } from "https://www.gstatic.com/firebasejs/13.4.0/firebase-auth.js";
import { doc, getDoc, setDoc, onSnapshot } from "https://www.gstatic.com/firebasejs/13.4.0/firebase-firestore.js";
import { DEVICE_ID, GEMINI_KEY_STORAGE, KEY, PASSWORD_UNLOCKED_KEY, SHARED_DOC_ID, auth, db } from "./config.js";
import { toast } from "./utils.js";
import { addDaysIso, currentMondayIso, formatSessionRange, getMondayIso, getSessionDates, todayIso } from "./dates.js";
import { hydrateRecipe, normalizeCustomStages, sampleRecipes, sanitizeDayRecord } from "./models.js";
import { renderCurrentTab } from "./navigation.js";

let unsubscribeSnapshot = null;
let unsubscribeAuth = null;
let saveDebounceTimer = null;
let reconnectTimer = null;
let reconnectAttempts = 0;
let isApplyingRemote = false;
let isBindingSync = false;
let cloudConnected = false;
let hasPendingLocalSave = false;
let lastSyncError = "";

export function createSessionRecord({ id, name, startDate, endDate, weeks = 1 } = {}) {
  const s = /^\d{4}-\d{2}-\d{2}$/.test(String(startDate || "")) ? String(startDate) : currentMondayIso;
  let e = /^\d{4}-\d{2}-\d{2}$/.test(String(endDate || "")) ? String(endDate) : "";
  if (!e) {
    const wks = Math.max(1, Math.min(8, Math.round(Number(weeks) || 1)));
    e = addDaysIso(s, wks * 7 - 1);
  }
  if (e < s) e = s;
  const dayCount = getSessionDates(s, e).length;
  const derivedWeeks = Math.max(1, Math.ceil(dayCount / 7));
  const cleanName = String(name || "").trim() || formatSessionRange(s, e);
  return {
    id: String(id || `sess_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`),
    name: cleanName,
    startDate: s,
    endDate: e,
    weeks: derivedWeeks
  };
}

function defaultSessions(fallbackMon = currentMondayIso) {
  const mon = getMondayIso(fallbackMon || currentMondayIso);
  return [createSessionRecord({ id: `sess_default_${mon}`, startDate: mon, endDate: addDaysIso(mon, 6) })];
}

function normalizeSessions(raw, fallbackMon = currentMondayIso) {
  const list = Array.isArray(raw) ? raw : [];
  const valid = list
    .filter(s => s && typeof s === "object" && s.startDate)
    .map(s => createSessionRecord(s));
  if (valid.length) return valid;
  return defaultSessions(fallbackMon);
}

const initialSessions = defaultSessions(currentMondayIso);

export let app = {
  tab: "planner",
  plannerView: "list",
  sessions: initialSessions,
  activeSessionId: initialSessions[0].id,
  activeWeekStart: currentMondayIso,
  selectedDayIso: todayIso,
  batchScope: { weekFilter: "all" },
  autoFit: false,
  people: {
    p1: {
      name: "Person 1", sex: "female", age: 30, weightLbs: 145, heightFt: 5, heightIn: 5,
      activity: 1.375, goal: "maintain", calories: 1850, protein: 145, carbs: 185, fat: 58
    },
    p2: {
      name: "Person 2", sex: "male", age: 32, weightLbs: 190, heightFt: 5, heightIn: 11,
      activity: 1.55, goal: "maintain", calories: 2500, protein: 195, carbs: 255, fat: 76
    }
  },
  recipes: sampleRecipes(),
  customStages: [],
  days: {},
  onHandByScope: {},
  checkedByScope: {},
  groceryPrefs: {
    mergedGroups: {},   // groupId -> boolean
    customGroups: {},   // cleanedBaseKey -> customGroupLabel
    viewMode: "detailed" // "detailed" | "compact"
  },
  prepPrefs: {
    viewMode: "per_recipe", // "per_recipe" | "master_gantt"
    groupBy: "smart",       // "smart" | "station" | "recipe" | "timeline"
    batchSimilar: true,
    showLines: "all",       // "all" | "selected" | "off"
    zoom: "fit",            // "fit" | "1x" | "2x"
    hideDone: false,
    checkedByScope: {},     // scopeKey -> { [masterStageKey]: boolean }
    overridesByScope: {},   // scopeKey -> { [masterStageKey]: { startMin?: number, order?: number } }
    checkedLabelsByScope: {}, // scopeKey -> { [labelKey]: boolean }
    splitBatchesByScope: {} // scopeKey -> { [batchKey]: boolean }
  }
};

export function normalizeState(cand) {
  const d = (cand && typeof cand === "object") ? cand : {};
  const validTab = ["planner", "grocery", "portions", "recipes", "profile"].includes(d.tab) ? d.tab : "planner";
  const rawDays = {};
  if (d.days && typeof d.days === "object") {
    Object.entries(d.days).forEach(([iso, rec]) => {
      if (/^\d{4}-\d{2}-\d{2}$/.test(iso)) rawDays[iso] = sanitizeDayRecord(rec);
    });
  }
  const p1Raw = { ...app.people.p1, ...(d.people?.p1 || {}) };
  const p2Raw = { ...app.people.p2, ...(d.people?.p2 || {}) };
  delete p1Raw.template;
  delete p2Raw.template;

  const rawRecipes = Array.isArray(d.recipes)
    ? d.recipes
    : (d.recipes && typeof d.recipes === "object" ? Object.values(d.recipes) : null);
  const recipes = (rawRecipes && rawRecipes.length)
    ? rawRecipes.filter(r => r && typeof r === "object").map(hydrateRecipe)
    : sampleRecipes();

  const fallbackMon = getMondayIso(d.activeWeekStart || currentMondayIso);
  const sessions = normalizeSessions(d.sessions, fallbackMon);
  const activeSession = sessions.find(s => s.id === d.activeSessionId) || sessions[0];
  const sessionDates = getSessionDates(activeSession.startDate, activeSession.endDate);
  const rawSelDay = /^\d{4}-\d{2}-\d{2}$/.test(String(d.selectedDayIso || "")) ? String(d.selectedDayIso) : "";
  const selectedDayIso = sessionDates.includes(rawSelDay)
    ? rawSelDay
    : (sessionDates.includes(todayIso) ? todayIso : sessionDates[0]);

  return {
    tab: validTab,
    plannerView: "list",
    sessions,
    activeSessionId: activeSession.id,
    activeWeekStart: activeSession.startDate,
    selectedDayIso,
    batchScope: {
      weekFilter: (typeof d.batchScope?.weekFilter === "number" && d.batchScope.weekFilter >= 0 && d.batchScope.weekFilter < activeSession.weeks)
        ? d.batchScope.weekFilter
        : "all"
    },
    autoFit: Boolean(d.autoFit),
    people: { p1: p1Raw, p2: p2Raw },
    recipes,
    customStages: normalizeCustomStages(d.customStages),
    days: rawDays,
    onHandByScope: (d.onHandByScope && typeof d.onHandByScope === "object") ? d.onHandByScope : {},
    checkedByScope: (d.checkedByScope && typeof d.checkedByScope === "object") ? d.checkedByScope : {},
    groceryPrefs: {
      mergedGroups: (d.groceryPrefs?.mergedGroups && typeof d.groceryPrefs.mergedGroups === "object") ? d.groceryPrefs.mergedGroups : {},
      customGroups: (d.groceryPrefs?.customGroups && typeof d.groceryPrefs.customGroups === "object") ? d.groceryPrefs.customGroups : {},
      viewMode: d.groceryPrefs?.viewMode === "compact" ? "compact" : "detailed"
    },
    prepPrefs: {
      viewMode: d.prepPrefs?.viewMode === "master_gantt" ? "master_gantt" : "per_recipe",
      groupBy: ["smart", "station", "recipe", "timeline"].includes(d.prepPrefs?.groupBy) ? d.prepPrefs.groupBy : "smart",
      batchSimilar: d.prepPrefs?.batchSimilar !== false,
      showLines: ["all", "selected", "off"].includes(d.prepPrefs?.showLines) ? d.prepPrefs.showLines : "all",
      zoom: ["fit", "1x", "2x"].includes(d.prepPrefs?.zoom) ? d.prepPrefs.zoom : "fit",
      hideDone: Boolean(d.prepPrefs?.hideDone),
      checkedByScope: (d.prepPrefs?.checkedByScope && typeof d.prepPrefs.checkedByScope === "object") ? d.prepPrefs.checkedByScope : {},
      overridesByScope: (d.prepPrefs?.overridesByScope && typeof d.prepPrefs.overridesByScope === "object") ? d.prepPrefs.overridesByScope : {},
      checkedLabelsByScope: (d.prepPrefs?.checkedLabelsByScope && typeof d.prepPrefs.checkedLabelsByScope === "object") ? d.prepPrefs.checkedLabelsByScope : {},
      splitBatchesByScope: (d.prepPrefs?.splitBatchesByScope && typeof d.prepPrefs.splitBatchesByScope === "object") ? d.prepPrefs.splitBatchesByScope : {}
    }
  };
}

export function getActiveSession() {
  if (!Array.isArray(app.sessions) || !app.sessions.length) {
    app.sessions = defaultSessions(app.activeWeekStart || currentMondayIso);
  }
  const found = app.sessions.find(s => s.id === app.activeSessionId);
  if (found) return found;
  app.activeSessionId = app.sessions[0].id;
  return app.sessions[0];
}

export function getActiveSessionDates() {
  const s = getActiveSession();
  return getSessionDates(s.startDate, s.endDate);
}

export function getGeminiKey() { return (localStorage.getItem(GEMINI_KEY_STORAGE) || "").trim(); }
function getSharedDocRef() { return doc(db, "mealPrepHouseholds", SHARED_DOC_ID); }

function formatSyncError(err) {
  if (!err) return "Offline or unreachable";
  return err.code || err.message || String(err);
}

function setSyncStatus(mode, label, errMsg = "") {
  lastSyncError = mode === "live" ? "" : (errMsg || (mode === "saving" ? "" : lastSyncError));
  const chip = document.getElementById("sync-status-chip");
  const txt = document.getElementById("sync-status-label");
  if (chip) {
    chip.className = "sync-pill " + (mode || "");
    chip.title = lastSyncError ? `Sync error: ${lastSyncError}` : "Sync & settings";
  }
  if (txt) txt.textContent = label;
  renderProfileSettingsFields();
}

function scheduleReconnect() {
  if (!isPasswordUnlocked()) return;
  if (reconnectTimer) return;
  const delayMs = Math.min(30000, 3000 * Math.pow(2, reconnectAttempts));
  reconnectAttempts = Math.min(reconnectAttempts + 1, 4);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    if (!cloudConnected && isPasswordUnlocked()) {
      bindCloudSync();
    }
  }, delayMs);
}

function applyRemoteState(remoteState) {
  try {
    isApplyingRemote = true;
    const curTab = app.tab;
    const curScope = app.batchScope;
    app = normalizeState(remoteState);
    app.tab = curTab;
    app.batchScope = curScope;
    try { localStorage.setItem(KEY, JSON.stringify(app)); } catch (_) {}
  } finally {
    isApplyingRemote = false;
  }
  try {
    renderCurrentTab();
  } catch (renderErr) {
    console.error("[Sync] Render after remote update failed:", renderErr);
  }
}

export function persist(syncRemote = true) {
  try { localStorage.setItem(KEY, JSON.stringify(app)); } catch (_) {}
  if (syncRemote) scheduleCloudSave();
}

async function pushCloud() {
  if (isApplyingRemote) return false;
  if (!cloudConnected) {
    hasPendingLocalSave = true;
    if (isPasswordUnlocked() && !isBindingSync) bindCloudSync();
    return false;
  }
  setSyncStatus("saving", "Saving…");
  try {
    const clean = JSON.parse(JSON.stringify({
      updatedAt: new Date().toISOString(),
      updatedBy: DEVICE_ID,
      state: {
        sessions: app.sessions,
        activeSessionId: app.activeSessionId,
        activeWeekStart: app.activeWeekStart,
        selectedDayIso: app.selectedDayIso,
        autoFit: app.autoFit,
        people: app.people,
        recipes: app.recipes,
        customStages: app.customStages,
        days: app.days,
        onHandByScope: app.onHandByScope,
        checkedByScope: app.checkedByScope,
        groceryPrefs: app.groceryPrefs,
        prepPrefs: app.prepPrefs
      }
    }));
    await setDoc(getSharedDocRef(), clean, { merge: true });
    hasPendingLocalSave = false;
    reconnectAttempts = 0;
    setSyncStatus("live", "Synced");
    return true;
  } catch (err) {
    console.error("[Sync] pushCloud failed:", err);
    hasPendingLocalSave = true;
    cloudConnected = false;
    setSyncStatus("", "Local", formatSyncError(err));
    scheduleReconnect();
    return false;
  }
}

function scheduleCloudSave() {
  if (isApplyingRemote) return;
  if (!cloudConnected) {
    hasPendingLocalSave = true;
    if (isPasswordUnlocked() && !isBindingSync) bindCloudSync();
    return;
  }
  setSyncStatus("saving", "Saving…");
  clearTimeout(saveDebounceTimer);
  saveDebounceTimer = setTimeout(() => pushCloud(), 350);
}

async function connectFirestore() {
  const ref = getSharedDocRef();
  const snap = await getDoc(ref);
  if (hasPendingLocalSave) {
    cloudConnected = true;
    const pushed = await pushCloud();
    if (!pushed) return false;
  } else if (snap.exists() && snap.data()?.state) {
    applyRemoteState(snap.data().state);
  }

  cloudConnected = true;
  reconnectAttempts = 0;
  setSyncStatus("live", "Synced");

  if (unsubscribeSnapshot) { unsubscribeSnapshot(); unsubscribeSnapshot = null; }
  unsubscribeSnapshot = onSnapshot(ref, (s) => {
    cloudConnected = true;
    if (s.exists() && s.data()?.updatedBy !== DEVICE_ID && s.data()?.state) {
      applyRemoteState(s.data().state);
    }
    setSyncStatus("live", "Synced");
  }, (err) => {
    console.error("[Sync] onSnapshot error:", err);
    cloudConnected = false;
    setSyncStatus("", "Local", formatSyncError(err));
    scheduleReconnect();
  });
  return true;
}

export async function bindCloudSync() {
  if (!isPasswordUnlocked() || isBindingSync) return false;
  isBindingSync = true;
  if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
  if (unsubscribeSnapshot) { unsubscribeSnapshot(); unsubscribeSnapshot = null; }
  if (unsubscribeAuth) { unsubscribeAuth(); unsubscribeAuth = null; }

  setSyncStatus("saving", "Syncing…");
  try {
    if (!auth.currentUser) {
      await signInAnonymously(auth);
    }
    if (!auth.currentUser) {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          if (unsubscribeAuth) { unsubscribeAuth(); unsubscribeAuth = null; }
          reject(new Error("Auth timeout"));
        }, 10000);
        unsubscribeAuth = onAuthStateChanged(auth, (user) => {
          if (user) {
            clearTimeout(timer);
            if (unsubscribeAuth) { unsubscribeAuth(); unsubscribeAuth = null; }
            resolve(user);
          }
        }, (err) => {
          clearTimeout(timer);
          if (unsubscribeAuth) { unsubscribeAuth(); unsubscribeAuth = null; }
          reject(err);
        });
      });
    }
    return await connectFirestore();
  } catch (err) {
    console.error("[Sync] bindCloudSync failed:", err);
    cloudConnected = false;
    setSyncStatus("", "Local", formatSyncError(err));
    scheduleReconnect();
    return false;
  } finally {
    isBindingSync = false;
  }
}

window.retryCloudSync = async function(notify = false) {
  reconnectAttempts = 0;
  const ok = await bindCloudSync();
  if (ok && hasPendingLocalSave) {
    await pushCloud();
  }
  if (notify) {
    toast(ok ? "Synced with cloud" : `Still local (${lastSyncError || "offline"})`, !ok);
  }
};

if (typeof window !== "undefined") {
  window.addEventListener("online", () => {
    if (isPasswordUnlocked() && !cloudConnected) {
      reconnectAttempts = 0;
      bindCloudSync();
    }
  });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && isPasswordUnlocked() && !cloudConnected) {
      reconnectAttempts = 0;
      bindCloudSync();
    }
  });
}

window.saveProfileSettings = async function(notify = false) {
  const nextKey = (document.getElementById("profile-gemini-key")?.value || "").trim();
  localStorage.setItem(GEMINI_KEY_STORAGE, nextKey);
  renderProfileSettingsFields();
  if (!cloudConnected) {
    await bindCloudSync();
  }
  await pushCloud();
  if (notify) toast(cloudConnected ? "Saved & synced" : "Saved locally");
};

export function renderProfileSettingsFields() {
  const kEl = document.getElementById("profile-gemini-key");
  const dEl = document.getElementById("sync-detail-text");
  if (kEl) kEl.value = getGeminiKey();
  if (dEl) {
    const syncText = cloudConnected
      ? "Synced across devices"
      : (lastSyncError ? `Local only (${lastSyncError})` : "Local only (not connected)");
    dEl.textContent = `${syncText} • Agent: ${getGeminiKey() ? "Gemini Connected" : "Local Fallback"}`;
  }
}

export function setApp(next) {
  app = next;
}

/* =====================================================================
   PASSWORD GATE (SAVED ON DEVICE ONCE ENTERED) & FIXED SHARED SYNC
   ===================================================================== */
export function isPasswordUnlocked() {
  return localStorage.getItem(PASSWORD_UNLOCKED_KEY) === "1";
}

export function applyGateVisibility() {
  document.getElementById("password-gate")?.classList.toggle("hidden", isPasswordUnlocked());
}

window.unlockAppWithPassword = function(e) {
  if (e) e.preventDefault();
  const val = (document.getElementById("gate-password-input")?.value || "").trim();
  if (!val) return;
  localStorage.setItem(PASSWORD_UNLOCKED_KEY, "1");
  document.getElementById("gate-password-input").value = "";
  applyGateVisibility();
  bindCloudSync();
};

/* =====================================================================
   BACKUP EXPORT / IMPORT, PRINT & UTILITIES
   ===================================================================== */
window.savePlanFile = function() {
  const payload = { version: 4, exportedAt: new Date().toISOString(), state: app };
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" }));
  a.download = `meal-prep-backup-${todayIso}.json`;
  a.click();
  toast("Exported backup");
};

window.loadPlanFile = function(e) {
  const f = e.target.files?.[0];
  if (!f) return;
  const r = new FileReader();
  r.onload = ev => {
    try {
      const parsed = JSON.parse(String(ev.target.result || "{}"));
      app = normalizeState(parsed.state || parsed);
      persist();
      renderCurrentTab();
      toast("Backup imported");
    } catch (_) { toast("Invalid backup file", true); }
    e.target.value = "";
  };
  r.readAsText(f);
};

window.triggerPrint = function() { window.print(); };
