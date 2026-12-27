import { MEAL_SLOTS } from "./config.js";
import { esc, toast } from "./utils.js";
import { app, getActiveSession, getCurrentDevicePerson, persist, setCurrentDevicePerson } from "./state.js";
import { getActiveBatchRange, renderScopeBar } from "./navigation.js";
import { displayPersonName } from "./calendar.js";
import { batchDemandForScope } from "./grocery.js";
import { computeStageSchedule, formatDurationMin, formatPortionWeightSummaryLines, formatRecipeIngredientAmount, getPrepStageMeta, renderSingleStickyNoteHtml, renderStageStickyNotesHtml, renderStagesViewHtml } from "./stages.js";
import { refreshOpenRecipeDetail } from "./recipes.js";
import { buildStickyNotesPdfBlob } from "./prep-pdf.js";
import { resolveBatchedKitchenPlan, serializeSectionsToCustomLayout, wouldSectionDepCreateCycle } from "./batch-waves.js";
import { openPrepRetroPage, renderPrepRetroHtml } from "./prep-retro.js";

/* =====================================================================
   PREP DAY & PORTION GUIDE
   - View 1: Per Recipe (Sticky notes per recipe)
   - View 2: Batched (Guided & customizable waves/sections of sticky notes)
   ===================================================================== */

let batchedEditMode = false;
let movingNoteMasterKey = null;
let draggingNoteMasterKey = null;
let prepTimerLogOpen = false;
let prepTimerIntervalId = null;
let prepCelebrationCleanup = null;

function formatShortSlashDate(iso) {
  const [y, m, d] = String(iso || "").split("-");
  if (!y || !m || !d) return String(iso || "");
  return `${m.padStart(2, "0")}/${d.padStart(2, "0")}/${y.slice(-2)}`;
}

function ensurePrepPrefs() {
  if (!app.prepPrefs || typeof app.prepPrefs !== "object") {
    app.prepPrefs = {
      viewMode: "per_recipe",
      showRecipeStickyNotes: false,
      checkedByScope: {},
      checkedLabelsByScope: {},
      customWavesByScope: {},
      timerByScope: {}
    };
  }
  if (!["per_recipe", "batched", "history"].includes(app.prepPrefs.viewMode)) {
    app.prepPrefs.viewMode = "per_recipe";
  }
  if (typeof app.prepPrefs.showRecipeStickyNotes !== "boolean") {
    app.prepPrefs.showRecipeStickyNotes = false;
  }
  if (!app.prepPrefs.checkedByScope) app.prepPrefs.checkedByScope = {};
  if (!app.prepPrefs.checkedLabelsByScope) app.prepPrefs.checkedLabelsByScope = {};
  if (!app.prepPrefs.customWavesByScope) app.prepPrefs.customWavesByScope = {};
  if (!app.prepPrefs.timerByScope) app.prepPrefs.timerByScope = {};
  return app.prepPrefs;
}

function getScopeMap(rootObj, scopeKey) {
  if (!rootObj[scopeKey] || typeof rootObj[scopeKey] !== "object") rootObj[scopeKey] = {};
  return rootObj[scopeKey];
}

function getPrepViewMode() {
  const m = ensurePrepPrefs().viewMode;
  return ["per_recipe", "batched", "history"].includes(m) ? m : "per_recipe";
}

window.setPrepViewMode = function(mode) {
  const prefs = ensurePrepPrefs();
  prefs.viewMode = ["per_recipe", "batched", "history"].includes(mode) ? mode : "per_recipe";
  movingNoteMasterKey = null;
  draggingNoteMasterKey = null;
  persist(false);
  renderPortions();
};

window.setBatchedEditMode = function(isEdit) {
  batchedEditMode = Boolean(isEdit);
  movingNoteMasterKey = null;
  draggingNoteMasterKey = null;
  renderPortions();
};

window.togglePrepStickyNotes = function() {
  const prefs = ensurePrepPrefs();
  prefs.showRecipeStickyNotes = !prefs.showRecipeStickyNotes;
  persist(false);
  renderPortions();
};

export function renderStagesListHtml(stages, ingredients = [], mult = 1) {
  return renderStagesViewHtml({ stages, ingredients, mult });
}

/* =====================================================================
   BUILD PER-BATCH STAGES WITH FINAL "PORTION & LABEL" STAGE
   ===================================================================== */
export function buildBatchPortionLabels(batch) {
  const r = batch.recipe;
  const srv = r.servings > 0 ? r.servings : 1;
  const slotOrder = new Map(MEAL_SLOTS.map((s, i) => [s, i]));

  const enriched = (batch.containers || []).map(c => {
    const portions = Number((Number(c.portions) || 0).toFixed(2));
    const grams = r.totalWeightGrams > 0
      ? Math.round(r.totalWeightGrams * (c.portions / srv))
      : 0;
    const oz = grams > 0 ? Number((grams / 28.3495).toFixed(1)) : 0;
    return { c, portions, grams, oz };
  });

  enriched.sort((a, b) => {
    if (a.grams !== b.grams) return b.grams - a.grams;
    if (Math.abs(a.portions - b.portions) > 0.005) return b.portions - a.portions;
    if (a.c.pk !== b.c.pk) return a.c.pk.localeCompare(b.c.pk);
    if (a.c.dateIso !== b.c.dateIso) return a.c.dateIso.localeCompare(b.c.dateIso);
    const sa = slotOrder.get(a.c.slot) ?? 99;
    const sb = slotOrder.get(b.c.slot) ?? 99;
    return sa - sb;
  });

  return enriched.map(({ c, portions, grams, oz }, idx) => ({
    labelKey: `${r.id}__${c.dateIso}__${c.slot}__${c.pk}__${idx}`,
    person: displayPersonName(c.pk),
    pk: c.pk,
    dateIso: c.dateIso,
    dateLabel: formatShortSlashDate(c.dateIso),
    slot: c.slot,
    isSide: Boolean(c.isSide),
    portions,
    weightGrams: grams,
    weightOz: oz
  }));
}

export function buildBatchStagesWithPortionLabel(batch) {
  const r = batch.recipe;
  const baseStages = Array.isArray(r.stages) ? r.stages.map(st => ({ ...st })) : [];
  const portionLabels = buildBatchPortionLabels(batch);

  const dependedIds = new Set();
  baseStages.forEach(st => {
    (Array.isArray(st.dependsOn) ? st.dependsOn : []).forEach(d => dependedIds.add(d));
  });
  const leafIds = baseStages.filter(st => !dependedIds.has(st.id)).map(st => st.id);

  const p1n = displayPersonName("p1");
  const p2n = displayPersonName("p2");
  const splitParts = [];
  if (batch.p1Count > 0) splitParts.push(`${batch.p1Count} ${p1n}`);
  if (batch.p2Count > 0) splitParts.push(`${batch.p2Count} ${p2n}`);
  const count = portionLabels.length;

  const finalStage = {
    id: "__portion_label__",
    station: "portion_label",
    instruction: `Weigh & label ${count} container${count === 1 ? "" : "s"}${splitParts.length ? ` (${splitParts.join(", ")})` : ""}.`,
    durationMin: Math.max(3, Math.min(20, Math.ceil(count * 1.5))),
    delayMin: 0,
    dependsOn: leafIds,
    ingredientIds: [],
    portionLabels
  };

  return {
    stages: [...baseStages, finalStage],
    portionLabels
  };
}

export function formatLeftoversPillHtml(batchTotalSrv, scheduledSrv) {
  const rawLeftover = Math.max(0, (Number(batchTotalSrv) || 0) - (Number(scheduledSrv) || 0));
  const leftover = rawLeftover > 0.02 ? Number(rawLeftover.toFixed(2)) : 0;
  const label = leftover > 0 ? `${leftover} leftover srv` : "0 leftovers";
  return `<span class="cat-pill num ${leftover > 0 ? "prep-leftover-pill" : ""}">${label}</span>`;
}

export function getPrepContextForRecipe(recipeId) {
  const scopeKey = getActiveBatchRange().key;
  const batches = batchDemandForScope();
  const batch = batches.find(b => b.recipe.id === recipeId);
  if (!batch) return null;

  const r = batch.recipe;
  const srv = r.servings > 0 ? r.servings : 1;
  const mult = batch.batchMult || Math.max(1, Math.ceil((batch.totalSrv / srv) - 1e-6));
  const batchTotalSrv = mult * srv;
  const rawLeftover = Math.max(0, batchTotalSrv - batch.totalSrv);
  const leftoverSrv = rawLeftover > 0.02 ? Number(rawLeftover.toFixed(2)) : 0;
  const { stages, portionLabels } = buildBatchStagesWithPortionLabel(batch);
  const sched = computeStageSchedule(stages);
  const checkedStages = ensurePrepPrefs().checkedByScope[scopeKey] || {};
  const doneCount = sched.items.filter(it => Boolean(checkedStages[`${r.id}::${it.id}`])).length;

  return {
    scopeKey,
    mult,
    batchTotalSrv,
    scheduledSrv: batch.totalSrv,
    leftoverSrv,
    stages,
    portionLabels,
    totalMin: sched.totalMin,
    doneCount,
    totalSteps: sched.items.length
  };
}

/* =====================================================================
   PREP SESSION TIMER & CHECK-OFF HISTORY LOG
   ===================================================================== */
function createEmptyTimerState() {
  return {
    status: "idle", // "idle" | "running" | "paused" | "stopped"
    startedAt: null,
    lastResumedAt: null,
    accumulatedMs: 0,
    stoppedAt: null,
    events: [],
    history: []
  };
}

function ensureScopeTimer(scopeKey) {
  const prefs = ensurePrepPrefs();
  const raw = prefs.timerByScope[scopeKey];
  if (!raw || typeof raw !== "object") {
    prefs.timerByScope[scopeKey] = createEmptyTimerState();
    return prefs.timerByScope[scopeKey];
  }
  if (!["idle", "running", "paused", "stopped"].includes(raw.status)) raw.status = "idle";
  if (!Number.isFinite(Number(raw.accumulatedMs))) raw.accumulatedMs = 0;
  if (!Array.isArray(raw.events)) raw.events = [];
  if (!Array.isArray(raw.history)) raw.history = [];
  return raw;
}

function getTimerElapsedMs(timer, now = Date.now()) {
  if (!timer) return 0;
  const base = Math.max(0, Number(timer.accumulatedMs) || 0);
  if (timer.status === "running" && Number(timer.lastResumedAt) > 0) {
    return base + Math.max(0, now - Number(timer.lastResumedAt));
  }
  return base;
}

function formatTimerClock(ms) {
  const totalSec = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  const pad = (n) => String(n).padStart(2, "0");
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

function formatTimerShortElapsed(ms) {
  const totalSec = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  if (h > 0) return `${h}h ${m}m ${s}s`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}

function formatClockTimestamp(epochMs) {
  if (!epochMs) return "";
  try {
    return new Date(epochMs).toLocaleTimeString([], { hour: "numeric", minute: "2-digit", second: "2-digit" });
  } catch (_) {
    return "";
  }
}

function formatRunDate(epochMs) {
  if (!epochMs) return "";
  try {
    return new Date(epochMs).toLocaleDateString([], { month: "short", day: "numeric" });
  } catch (_) {
    return "";
  }
}

function buildPlannedSnapshotForScope(scopeKey) {
  const batches = batchDemandForScope();
  if (!batches.length) {
    return { summary: { totalKitchenMin: 0, backgroundMin: 0, totalSteps: 0 }, plannedSteps: [], sectionNumByKey: new Map() };
  }
  const customLayout = ensurePrepPrefs().customWavesByScope[scopeKey] || null;
  const resolved = resolveBatchedKitchenPlan(
    batches,
    buildBatchStagesWithPortionLabel,
    customLayout,
    app.autofillRules?.prepBatching
  );
  const sectionNumByKey = new Map();
  const plannedSteps = [];
  (resolved.sections || []).forEach(sec => {
    (sec.entries || []).forEach(e => {
      sectionNumByKey.set(e.masterKey, sec.sectionNum);
      const meta = e.item.meta || getPrepStageMeta(e.item.station);
      plannedSteps.push({
        masterKey: e.masterKey,
        recipeId: e.recipeId,
        recipeName: e.recipeName,
        stageId: e.item.id,
        stepNum: e.item.stepNum,
        station: e.item.station,
        stationLabel: meta.label,
        durationMin: Number(e.item.durationMin) || 0,
        sectionNum: sec.sectionNum
      });
    });
  });
  return { summary: resolved.summary, plannedSteps, sectionNumByKey };
}

function describeMasterStageKey(masterKey, scopeKey = getActiveBatchRange().key) {
  const [recipeId, stageId] = String(masterKey || "").split("::");
  if (!recipeId) return { label: "Prep step", recipeId: "", stageId: "", recipeName: "", station: "", stationLabel: "", plannedMin: 0, sectionNum: 0 };
  const batches = batchDemandForScope();
  const batch = batches.find(b => b.recipe.id === recipeId);
  const recipeName = batch?.recipe?.name || "Recipe";
  if (!batch) return { label: recipeName, recipeId, stageId, recipeName, station: "", stationLabel: "", plannedMin: 0, sectionNum: 0 };

  const { stages } = buildBatchStagesWithPortionLabel(batch);
  const sched = computeStageSchedule(stages);
  const item = sched.items.find(it => it.id === stageId);
  if (!item) return { label: recipeName, recipeId, stageId, recipeName, station: "", stationLabel: "", plannedMin: 0, sectionNum: 0 };

  const meta = item.meta || getPrepStageMeta(item.station);
  const rawInstr = String(item.instruction || "").trim().replace(/^\d+[.)]\s*/, "");
  const shortInstr = rawInstr.length > 52 ? `${rawInstr.slice(0, 51).trim()}…` : rawInstr;
  const label = shortInstr
    ? `${recipeName} — ${meta.label}: ${shortInstr}`
    : `${recipeName} — Step #${item.stepNum} (${meta.label})`;
  const snap = buildPlannedSnapshotForScope(scopeKey);
  const sectionNum = snap.sectionNumByKey.get(masterKey) || 0;
  return {
    label,
    recipeId,
    stageId,
    stepNum: item.stepNum,
    recipeName,
    station: item.station,
    stationLabel: meta.label,
    plannedMin: Number(item.durationMin) || 0,
    sectionNum,
    icon: meta.icon || ""
  };
}

function recordTimerEvent(scopeKey, payload) {
  const timer = ensureScopeTimer(scopeKey);
  const now = Date.now();
  const elapsedMs = getTimerElapsedMs(timer, now);
  const actorPk = payload.actorPk ?? getCurrentDevicePerson();
  const actorName = actorPk ? displayPersonName(actorPk) : "";
  timer.events.push({
    id: `ev_${now}_${Math.random().toString(36).slice(2, 6)}`,
    type: payload.type,
    at: now,
    elapsedMs,
    label: String(payload.label || ""),
    actorPk,
    actorName,
    recipeId: payload.recipeId || "",
    stageId: payload.stageId || "",
    stepNum: Number(payload.stepNum) || 0,
    recipeName: payload.recipeName || "",
    station: payload.station || "",
    stationLabel: payload.stationLabel || "",
    plannedMin: Number(payload.plannedMin) || 0,
    sectionNum: Number(payload.sectionNum) || 0,
    icon: payload.icon || "",
    masterKey: payload.masterKey || ""
  });
  if (timer.events.length > 400) {
    timer.events = timer.events.slice(-400);
  }
}

function logCheckEventIfTimerActive(scopeKey, isChecked, info) {
  const timer = ensureScopeTimer(scopeKey);
  if (timer.status !== "running" && timer.status !== "paused") return;
  recordTimerEvent(scopeKey, {
    ...info,
    type: isChecked ? "check" : "uncheck"
  });
}

function syncPrepTimerInterval() {
  if (prepTimerIntervalId) {
    clearInterval(prepTimerIntervalId);
    prepTimerIntervalId = null;
  }
  const scopeKey = getActiveBatchRange().key;
  const timer = ensureScopeTimer(scopeKey);
  if (timer.status !== "running") return;

  prepTimerIntervalId = setInterval(() => {
    const clockEl = document.getElementById("prep-timer-clock");
    if (!clockEl || app.tab !== "portions") {
      clearInterval(prepTimerIntervalId);
      prepTimerIntervalId = null;
      return;
    }
    const curTimer = ensureScopeTimer(getActiveBatchRange().key);
    if (curTimer.status !== "running") {
      clearInterval(prepTimerIntervalId);
      prepTimerIntervalId = null;
      return;
    }
    clockEl.textContent = formatTimerClock(getTimerElapsedMs(curTimer));
  }, 1000);
}

window.prepTimerStart = function() {
  const scopeKey = getActiveBatchRange().key;
  const timer = ensureScopeTimer(scopeKey);
  const now = Date.now();
  timer.status = "running";
  timer.startedAt = now;
  timer.lastResumedAt = now;
  timer.accumulatedMs = 0;
  timer.stoppedAt = null;
  timer.events = [];
  recordTimerEvent(scopeKey, { type: "start", label: "Started prep clock", icon: "▶" });
  persist();
  renderPortions();
  toast("Prep clock started");
};

window.prepTimerPause = function() {
  const scopeKey = getActiveBatchRange().key;
  const timer = ensureScopeTimer(scopeKey);
  if (timer.status !== "running") return;
  const now = Date.now();
  timer.accumulatedMs = getTimerElapsedMs(timer, now);
  timer.lastResumedAt = null;
  timer.status = "paused";
  recordTimerEvent(scopeKey, { type: "pause", label: "Paused for a break", icon: "⏸" });
  persist();
  renderPortions();
  toast("Prep clock paused");
};

window.prepTimerResume = function() {
  const scopeKey = getActiveBatchRange().key;
  const timer = ensureScopeTimer(scopeKey);
  if (timer.status !== "paused" && timer.status !== "stopped") return;
  const now = Date.now();
  timer.lastResumedAt = now;
  timer.stoppedAt = null;
  timer.status = "running";
  recordTimerEvent(scopeKey, { type: "resume", label: "Resumed prep clock", icon: "▶" });
  persist();
  renderPortions();
  toast("Prep clock resumed");
};

function getPrepCompletionCounts(scopeKey) {
  const checkedMap = ensurePrepPrefs().checkedByScope[scopeKey] || {};
  const batches = batchDemandForScope();
  let totalSteps = 0;
  let completedSteps = 0;
  batches.forEach(b => {
    const { stages } = buildBatchStagesWithPortionLabel(b);
    totalSteps += stages.length;
    stages.forEach(st => {
      if (checkedMap[`${b.recipe.id}::${st.id}`]) completedSteps++;
    });
  });
  return {
    totalSteps,
    completedSteps,
    allDone: totalSteps > 0 && completedSteps === totalSteps
  };
}

function stopPrepTimerForScope(scopeKey, { completedAll = false } = {}) {
  const timer = ensureScopeTimer(scopeKey);
  if (timer.status !== "running" && timer.status !== "paused") {
    return { stopped: false, elapsedMs: getTimerElapsedMs(timer) };
  }
  const now = Date.now();
  const totalElapsedMs = getTimerElapsedMs(timer, now);
  timer.accumulatedMs = totalElapsedMs;
  timer.lastResumedAt = null;
  timer.stoppedAt = now;
  timer.status = "stopped";
  recordTimerEvent(scopeKey, {
    type: "stop",
    label: completedAll ? "Completed all prep steps — clock stopped" : "Stopped prep clock",
    icon: completedAll ? "🎉" : "⏹"
  });

  // Archive completed run into history with planned snapshot for Retro comparisons
  const { totalSteps, completedSteps } = getPrepCompletionCounts(scopeKey);
  const snap = buildPlannedSnapshotForScope(scopeKey);
  timer.history.unshift({
    id: `run_${now}`,
    startedAt: timer.startedAt || now,
    stoppedAt: now,
    totalElapsedMs,
    completedSteps,
    totalSteps,
    plannedKitchenMin: snap.summary?.totalKitchenMin || 0,
    plannedBackgroundMin: snap.summary?.backgroundMin || 0,
    plannedSteps: snap.plannedSteps,
    events: timer.events.map(ev => ({ ...ev }))
  });
  if (timer.history.length > 25) timer.history = timer.history.slice(0, 25);

  return { stopped: true, elapsedMs: totalElapsedMs };
}

window.prepTimerStop = function() {
  const scopeKey = getActiveBatchRange().key;
  const res = stopPrepTimerForScope(scopeKey);
  if (!res.stopped) return;
  persist();
  renderPortions();
  toast(`Prep finished in ${formatTimerShortElapsed(res.elapsedMs)}`);
};

function dismissPrepCelebration() {
  if (typeof prepCelebrationCleanup === "function") {
    const fn = prepCelebrationCleanup;
    prepCelebrationCleanup = null;
    fn();
  }
}

window.dismissPrepCelebration = dismissPrepCelebration;

window.celebrationOpenRetro = function() {
  dismissPrepCelebration();
  const detailBackdrop = document.getElementById("recipe-detail-backdrop");
  if (detailBackdrop && !detailBackdrop.classList.contains("hidden") && typeof window.closeSheet === "function") {
    window.closeSheet("recipe-detail-backdrop");
  }
  window.setPrepViewMode("history");
};

function triggerPrepCelebration({ totalSteps = 0, stoppedClock = false, elapsedMs = 0 } = {}) {
  dismissPrepCelebration();

  const reducedMotion = Boolean(
    window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );

  // Subtle glow pulse on the timer card if visible
  const timerCard = document.querySelector("#sec-portions .prep-timer-card");
  if (timerCard) {
    timerCard.classList.remove("is-celebrating");
    void timerCard.offsetWidth;
    timerCard.classList.add("is-celebrating");
    setTimeout(() => timerCard.classList.remove("is-celebrating"), 1700);
  }

  let canvas = null;
  let rafId = null;

  if (!reducedMotion) {
    canvas = document.createElement("canvas");
    canvas.className = "prep-confetti-canvas no-print";
    canvas.setAttribute("aria-hidden", "true");
    document.body.appendChild(canvas);

    const ctx = canvas.getContext("2d");
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const resizeCanvas = () => {
      canvas.width = Math.floor(window.innerWidth * dpr);
      canvas.height = Math.floor(window.innerHeight * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    };
    resizeCanvas();

    const colors = [
      "#10b981", "#34d399", "#6366f1", "#38bdf8",
      "#ec4899", "#f59e0b", "#a78bfa", "#fb7185"
    ];
    const shapes = ["rect", "ribbon", "circle"];
    const particles = [];
    const w = window.innerWidth;
    const h = window.innerHeight;

    const spawnBurst = (originX, originY, angleMin, angleMax, count, speedMin, speedMax) => {
      for (let i = 0; i < count; i++) {
        const angle = angleMin + Math.random() * (angleMax - angleMin);
        const speed = speedMin + Math.random() * (speedMax - speedMin);
        particles.push({
          x: originX + (Math.random() - 0.5) * 24,
          y: originY + (Math.random() - 0.5) * 18,
          vx: Math.cos(angle) * speed,
          vy: Math.sin(angle) * speed,
          size: 6 + Math.random() * 6,
          color: colors[Math.floor(Math.random() * colors.length)],
          shape: shapes[Math.floor(Math.random() * shapes.length)],
          rotation: Math.random() * Math.PI * 2,
          vRot: (Math.random() - 0.5) * 0.24,
          tilt: Math.random() * Math.PI * 2,
          vTilt: 0.08 + Math.random() * 0.14,
          life: 0,
          maxLife: 135 + Math.random() * 65
        });
      }
    };

    // Left & right celebratory cannons + gentle top shower
    spawnBurst(w * 0.12, h * 0.88, -Math.PI * 0.44, -Math.PI * 0.16, 48, 10, 19);
    spawnBurst(w * 0.88, h * 0.88, -Math.PI * 0.84, -Math.PI * 0.56, 48, 10, 19);
    for (let i = 0; i < 36; i++) {
      particles.push({
        x: Math.random() * w,
        y: -14 - Math.random() * 140,
        vx: (Math.random() - 0.5) * 3.2,
        vy: 2.2 + Math.random() * 4.2,
        size: 6 + Math.random() * 5,
        color: colors[Math.floor(Math.random() * colors.length)],
        shape: shapes[Math.floor(Math.random() * shapes.length)],
        rotation: Math.random() * Math.PI * 2,
        vRot: (Math.random() - 0.5) * 0.2,
        tilt: Math.random() * Math.PI * 2,
        vTilt: 0.08 + Math.random() * 0.12,
        life: 0,
        maxLife: 155 + Math.random() * 70
      });
    }

    const tick = () => {
      ctx.clearRect(0, 0, window.innerWidth, window.innerHeight);
      let alive = 0;
      for (let i = 0; i < particles.length; i++) {
        const p = particles[i];
        p.life++;
        if (p.life > p.maxLife || p.y > window.innerHeight + 40) continue;
        alive++;

        p.vx *= 0.988;
        p.vy = p.vy * 0.988 + 0.28;
        p.x += p.vx + Math.sin(p.tilt) * 0.7;
        p.y += p.vy;
        p.rotation += p.vRot;
        p.tilt += p.vTilt;

        const fadeStart = p.maxLife * 0.72;
        const alpha = p.life > fadeStart
          ? Math.max(0, 1 - (p.life - fadeStart) / (p.maxLife - fadeStart))
          : 1;

        ctx.save();
        ctx.globalAlpha = alpha;
        ctx.translate(p.x, p.y);
        ctx.rotate(p.rotation);
        ctx.fillStyle = p.color;
        const wobbleY = Math.max(0.25, Math.abs(Math.cos(p.tilt)));

        if (p.shape === "circle") {
          ctx.beginPath();
          ctx.arc(0, 0, p.size * 0.42, 0, Math.PI * 2);
          ctx.fill();
        } else if (p.shape === "ribbon") {
          ctx.fillRect(-p.size * 0.75, -p.size * 0.22 * wobbleY, p.size * 1.5, p.size * 0.44 * wobbleY);
        } else {
          ctx.fillRect(-p.size * 0.5, -p.size * 0.35 * wobbleY, p.size, p.size * 0.7 * wobbleY);
        }
        ctx.restore();
      }

      if (alive > 0) {
        rafId = requestAnimationFrame(tick);
      } else {
        rafId = null;
        if (canvas && canvas.parentNode) canvas.remove();
        canvas = null;
      }
    };
    rafId = requestAnimationFrame(tick);
  }

  const timePillHtml = stoppedClock
    ? `<div class="prep-celebration-time-pill num"><span class="prep-celebration-time-dot" aria-hidden="true"></span>Clock stopped · <strong>${esc(formatTimerShortElapsed(elapsedMs))}</strong></div>`
    : "";
  const subText = stoppedClock
    ? `All ${totalSteps} prep step${totalSteps === 1 ? "" : "s"} checked off and saved to History.`
    : `All ${totalSteps} prep step${totalSteps === 1 ? "" : "s"} checked off — great work!`;

  const overlay = document.createElement("div");
  overlay.id = "prep-celebration-overlay";
  overlay.className = "prep-celebration-overlay no-print";
  overlay.setAttribute("role", "status");
  overlay.setAttribute("aria-live", "polite");
  overlay.innerHTML = `
    <div class="prep-celebration-card">
      <div class="prep-celebration-badge-wrap" aria-hidden="true">
        <span class="prep-celebration-ring"></span>
        <span class="prep-celebration-spark s1">✦</span>
        <span class="prep-celebration-spark s2">✦</span>
        <span class="prep-celebration-spark s3">★</span>
        <div class="prep-celebration-badge">
          <svg width="30" height="30" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round">
            <path d="M20 6 9 17l-5-5" />
          </svg>
        </div>
      </div>
      <h3 class="prep-celebration-title">Prep Complete!</h3>
      <p class="prep-celebration-sub">${esc(subText)}</p>
      ${timePillHtml}
      <div class="prep-celebration-actions">
        ${stoppedClock ? `<button type="button" class="btn btn-sm btn-tint-indigo btn-pill" onclick="celebrationOpenRetro()">View Retro</button>` : ""}
        <button type="button" class="btn btn-sm btn-blue btn-pill" onclick="dismissPrepCelebration()">Done</button>
      </div>
    </div>
  `;

  overlay.addEventListener("click", (ev) => {
    if (ev.target === overlay) dismissPrepCelebration();
  });

  const onKeyDown = (ev) => {
    if (ev.key === "Escape") dismissPrepCelebration();
  };
  document.addEventListener("keydown", onKeyDown);
  document.body.appendChild(overlay);

  const autoDismissTimer = setTimeout(() => {
    dismissPrepCelebration();
  }, 6500);

  prepCelebrationCleanup = () => {
    clearTimeout(autoDismissTimer);
    document.removeEventListener("keydown", onKeyDown);
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
    if (canvas && canvas.parentNode) canvas.remove();
    if (overlay && overlay.parentNode) {
      overlay.classList.add("is-leaving");
      setTimeout(() => {
        if (overlay.parentNode) overlay.remove();
      }, 220);
    }
  };
}

function handlePrepCompletionTransition(scopeKey, wasAllDone) {
  if (wasAllDone) return { celebrate: false };
  const after = getPrepCompletionCounts(scopeKey);
  if (!after.allDone) return { celebrate: false };
  const stopResult = stopPrepTimerForScope(scopeKey, { completedAll: true });
  return {
    celebrate: true,
    totalSteps: after.totalSteps,
    stoppedClock: stopResult.stopped,
    elapsedMs: stopResult.elapsedMs
  };
}

window.prepTimerNewRun = function() {
  const scopeKey = getActiveBatchRange().key;
  const prefs = ensurePrepPrefs();
  const timer = ensureScopeTimer(scopeKey);
  timer.status = "idle";
  timer.startedAt = null;
  timer.lastResumedAt = null;
  timer.accumulatedMs = 0;
  timer.stoppedAt = null;
  timer.events = [];
  prefs.checkedByScope[scopeKey] = {};
  prefs.checkedLabelsByScope[scopeKey] = {};
  persist();
  renderPortions();
  refreshOpenRecipeDetail();
  toast("New run ready — cleared checked sticky notes");
};

window.prepTimerToggleLog = function() {
  prepTimerLogOpen = !prepTimerLogOpen;
  renderPortions();
};

window.prepTimerClearHistory = function() {
  const scopeKey = getActiveBatchRange().key;
  const timer = ensureScopeTimer(scopeKey);
  timer.history = [];
  if (timer.status === "idle" || timer.status === "stopped") {
    timer.events = [];
  }
  persist();
  renderPortions();
  toast("Cleared prep timer history");
};

window.prepTimerCycleCook = function() {
  const cur = getCurrentDevicePerson();
  const next = cur === "" ? "p1" : (cur === "p1" ? "p2" : "");
  setCurrentDevicePerson(next);
  renderPortions();
  toast(next ? `Cooking as ${displayPersonName(next)}` : "Cook attribution off");
};

window.refreshPrepTimerBar = function() {
  if (app.tab === "portions") renderPortions();
};

window.openPrepRetro = function() {
  const scopeKey = getActiveBatchRange().key;
  const timer = ensureScopeTimer(scopeKey);
  const fallbackPlan = buildPlannedSnapshotForScope(scopeKey);
  openPrepRetroPage({
    scopeKey,
    timer,
    getElapsedMs: getTimerElapsedMs,
    fallbackPlan,
    onRefresh: () => renderPortions()
  });
};

function renderEventRowHtml(ev) {
  const badgeClass = ev.type === "check" ? "is-check"
    : (ev.type === "uncheck" ? "is-uncheck"
      : (ev.type === "pause" ? "is-pause"
        : (ev.type === "stop" ? "is-stop" : "is-start")));
  const icon = ev.type === "check" ? "✓"
    : (ev.type === "uncheck" ? "↺"
      : (ev.type === "pause" ? "⏸"
        : (ev.type === "stop" ? "⏹" : "▶")));
  const actorHtml = ev.actorPk
    ? `<span class="prep-log-actor"><span class="p-dot ${ev.actorPk}"></span>${esc(ev.actorName || displayPersonName(ev.actorPk))}</span>`
    : "";
  return `
    <div class="prep-log-row">
      <span class="prep-log-badge ${badgeClass}" aria-hidden="true">${icon}</span>
      <span class="prep-log-label">${esc(ev.label)}</span>
      ${actorHtml}
      <span class="prep-log-times num">
        <span class="prep-log-elapsed">+${formatTimerShortElapsed(ev.elapsedMs)}</span>
        <span class="prep-log-clock">${esc(formatClockTimestamp(ev.at))}</span>
      </span>
    </div>
  `;
}

function renderPrepTimerBarHtml(scopeKey) {
  const timer = ensureScopeTimer(scopeKey);
  const elapsedMs = getTimerElapsedMs(timer);
  const statusLabel = timer.status === "running" ? "Running"
    : (timer.status === "paused" ? "Paused"
      : (timer.status === "stopped" ? "Finished" : "Ready"));
  const curCook = getCurrentDevicePerson();
  const cookPillHtml = `
    <button type="button" class="prep-cook-chip ${curCook ? `is-${curCook}` : ""}" onclick="prepTimerCycleCook()" title="Tap to switch who is checking off steps on this device (also in Profile)">
      ${curCook ? `<span class="p-dot ${curCook}"></span><span>${esc(displayPersonName(curCook))}</span>` : `<span>Set Cook</span>`}
    </button>
  `;

  const actionBtns = timer.status === "idle"
    ? `<button type="button" class="btn btn-xs btn-blue btn-pill" onclick="prepTimerStart()">▶ Start Clock</button>`
    : (timer.status === "running"
      ? `
        <button type="button" class="btn btn-xs btn-pill" onclick="prepTimerPause()">⏸ Pause</button>
        <button type="button" class="btn btn-xs btn-danger-tint btn-pill" onclick="prepTimerStop()">⏹ Stop</button>
      `
      : (timer.status === "paused"
        ? `
          <button type="button" class="btn btn-xs btn-blue btn-pill" onclick="prepTimerResume()">▶ Resume</button>
          <button type="button" class="btn btn-xs btn-danger-tint btn-pill" onclick="prepTimerStop()">⏹ Stop</button>
        `
        : `
          <button type="button" class="btn btn-xs btn-pill" onclick="prepTimerResume()">▶ Resume</button>
          <button type="button" class="btn btn-xs btn-blue btn-pill" onclick="prepTimerNewRun()">↺ New Run</button>
        `));

  return `
    <div class="ios-card prep-timer-card no-print is-${timer.status}">
      <div class="prep-timer-top">
        <div class="prep-timer-readout">
          <span class="prep-timer-dot is-${timer.status}" aria-hidden="true"></span>
          <span id="prep-timer-clock" class="prep-timer-clock num">${formatTimerClock(elapsedMs)}</span>
          <span class="prep-timer-status-pill is-${timer.status}">${statusLabel}</span>
          ${cookPillHtml}
        </div>
        <div class="prep-timer-actions">
          ${actionBtns}
        </div>
      </div>
    </div>
  `;
}

/* =====================================================================
   INTERACTIVE CHECK HANDLERS (SYNCED BETWEEN PREP GUIDE & FULL DETAILS)
   ===================================================================== */
window.toggleMasterStageCheck = function(e, masterKey) {
  if (e) e.stopPropagation();
  const scopeKey = getActiveBatchRange().key;
  const prefs = ensurePrepPrefs();
  const map = getScopeMap(prefs.checkedByScope, scopeKey);
  const wasAllDone = getPrepCompletionCounts(scopeKey).allDone;

  const nextChecked = !map[masterKey];
  if (nextChecked) map[masterKey] = true;
  else delete map[masterKey];

  const desc = describeMasterStageKey(masterKey);
  logCheckEventIfTimerActive(scopeKey, nextChecked, { ...desc, masterKey });

  const completion = handlePrepCompletionTransition(scopeKey, wasAllDone);

  persist();
  renderPortions();
  refreshOpenRecipeDetail();
  if (completion.celebrate) triggerPrepCelebration(completion);
};

window.toggleBatchGroupCheck = function(keysCsv) {
  const keys = String(keysCsv || "").split("||").filter(Boolean);
  if (!keys.length) return;
  const scopeKey = getActiveBatchRange().key;
  const prefs = ensurePrepPrefs();
  const map = getScopeMap(prefs.checkedByScope, scopeKey);
  const wasAllDone = getPrepCompletionCounts(scopeKey).allDone;
  const allDone = keys.every(k => Boolean(map[k]));
  keys.forEach(k => {
    if (allDone) delete map[k];
    else map[k] = true;
    const desc = describeMasterStageKey(k);
    logCheckEventIfTimerActive(scopeKey, !allDone, { ...desc, masterKey: k });
  });

  const completion = handlePrepCompletionTransition(scopeKey, wasAllDone);

  persist();
  renderPortions();
  refreshOpenRecipeDetail();
  if (completion.celebrate) triggerPrepCelebration(completion);
};

window.togglePortionLabelCheck = function(scopeKey, labelKey, recipeId = "") {
  const prefs = ensurePrepPrefs();
  const map = getScopeMap(prefs.checkedLabelsByScope, scopeKey);
  const wasAllDone = getPrepCompletionCounts(scopeKey).allDone;
  const nextChecked = !map[labelKey];
  if (nextChecked) map[labelKey] = true;
  else delete map[labelKey];

  if (recipeId) {
    const batches = batchDemandForScope();
    const batch = batches.find(b => b.recipe.id === recipeId);
    if (batch) {
      const labels = buildBatchPortionLabels(batch);
      const matchedLabel = labels.find(l => l.labelKey === labelKey);
      if (matchedLabel) {
        logCheckEventIfTimerActive(scopeKey, nextChecked, {
          label: `${batch.recipe.name} — Packed ${matchedLabel.person} (${matchedLabel.dateLabel} ${matchedLabel.slot})`,
          recipeName: batch.recipe.name,
          stationLabel: "Portion & Label",
          icon: "🏷️"
        });
      }
      const checkedStages = getScopeMap(prefs.checkedByScope, scopeKey);
      const finalKey = `${recipeId}::__portion_label__`;
      if (labels.length > 0 && labels.every(l => Boolean(map[l.labelKey]))) {
        checkedStages[finalKey] = true;
      } else if (!nextChecked) {
        delete checkedStages[finalKey];
      }
    }
  }

  const completion = handlePrepCompletionTransition(scopeKey, wasAllDone);

  persist();
  renderPortions();
  refreshOpenRecipeDetail();
  if (completion.celebrate) triggerPrepCelebration(completion);
};

window.uncheckAllMasterStages = function() {
  const scopeKey = getActiveBatchRange().key;
  const prefs = ensurePrepPrefs();
  prefs.checkedByScope[scopeKey] = {};
  prefs.checkedLabelsByScope[scopeKey] = {};
  persist();
  renderPortions();
  refreshOpenRecipeDetail();
  toast("Unchecked all prep steps");
};

/* =====================================================================
   VIEW 1: RECIPES SUMMARY CARDS
   ===================================================================== */
const PREP_CATEGORY_ORDER = {
  Breakfast: 0,
  Lunch: 1,
  Dinner: 2,
  Snack: 3
};

function getPrepCategoryRank(batch) {
  const cat = batch?.recipe?.category;
  if (cat && Object.prototype.hasOwnProperty.call(PREP_CATEGORY_ORDER, cat)) {
    return PREP_CATEGORY_ORDER[cat];
  }
  const slot = (batch?.containers || []).find(c => !c.isSide)?.slot;
  if (slot && Object.prototype.hasOwnProperty.call(PREP_CATEGORY_ORDER, slot)) {
    return PREP_CATEGORY_ORDER[slot];
  }
  return 4;
}

function sortPrepRecipeBatches(batches) {
  if (!Array.isArray(batches) || batches.length <= 1) return batches || [];

  const mains = [];
  const sides = [];

  batches.forEach(b => {
    const isSideBatch =
      b.recipe.category === "Side" ||
      (Array.isArray(b.containers) && b.containers.length > 0 && b.containers.every(c => c.isSide));
    if (isSideBatch) sides.push(b);
    else mains.push(b);
  });

  // Stable sort mains: Breakfast -> Lunch -> Dinner -> Snack -> other
  mains.sort((a, b) => getPrepCategoryRank(a) - getPrepCategoryRank(b));

  const mainIndexById = new Map(mains.map((m, idx) => [m.recipe.id, idx]));
  const mainById = new Map(mains.map(m => [m.recipe.id, m]));
  const sidesByParentId = new Map();
  const orphanSides = [];

  sides.forEach(sb => {
    const parentCounts = new Map();
    (sb.containers || []).forEach(c => {
      if (c.isSide && c.parentRecipeId && mainById.has(c.parentRecipeId)) {
        parentCounts.set(c.parentRecipeId, (parentCounts.get(c.parentRecipeId) || 0) + 1);
      }
    });

    let matchedParentId = null;

    if (parentCounts.size > 0) {
      matchedParentId = Array.from(parentCounts.entries())
        .sort((a, b) => {
          const aDinner = mainById.get(a[0])?.recipe?.category === "Dinner" ? 1 : 0;
          const bDinner = mainById.get(b[0])?.recipe?.category === "Dinner" ? 1 : 0;
          if (aDinner !== bDinner) return bDinner - aDinner;
          if (a[1] !== b[1]) return b[1] - a[1];
          return (mainIndexById.get(a[0]) ?? 999) - (mainIndexById.get(b[0]) ?? 999);
        })[0][0];
    } else {
      // Fallback: match via recipe.suggestedSideIds (preferring Dinner mains)
      const dinnerMatch = mains.find(
        m => m.recipe.category === "Dinner" && Array.isArray(m.recipe.suggestedSideIds) && m.recipe.suggestedSideIds.includes(sb.recipe.id)
      );
      const anyMatch = dinnerMatch || mains.find(
        m => Array.isArray(m.recipe.suggestedSideIds) && m.recipe.suggestedSideIds.includes(sb.recipe.id)
      );
      if (anyMatch) matchedParentId = anyMatch.recipe.id;
    }

    if (matchedParentId) {
      if (!sidesByParentId.has(matchedParentId)) sidesByParentId.set(matchedParentId, []);
      sidesByParentId.get(matchedParentId).push(sb);
    } else {
      orphanSides.push(sb);
    }
  });

  const ordered = [];
  let orphansInserted = false;

  mains.forEach(m => {
    const rank = getPrepCategoryRank(m);
    if (!orphansInserted && rank > PREP_CATEGORY_ORDER.Dinner && orphanSides.length) {
      ordered.push(...orphanSides);
      orphansInserted = true;
    }
    ordered.push(m);
    const attached = sidesByParentId.get(m.recipe.id);
    if (attached && attached.length) {
      ordered.push(...attached);
    }
  });

  if (!orphansInserted && orphanSides.length) {
    ordered.push(...orphanSides);
  }

  return ordered;
}

function renderPerRecipeView(batches, scopeKey) {
  const prefs = ensurePrepPrefs();
  const checkedStages = prefs.checkedByScope[scopeKey] || {};
  const showStickyNotes = Boolean(prefs.showRecipeStickyNotes);
  const sortedBatches = sortPrepRecipeBatches(batches);

  return sortedBatches.map(b => {
    const r = b.recipe;
    const srv = r.servings > 0 ? r.servings : 1;
    const mult = b.batchMult || Math.max(1, Math.ceil((b.totalSrv / srv) - 1e-6));
    const batchTotalSrv = mult * srv;
    const rawLeftover = Math.max(0, batchTotalSrv - b.totalSrv);
    const leftoverSrv = rawLeftover > 0.02 ? Number(rawLeftover.toFixed(2)) : 0;
    const { stages } = buildBatchStagesWithPortionLabel(b);
    const sched = computeStageSchedule(stages);
    const totalSteps = sched.items.length;
    const doneCount = sched.items.filter(it => Boolean(checkedStages[`${r.id}::${it.id}`])).length;
    const allDone = totalSteps > 0 && doneCount === totalSteps;
    const pct = totalSteps > 0 ? Math.round((doneCount / totalSteps) * 100) : 0;

    const initials = r.name.split(/\s+/).filter(Boolean).slice(0, 2).map(w => w[0]).join("").toUpperCase() || "MP";
    const batchText = `${mult}× batch (${Number(batchTotalSrv.toFixed(2))} srv)`;
    const leftoverText = leftoverSrv > 0 ? `${leftoverSrv} leftover srv` : "None";
    const timeText = formatDurationMin(sched.totalMin);

    return `
      <div
        class="prep-guide-card prep-recipe-card ${allDone ? "is-all-done" : ""}"
        role="button"
        tabindex="0"
        onclick="openRecipeDetail('${esc(r.id)}', { fromPrepGuide: true })"
        onkeydown="if(event.key==='Enter'||event.key===' '){event.preventDefault();openRecipeDetail('${esc(r.id)}', { fromPrepGuide: true });}"
      >
        <div class="prep-recipe-top">
          <div class="prep-recipe-thumb ${r.imageUrl ? "has-photo" : ""}" aria-hidden="true">
            ${r.imageUrl ? `<img src="${esc(r.imageUrl)}" alt="" onerror="this.closest('.prep-recipe-thumb').classList.remove('has-photo'); this.remove();" />` : ""}
            <span>${esc(initials)}</span>
          </div>
          <div class="prep-recipe-title-col">
            <div class="prep-recipe-eyebrow">
              <span class="prep-recipe-cat-tag">${esc(r.category)}</span>
              <span class="prep-recipe-step-tag num ${allDone ? "is-done" : ""}">${allDone ? "✓ " : ""}${doneCount}/${totalSteps} done</span>
            </div>
            <h3 class="prep-recipe-title">${esc(r.name)}</h3>
          </div>
          <span class="prep-details-pill no-print">Details ›</span>
        </div>

        <ul class="prep-recipe-bullets num">
          <li>
            <span class="prep-bullet-dot"></span>
            <span class="prep-bullet-lbl">Batch</span>
            <span class="prep-bullet-val">${esc(batchText)}</span>
          </li>
          <li class="${leftoverSrv > 0 ? "is-leftover" : ""}">
            <span class="prep-bullet-dot"></span>
            <span class="prep-bullet-lbl">Leftovers</span>
            <span class="prep-bullet-val">${esc(leftoverText)}</span>
          </li>
          <li>
            <span class="prep-bullet-dot"></span>
            <span class="prep-bullet-lbl">Prep Time</span>
            <span class="prep-bullet-val">⏱ ${esc(timeText)}</span>
          </li>
        </ul>

        <div class="prep-recipe-progress" aria-hidden="true">
          <div class="prep-recipe-progress-fill ${allDone ? "is-done" : ""}" style="width:${pct}%;"></div>
        </div>

        ${showStickyNotes ? `
          <div class="prep-sticky-section" onclick="event.stopPropagation()">
            ${renderStageStickyNotesHtml({ stages, ingredients: r.ingredients, mult, scopeKey, recipeId: r.id, recipeName: r.name, showRecipeName: false })}
          </div>
        ` : ""}
      </div>
    `;
  }).join("");
}

/* =====================================================================
   BATCHED SECTIONS EDITING HANDLERS (ADD / REMOVE / REORDER / DEPS / MOVE)
   ===================================================================== */
function mutateCustomBatchedLayout(mutator) {
  const scopeKey = getActiveBatchRange().key;
  const batches = batchDemandForScope();
  if (!batches.length) return;
  const prefs = ensurePrepPrefs();
  const resolved = resolveBatchedKitchenPlan(
    batches,
    buildBatchStagesWithPortionLabel,
    prefs.customWavesByScope[scopeKey],
    app.autofillRules?.prepBatching
  );
  const layout = serializeSectionsToCustomLayout(resolved.sections);

  const ok = mutator(layout);
  if (ok === false) return;

  prefs.customWavesByScope[scopeKey] = layout;
  persist();
  renderPortions();
}

function makeEditId(prefix) {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
}

window.batchedAddSection = function(insertIndex = null) {
  let addedAt = 0;
  mutateCustomBatchedLayout(layout => {
    const newSec = {
      id: makeEditId("sec"),
      title: "",
      stationKey: "mix",
      isBackground: false,
      hasCustomDeps: false,
      dependsOnIds: [],
      entryKeys: []
    };
    const hasIdx = insertIndex !== null && insertIndex !== undefined && Number.isFinite(Number(insertIndex));
    if (hasIdx) {
      const clamped = Math.max(0, Math.min(layout.sections.length, Math.round(Number(insertIndex))));
      layout.sections.splice(clamped, 0, newSec);
      addedAt = clamped + 1;
    } else {
      layout.sections.push(newSec);
      addedAt = layout.sections.length;
    }
  });
  toast(`Added Section ${addedAt}`);
};

window.batchedToggleSectionBackground = function(sectionId) {
  let nextBg = false;
  mutateCustomBatchedLayout(layout => {
    const sec = layout.sections.find(s => s.id === sectionId);
    if (!sec) return false;
    sec.isBackground = !sec.isBackground;
    nextBg = sec.isBackground;
    return true;
  });
  toast(nextBg ? "Section marked as Background" : "Section marked as Active");
};

window.batchedAddSectionDep = function(sectionId, depSectionId) {
  if (!sectionId || !depSectionId || sectionId === depSectionId) return;
  mutateCustomBatchedLayout(layout => {
    const sec = layout.sections.find(s => s.id === sectionId);
    if (!sec) return false;
    if (wouldSectionDepCreateCycle(layout.sections, sectionId, depSectionId)) {
      toast("Can't add circular dependency", true);
      return false;
    }
    const cur = Array.isArray(sec.dependsOnIds) ? [...sec.dependsOnIds] : [];
    if (!cur.includes(depSectionId)) cur.push(depSectionId);
    sec.dependsOnIds = cur;
    sec.hasCustomDeps = true;
    return true;
  });
};

window.batchedRemoveSectionDep = function(sectionId, depSectionId) {
  mutateCustomBatchedLayout(layout => {
    const sec = layout.sections.find(s => s.id === sectionId);
    if (!sec) return false;
    sec.dependsOnIds = (Array.isArray(sec.dependsOnIds) ? sec.dependsOnIds : []).filter(id => id !== depSectionId);
    sec.hasCustomDeps = true;
    return true;
  });
};

window.batchedResetSectionAutoDeps = function(sectionId) {
  mutateCustomBatchedLayout(layout => {
    const sec = layout.sections.find(s => s.id === sectionId);
    if (!sec) return false;
    sec.hasCustomDeps = false;
    sec.dependsOnIds = [];
    return true;
  });
  toast("Restored automatic dependencies");
};

window.batchedRemoveSection = function(sectionId) {
  let movedNotes = false;
  mutateCustomBatchedLayout(layout => {
    const sIdx = layout.sections.findIndex(s => s.id === sectionId);
    if (sIdx === -1) return false;
    const sec = layout.sections[sIdx];
    const orphanKeys = [...sec.entryKeys];

    if (orphanKeys.length > 0) {
      if (layout.sections.length <= 1) {
        toast("Can't remove the only section with sticky notes", true);
        return false;
      }
      const fallbackIdx = sIdx > 0 ? sIdx - 1 : 1;
      layout.sections[fallbackIdx].entryKeys.push(...orphanKeys);
      movedNotes = true;
    } else if (layout.sections.length <= 1) {
      toast("Keep at least one section", true);
      return false;
    }

    layout.sections.splice(sIdx, 1);
    layout.sections.forEach(s => {
      if (Array.isArray(s.dependsOnIds)) {
        s.dependsOnIds = s.dependsOnIds.filter(id => id !== sectionId);
      }
    });
    return true;
  });
  if (movedNotes) {
    toast("Section removed — notes moved to another section");
  }
};

window.batchedMoveSection = function(sectionId, delta) {
  mutateCustomBatchedLayout(layout => {
    const idx = layout.sections.findIndex(s => s.id === sectionId);
    const nextIdx = idx + Number(delta || 0);
    if (idx === -1 || nextIdx < 0 || nextIdx >= layout.sections.length) return false;
    const [moved] = layout.sections.splice(idx, 1);
    layout.sections.splice(nextIdx, 0, moved);
    return true;
  });
};

function moveStickyNoteInLayout(masterKey, targetSectionId, beforeMasterKey = null) {
  if (!masterKey) return;
  mutateCustomBatchedLayout(layout => {
    const targetSec = layout.sections.find(s => s.id === targetSectionId);
    if (!targetSec) return false;

    let found = false;
    layout.sections.forEach(s => {
      const i = s.entryKeys.indexOf(masterKey);
      if (i !== -1) {
        s.entryKeys.splice(i, 1);
        found = true;
      }
    });
    if (!found) return false;

    if (beforeMasterKey) {
      const insertIdx = targetSec.entryKeys.indexOf(beforeMasterKey);
      if (insertIdx !== -1) {
        targetSec.entryKeys.splice(insertIdx, 0, masterKey);
        return true;
      }
    }
    targetSec.entryKeys.push(masterKey);
    return true;
  });
}

window.batchedSelectNoteForMove = function(e, masterKey) {
  if (e) e.stopPropagation();
  if (!batchedEditMode) return;
  movingNoteMasterKey = movingNoteMasterKey === masterKey ? null : masterKey;
  renderPortions();
};

window.batchedCancelNoteMove = function() {
  movingNoteMasterKey = null;
  renderPortions();
};

window.batchedMoveSelectedNoteTo = function(sectionId) {
  if (!movingNoteMasterKey) return;
  const key = movingNoteMasterKey;
  movingNoteMasterKey = null;
  moveStickyNoteInLayout(key, sectionId);
  toast("Moved sticky note");
};

window.batchedNoteDragStart = function(e, masterKey) {
  draggingNoteMasterKey = masterKey;
  if (e?.dataTransfer) {
    e.dataTransfer.effectAllowed = "move";
    try { e.dataTransfer.setData("text/plain", masterKey); } catch (_) {}
  }
  e?.currentTarget?.classList?.add("is-dragging");
};

window.batchedNoteDragEnd = function(e) {
  draggingNoteMasterKey = null;
  e?.currentTarget?.classList?.remove("is-dragging");
  document.querySelectorAll(".prep-batch-group.is-drop-target").forEach(el => el.classList.remove("is-drop-target"));
};

window.batchedSectionDragOver = function(e) {
  if (!batchedEditMode) return;
  e.preventDefault();
  if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
  e.currentTarget?.classList?.add("is-drop-target");
};

window.batchedSectionDragLeave = function(e) {
  const el = e.currentTarget;
  if (el && !el.contains(e.relatedTarget)) {
    el.classList.remove("is-drop-target");
  }
};

window.batchedSectionDrop = function(e, sectionId) {
  if (!batchedEditMode) return;
  e.preventDefault();
  e.currentTarget?.classList?.remove("is-drop-target");
  const key = draggingNoteMasterKey || e.dataTransfer?.getData("text/plain");
  draggingNoteMasterKey = null;
  movingNoteMasterKey = null;
  if (key) moveStickyNoteInLayout(key, sectionId);
};

window.batchedNoteDragOver = function(e) {
  if (!batchedEditMode) return;
  e.preventDefault();
  if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
};

window.batchedNoteDrop = function(e, _unusedWaveId, sectionId, targetMasterKey) {
  if (!batchedEditMode) return;
  e.preventDefault();
  e.stopPropagation();
  document.querySelectorAll(".prep-batch-group.is-drop-target").forEach(el => el.classList.remove("is-drop-target"));
  const key = draggingNoteMasterKey || e.dataTransfer?.getData("text/plain");
  draggingNoteMasterKey = null;
  movingNoteMasterKey = null;
  if (key && key !== targetMasterKey) {
    moveStickyNoteInLayout(key, sectionId, targetMasterKey);
  }
};

window.batchedScrollToSection = function(sectionId) {
  const el = document.getElementById(`prep-sec-${sectionId}`);
  if (!el) return;
  el.scrollIntoView({ behavior: "smooth", block: "center" });
  el.classList.add("is-highlight-pulse");
  setTimeout(() => el.classList.remove("is-highlight-pulse"), 1100);
};

window.batchedResetCustomWaves = function() {
  const scopeKey = getActiveBatchRange().key;
  const prefs = ensurePrepPrefs();
  delete prefs.customWavesByScope[scopeKey];
  movingNoteMasterKey = null;
  draggingNoteMasterKey = null;
  persist();
  renderPortions();
  toast("Reset to automatic sections");
};

/* =====================================================================
   VIEW 2: BATCHED SECTIONS WITH DEPENDENCIES (PREVIEW & EDIT MODES)
   ===================================================================== */
function renderBatchedView(batches, scopeKey) {
  const prefs = ensurePrepPrefs();
  const checkedStages = prefs.checkedByScope[scopeKey] || {};
  const checkedLabels = prefs.checkedLabelsByScope[scopeKey] || {};
  const customLayout = prefs.customWavesByScope[scopeKey] || null;
  const { sections: rawSections, summary, isCustom } = resolveBatchedKitchenPlan(
    batches,
    buildBatchStagesWithPortionLabel,
    customLayout,
    app.autofillRules?.prepBatching
  );

  // In Preview mode, hide empty sections so the list stays clean
  const sections = batchedEditMode
    ? rawSections
    : rawSections
        .filter(s => s.entries.length > 0)
        .map((s, idx) => ({ ...s, sectionNum: idx + 1 }));

  if (!sections.length && !batchedEditMode) {
    return `
      <div class="ios-card prep-batch-empty no-print">
        No prep steps found for this meal plan yet.
      </div>
    `;
  }

  const sectionById = new Map(sections.map(s => [s.id, s]));
  const sectionDoneById = new Map();
  sections.forEach(s => {
    const keys = s.entries.map(e => e.masterKey);
    const done = keys.length > 0 && keys.every(k => Boolean(checkedStages[k]));
    sectionDoneById.set(s.id, done);
  });

  const allEntries = sections.flatMap(s => s.entries);
  const allKeys = allEntries.map(e => e.masterKey);
  const totalDone = allKeys.filter(k => Boolean(checkedStages[k])).length;
  const allComplete = allKeys.length > 0 && totalDone === allKeys.length;
  const selectedEntry = movingNoteMasterKey
    ? allEntries.find(e => e.masterKey === movingNoteMasterKey)
    : null;
  if (movingNoteMasterKey && !selectedEntry) movingNoteMasterKey = null;

  const renderInsertSectionDivider = (insertIdx, label = "+ Insert Section") => `
    <div class="prep-insert-wave-divider no-print">
      <span class="prep-insert-wave-line" aria-hidden="true"></span>
      <button type="button" class="prep-insert-wave-btn" onclick="batchedAddSection(${insertIdx})">${label}</button>
      <span class="prep-insert-wave-line" aria-hidden="true"></span>
    </div>
  `;

  const bgMin = summary.backgroundMin ?? summary.slowCookerMin ?? 0;
  const rollupHtml = `
    <div class="ios-card prep-wave-rollup no-print">
      <div class="prep-wave-rollup-main">
        <div class="prep-wave-rollup-kicker">PREDICTED KITCHEN TIME</div>
        <div class="prep-wave-rollup-time num">
          ${summary.totalKitchenMin > 0
            ? `<span>⏱ ~${formatDurationMin(summary.totalKitchenMin)}</span>`
            : (bgMin > 0 ? `<span class="prep-wave-rollup-slow">🍲 ~${formatDurationMin(bgMin)} background</span>` : `<span>⏱ 0m</span>`)}
          ${summary.totalKitchenMin > 0 && bgMin > 0 ? `<span class="prep-wave-rollup-slow">+ 🍲 ${formatDurationMin(bgMin)} background</span>` : ""}
        </div>
      </div>
      <div class="prep-wave-rollup-pills">
        ${summary.cooksCount >= 2 ? `<span class="cat-pill num">👥 2 cooks</span>` : ""}
        <span class="cat-pill num">${sections.length} section${sections.length === 1 ? "" : "s"}</span>
        <span class="cat-pill num">${summary.recipeCount} recipe${summary.recipeCount === 1 ? "" : "s"}</span>
        ${summary.timeSavedMin >= 5 ? `<span class="cat-pill num prep-wave-saved-pill">⚡ Saves ~${formatDurationMin(summary.timeSavedMin)}</span>` : ""}
        ${!batchedEditMode ? `<span class="cat-pill num ${allComplete ? "prep-done-pill" : ""}">${totalDone}/${allKeys.length} done</span>` : ""}
      </div>
    </div>
  `;

  const editBannerHtml = batchedEditMode ? `
    <div class="ios-card prep-edit-banner no-print ${selectedEntry ? "is-moving" : ""}">
      <div class="prep-edit-banner-text">
        ${selectedEntry
          ? `<strong>Moving:</strong> ${esc(selectedEntry.item.meta?.icon || "")} ${esc(selectedEntry.recipeName)} (Step #${selectedEntry.item.stepNum}) — tap <strong>Move Here</strong> on any section.`
          : `Drag sticky notes between sections or tap a note to move it. Reorder sections or set which sections depend on others below.`}
      </div>
      <div class="prep-edit-banner-actions">
        ${selectedEntry ? `<button type="button" class="btn btn-xs btn-ghost-pill" onclick="batchedCancelNoteMove()">Cancel Move</button>` : ""}
        ${isCustom ? `<button type="button" class="btn btn-xs btn-ghost-pill" onclick="batchedResetCustomWaves()">Reset Auto</button>` : ""}
      </div>
    </div>
  ` : "";

  const topInsertHtml = batchedEditMode ? renderInsertSectionDivider(0, "+ Add Section Here") : "";

  const sectionsHtml = sections.map((sec, sIdx) => {
    const keys = sec.entries.map(e => e.masterKey);
    const doneCount = keys.filter(k => Boolean(checkedStages[k])).length;
    const allDone = !batchedEditMode && keys.length > 0 && doneCount === keys.length;
    const containsSelected = Boolean(movingNoteMasterKey && keys.includes(movingNoteMasterKey));
    const showMoveHere = Boolean(batchedEditMode && movingNoteMasterKey && !containsSelected);

    const visibleDeps = (Array.isArray(sec.dependsOnIds) ? sec.dependsOnIds : [])
      .map(id => sectionById.get(id))
      .filter(Boolean);
    const pendingDeps = visibleDeps.filter(d => !sectionDoneById.get(d.id));
    const isUnlocked = pendingDeps.length === 0;
    const isWaiting = !batchedEditMode && !allDone && !isUnlocked;

    const availableDepCandidates = batchedEditMode
      ? sections.filter(cand =>
          cand.id !== sec.id &&
          !visibleDeps.some(d => d.id === cand.id) &&
          !wouldSectionDepCreateCycle(sections, sec.id, cand.id)
        )
      : [];

    const dropAttrs = batchedEditMode
      ? `ondragover="batchedSectionDragOver(event)" ondragleave="batchedSectionDragLeave(event)" ondrop="batchedSectionDrop(event, '${esc(sec.id)}')"`
      : "";

    const depChipsHtml = (!batchedEditMode && visibleDeps.length > 0) ? `
      <div class="prep-dep-row no-print">
        <span class="prep-dep-lbl">Depends on:</span>
        ${visibleDeps.map(dep => {
          const depDone = Boolean(sectionDoneById.get(dep.id));
          return `
            <button
              type="button"
              class="prep-dep-chip num ${depDone ? "is-done" : "is-pending"}"
              onclick="batchedScrollToSection('${esc(dep.id)}')"
              title="Jump to Section ${dep.sectionNum}"
            >
              <span>${depDone ? "✓" : "🔒"}</span>
              <span>Section ${dep.sectionNum}</span>
            </button>
          `;
        }).join("")}
      </div>
    ` : (batchedEditMode ? `
      <div class="prep-dep-row is-edit no-print">
        <span class="prep-dep-lbl">Depends on:</span>
        ${visibleDeps.length ? visibleDeps.map(dep => `
          <button
            type="button"
            class="prep-dep-chip is-removable num"
            onclick="batchedRemoveSectionDep('${esc(sec.id)}', '${esc(dep.id)}')"
            title="Remove dependency on Section ${dep.sectionNum}"
          >
            <span>Section ${dep.sectionNum}</span>
            <span class="prep-dep-x" aria-hidden="true">×</span>
          </button>
        `).join("") : `<span class="prep-dep-none">None (ready immediately)</span>`}
        ${availableDepCandidates.length ? `
          <select
            class="control rule-select rule-select-compact prep-dep-add-select"
            aria-label="Add dependency for Section ${sec.sectionNum}"
            onchange="if(this.value){batchedAddSectionDep('${esc(sec.id)}', this.value); this.value='';}"
          >
            <option value="">+ Add dep…</option>
            ${availableDepCandidates.map(c => `<option value="${esc(c.id)}">Section ${c.sectionNum}</option>`).join("")}
          </select>
        ` : ""}
        ${sec.hasCustomDeps ? `<button type="button" class="btn btn-xs btn-ghost-pill" onclick="batchedResetSectionAutoDeps('${esc(sec.id)}')" title="Reset this section's dependencies to automatic">Auto</button>` : ""}
      </div>
    ` : "");

    const sectionCard = `
      <div id="prep-sec-${esc(sec.id)}" class="prep-guide-card prep-batch-group ${sec.isBackground ? "is-bg-section" : ""} ${isWaiting ? "is-waiting" : ""} ${allDone ? "is-all-done" : ""} ${batchedEditMode ? "is-edit-mode" : ""}" ${dropAttrs}>
        <div class="prep-batch-group-head">
          <div class="prep-batch-chips-row">
            <span class="prep-section-num-pill num ${sec.isBackground ? "is-bg" : ""} ${allDone ? "is-done" : ""}">Section ${sec.sectionNum}</span>
            ${!batchedEditMode && sec.isBackground ? `<span class="cat-pill prep-wave-bg-pill">🍲 Background</span>` : ""}
            ${!batchedEditMode && !allDone && isUnlocked && visibleDeps.length > 0 ? `<span class="cat-pill prep-section-unlocked-pill">✓ Unlocked</span>` : ""}
            ${sec.estMin > 0 ? `<span class="cat-pill num">⏱ ~${formatDurationMin(sec.estMin)}</span>` : (batchedEditMode ? `<span class="cat-pill num">⏱ 0m</span>` : "")}
            <span class="cat-pill num">${sec.recipeCount} recipe${sec.recipeCount === 1 ? "" : "s"}</span>
            ${sec.totalQtyText ? `<span class="cat-pill num prep-batch-qty-pill">Total: ${esc(sec.totalQtyText)}</span>` : ""}
            ${!batchedEditMode ? `<span class="cat-pill num ${allDone ? "prep-done-pill" : ""}">${doneCount}/${keys.length} done</span>` : ""}
          </div>
          ${batchedEditMode ? `
            <div class="prep-section-edit-controls no-print">
              ${showMoveHere ? `<button type="button" class="btn btn-xs btn-blue prep-move-here-btn" onclick="batchedMoveSelectedNoteTo('${esc(sec.id)}')">+ Move Here</button>` : ""}
              <button type="button" class="prep-wave-type-btn ${sec.isBackground ? "is-bg" : ""}" onclick="batchedToggleSectionBackground('${esc(sec.id)}')" title="Toggle background section (runs alongside active work)">${sec.isBackground ? "🍲 Background" : "Active"}</button>
              <button type="button" class="btn btn-xs btn-ghost-pill" onclick="batchedMoveSection('${esc(sec.id)}', -1)" ${sIdx === 0 ? "disabled" : ""} title="Move section up" aria-label="Move section up">↑</button>
              <button type="button" class="btn btn-xs btn-ghost-pill" onclick="batchedMoveSection('${esc(sec.id)}', 1)" ${sIdx === sections.length - 1 ? "disabled" : ""} title="Move section down" aria-label="Move section down">↓</button>
              <button type="button" class="btn btn-xs btn-danger-tint" onclick="batchedRemoveSection('${esc(sec.id)}')" title="Remove section" aria-label="Remove section">✕</button>
            </div>
          ` : ""}
        </div>

        ${depChipsHtml}

        ${sec.entries.length ? `
          <div class="sticky-notes-grid">
            ${sec.entries.map(entry => renderSingleStickyNoteHtml({
              item: entry.item,
              ingMap: entry.ingMap,
              mult: entry.mult,
              scopeKey,
              recipeId: entry.recipeId,
              recipeName: entry.recipeName,
              showRecipeName: true,
              checkedStages,
              checkedLabels,
              editable: batchedEditMode,
              isSelected: batchedEditMode && entry.masterKey === movingNoteMasterKey,
              waveId: "",
              sectionId: sec.id
            })).join("")}
          </div>
        ` : `
          <div class="prep-empty-drop-hint">
            ${showMoveHere
              ? `<button type="button" class="btn btn-xs btn-blue" onclick="batchedMoveSelectedNoteTo('${esc(sec.id)}')">+ Move Selected Note Here</button>`
              : `Drop sticky notes here`}
          </div>
        `}
      </div>
    `;

    const afterDivider = batchedEditMode
      ? renderInsertSectionDivider(sIdx + 1, sIdx === sections.length - 1 ? "+ Add Section Here" : "+ Insert Section")
      : "";

    return `${sectionCard}${afterDivider}`;
  }).join("");

  return `${rollupHtml}${editBannerHtml}${topInsertHtml}${sectionsHtml}`;
}

/* =====================================================================
   MAIN PREP GUIDE RENDERER
   ===================================================================== */
export function renderPortions() {
  renderScopeBar("portions-scope-bar");
  const batches = batchDemandForScope();
  const mode = getPrepViewMode();
  const prefs = ensurePrepPrefs();
  const scopeKey = getActiveBatchRange().key;
  const stickyToggleBtn = document.getElementById("portions-sticky-toggle-btn");
  const batchedModeSeg = document.getElementById("portions-batched-mode-seg");

  document.querySelectorAll("#portions-view-seg .ios-seg-btn").forEach(btn => {
    btn.classList.toggle("active", btn.dataset.mode === mode);
  });

  if (!batches.length) {
    document.getElementById("portions-empty").classList.remove("hidden");
    document.getElementById("portions-content").classList.add("hidden");
    stickyToggleBtn?.classList.add("hidden");
    batchedModeSeg?.classList.add("hidden");
    return;
  }

  document.getElementById("portions-empty").classList.add("hidden");
  const contentEl = document.getElementById("portions-content");
  contentEl.classList.remove("hidden");

  if (stickyToggleBtn) {
    if (mode === "per_recipe") {
      const showing = Boolean(prefs.showRecipeStickyNotes);
      stickyToggleBtn.classList.remove("hidden");
      stickyToggleBtn.classList.toggle("is-on", showing);
      stickyToggleBtn.setAttribute("aria-checked", showing ? "true" : "false");
    } else {
      stickyToggleBtn.classList.add("hidden");
    }
  }

  if (batchedModeSeg) {
    if (mode === "batched") {
      batchedModeSeg.classList.remove("hidden");
      batchedModeSeg.querySelectorAll(".ios-seg-btn").forEach(btn => {
        const want = batchedEditMode ? "edit" : "preview";
        btn.classList.toggle("active", btn.dataset.edit === want);
      });
    } else {
      batchedModeSeg.classList.add("hidden");
    }
  }

  const timerBarHtml = renderPrepTimerBarHtml(scopeKey);
  if (mode === "history") {
    const timer = ensureScopeTimer(scopeKey);
    const fallbackPlan = buildPlannedSnapshotForScope(scopeKey);
    const retroHtml = renderPrepRetroHtml({
      scopeKey,
      timer,
      getElapsedMs: getTimerElapsedMs,
      fallbackPlan,
      onRefresh: () => renderPortions()
    });
    contentEl.innerHTML = `${timerBarHtml}${retroHtml}`;
  } else if (mode === "batched") {
    contentEl.innerHTML = `${timerBarHtml}${renderBatchedView(batches, scopeKey)}`;
  } else {
    contentEl.innerHTML = `${timerBarHtml}${renderPerRecipeView(batches, scopeKey)}`;
  }
  syncPrepTimerInterval();
}

/* =====================================================================
   SHAREABLE STICKY-NOTES-ONLY PDF EXPORT (FOR PREP GUIDE PRINT)
   ===================================================================== */
function buildStickyNotePdfItem(item, ingMap, mult, recipeName) {
  const meta = item.meta || getPrepStageMeta(item.station);
  const linkedIngs = (Array.isArray(item.ingredientIds) ? item.ingredientIds : [])
    .map(id => ingMap.get(id))
    .filter(Boolean);

  const formattedIngs = linkedIngs.map(ing => {
    const amt = formatRecipeIngredientAmount(ing, mult);
    return amt ? `${ing.name} (${amt})` : ing.name;
  });

  const rawInstr = String(item.instruction || "").trim().replace(/^\d+[.)]\s*/, "");
  let fullStep = rawInstr;
  let ingredientsText = "";

  if (item.station === "portion_label") {
    const labels = Array.isArray(item.portionLabels) ? item.portionLabels : [];
    const total = labels.length;
    fullStep = `Weigh & label ${total} container${total === 1 ? "" : "s"}`;
    const weightLines = formatPortionWeightSummaryLines(labels);
    if (weightLines.length) {
      ingredientsText = weightLines.join("\n");
    }
  } else if (fullStep) {
    if (formattedIngs.length) {
      ingredientsText = formattedIngs.join(", ");
    }
  } else if (formattedIngs.length) {
    fullStep = formattedIngs.join(", ");
  } else {
    fullStep = meta.label;
  }

  return {
    stepNum: item.stepNum,
    stationLabel: meta.label,
    color: meta.color,
    bg: meta.bg,
    text: meta.text,
    durationText: formatDurationMin(item.durationMin),
    fullStep,
    ingredientsText,
    recipeName
  };
}

function collectPrepStickyNotesForPdf() {
  const batches = batchDemandForScope();
  if (!batches.length) return [];

  const mode = getPrepViewMode();
  if (mode === "batched") {
    const scopeKey = getActiveBatchRange().key;
    const customLayout = ensurePrepPrefs().customWavesByScope[scopeKey] || null;
    const { sections } = resolveBatchedKitchenPlan(
      batches,
      buildBatchStagesWithPortionLabel,
      customLayout,
      app.autofillRules?.prepBatching
    );
    const ordered = sections.flatMap(s => s.entries);
    return ordered.map(e => buildStickyNotePdfItem(e.item, e.ingMap, e.mult, e.recipeName));
  }

  const allEntries = [];
  sortPrepRecipeBatches(batches).forEach(b => {
    const r = b.recipe;
    const srv = r.servings > 0 ? r.servings : 1;
    const mult = b.batchMult || Math.max(1, Math.ceil((b.totalSrv / srv) - 1e-6));
    const { stages } = buildBatchStagesWithPortionLabel(b);
    const sched = computeStageSchedule(stages);
    const ingMap = new Map((r.ingredients || []).filter(Boolean).map(i => [i.id, i]));

    sched.items.forEach(item => {
      allEntries.push({
        recipeName: r.name,
        mult,
        item,
        ingMap
      });
    });
  });

  return allEntries.map(e => buildStickyNotePdfItem(e.item, e.ingMap, e.mult, e.recipeName));
}

window.exportPrepGuidePdf = async function() {
  const notes = collectPrepStickyNotesForPdf();
  if (!notes.length) {
    toast("No sticky notes to print in this session", true);
    return;
  }

  const session = getActiveSession();
  const slug = String(session?.name || "prep-guide")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "") || "prep-guide";
  const filename = `prep-sticky-notes-${slug}.pdf`;
  const pdfBlob = buildStickyNotesPdfBlob(notes);

  // 1. Native Share Sheet with real PDF file (iOS Safari / PWA, Android, macOS, etc.)
  if (typeof navigator.share === "function" && typeof File === "function") {
    try {
      const pdfFile = new File([pdfBlob], filename, { type: "application/pdf" });
      if (typeof navigator.canShare === "function" && navigator.canShare({ files: [pdfFile] })) {
        // Share only `files` (no `title`/`text`) so iOS Save to Files doesn't also save a .txt file
        await navigator.share({
          files: [pdfFile]
        });
        return;
      }
    } catch (err) {
      if (err?.name === "AbortError") return;
    }
  }

  // 2. Desktop / fallback: save the shareable PDF and open preview tab for quick printing
  const url = URL.createObjectURL(pdfBlob);
  try {
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.open(url, "_blank");
    toast("Sticky notes PDF ready");
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }
};
