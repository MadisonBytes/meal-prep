import { DAY_NAMES, SLOT_CALORIE_WEIGHTS } from "./config.js";
import { confirmAction, esc, openSheet, renderPersonDotsBadge, toast } from "./utils.js";
import { formatHumanDate, getWeekDates, parseIsoDate } from "./dates.js";
import { emptyDayRecord, getPersonSlotList, hydrateRecipe } from "./models.js";
import { app, persist } from "./state.js";
import { dayTotals, displayPersonName, fitDayForPerson, renderPlanner, snapPortions } from "./calendar.js";

/* =====================================================================
   MEAL & SIDE PICKER (WITH ASSIGN TO BOTH PEOPLE + CONFLICT PROMPT)
   ===================================================================== */
let pickerCtx = null, pickerCat = "ALL";

function suggestedPortionsForPerson(recipeId, pk) {
  const raw = app.recipes.find(x => x && x.id === recipeId);
  if (!raw) return 1;
  const r = hydrateRecipe(raw);
  const perSrv = r.totalCalories / (r.servings > 0 ? r.servings : 1);
  if (perSrv <= 0) return 1;
  const goal = Math.max(1200, Number(app.people?.[pk]?.calories) || 2000);
  const weight = SLOT_CALORIE_WEIGHTS[r.category] || 0.30;
  return snapPortions((goal * weight) / perSrv);
}

window.openMealPicker = function(iso, slot, pk, idx = 0) {
  pickerCtx = { mode: "meal", iso, slot, pk, idx, extraDates: [] };
  pickerCat = slot === "Snack" ? "Snack" : "ALL";
  const otherPk = pk === "p1" ? "p2" : "p1";
  const goal = Number(app.people?.[pk]?.calories) || 0;
  const used = Math.round(dayTotals(iso)[pk].calories);
  const rem = goal - used;

  document.getElementById("picker-title").textContent = `${slot} • ${displayPersonName(pk)}`;
  document.getElementById("picker-sub").textContent = `${formatHumanDate(iso)} • ${goal ? `${rem >= 0 ? rem + " kcal remaining" : Math.abs(rem) + " kcal over"}` : `${used} kcal scheduled`}`;
  document.getElementById("picker-search").value = "";

  const assignBox = document.getElementById("picker-assign-box");
  if (assignBox) assignBox.classList.remove("hidden");
  const bothCb = document.getElementById("picker-assign-both");
  if (bothCb) bothCb.checked = true;
  const bothTxt = document.getElementById("picker-assign-both-text");
  if (bothTxt) bothTxt.textContent = `Also assign to ${displayPersonName(otherPk)} (auto-sized to their calorie goal)`;

  renderPickerPills();
  renderPickerBatchDays();
  renderMealPickerList();
  openSheet("picker-backdrop");
};

window.openSidePicker = function(iso, slot, pk, idx = 0) {
  pickerCtx = { mode: "side", iso, slot, pk, idx, extraDates: [] };
  pickerCat = "Side";
  document.getElementById("picker-title").textContent = `Add Side • ${displayPersonName(pk)}`;
  document.getElementById("picker-sub").textContent = `${slot} on ${formatHumanDate(iso)}`;
  document.getElementById("picker-search").value = "";
  document.getElementById("picker-assign-box")?.classList.add("hidden");
  renderPickerPills();
  renderMealPickerList();
  openSheet("picker-backdrop");
};

window.closeMealPicker = function() { closeSheet("picker-backdrop"); pickerCtx = null; };
window.setPickerCat = function(c) { pickerCat = c; renderPickerPills(); renderMealPickerList(); };

function renderPickerPills() {
  const cats = pickerCtx?.mode === "side" ? ["Side", "ALL", "Snack", "Lunch", "Dinner"] : ["ALL", ...RECIPE_CATEGORIES];
  document.getElementById("picker-cat-pills").innerHTML = cats.map(c =>
    `<button type="button" class="choice-chip ${pickerCat === c ? "active" : ""}" style="min-height:30px; padding:4px 10px;" onclick="setPickerCat('${c}')">${c === "ALL" ? "All" : c}</button>`
  ).join("");
}

window.togglePickerExtraDay = function(iso) {
  if (!pickerCtx) return;
  const i = pickerCtx.extraDates.indexOf(iso);
  if (i >= 0) pickerCtx.extraDates.splice(i, 1); else pickerCtx.extraDates.push(iso);
  renderPickerBatchDays();
};

function renderPickerBatchDays() {
  if (!pickerCtx) return;
  const dates = getWeekDates(app.activeWeekStart);
  document.getElementById("picker-batch-days").innerHTML = dates.map((iso, i) => {
    const isPrimary = iso === pickerCtx.iso;
    const on = isPrimary || pickerCtx.extraDates.includes(iso);
    return `<button type="button" class="choice-chip ${on ? "active" : ""}" ${isPrimary ? "disabled" : ""} onclick="togglePickerExtraDay('${iso}')">
      ${DAY_NAMES[i].slice(0, 3)} ${parseIsoDate(iso).getDate()}
    </button>`;
  }).join("");
}

window.renderMealPickerList = function() {
  if (!pickerCtx) return;
  const cur = getPersonSlotList(app.days?.[pickerCtx.iso]?.[pickerCtx.slot], pickerCtx.pk, pickerCtx.slot)[pickerCtx.idx];
  const q = (document.getElementById("picker-search")?.value || "").toLowerCase().trim();
  const list = app.recipes.map(hydrateRecipe).filter(r => {
    const catOk = pickerCat === "ALL" || r.category === pickerCat;
    const ing = (r.ingredients || []).map(i => i.name).join(" ").toLowerCase();
    return catOk && (!q || r.name.toLowerCase().includes(q) || ing.includes(q));
  });
  document.getElementById("picker-results").innerHTML = list.map(r => {
    const srv = r.servings > 0 ? r.servings : 1;
    return `<button type="button" class="picker-option ${r.id === cur?.recipeId ? "selected" : ""}" onclick="choosePickerMeal('${r.id}')">
      <div style="display:flex; align-items:center; gap:6px; flex-wrap:wrap;">
        <span class="cat-pill">${esc(r.category)}</span>
        ${renderPersonDotsBadge(r.eatenBy)}
        <strong>${esc(r.name)}</strong>
      </div>
      <div class="num" style="text-align:right; flex-shrink:0;">
        <strong>${Math.round(r.totalCalories / srv)} kcal</strong>
        <div style="font-size:11px; color:var(--text-muted);">${Math.round(r.totalProtein / srv)}g P</div>
      </div>
    </button>`;
  }).join("") || `<div style="padding:18px; text-align:center; color:var(--text-muted);">No matching meals.</div>`;
};

function applyMealAssignment(targetDays, slot, primaryPk, primaryIdx, rid, includeOtherPerson, overwriteConflicts) {
  const otherPk = primaryPk === "p1" ? "p2" : "p1";
  const peopleToAssign = includeOtherPerson ? [primaryPk, otherPk] : [primaryPk];

  targetDays.forEach(dIso => {
    if (!app.days[dIso]) app.days[dIso] = emptyDayRecord();
    if (!app.days[dIso]._cleared) app.days[dIso]._cleared = {};

    peopleToAssign.forEach(pk => {
      const isOther = pk !== primaryPk;
      const defaultPort = isOther ? suggestedPortionsForPerson(rid, pk) : 1;

      if (slot === "Snack") {
        const arr = [...getPersonSlotList(app.days[dIso][slot], pk, "Snack")];
        const targetIdx = (!isOther && dIso === targetDays[0]) ? primaryIdx : arr.findIndex(x => !x?.recipeId);
        const useIdx = targetIdx >= 0 ? targetIdx : arr.length;
        arr[useIdx] = { recipeId: rid, portions: arr[useIdx]?.portions || defaultPort, sides: arr[useIdx]?.sides || [] };
        app.days[dIso][slot][pk] = arr;
      } else {
        const existing = app.days[dIso][slot][pk];
        if (isOther && existing?.recipeId && !overwriteConflicts) {
          return; // Skip replacing other person's existing meal if user chose not to overwrite
        }
        delete app.days[dIso]._cleared[`${pk}:${slot}`];
        app.days[dIso][slot][pk] = {
          recipeId: rid,
          portions: (!isOther && existing?.portions) ? existing.portions : defaultPort,
          sides: (!isOther && existing?.sides) ? existing.sides : []
        };
      }

      if (app.autoFit) fitDayForPerson(dIso, pk);
    });
  });
}

window.choosePickerMeal = function(rid) {
  if (!pickerCtx) return;

  if (pickerCtx.mode === "side") {
    const { iso, slot, pk, idx } = pickerCtx;
    attachSideToSlot(iso, slot, pk, idx, rid);
    closeMealPicker();
    return;
  }

  const { iso, slot, pk, idx, extraDates } = pickerCtx;
  const targetDays = Array.from(new Set([iso, ...extraDates]));
  const includeBoth = Boolean(document.getElementById("picker-assign-both")?.checked);
  const otherPk = pk === "p1" ? "p2" : "p1";

  // Check if the other person already has a meal in any of the target non-snack slots
  const conflicts = (includeBoth && slot !== "Snack")
    ? targetDays.filter(dIso => Boolean(app.days?.[dIso]?.[slot]?.[otherPk]?.recipeId))
    : [];

  if (conflicts.length > 0) {
    const otherName = displayPersonName(otherPk);
    const dayLabels = conflicts.map(d => formatHumanDate(d)).join(", ");
    closeMealPicker();
    confirmAction(
      `${otherName} Already Has ${slot}`,
      `${otherName} already has ${slot.toLowerCase()} scheduled on ${dayLabels}. Replace their existing meal(s)?`,
      () => {
        applyMealAssignment(targetDays, slot, pk, idx, rid, true, true);
        persist();
        renderPlanner();
        toast(`Assigned to both (${targetDays.length} day${targetDays.length > 1 ? "s" : ""})`);
      }
    );
    return;
  }

  applyMealAssignment(targetDays, slot, pk, idx, rid, includeBoth, true);
  closeMealPicker();
  persist();
  renderPlanner();
  if (includeBoth || targetDays.length > 1) {
    toast(`Assigned${includeBoth ? " to both" : ""}${targetDays.length > 1 ? ` (${targetDays.length} days)` : ""}`);
  }
};

window.clearPickerSlot = function() {
  if (!pickerCtx) return;
  if (pickerCtx.mode === "side") {
    closeMealPicker();
    return;
  }
  clearSlotMeal(pickerCtx.iso, pickerCtx.slot, pickerCtx.pk, pickerCtx.idx);
  closeMealPicker();
};

window.addSnackItem = function(iso, pk) {
  if (!app.days[iso]) app.days[iso] = emptyDayRecord();
  const arr = [...getPersonSlotList(app.days[iso].Snack, pk, "Snack"), null];
  app.days[iso].Snack[pk] = arr;
  persist();
  renderPlanner();
  openMealPicker(iso, "Snack", pk, arr.length - 1);
};

window.clearSlotMeal = function(iso, slot, pk, idx = 0) {
  const rec = app.days?.[iso]?.[slot];
  if (!rec) return;
  if (!app.days[iso]._cleared) app.days[iso]._cleared = {};

  if (slot === "Snack") {
    const arr = [...getPersonSlotList(rec, pk, "Snack")];
    const removed = arr[idx];
    if (removed?.pinnedId) {
      app.days[iso]._cleared[`${pk}:Snack:${removed.pinnedId}`] = true;
    }
    if (arr.length > 1) arr.splice(idx, 1); else arr[0] = null;
    rec[pk] = arr.length ? arr : [null];
  } else {
    app.days[iso]._cleared[`${pk}:${slot}`] = true;
    rec[pk] = null;
  }
  if (app.autoFit) fitDayForPerson(iso, pk);
  persist();
  renderPlanner();
};

window.stepSlotPortions = function(iso, slot, pk, delta, idx = 0) {
  const rec = app.days?.[iso]?.[slot];
  if (!rec) return;
  const entry = slot === "Snack" ? getPersonSlotList(rec, pk, "Snack")[idx] : rec[pk];
  if (!entry?.recipeId) return;
  entry.portions = Math.max(0.25, Math.min(20, Math.round(((Number(entry.portions) || 1) + delta) * 4) / 4));
  persist();
  renderPlanner();
};

window.inlineSetPortions = function(iso, slot, pk, val, idx = 0) {
  const rec = app.days?.[iso]?.[slot];
  if (!rec) return;
  const p = (Number(val) > 0) ? Number(val) : 1;
  if (slot === "Snack") { const arr = getPersonSlotList(rec, pk, "Snack"); if (arr[idx]?.recipeId) arr[idx].portions = p; }
  else if (rec[pk]?.recipeId) rec[pk].portions = p;
  persist();
  renderPlanner();
};
