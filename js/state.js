import { signInAnonymously, onAuthStateChanged } from "https://www.gstatic.com/firebasejs/13.4.0/firebase-auth.js";
import { doc, getDoc, setDoc, onSnapshot } from "https://www.gstatic.com/firebasejs/13.4.0/firebase-firestore.js";
import { DEVICE_ID, GEMINI_KEY_STORAGE, KEY, PASSWORD_UNLOCKED_KEY, SHARED_DOC_ID, auth, db } from "./config.js";
import { toast } from "./utils.js";
import { addDaysIso, currentMondayIso, getDowIndex, getMondayIso, getWeekDates, todayIso } from "./dates.js";
import { defaultWeeklyTemplate, emptyDayRecord, getPersonSlotList, hydrateRecipe, normalizeWeeklyTemplate, sampleRecipes, sanitizeDayRecord } from "./models.js";
import { renderCurrentTab } from "./navigation.js";

let unsubscribeSnapshot = null;
let saveDebounceTimer = null;
let isApplyingRemote = false;
let cloudConnected = false;

export let app = {
  tab: "planner",
  activeWeekStart: currentMondayIso,
  selectedDayIso: todayIso,
  batchScope: { mode: "1w", customStart: currentMondayIso, customEnd: addDaysIso(currentMondayIso, 13) },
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

  return {
    tab: validTab,
    activeWeekStart: getMondayIso(d.activeWeekStart || currentMondayIso),
    selectedDayIso: /^\d{4}-\d{2}-\d{2}$/.test(String(d.selectedDayIso || "")) ? String(d.selectedDayIso) : getMondayIso(d.activeWeekStart || currentMondayIso),
    batchScope: (d.batchScope && typeof d.batchScope === "object") ? d.batchScope : { mode: "1w", customStart: currentMondayIso, customEnd: addDaysIso(currentMondayIso, 13) },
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

export function getGeminiKey() { return (localStorage.getItem(GEMINI_KEY_STORAGE) || "").trim(); }
function getSharedDocRef() { return doc(db, "mealPrepHouseholds", SHARED_DOC_ID); }

function setSyncStatus(mode, label) {
  const chip = document.getElementById("sync-status-chip");
  const txt = document.getElementById("sync-status-label");
  if (chip) chip.className = "sync-pill " + (mode || "");
  if (txt) txt.textContent = label;
}

export function persist(syncRemote = true) {
  try { localStorage.setItem(KEY, JSON.stringify(app)); } catch (_) {}
  if (syncRemote) scheduleCloudSave();
}

async function pushCloud() {
  if (!cloudConnected || isApplyingRemote) return;
  setSyncStatus("saving", "Saving…");
  try {
    const clean = JSON.parse(JSON.stringify({
      updatedAt: new Date().toISOString(),
      updatedBy: DEVICE_ID,
      state: {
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
    setSyncStatus("live", "Synced");
  } catch (_) {
    setSyncStatus("", "Local");
  }
}

function scheduleCloudSave() {
  if (!cloudConnected || isApplyingRemote) return;
  setSyncStatus("saving", "Saving…");
  clearTimeout(saveDebounceTimer);
  saveDebounceTimer = setTimeout(() => pushCloud(), 350);
}

export async function bindCloudSync() {
  if (!isPasswordUnlocked()) return;
  if (unsubscribeSnapshot) { unsubscribeSnapshot(); unsubscribeSnapshot = null; }
  try {
    await signInAnonymously(auth);
  } catch (_) {
    setSyncStatus("", "Local");
    return;
  }

  onAuthStateChanged(auth, async (user) => {
    if (!user) return;
    const ref = getSharedDocRef();
    try {
      const snap = await getDoc(ref);
      if (snap.exists() && snap.data()?.state) {
        isApplyingRemote = true;
        const curTab = app.tab;
        const curScope = app.batchScope;
        app = normalizeState(snap.data().state);
        app.tab = curTab;
        app.batchScope = curScope;
        applyPinnedTemplatesForDates(getWeekDates(app.activeWeekStart));
        try { localStorage.setItem(KEY, JSON.stringify(app)); } catch (_) {}
        isApplyingRemote = false;
        renderCurrentTab();
      }
      cloudConnected = true;
      setSyncStatus("live", "Synced");
      if (unsubscribeSnapshot) unsubscribeSnapshot();
      unsubscribeSnapshot = onSnapshot(ref, (s) => {
        if (!s.exists() || s.data()?.updatedBy === DEVICE_ID || !s.data()?.state) return;
        isApplyingRemote = true;
        const curTab = app.tab;
        const curScope = app.batchScope;
        app = normalizeState(s.data().state);
        app.tab = curTab;
        app.batchScope = curScope;
        try { localStorage.setItem(KEY, JSON.stringify(app)); } catch (_) {}
        isApplyingRemote = false;
        renderCurrentTab();
        setSyncStatus("live", "Synced");
      }, () => setSyncStatus("", "Local"));
    } catch (_) {
      cloudConnected = true;
      setSyncStatus("", "Local");
    }
  });
}

window.saveProfileSettings = async function(notify = false) {
  const nextKey = (document.getElementById("profile-gemini-key")?.value || "").trim();
  localStorage.setItem(GEMINI_KEY_STORAGE, nextKey);
  renderProfileSettingsFields();
  await pushCloud();
  if (notify) toast("Saved");
};

export function renderProfileSettingsFields() {
  const kEl = document.getElementById("profile-gemini-key");
  const dEl = document.getElementById("sync-detail-text");
  if (kEl) kEl.value = getGeminiKey();
  if (dEl) dEl.textContent = `Always synced • Agent: ${getGeminiKey() ? "Gemini Connected" : "Local Fallback"}`;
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
