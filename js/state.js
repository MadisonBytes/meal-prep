import { signInAnonymously, onAuthStateChanged } from "https://www.gstatic.com/firebasejs/13.4.0/firebase-auth.js";
import { doc, getDoc, setDoc, onSnapshot } from "https://www.gstatic.com/firebasejs/13.4.0/firebase-firestore.js";
import { DEVICE_ID, GEMINI_KEY_STORAGE, KEY, PASSWORD_UNLOCKED_KEY, SHARED_DOC_ID, auth, db } from "./config.js";
import { toast } from "./utils.js";
import { addDaysIso, currentMondayIso, formatSessionRange, getDowIndex, getMondayIso, getSessionDates, getWeekDates, todayIso } from "./dates.js";
import { defaultWeeklyTemplate, emptyDayRecord, getPersonSlotList, hydrateRecipe, normalizeWeeklyTemplate, sampleRecipes, sanitizeDayRecord } from "./models.js";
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

export function createSessionRecord({ id, name, startDate, weeks = 1 } = {}) {
  const mon = getMondayIso(startDate || currentMondayIso);
  const wks = Math.max(1, Math.min(8, Math.round(Number(weeks) || 1)));
  const cleanName = String(name || "").trim() || formatSessionRange(mon, wks);
  return {
    id: String(id || `sess_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`),
    name: cleanName,
    startDate: mon,
    weeks: wks
  };
}

function defaultSessions(fallbackMon = currentMondayIso) {
  const mon = getMondayIso(fallbackMon || currentMondayIso);
  return [createSessionRecord({ id: `sess_default_${mon}`, startDate: mon, weeks: 1 })];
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
  batchScope: { mode: "session", customStart: currentMondayIso, customEnd: addDaysIso(currentMondayIso, 13) },
  autoFit: false,
  people: {
    p1: {
      name: "Person 1", sex: "female", age: 30, weightLbs: 145, heightFt: 5, heightIn: 5,
      activity: 1.375, goal: "maintain", calories: 1850, protein: 145, carbs: 185, fat: 58,
      template: defaultWeeklyTemplate()
    },
    p2: {
      name: "Person 2", sex: "male", age: 32, weightLbs: 190, heightFt: 5, heightIn: 11,
      activity: 1.55, goal: "maintain", calories: 2500, protein: 195, carbs: 255, fat: 76,
      template: defaultWeeklyTemplate()
    }
  },
  recipes: sampleRecipes(),
  days: {},
  onHandByScope: {},
  checkedByScope: {},
  groceryPrefs: {
    mergedGroups: {},   // groupId -> boolean
    customGroups: {},   // cleanedBaseKey -> customGroupLabel
    viewMode: "detailed" // "detailed" | "compact"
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
  p1Raw.template = normalizeWeeklyTemplate(d.people?.p1?.template);
  p2Raw.template = normalizeWeeklyTemplate(d.people?.p2?.template);

  const rawRecipes = Array.isArray(d.recipes)
    ? d.recipes
    : (d.recipes && typeof d.recipes === "object" ? Object.values(d.recipes) : null);
  const recipes = (rawRecipes && rawRecipes.length)
    ? rawRecipes.filter(r => r && typeof r === "object").map(hydrateRecipe)
    : sampleRecipes();

  const fallbackMon = getMondayIso(d.activeWeekStart || currentMondayIso);
  const sessions = normalizeSessions(d.sessions, fallbackMon);
  const activeSession = sessions.find(s => s.id === d.activeSessionId) || sessions[0];
  const sessionDates = getSessionDates(activeSession.startDate, activeSession.weeks);
  const rawSelDay = /^\d{4}-\d{2}-\d{2}$/.test(String(d.selectedDayIso || "")) ? String(d.selectedDayIso) : "";
  const selectedDayIso = sessionDates.includes(rawSelDay)
    ? rawSelDay
    : (sessionDates.includes(todayIso) ? todayIso : sessionDates[0]);

  return {
    tab: validTab,
    plannerView: d.plannerView === "day" ? "day" : "list",
    sessions,
    activeSessionId: activeSession.id,
    activeWeekStart: activeSession.startDate,
    selectedDayIso,
    batchScope: (d.batchScope && typeof d.batchScope === "object") ? d.batchScope : { mode: "session", customStart: activeSession.startDate, customEnd: sessionDates[sessionDates.length - 1] },
    autoFit: Boolean(d.autoFit),
    people: { p1: p1Raw, p2: p2Raw },
    recipes,
    days: rawDays,
    onHandByScope: (d.onHandByScope && typeof d.onHandByScope === "object") ? d.onHandByScope : {},
    checkedByScope: (d.checkedByScope && typeof d.checkedByScope === "object") ? d.checkedByScope : {},
    groceryPrefs: {
      mergedGroups: (d.groceryPrefs?.mergedGroups && typeof d.groceryPrefs.mergedGroups === "object") ? d.groceryPrefs.mergedGroups : {},
      customGroups: (d.groceryPrefs?.customGroups && typeof d.groceryPrefs.customGroups === "object") ? d.groceryPrefs.customGroups : {},
      viewMode: d.groceryPrefs?.viewMode === "compact" ? "compact" : "detailed"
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
  return getSessionDates(s.startDate, s.weeks);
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

function applyRemoteState(remoteState, applyPins = false) {
  try {
    isApplyingRemote = true;
    const curTab = app.tab;
    const curScope = app.batchScope;
    app = normalizeState(remoteState);
    app.tab = curTab;
    app.batchScope = curScope;
    if (applyPins) {
      applyPinnedTemplatesForDates(getActiveSessionDates());
    }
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
        days: app.days,
        onHandByScope: app.onHandByScope,
        checkedByScope: app.checkedByScope,
        groceryPrefs: app.groceryPrefs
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
    applyRemoteState(snap.data().state, true);
  }

  cloudConnected = true;
  reconnectAttempts = 0;
  setSyncStatus("live", "Synced");

  if (unsubscribeSnapshot) { unsubscribeSnapshot(); unsubscribeSnapshot = null; }
  unsubscribeSnapshot = onSnapshot(ref, (s) => {
    cloudConnected = true;
    if (s.exists() && s.data()?.updatedBy !== DEVICE_ID && s.data()?.state) {
      applyRemoteState(s.data().state, false);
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
   PINNED TEMPLATE ITEMS APPLICATION (NON-DESTRUCTIVE, RESPECTS CLEARS)
   ===================================================================== */
export function applyPinnedTemplatesForDates(dates) {
  let changed = false;
  dates.forEach(iso => {
    if (iso < todayIso) return; // Never modify past days
    const dow = getDowIndex(iso);
    if (!app.days[iso]) app.days[iso] = emptyDayRecord();
    const dayRec = app.days[iso];
    if (!dayRec._cleared || typeof dayRec._cleared !== "object") dayRec._cleared = {};

    ["p1", "p2"].forEach(pk => {
      const tpl = normalizeWeeklyTemplate(app.people[pk]?.template);
      const dayRule = tpl.days[dow] || { Breakfast: true, Lunch: true, Dinner: true, snacks: 1 };

      tpl.pinned.forEach(pin => {
        if (!pin.dayMask.includes(dow)) return;
        if (!app.recipes.some(r => r && r.id === pin.recipeId)) return;
        const slot = pin.slot;

        if (slot === "Snack") {
          if ((dayRule.snacks ?? 1) <= 0) return;
          const clearKey = `${pk}:Snack:${pin.id}`;
          if (dayRec._cleared[clearKey]) return;
          const arr = getPersonSlotList(dayRec.Snack, pk, "Snack");
          if (arr.some(e => e && (e.pinnedId === pin.id || e.recipeId === pin.recipeId))) return;
          const emptyIdx = arr.findIndex(e => !e?.recipeId);
          const entry = { recipeId: pin.recipeId, portions: pin.portions, sides: [], pinnedId: pin.id };
          if (emptyIdx >= 0) {
            arr[emptyIdx] = entry;
          } else {
            arr.push(entry);
          }
          dayRec.Snack[pk] = arr;
          changed = true;
        } else {
          if (!dayRule[slot]) return;
          const clearKey = `${pk}:${slot}`;
          if (dayRec._cleared[clearKey]) return;
          if (dayRec[slot][pk]?.recipeId) return; // Non-destructive: never overwrite filled slot
          dayRec[slot][pk] = { recipeId: pin.recipeId, portions: pin.portions, sides: [], pinnedId: pin.id };
          changed = true;
        }
      });
    });
  });
  return changed;
}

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
