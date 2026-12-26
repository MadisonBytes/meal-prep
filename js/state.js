import { signInAnonymously, onAuthStateChanged } from "https://www.gstatic.com/firebasejs/13.4.0/firebase-auth.js";
import { doc, getDoc, setDoc, onSnapshot } from "https://www.gstatic.com/firebasejs/13.4.0/firebase-firestore.js";
import { CURRENT_USER_STORAGE, DEFAULT_PERSON_COLORS, DEVICE_ID, GEMINI_KEY_STORAGE, KEY, PASSWORD_UNLOCKED_KEY, SHARED_DOC_ID, auth, db } from "./config.js";
import { toast } from "./utils.js";
import { addDaysIso, currentMondayIso, formatSessionRange, getMondayIso, getSessionDates, todayIso } from "./dates.js";
import { defaultAutofillRules, defaultPersonTemplate, hydrateRecipe, normalizeAutofillRules, normalizeCustomStages, normalizePersonTemplate, sampleRecipes, sanitizeDayRecord } from "./models.js";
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

function sanitizeDaysMap(rawDays) {
  const out = {};
  if (rawDays && typeof rawDays === "object") {
    Object.entries(rawDays).forEach(([iso, rec]) => {
      if (/^\d{4}-\d{2}-\d{2}$/.test(iso)) out[iso] = sanitizeDayRecord(rec);
    });
  }
  return out;
}

export function createSessionRecord({ id, name, startDate, endDate, weeks = 1, days } = {}) {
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
    weeks: derivedWeeks,
    days: sanitizeDaysMap(days)
  };
}

function pickLegacyDaysForSession(session, legacyDays) {
  if (!legacyDays || !Object.keys(legacyDays).length) return {};
  const picked = {};
  getSessionDates(session.startDate, session.endDate).forEach(iso => {
    if (legacyDays[iso]) picked[iso] = sanitizeDayRecord(legacyDays[iso]);
  });
  return picked;
}

function defaultSessions(fallbackMon = currentMondayIso, legacyDays = null) {
  const mon = getMondayIso(fallbackMon || currentMondayIso);
  const rec = createSessionRecord({ id: `sess_default_${mon}`, startDate: mon, endDate: addDaysIso(mon, 6) });
  if (legacyDays) rec.days = pickLegacyDaysForSession(rec, legacyDays);
  return [rec];
}

function normalizeSessions(raw, fallbackMon = currentMondayIso, legacyDays = null) {
  const list = Array.isArray(raw) ? raw : [];
  const valid = list
    .filter(s => s && typeof s === "object" && s.startDate)
    .map(s => {
      const hasOwnDays = Boolean(s.days && typeof s.days === "object");
      const rec = createSessionRecord(s);
      if (!hasOwnDays && legacyDays) {
        rec.days = pickLegacyDaysForSession(rec, legacyDays);
      }
      return rec;
    });
  if (valid.length) return valid;
  return defaultSessions(fallbackMon, legacyDays);
}

function pruneScopeMap(rawMap, validSessionIds) {
  const out = {};
  if (!rawMap || typeof rawMap !== "object") return out;
  Object.entries(rawMap).forEach(([k, v]) => {
    if (k.startsWith("sess_")) {
      const belongs = validSessionIds.some(sid => k === sid || k.startsWith(`sess_${sid}_`));
      if (!belongs) return;
    }
    out[k] = v;
  });
  return out;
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
      name: "Person 1", color: DEFAULT_PERSON_COLORS.p1, sex: "female", age: 30, weightLbs: 145, heightFt: 5, heightIn: 5,
      activity: 1.375, goal: "maintain", calories: 1850, protein: 145, carbs: 185, fat: 58,
      macroPriority: "protein",
      template: defaultPersonTemplate("p1")
    },
    p2: {
      name: "Person 2", color: DEFAULT_PERSON_COLORS.p2, sex: "male", age: 32, weightLbs: 190, heightFt: 5, heightIn: 11,
      activity: 1.55, goal: "maintain", calories: 2500, protein: 195, carbs: 255, fat: 76,
      macroPriority: "calories",
      template: defaultPersonTemplate("p2")
    }
  },
  autofillRules: defaultAutofillRules(),
  recipes: sampleRecipes(),
  customStages: [],
  onHandByScope: {},
  checkedByScope: {},
  extraItemsByScope: {},
  groceryPrefs: {
    mergedGroups: {},   // groupId -> boolean
    customGroups: {},   // cleanedBaseKey -> customGroupLabel
    viewMode: "detailed" // "detailed" | "compact"
  },
  prepPrefs: {
    viewMode: "per_recipe", // "per_recipe" | "batched"
    showRecipeStickyNotes: false,
    checkedByScope: {},     // scopeKey -> { [masterStageKey]: boolean }
    checkedLabelsByScope: {}, // scopeKey -> { [labelKey]: boolean }
    customWavesByScope: {}, // scopeKey -> { waves: [{ id, waveType, sections: [{ id, stationKey, entryKeys }] }] }
    timerByScope: {}        // scopeKey -> { status, startedAt, lastResumedAt, accumulatedMs, stoppedAt, events, history }
  }
};

export function normalizeState(cand) {
  const d = (cand && typeof cand === "object") ? cand : {};
  const validTab = ["planner", "grocery", "portions", "recipes", "profile"].includes(d.tab) ? d.tab : "planner";
  const legacyDays = sanitizeDaysMap(d.days);
  const p1Raw = { ...app.people.p1, ...(d.people?.p1 || {}) };
  const p2Raw = { ...app.people.p2, ...(d.people?.p2 || {}) };
  p1Raw.color = normalizePersonHex(p1Raw.color, DEFAULT_PERSON_COLORS.p1);
  p2Raw.color = normalizePersonHex(p2Raw.color, DEFAULT_PERSON_COLORS.p2);
  p1Raw.macroPriority = p1Raw.macroPriority === "protein" ? "protein" : "calories";
  p2Raw.macroPriority = p2Raw.macroPriority === "protein" ? "protein" : "calories";
  p1Raw.template = normalizePersonTemplate(d.people?.p1?.template ?? p1Raw.template, "p1");
  p2Raw.template = normalizePersonTemplate(d.people?.p2?.template ?? p2Raw.template, "p2");

  const rawRecipes = Array.isArray(d.recipes)
    ? d.recipes
    : (d.recipes && typeof d.recipes === "object" ? Object.values(d.recipes) : null);
  const recipes = (rawRecipes && rawRecipes.length)
    ? rawRecipes.filter(r => r && typeof r === "object").map(hydrateRecipe)
    : sampleRecipes();

  const fallbackMon = getMondayIso(d.activeWeekStart || currentMondayIso);
  const sessions = normalizeSessions(d.sessions, fallbackMon, legacyDays);
  const validSessionIds = sessions.map(s => s.id);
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
    autofillRules: normalizeAutofillRules(d.autofillRules),
    recipes,
    customStages: normalizeCustomStages(d.customStages),
    onHandByScope: pruneScopeMap(d.onHandByScope, validSessionIds),
    checkedByScope: pruneScopeMap(d.checkedByScope, validSessionIds),
    extraItemsByScope: pruneScopeMap(d.extraItemsByScope, validSessionIds),
    groceryPrefs: {
      mergedGroups: (d.groceryPrefs?.mergedGroups && typeof d.groceryPrefs.mergedGroups === "object") ? d.groceryPrefs.mergedGroups : {},
      customGroups: (d.groceryPrefs?.customGroups && typeof d.groceryPrefs.customGroups === "object") ? d.groceryPrefs.customGroups : {},
      viewMode: d.groceryPrefs?.viewMode === "compact" ? "compact" : "detailed"
    },
    prepPrefs: {
      viewMode: ["per_recipe", "batched", "history"].includes(d.prepPrefs?.viewMode) ? d.prepPrefs.viewMode : "per_recipe",
      showRecipeStickyNotes: Boolean(d.prepPrefs?.showRecipeStickyNotes),
      checkedByScope: pruneScopeMap(d.prepPrefs?.checkedByScope, validSessionIds),
      checkedLabelsByScope: pruneScopeMap(d.prepPrefs?.checkedLabelsByScope, validSessionIds),
      customWavesByScope: pruneScopeMap(d.prepPrefs?.customWavesByScope, validSessionIds),
      timerByScope: pruneScopeMap(d.prepPrefs?.timerByScope, validSessionIds)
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

export function getSessionDays(session = getActiveSession()) {
  if (!session || typeof session !== "object") return {};
  if (!session.days || typeof session.days !== "object") session.days = {};
  return session.days;
}

export function getActiveSessionDays() {
  return getSessionDays(getActiveSession());
}

export function cleanupSessionScopedData(sessionId) {
  if (!sessionId) return;
  const matches = (k) => k === sessionId || k.startsWith(`sess_${sessionId}_`);
  const maps = [
    app.onHandByScope,
    app.checkedByScope,
    app.extraItemsByScope,
    app.prepPrefs?.checkedByScope,
    app.prepPrefs?.checkedLabelsByScope,
    app.prepPrefs?.customWavesByScope,
    app.prepPrefs?.timerByScope
  ];
  maps.forEach(m => {
    if (!m || typeof m !== "object") return;
    Object.keys(m).forEach(k => {
      if (matches(k)) delete m[k];
    });
  });
}

export function getActiveSessionDates() {
  const s = getActiveSession();
  return getSessionDates(s.startDate, s.endDate);
}

export function getGeminiKey() { return (localStorage.getItem(GEMINI_KEY_STORAGE) || "").trim(); }

export function getCurrentDevicePerson() {
  const raw = String(localStorage.getItem(CURRENT_USER_STORAGE) || "").trim();
  return (raw === "p1" || raw === "p2") ? raw : "";
}

export function setCurrentDevicePerson(pk) {
  const clean = (pk === "p1" || pk === "p2") ? pk : "";
  if (clean) localStorage.setItem(CURRENT_USER_STORAGE, clean);
  else localStorage.removeItem(CURRENT_USER_STORAGE);
  return clean;
}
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
        autofillRules: app.autofillRules,
        recipes: app.recipes,
        customStages: app.customStages,
        onHandByScope: app.onHandByScope,
        checkedByScope: app.checkedByScope,
        extraItemsByScope: app.extraItemsByScope,
        groceryPrefs: app.groceryPrefs,
        prepPrefs: app.prepPrefs
      }
    }));
    await setDoc(getSharedDocRef(), clean);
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
  if (isApplyingRemote || isLocalPreviewMode()) return;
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
  if (isLocalPreviewMode()) {
    setSyncStatus("preview", "Preview");
    return false;
  }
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

export function normalizePersonHex(hex, fallback) {
  const s = String(hex || "").trim();
  return /^#[0-9a-fA-F]{6}$/.test(s) ? s.toLowerCase() : fallback;
}

function hexToRgb(hex) {
  const h = hex.replace("#", "");
  return {
    r: parseInt(h.slice(0, 2), 16),
    g: parseInt(h.slice(2, 4), 16),
    b: parseInt(h.slice(4, 6), 16)
  };
}

function darkenHex(hex, factor = 0.8) {
  const { r, g, b } = hexToRgb(hex);
  const toHex = n => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, "0");
  return `#${toHex(r * factor)}${toHex(g * factor)}${toHex(b * factor)}`;
}

export function applyPersonColorTheme(people = app?.people) {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  ["p1", "p2"].forEach(k => {
    const hex = normalizePersonHex(people?.[k]?.color, DEFAULT_PERSON_COLORS[k]);
    const { r, g, b } = hexToRgb(hex);
    root.style.setProperty(`--${k}`, hex);
    root.style.setProperty(`--${k}-deep`, darkenHex(hex, 0.84));
    root.style.setProperty(`--${k}-soft`, `rgba(${r}, ${g}, ${b}, 0.12)`);
    root.style.setProperty(`--${k}-border`, `rgba(${r}, ${g}, ${b}, 0.32)`);
    root.style.setProperty(`--${k}-text`, darkenHex(hex, 0.72));
    root.style.setProperty(`--${k}-glow`, `rgba(${r}, ${g}, ${b}, 0.45)`);
  });
}

export function setApp(next) {
  app = next;
  applyPersonColorTheme(app.people);
}

/* =====================================================================
   PASSWORD GATE, LOCAL PREVIEW & GUEST MODE
   ===================================================================== */
export function isLocalHostEnv() {
  if (typeof window === "undefined") return false;
  const h = window.location.hostname;
  return h === "localhost" || h === "127.0.0.1" || h === "" || window.location.protocol === "file:";
}

export function isLocalPreviewMode() {
  if (typeof window === "undefined") return false;
  if (localStorage.getItem(PASSWORD_UNLOCKED_KEY) === "1") return false;
  const params = new URLSearchParams(window.location.search);
  if (params.get("lock") === "1") return false;
  if (params.get("demo") === "1" || params.get("preview") === "1") return true;
  if (sessionStorage.getItem("meal_prep_guest_preview") === "1") return true;
  return isLocalHostEnv();
}

export function isPasswordUnlocked() {
  return localStorage.getItem(PASSWORD_UNLOCKED_KEY) === "1";
}

export function applyGateVisibility() {
  const unlocked = isPasswordUnlocked() || isLocalPreviewMode();
  document.getElementById("password-gate")?.classList.toggle("hidden", unlocked);
  if (isLocalPreviewMode()) {
    setSyncStatus("preview", "Preview");
  }
}

export function seedPreviewDaysIfEmpty() {
  if (!isLocalPreviewMode()) return;
  const hasAnyMeals = (app.sessions || []).some(sess =>
    Object.values(sess?.days || {}).some(day =>
      day && Object.values(day).some(slot => {
        if (!slot) return false;
        const check = v => Array.isArray(v) ? v.some(Boolean) : Boolean(v);
        return check(slot.p1) || check(slot.p2);
      })
    )
  );
  if (hasAnyMeals) return;
  const dates = getActiveSessionDates();
  if (!dates.length) return;
  const days = getActiveSessionDays();
  dates.slice(0, 4).forEach((iso, idx) => {
    const rec = sanitizeDayRecord({});
    rec.Breakfast = {
      p1: { recipeId: "r_yogurt_bowl", portions: 1, sides: [] },
      p2: { recipeId: "r_yogurt_bowl", portions: 1.25, sides: [] }
    };
    rec.Lunch = {
      p1: { recipeId: "r_bowls", portions: 1, sides: [{ recipeId: "r_roasted_broccoli", portions: 1 }] },
      p2: { recipeId: "r_bowls", portions: 1.5, sides: [{ recipeId: "r_roasted_broccoli", portions: 1 }] }
    };
    rec.Dinner = {
      p1: { recipeId: "r_skillet", portions: 1, sides: idx % 2 === 0 ? [{ recipeId: "r_roasted_broccoli", portions: 1 }] : [] },
      p2: { recipeId: "r_skillet", portions: 1.5, sides: idx % 2 === 0 ? [{ recipeId: "r_roasted_broccoli", portions: 1 }] : [] }
    };
    rec.Snack = {
      p1: [{ recipeId: "r_cottage_snack", portions: 1, sides: [] }],
      p2: [{ recipeId: "r_cottage_snack", portions: 1, sides: [] }]
    };
    days[iso] = rec;
  });
}

window.continueAsGuest = function() {
  sessionStorage.setItem("meal_prep_guest_preview", "1");
  seedPreviewDaysIfEmpty();
  applyGateVisibility();
  renderCurrentTab();
  toast("Guest preview mode (local only)");
};

window.unlockAppWithPassword = function(e) {
  if (e) e.preventDefault();
  const val = (document.getElementById("gate-password-input")?.value || "").trim();
  if (!val) return;
  sessionStorage.removeItem("meal_prep_guest_preview");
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

function buildPrintableDocument() {
  const title = document.getElementById("top-page-title")?.textContent?.trim() || "Meal Prep";
  const subtitle = document.getElementById("header-subtitle")?.textContent?.trim() || "";
  const activeSec = document.getElementById(`sec-${app.tab}`);
  const clone = activeSec ? activeSec.cloneNode(true) : null;
  if (clone) {
    clone.classList.remove("hidden");
    clone.querySelectorAll(".no-print, .scope-bar, .pantry-pill, button").forEach(el => {
      if (el.tagName === "BUTTON") {
        // Keep clickable meal rows / sticky notes readable as static blocks
        if (el.classList.contains("session-meal-row") || el.classList.contains("sticky-note")) {
          const div = document.createElement("div");
          div.className = el.className;
          div.innerHTML = el.innerHTML;
          el.replaceWith(div);
        } else {
          el.remove();
        }
      } else {
        el.remove();
      }
    });
  }

  const bodyHtml = clone ? clone.innerHTML : "<p>Nothing to print on this page.</p>";
  const plainText = [
    `${title}${subtitle ? ` — ${subtitle}` : ""}`,
    "=".repeat(32),
    (clone?.innerText || "").replace(/\n{3,}/g, "\n\n").trim()
  ].join("\n");

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${title} — Meal Prep</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", Arial, sans-serif; color: #0f172a; background: #fff; margin: 0; padding: 18px; line-height: 1.45; }
    .print-bar { display: flex; justify-content: space-between; align-items: center; gap: 10px; padding-bottom: 12px; margin-bottom: 14px; border-bottom: 1px solid #e2e8f0; }
    .print-bar h1 { margin: 0; font-size: 20px; }
    .print-bar p { margin: 2px 0 0; font-size: 12px; color: #64748b; }
    .print-btn { background: #2563eb; color: #fff; border: none; border-radius: 10px; padding: 8px 14px; font-size: 14px; font-weight: 700; cursor: pointer; }
    .ios-card, .session-day-card, .prep-guide-card, .recipe-card, .aisle-card { border: 1px solid #e2e8f0; border-radius: 12px; padding: 12px; margin-bottom: 12px; break-inside: avoid; }
    .session-day-head, .aisle-header { display: flex; justify-content: space-between; align-items: center; font-weight: 700; padding-bottom: 6px; margin-bottom: 6px; border-bottom: 1px solid #e2e8f0; }
    .session-meal-row { display: flex; justify-content: space-between; align-items: center; padding: 6px 0; border-bottom: 1px solid #f1f5f9; }
    .session-meal-row:last-child { border-bottom: none; }
    .day-cal-pills, .session-meal-left { display: flex; align-items: center; gap: 6px; }
    .slot-tag, .cat-pill, .day-cal-pill { font-size: 11px; font-weight: 700; padding: 2px 7px; border-radius: 999px; background: #f1f5f9; }
    .p-dot { width: 8px; height: 8px; border-radius: 50%; display: inline-block; }
    .p-dot.p1 { background: #10b981; }
    .p-dot.p2 { background: #6366f1; }
    .kpi-strip, .cal-summary-grid, .portion-strip { display: flex; gap: 12px; flex-wrap: wrap; margin-bottom: 10px; }
    .grocery-row, .grocery-compact-row { display: flex; justify-content: space-between; padding: 5px 0; border-bottom: 1px solid #f1f5f9; }
    .sticky-notes-grid { display: grid; grid-template-columns: repeat(2, 1fr); gap: 8px; }
    .sticky-note { border: 1px solid #cbd5e1; border-radius: 8px; padding: 8px; }
    .hidden { display: none !important; }
    @media print { .print-btn { display: none !important; } body { padding: 0; } }
  </style>
</head>
<body>
  <div class="print-bar">
    <div>
      <h1>${title}</h1>
      ${subtitle ? `<p>${subtitle}</p>` : ""}
    </div>
    <button type="button" class="print-btn" onclick="window.print()">Print</button>
  </div>
  ${bodyHtml}
</body>
</html>`;

  return { title, subtitle, html, plainText };
}

window.triggerPrint = async function() {
  // Prep Guide prints as a shareable sticky-notes-only PDF on all devices
  if (app.tab === "portions" && typeof window.exportPrepGuidePdf === "function") {
    return window.exportPrepGuidePdf();
  }

  const isStandalone = Boolean(window.navigator.standalone) || Boolean(window.matchMedia?.("(display-mode: standalone)")?.matches);
  const isMobile = /iPhone|iPad|iPod|Android/i.test(navigator.userAgent || "") || (navigator.maxTouchPoints > 1 && window.innerWidth <= 1024);

  // On desktop browsers, use native print directly
  if (!isStandalone && !isMobile) {
    window.print();
    return;
  }

  // On mobile devices (especially iOS Home Screen / standalone web apps where window.print() does nothing):
  const { title, html, plainText } = buildPrintableDocument();

  // 1. Open native mobile Share Sheet (includes AirPrint / Print, Save to Files, Notes, etc.)
  if (typeof navigator.share === "function") {
    try {
      const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, "-") || "meal-prep";
      if (typeof File === "function") {
        const htmlFile = new File([html], `${slug}.html`, { type: "text/html" });
        if (typeof navigator.canShare === "function" && navigator.canShare({ files: [htmlFile] })) {
          await navigator.share({ files: [htmlFile] });
          return;
        }
      }
      await navigator.share({ title: `${title} — Meal Prep`, text: plainText });
      return;
    } catch (err) {
      if (err?.name === "AbortError") return; // user closed share sheet
    }
  }

  // 2. Fallback: open a standalone printable page in a real browser tab (where Safari/Chrome Print works)
  try {
    const blob = new Blob([html], { type: "text/html" });
    const url = URL.createObjectURL(blob);
    const win = window.open(url, "_blank");
    if (win) {
      setTimeout(() => URL.revokeObjectURL(url), 60000);
      return;
    }
    URL.revokeObjectURL(url);
  } catch (_) {}

  // 3. Final fallback
  window.print();
};
