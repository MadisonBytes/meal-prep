import { DAY_NAMES, MEAL_SLOTS, RECIPE_CATEGORIES, SLOT_CALORIE_WEIGHTS } from "./config.js";
import { closeSheet, confirmAction, esc, openSheet, renderMiniMacroBarHtml, renderPersonDotsBadge, toast } from "./utils.js";
import { addDaysIso, formatHumanDate, getDowIndex, getMondayIso, getWeekDates, parseIsoDate, todayIso } from "./dates.js";
import { emptyDayRecord, getPersonSlotList, hydrateRecipe, isMultiSlot } from "./models.js";
import { app, getActiveSession, getActiveSessionDates, getActiveSessionDays, persist } from "./state.js";
import { balancePortionsForDates, balanceWeekForIso, dayTotals, displayPersonName, renderPlanner, snapPortions } from "./calendar.js";
import { getSimilarSwapCandidates } from "./autofill.js";

/* =====================================================================
   3-STEP MEAL BUILDER (MEAL -> SIDES -> SCHEDULE: TIME, DAYS & PEOPLE)
   ===================================================================== */
let pickerCtx = null;
let pickerCat = "ALL";

function getHydratedRecipe(id) {
  const raw = app.recipes.find(x => x && x.id === id);
  return raw ? hydrateRecipe(raw) : null;
}

function perServingMacros(r) {
  if (!r) return { calories: 0, protein: 0, carbs: 0, fat: 0 };
  const srv = r.servings > 0 ? r.servings : 1;
  return {
    calories: Math.round(r.totalCalories / srv),
    protein: Math.round(r.totalProtein / srv),
    carbs: Math.round(r.totalCarbs / srv),
    fat: Math.round(r.totalFat / srv)
  };
}

function renderPickerThumbHtml(r, sizeClass = "") {
  const name = String(r?.name || "Meal");
  const initials = name.split(/\s+/).filter(Boolean).slice(0, 2).map(w => w[0]).join("").toUpperCase() || "MP";
  const imgUrl = r?.imageUrl || "";
  const cls = ["cfa-thumb", sizeClass, imgUrl ? "has-photo" : ""].filter(Boolean).join(" ");
  return `
    <div class="${cls}" aria-hidden="true">
      ${imgUrl ? `<img src="${esc(imgUrl)}" alt="" loading="lazy" onerror="this.closest('.cfa-thumb')?.classList.remove('has-photo'); this.remove();" />` : ""}
      <span class="cfa-thumb-fallback">${esc(initials)}</span>
    </div>
  `;
}

function configuredComboForPerson(mealId, sideIds, pk) {
  const mainR = getHydratedRecipe(mealId);
  const mainPer = perServingMacros(mainR);
  const mainPort = Math.max(0.25, Number(pickerCtx?.mealPortions?.[pk]) || 1);
  let calories = mainPer.calories * mainPort;
  let protein = mainPer.protein * mainPort;
  (sideIds || []).forEach(sid => {
    const sm = perServingMacros(getHydratedRecipe(sid));
    const sp = Math.max(0.25, Number(pickerCtx?.sidePortions?.[sid]?.[pk]) || 1);
    calories += sm.calories * sp;
    protein += sm.protein * sp;
  });
  return { calories: Math.round(calories), protein: Math.round(protein) };
}

function comboMacros(mealId, sideIds) {
  const main = perServingMacros(getHydratedRecipe(mealId));
  let calories = main.calories;
  let protein = main.protein;
  (sideIds || []).forEach(sid => {
    const sm = perServingMacros(getHydratedRecipe(sid));
    calories += sm.calories;
    protein += sm.protein;
  });
  return { calories, protein };
}

function suggestedPortionsForPerson(recipeId, pk) {
  const r = getHydratedRecipe(recipeId);
  if (!r) return 1;
  const perSrv = r.totalCalories / (r.servings > 0 ? r.servings : 1);
  if (perSrv <= 0) return 1;
  const goal = Math.max(1200, Number(app.people?.[pk]?.calories) || 2000);
  const weight = SLOT_CALORIE_WEIGHTS[r.category] || 0.30;
  return snapPortions((goal * weight) / perSrv);
}

function getBuilderDayWindow(anchorIso) {
  const sessionDates = getActiveSessionDates();
  if (sessionDates.includes(anchorIso)) return sessionDates;
  return getWeekDates(getMondayIso(anchorIso));
}

function slotHasMealOnDay(iso, slot, people) {
  const rec = getActiveSessionDays()?.[iso]?.[slot];
  if (!rec) return false;
  return (people || ["p1", "p2"]).some(pk =>
    getPersonSlotList(rec, pk, slot).some(e => Boolean(e?.recipeId))
  );
}

function formatShortSrv(val) {
  const n = Math.max(0.25, Number(val) || 1);
  return Number(n.toFixed(2)).toString();
}

function defaultMealPortions(rid) {
  return {
    p1: suggestedPortionsForPerson(rid, "p1"),
    p2: suggestedPortionsForPerson(rid, "p2")
  };
}

function ensureSidePortions(sid) {
  if (!pickerCtx) return { p1: 1, p2: 1 };
  if (!pickerCtx.sidePortions) pickerCtx.sidePortions = {};
  if (!pickerCtx.sidePortions[sid]) {
    pickerCtx.sidePortions[sid] = { p1: 1, p2: 1 };
  }
  return pickerCtx.sidePortions[sid];
}

function renderServingBreakdownHtml(type, rid, portionsByPerson) {
  const r = getHydratedRecipe(rid);
  const perSrv = perServingMacros(r);
  const people = (pickerCtx?.selectedPeople?.length ? pickerCtx.selectedPeople : ["p1", "p2"]);

  return `
    <div class="cfa-serving-breakdown" onclick="event.stopPropagation()">
      <div class="cfa-serving-breakdown-label">Servings per person</div>
      <div class="cfa-serving-rows">
        ${people.map(pk => {
          const val = Math.max(0.25, Number(portionsByPerson?.[pk]) || 1);
          const kcal = Math.round(perSrv.calories * val);
          return `
            <div class="cfa-serving-row ${pk}">
              <div class="cfa-serving-person">
                <span class="p-dot ${pk}"></span>
                <span class="cfa-serving-name">${esc(displayPersonName(pk))}</span>
                <span class="cfa-serving-cal num">${kcal} kcal</span>
              </div>
              <div class="cfa-mini-stepper num">
                <button type="button" class="cfa-mini-stepper-btn" ${val <= 0.25 ? "disabled" : ""} onclick="stepPickerItemPortion(event, '${type}', '${esc(rid)}', '${pk}', -0.25)" aria-label="Decrease servings">−</button>
                <span class="cfa-mini-stepper-val">${formatShortSrv(val)}</span>
                <button type="button" class="cfa-mini-stepper-btn" ${val >= 20 ? "disabled" : ""} onclick="stepPickerItemPortion(event, '${type}', '${esc(rid)}', '${pk}', 0.25)" aria-label="Increase servings">+</button>
              </div>
            </div>
          `;
        }).join("")}
      </div>
    </div>
  `;
}

window.openQuickAddMeal = function(defaultDayIso = null) {
  const sessionDates = getActiveSessionDates();
  const anchorIso = (defaultDayIso && sessionDates.includes(defaultDayIso))
    ? defaultDayIso
    : (sessionDates.includes(app.selectedDayIso)
      ? app.selectedDayIso
      : (sessionDates.includes(todayIso) ? todayIso : sessionDates[0]));

  pickerCtx = {
    mode: "meal",
    quickAdd: true,
    step: 1,
    iso: anchorIso,
    slot: "Lunch",
    originalSlot: null,
    slotCustomized: false,
    pk: "p1",
    idx: 0,
    existingRecipeId: null,
    selectedMealId: null,
    selectedSideIds: [],
    mealPortions: { p1: 1, p2: 1 },
    sidePortions: {},
    portionsCustomized: false,
    showAllAsSides: false,
    dayWindow: sessionDates,
    selectedDays: [anchorIso],
    selectedPeople: ["p1", "p2"],
    originalPeople: [],
    peopleCustomized: false
  };
  pickerCat = "ALL";

  const searchEl = document.getElementById("picker-search");
  if (searchEl) searchEl.value = "";

  renderPickerView({ resetScroll: true });
  openSheet("picker-backdrop");
};

window.openMealPicker = function(iso, slot, pk, idx = 0) {
  const days = getActiveSessionDays();
  const existing = getPersonSlotList(days?.[iso]?.[slot], pk, slot)[idx];
  const dayWindow = getBuilderDayWindow(iso);
  const existingRid = existing?.recipeId || null;

  const p1List = getPersonSlotList(days?.[iso]?.[slot], "p1", slot);
  const p2List = getPersonSlotList(days?.[iso]?.[slot], "p2", slot);
  const p1Idx = existingRid
    ? (pk === "p1" && p1List[idx]?.recipeId === existingRid ? idx : p1List.findIndex(e => e?.recipeId === existingRid))
    : -1;
  const p2Idx = existingRid
    ? (pk === "p2" && p2List[idx]?.recipeId === existingRid ? idx : p2List.findIndex(e => e?.recipeId === existingRid))
    : -1;
  const p1Existing = p1Idx >= 0 ? p1List[p1Idx] : null;
  const p2Existing = p2Idx >= 0 ? p2List[p2Idx] : null;

  const mealPortions = existingRid ? {
    p1: Number(p1Existing?.portions) || suggestedPortionsForPerson(existingRid, "p1"),
    p2: Number(p2Existing?.portions) || suggestedPortionsForPerson(existingRid, "p2")
  } : { p1: 1, p2: 1 };

  const selectedSideIds = Array.isArray(existing?.sides) ? existing.sides.map(s => s.recipeId).filter(Boolean) : [];
  const sidePortions = {};
  selectedSideIds.forEach(sid => {
    const p1Side = (p1Existing?.sides || []).find(s => s?.recipeId === sid);
    const p2Side = (p2Existing?.sides || []).find(s => s?.recipeId === sid);
    sidePortions[sid] = {
      p1: Number(p1Side?.portions) || 1,
      p2: Number(p2Side?.portions) || 1
    };
  });

  const initialPeople = [];
  if (p1Existing) initialPeople.push("p1");
  if (p2Existing) initialPeople.push("p2");

  // Find every day in the active plan/week where this same meal is scheduled in this slot
  const originalByDay = {};
  const scheduledDays = [];
  if (existingRid) {
    dayWindow.forEach(dIso => {
      const dP1List = getPersonSlotList(days?.[dIso]?.[slot], "p1", slot);
      const dP2List = getPersonSlotList(days?.[dIso]?.[slot], "p2", slot);
      const dP1Idx = dIso === iso ? p1Idx : dP1List.findIndex(e => e?.recipeId === existingRid);
      const dP2Idx = dIso === iso ? p2Idx : dP2List.findIndex(e => e?.recipeId === existingRid);
      if (dP1Idx >= 0 || dP2Idx >= 0) {
        const dPeople = [];
        if (dP1Idx >= 0) dPeople.push("p1");
        if (dP2Idx >= 0) dPeople.push("p2");
        originalByDay[dIso] = { people: dPeople, indices: { p1: dP1Idx, p2: dP2Idx } };
        scheduledDays.push(dIso);
      }
    });
  }
  if (!scheduledDays.includes(iso)) {
    scheduledDays.push(iso);
    scheduledDays.sort();
    if (existingRid && !originalByDay[iso]) {
      originalByDay[iso] = { people: [...initialPeople], indices: { p1: p1Idx, p2: p2Idx } };
    }
  }

  pickerCtx = {
    mode: "meal",
    quickAdd: false,
    step: 1,
    iso,
    slot,
    originalSlot: existingRid ? slot : null,
    slotCustomized: true,
    pk,
    idx,
    originalIndices: { p1: p1Idx, p2: p2Idx },
    originalByDay,
    originalScheduledDays: existingRid ? [...scheduledDays] : [],
    existingRecipeId: existingRid,
    selectedMealId: existingRid,
    selectedSideIds,
    mealPortions,
    sidePortions,
    portionsCustomized: false,
    showAllAsSides: false,
    dayWindow,
    selectedDays: existingRid ? [...scheduledDays] : [iso],
    selectedPeople: initialPeople.length ? initialPeople : ["p1", "p2"],
    originalPeople: [...initialPeople],
    peopleCustomized: initialPeople.length > 0
  };
  pickerCat = (!existingRid && slot === "Snack") ? "Snack" : "ALL";

  const searchEl = document.getElementById("picker-search");
  if (searchEl) searchEl.value = "";

  renderPickerView({ resetScroll: true });
  openSheet("picker-backdrop");
};

window.openSidePicker = function(iso, slot, pk, idx = 0) {
  pickerCtx = {
    mode: "side",
    quickAdd: false,
    step: 1,
    iso,
    slot,
    originalSlot: null,
    slotCustomized: true,
    pk,
    idx,
    existingRecipeId: null,
    selectedMealId: null,
    selectedSideIds: [],
    showAllAsSides: false,
    dayWindow: [],
    selectedDays: [iso],
    selectedPeople: [pk],
    originalPeople: []
  };
  pickerCat = "Side";

  const searchEl = document.getElementById("picker-search");
  if (searchEl) searchEl.value = "";

  renderPickerView({ resetScroll: true });
  openSheet("picker-backdrop");
};

window.closeMealPicker = function() {
  document.getElementById("picker-search")?.blur();
  closeSheet("picker-backdrop");
  pickerCtx = null;
};

window.setPickerCat = function(c) {
  pickerCat = c;
  renderPickerPills();
  renderMealPickerList();
};

window.setPickerSlot = function(nextSlot) {
  if (!pickerCtx || !MEAL_SLOTS.includes(nextSlot)) return;
  pickerCtx.slot = nextSlot;
  pickerCtx.slotCustomized = true;
  renderPickerView();
};

window.pickerGoToStep = function(targetStep) {
  if (!pickerCtx || pickerCtx.mode !== "meal") return;
  if (targetStep > 1 && !pickerCtx.selectedMealId) return;
  const searchEl = document.getElementById("picker-search");
  if (searchEl) {
    searchEl.blur();
    if (pickerCtx.step !== targetStep) searchEl.value = "";
  }
  pickerCtx.step = targetStep;
  renderPickerView({ resetScroll: true });
};

window.pickerGoBack = function() {
  if (!pickerCtx || pickerCtx.mode !== "meal") return;
  if (pickerCtx.step > 1) {
    const searchEl = document.getElementById("picker-search");
    if (searchEl) searchEl.value = "";
    pickerCtx.step -= 1;
    renderPickerView({ resetScroll: true });
  }
};

function renderPickerPills() {
  const el = document.getElementById("picker-cat-pills");
  if (!el || !pickerCtx) return;
  const cats = pickerCtx.mode === "side"
    ? ["Side", "ALL", "Snack", "Lunch", "Dinner"]
    : ["ALL", ...RECIPE_CATEGORIES];
  el.innerHTML = cats.map(c =>
    `<button type="button" class="choice-chip ${pickerCat === c ? "active" : ""}" onclick="setPickerCat('${c}')">${c === "ALL" ? "All" : c}</button>`
  ).join("");
}

function renderPickerHeader() {
  if (!pickerCtx) return;
  const { mode, step, iso, slot, pk, quickAdd, existingRecipeId, selectedMealId } = pickerCtx;

  const titleEl = document.getElementById("picker-title");
  const subEl = document.getElementById("picker-sub");
  const backBtn = document.getElementById("picker-back-btn");
  const saveBtn = document.getElementById("picker-save-btn");
  const stepperBar = document.getElementById("picker-stepper-bar");
  const searchWrap = document.getElementById("picker-search-wrap");
  const searchInput = document.getElementById("picker-search");
  const catPills = document.getElementById("picker-cat-pills");

  if (mode === "side") {
    titleEl.textContent = `Add Side • ${displayPersonName(pk)}`;
    subEl.textContent = `${slot} on ${formatHumanDate(iso)}`;
    backBtn?.classList.add("hidden");
    saveBtn?.classList.add("hidden");
    stepperBar?.classList.add("hidden");
    searchWrap?.classList.remove("hidden");
    catPills?.classList.remove("hidden");
    if (searchInput) searchInput.placeholder = "Search sides or ingredients…";
    renderPickerPills();
    return;
  }

  const session = getActiveSession();
  const goal = Number(app.people?.[pk]?.calories) || 0;
  const used = Math.round(dayTotals(iso)[pk].calories);
  const rem = goal - used;

  const stepTitles = {
    1: quickAdd ? "Choose a Meal" : (existingRecipeId ? `Edit ${slot}` : `Pick ${slot}`),
    2: "Add a Side",
    3: "Schedule Meal"
  };

  titleEl.textContent = stepTitles[step] || "Build Meal";
  const multiEditSub = (!quickAdd && existingRecipeId && pickerCtx.selectedDays.length > 1)
    ? `Editing ${pickerCtx.selectedDays.length} days • ${formatSelectedDaysSummary(pickerCtx.selectedDays)}`
    : null;
  subEl.textContent = quickAdd
    ? `${session.name} • ${formatHumanDate(iso)}`
    : (multiEditSub || `${formatHumanDate(iso)} • ${displayPersonName(pk)}${goal ? ` • ${rem >= 0 ? rem + " kcal left" : Math.abs(rem) + " kcal over"}` : ""}`);

  backBtn?.classList.toggle("hidden", step === 1);
  saveBtn?.classList.toggle("hidden", !selectedMealId);
  stepperBar?.classList.remove("hidden");
  searchWrap?.classList.toggle("hidden", step === 3);
  catPills?.classList.toggle("hidden", step !== 1);
  if (searchInput) {
    searchInput.placeholder = step === 2 ? "Search sides or recipes…" : "Search meals or ingredients…";
  }

  if (stepperBar) {
    const steps = [
      { n: 1, label: "Meal" },
      { n: 2, label: "Sides" },
      { n: 3, label: "Schedule" }
    ];
    stepperBar.innerHTML = steps.map(s => {
      const isActive = step === s.n;
      const isDone = step > s.n;
      const canClick = s.n === 1 || Boolean(selectedMealId);
      return `<button type="button" class="cfa-step-pill ${isActive ? "active" : ""} ${isDone ? "done" : ""} ${canClick ? "clickable" : ""}" ${canClick ? `onclick="pickerGoToStep(${s.n})"` : "disabled"}>
        <span class="cfa-step-num">${isDone ? "✓" : s.n}</span>
        <span>${s.label}</span>
      </button>`;
    }).join("");
  }

  if (step === 1) renderPickerPills();
}

function renderPickerView(opts = {}) {
  if (!pickerCtx) return;
  renderPickerHeader();

  const body = document.getElementById("picker-step-content");
  const footer = document.getElementById("picker-footer");
  if (!body || !footer) return;
  const prevScroll = body.scrollTop;

  if (pickerCtx.mode === "side") {
    footer.classList.add("hidden");
    footer.innerHTML = "";
    renderMealPickerList();
    body.scrollTop = opts.resetScroll ? 0 : prevScroll;
    return;
  }

  if (pickerCtx.step === 1) {
    renderMealPickerList();
    const selMeal = getHydratedRecipe(pickerCtx.selectedMealId);
    if (selMeal) {
      footer.classList.remove("hidden");
      footer.innerHTML = `
        <button type="button" class="cfa-cta-btn" onclick="pickerGoToStep(2)">
          <span>Next: Sides</span>
          <span class="cfa-cta-pill">${esc(selMeal.name)}</span>
        </button>
      `;
    } else {
      footer.classList.add("hidden");
      footer.innerHTML = "";
    }
    body.scrollTop = opts.resetScroll ? 0 : prevScroll;
    return;
  }

  if (pickerCtx.step === 2) {
    renderSideStep(body, footer);
    body.scrollTop = opts.resetScroll ? 0 : prevScroll;
    return;
  }

  renderQuantityStep(body, footer);
  body.scrollTop = opts.resetScroll ? 0 : prevScroll;
}

window.renderMealPickerList = function() {
  if (!pickerCtx) return;
  const body = document.getElementById("picker-step-content");
  const footer = document.getElementById("picker-footer");
  if (!body) return;
  if (pickerCtx.mode === "meal" && pickerCtx.step === 2) {
    renderSideStep(body, footer);
    return;
  }
  if (pickerCtx.mode === "meal" && pickerCtx.step !== 1) return;

  const q = (document.getElementById("picker-search")?.value || "").toLowerCase().trim();
  const list = app.recipes.map(hydrateRecipe).filter(r => {
    const catOk = pickerCat === "ALL" || r.category === pickerCat;
    const ing = (r.ingredients || []).map(i => i.name).join(" ").toLowerCase();
    return catOk && (!q || r.name.toLowerCase().includes(q) || ing.includes(q));
  });

  if (!list.length) {
    body.innerHTML = `<div style="padding:28px 16px; text-align:center; color:var(--text-muted); font-size:14px;">No matching meals found.</div>`;
    return;
  }

  const renderMealCard = (r, swapInfo = null) => {
    const m = perServingMacros(r);
    const isCurrent = pickerCtx.mode === "meal" && r.id === pickerCtx.selectedMealId;

    if (pickerCtx.mode === "side") {
      return `
        <button type="button" class="cfa-menu-card" onclick="choosePickerMeal('${r.id}')">
          ${renderPickerThumbHtml(r)}
          <div class="cfa-menu-card-main">
            <div class="cfa-menu-card-title">${esc(r.name)}</div>
            <div class="cfa-menu-card-meta">
              <span class="cat-pill">${esc(r.category)}</span>
              ${renderPersonDotsBadge(r.eatenBy)}
              ${renderMiniMacroBarHtml(m.protein, m.carbs, m.fat, 42)}
            </div>
          </div>
          <div class="cfa-menu-card-right">
            <div class="cfa-cal-stack num">
              <strong>${m.calories} kcal</strong>
              <span>${m.protein}g P</span>
            </div>
            <span class="cfa-chevron">›</span>
          </div>
        </button>
      `;
    }

    const diffLabel = swapInfo
      ? `${swapInfo.calDiff === 0 ? "±0" : (swapInfo.calDiff > 0 ? "+" : "") + swapInfo.calDiff} kcal • ${swapInfo.proDiff === 0 ? "±0" : (swapInfo.proDiff > 0 ? "+" : "") + swapInfo.proDiff}g P`
      : "";

    return `
      <div class="cfa-selectable-card ${isCurrent ? "selected" : ""}">
        <button type="button" class="cfa-selectable-head" onclick="choosePickerMeal('${r.id}')">
          <div style="display:flex; align-items:center; gap:10px; min-width:0; flex:1;">
            <span class="cfa-check-circle">${isCurrent ? "✓" : ""}</span>
            ${renderPickerThumbHtml(r)}
            <div class="cfa-menu-card-main">
              <div class="cfa-menu-card-title">${esc(r.name)}</div>
              <div class="cfa-menu-card-meta">
                <span class="cat-pill">${esc(r.category)}</span>
                ${renderPersonDotsBadge(r.eatenBy)}
                ${renderMiniMacroBarHtml(m.protein, m.carbs, m.fat, 42)}
                ${swapInfo ? `<span class="picker-match-pill num">${swapInfo.matchPct}% match</span>` : ""}
              </div>
              ${diffLabel ? `<div class="picker-swap-diff num">${esc(diffLabel)}</div>` : ""}
            </div>
          </div>
          <div class="cfa-cal-stack num" style="flex-shrink:0;">
            <strong>${m.calories} kcal</strong>
            <span>${m.protein}g P</span>
          </div>
        </button>
        ${isCurrent ? renderServingBreakdownHtml("meal", r.id, pickerCtx.mealPortions) : ""}
      </div>
    `;
  };

  // When changing an existing meal, group & sort Best Macro Swaps at the top
  const swapBaseId = pickerCtx.mode === "meal" ? (pickerCtx.existingRecipeId || null) : null;
  if (swapBaseId) {
    const swapRanked = getSimilarSwapCandidates(swapBaseId, pickerCtx.slot, pickerCtx.selectedPeople);
    const swapMap = new Map(swapRanked.map(x => [x.recipe.id, x]));

    const selectedItem = list.find(r => r.id === pickerCtx.selectedMealId) || null;
    const others = list.filter(r => r.id !== pickerCtx.selectedMealId);

    others.sort((a, b) => {
      const sa = swapMap.get(a.id)?.matchPct ?? -1;
      const sb = swapMap.get(b.id)?.matchPct ?? -1;
      if (sb !== sa) return sb - sa;
      return a.name.localeCompare(b.name);
    });

    const bestSwaps = others.filter(r => (swapMap.get(r.id)?.matchPct ?? 0) >= 65).slice(0, 4);
    const bestSwapIds = new Set(bestSwaps.map(r => r.id));
    const remaining = others.filter(r => !bestSwapIds.has(r.id));

    const parts = [];
    if (selectedItem) {
      parts.push(`<div class="cfa-section-label">Selected Meal</div><div class="cfa-menu-list">${renderMealCard(selectedItem, swapMap.get(selectedItem.id) || null)}</div>`);
    }
    if (bestSwaps.length) {
      parts.push(`<div class="cfa-section-label">Best Macro Swaps</div><div class="cfa-menu-list">${bestSwaps.map(r => renderMealCard(r, swapMap.get(r.id) || null)).join("")}</div>`);
    }
    if (remaining.length) {
      parts.push(`<div class="cfa-section-label">${bestSwaps.length ? "All Other Meals" : "Meals"}</div><div class="cfa-menu-list">${remaining.map(r => renderMealCard(r, swapMap.get(r.id) || null)).join("")}</div>`);
    }
    body.innerHTML = parts.join("");
    return;
  }

  // Otherwise (new meal or side): pin selected to top, prioritize matching category
  if (pickerCtx.mode === "meal") {
    list.sort((a, b) => {
      const aSel = a.id === pickerCtx.selectedMealId ? 1 : 0;
      const bSel = b.id === pickerCtx.selectedMealId ? 1 : 0;
      if (bSel !== aSel) return bSel - aSel;
      const aCat = a.category === pickerCtx.slot ? 1 : 0;
      const bCat = b.category === pickerCtx.slot ? 1 : 0;
      if (bCat !== aCat) return bCat - aCat;
      return a.name.localeCompare(b.name);
    });
  }

  body.innerHTML = `<div class="cfa-menu-list">${list.map(r => renderMealCard(r)).join("")}</div>`;
};

function renderSideCard(r, isSelected, tagText = "") {
  const m = perServingMacros(r);
  const portions = isSelected ? ensureSidePortions(r.id) : null;
  return `
    <div class="cfa-selectable-card ${isSelected ? "selected" : ""}">
      <button type="button" class="cfa-selectable-head" onclick="togglePickerSide('${r.id}')">
        <div style="display:flex; align-items:center; gap:10px; min-width:0; flex:1;">
          <span class="cfa-check-circle">${isSelected ? "✓" : ""}</span>
          ${renderPickerThumbHtml(r, "sm")}
          <div class="cfa-menu-card-main">
            <div class="cfa-menu-card-title">${esc(r.name)}</div>
            <div class="cfa-menu-card-meta">
              <span class="cat-pill">${esc(r.category)}</span>
              ${tagText ? `<span style="color:var(--cfa-accent); font-weight:700;">${esc(tagText)}</span>` : ""}
            </div>
          </div>
        </div>
        <div class="cfa-cal-stack num" style="flex-shrink:0;">
          <strong>+${m.calories} kcal</strong>
          <span>+${m.protein}g P</span>
        </div>
      </button>
      ${isSelected ? renderServingBreakdownHtml("side", r.id, portions) : ""}
    </div>
  `;
}

function renderSideStep(body, footer) {
  const mainRecipe = getHydratedRecipe(pickerCtx.selectedMealId);
  const mainMacros = perServingMacros(mainRecipe);
  const selectedIds = pickerCtx.selectedSideIds || [];
  const noSide = selectedIds.length === 0;
  const q = (document.getElementById("picker-search")?.value || "").toLowerCase().trim();

  const matchesSearch = (r) => {
    if (!q) return true;
    const ing = (r.ingredients || []).map(i => i.name).join(" ").toLowerCase();
    return r.name.toLowerCase().includes(q) || ing.includes(q) || r.category.toLowerCase().includes(q);
  };

  const suggestedSet = new Set(Array.isArray(mainRecipe?.suggestedSideIds) ? mainRecipe.suggestedSideIds : []);
  const allHydrated = app.recipes.map(hydrateRecipe).filter(r => r.id !== mainRecipe?.id);
  const selectedSides = allHydrated.filter(r => selectedIds.includes(r.id));
  const unselectedSuggested = allHydrated.filter(r => !selectedIds.includes(r.id) && suggestedSet.has(r.id) && matchesSearch(r));
  const unselectedSides = allHydrated.filter(r => !selectedIds.includes(r.id) && !suggestedSet.has(r.id) && r.category === "Side" && matchesSearch(r));
  const otherItems = allHydrated.filter(r => !selectedIds.includes(r.id) && !suggestedSet.has(r.id) && r.category !== "Side" && matchesSearch(r));

  body.innerHTML = `
    <div class="cfa-selected-banner">
      <div class="cfa-selected-banner-left">
        ${renderPickerThumbHtml(mainRecipe, "sm")}
        <div style="min-width:0; flex:1;">
          <div style="font-size:10.5px; font-weight:700; text-transform:uppercase; letter-spacing:0.04em; color:var(--text-muted);">Selected Entrée</div>
          <div style="font-size:14.5px; font-weight:800; color:var(--text-primary); white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">${esc(mainRecipe?.name || "Meal")}</div>
          <div class="num" style="font-size:12px; color:var(--text-muted);">${mainMacros.calories} kcal • ${mainMacros.protein}g P per serving</div>
        </div>
      </div>
      <button type="button" class="cfa-change-link" onclick="pickerGoToStep(1)">Change</button>
    </div>

    ${selectedSides.length ? `
      <div class="cfa-section-label">Selected Sides (${selectedSides.length})</div>
      <div class="cfa-menu-list">
        ${selectedSides.map(r => renderSideCard(r, true, suggestedSet.has(r.id) ? "Suggested" : "")).join("")}
      </div>
    ` : ""}

    ${!q ? `
      <div class="cfa-section-label">Side Option</div>
      <div class="cfa-menu-list">
        <button type="button" class="cfa-side-card ${noSide ? "selected" : ""}" onclick="clearPickerSides()">
          <div style="display:flex; align-items:center; gap:10px;">
            <span class="cfa-check-circle">${noSide ? "✓" : ""}</span>
            <div class="cfa-thumb sm none-thumb" aria-hidden="true">
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><path d="m8 16 8-8"/></svg>
            </div>
            <div>
              <div class="cfa-menu-card-title">No Side</div>
              <div class="cfa-menu-card-meta">Entrée only</div>
            </div>
          </div>
          <div class="cfa-cal-stack num"><strong>+0 kcal</strong></div>
        </button>
      </div>
    ` : ""}

    ${unselectedSuggested.length ? `
      <div class="cfa-section-label">Suggested Sides</div>
      <div class="cfa-menu-list">
        ${unselectedSuggested.map(r => renderSideCard(r, false, "Suggested")).join("")}
      </div>
    ` : ""}

    ${unselectedSides.length ? `
      <div class="cfa-section-label">Sides</div>
      <div class="cfa-menu-list">
        ${unselectedSides.map(r => renderSideCard(r, false)).join("")}
      </div>
    ` : ""}

    ${otherItems.length ? `
      <div class="cfa-section-label">Other Recipes</div>
      <div class="cfa-menu-list">
        ${otherItems.map(r => renderSideCard(r, false)).join("")}
      </div>
    ` : ""}

    ${(q && !unselectedSuggested.length && !unselectedSides.length && !otherItems.length) ? `
      <div style="padding:24px 16px; text-align:center; color:var(--text-muted); font-size:14px;">No matching sides found.</div>
    ` : ""}
  `;

  const combo = comboMacros(pickerCtx.selectedMealId, selectedIds);
  const sideSummary = selectedIds.length
    ? `Meal + ${selectedIds.length} side${selectedIds.length > 1 ? "s" : ""}`
    : "Entrée only";

  footer.classList.remove("hidden");
  footer.innerHTML = `
    <button type="button" class="cfa-cta-btn" onclick="pickerGoToStep(3)">
      <span>Next: Schedule</span>
      <span class="cfa-cta-pill num">${sideSummary} • ${combo.calories} kcal</span>
    </button>
  `;
}

function formatSelectedDaysSummary(days) {
  if (!days.length) return "No days selected";
  if (days.length === 1) return formatHumanDate(days[0]);
  let consecutive = true;
  for (let i = 1; i < days.length; i++) {
    if (addDaysIso(days[i - 1], 1) !== days[i]) { consecutive = false; break; }
  }
  if (consecutive) {
    return `${formatHumanDate(days[0])} – ${formatHumanDate(days[days.length - 1])} (${days.length}d)`;
  }
  return `${days.length} days selected`;
}

function renderQuantityStep(body, footer) {
  const mainRecipe = getHydratedRecipe(pickerCtx.selectedMealId);
  const sideRecipes = (pickerCtx.selectedSideIds || []).map(getHydratedRecipe).filter(Boolean);

  const dayWindow = pickerCtx.dayWindow || [];
  const totalWindowDays = dayWindow.length;
  const dayCount = pickerCtx.selectedDays.length;
  const peopleCount = pickerCtx.selectedPeople.length;
  const totalMeals = dayCount * peopleCount;
  const p1Selected = pickerCtx.selectedPeople.includes("p1");
  const p2Selected = pickerCtx.selectedPeople.includes("p2");

  const portionModeLabel = pickerCtx.portionsCustomized ? "Custom portions" : "Auto-sized";
  const peopleLabel = peopleCount === 2
    ? `${displayPersonName("p1")} & ${displayPersonName("p2")} • ${portionModeLabel}`
    : `${displayPersonName(pickerCtx.selectedPeople[0])} only • ${portionModeLabel}`;

  const perPersonCalText = pickerCtx.selectedPeople.map(pk => {
    const cm = configuredComboForPerson(pickerCtx.selectedMealId, pickerCtx.selectedSideIds, pk);
    return `${displayPersonName(pk)}: ${cm.calories} kcal (${cm.protein}g P)`;
  }).join(" • ");

  // Group dayWindow into 7-day weeks
  const weeks = [];
  for (let i = 0; i < dayWindow.length; i += 7) {
    weeks.push(dayWindow.slice(i, i + 7));
  }

  const allSelected = totalWindowDays > 0 && dayCount === totalWindowDays;
  const weekdaysInWindow = dayWindow.filter(d => getDowIndex(d) < 5);
  const weekdaysSelected = weekdaysInWindow.length > 0 &&
    dayCount === weekdaysInWindow.length &&
    weekdaysInWindow.every(d => pickerCtx.selectedDays.includes(d));
  const singleSelected = dayCount === 1 && pickerCtx.selectedDays[0] === pickerCtx.iso;
  const origSched = pickerCtx.originalScheduledDays || [];
  const showScheduledPreset = origSched.length > 1 && origSched.length < totalWindowDays;
  const scheduledSelected = showScheduledPreset &&
    dayCount === origSched.length &&
    origSched.every(d => pickerCtx.selectedDays.includes(d));
  const isEditingExisting = !pickerCtx.quickAdd && Boolean(pickerCtx.existingRecipeId);
  const origMap = pickerCtx.originalByDay || {};
  const daysToRemoveCount = isEditingExisting
    ? ((pickerCtx.selectedDays || []).filter(d => Boolean(origMap[d])).length || 1)
    : 0;

  body.innerHTML = `
    <div class="cfa-selected-banner">
      <div class="cfa-selected-banner-left">
        ${renderPickerThumbHtml(mainRecipe)}
        <div style="min-width:0; flex:1;">
          <div style="font-size:10.5px; font-weight:700; text-transform:uppercase; letter-spacing:0.04em; color:var(--text-muted);">Your Meal</div>
          <div style="font-size:14.5px; font-weight:800; color:var(--text-primary);">${esc(mainRecipe?.name || "Meal")}</div>
          <div style="font-size:12px; color:var(--text-secondary); margin-top:2px;">
            ${sideRecipes.length ? `+ ${sideRecipes.map(s => esc(s.name)).join(", ")}` : "No side selected"}
          </div>
          ${sideRecipes.length ? `
            <div class="cfa-thumb-stack">
              ${sideRecipes.slice(0, 4).map(sr => renderPickerThumbHtml(sr, "xs")).join("")}
            </div>
          ` : ""}
          <div class="num" style="font-size:11.5px; color:var(--text-muted); margin-top:3px;">${esc(perPersonCalText)}</div>
        </div>
      </div>
      <button type="button" class="cfa-change-link" onclick="pickerGoToStep(2)">Edit</button>
    </div>

    <!-- Meal Time Selector -->
    <div class="cfa-qty-card" style="gap:9px;">
      <div class="cfa-qty-title">Meal Time</div>
      <div class="ios-segmented">
        ${MEAL_SLOTS.map(s => `
          <button type="button" class="ios-seg-btn ${pickerCtx.slot === s ? "active" : ""}" onclick="setPickerSlot('${s}')">${s === "Breakfast" ? "Brkfst" : s}</button>
        `).join("")}
      </div>
    </div>

    <!-- Session Day Selector -->
    <div class="cfa-qty-card">
      <div class="cfa-qty-header">
        <div>
          <div class="cfa-qty-title">Select Days</div>
          <div class="cfa-qty-sub num">${esc(formatSelectedDaysSummary(pickerCtx.selectedDays))}</div>
        </div>
        <div class="cfa-stepper num">
          <button type="button" class="cfa-stepper-btn" ${dayCount <= 1 ? "disabled" : ""} onclick="stepPickerDays(-1)" aria-label="Decrease days">−</button>
          <span class="cfa-stepper-val">${dayCount}</span>
          <button type="button" class="cfa-stepper-btn" ${dayCount >= totalWindowDays ? "disabled" : ""} onclick="stepPickerDays(1)" aria-label="Increase days">+</button>
        </div>
      </div>

      <div class="cfa-quick-presets">
        ${showScheduledPreset ? `<button type="button" class="cfa-preset-chip ${scheduledSelected ? "active" : ""}" onclick="applyPickerDayPreset('scheduled')">Scheduled (${origSched.length}d)</button>` : ""}
        <button type="button" class="cfa-preset-chip ${singleSelected ? "active" : ""}" onclick="applyPickerDayPreset('single')">Just ${formatHumanDate(pickerCtx.iso)}</button>
        <button type="button" class="cfa-preset-chip ${weekdaysSelected ? "active" : ""}" onclick="applyPickerDayPreset('weekdays')">Weekdays</button>
        <button type="button" class="cfa-preset-chip ${allSelected ? "active" : ""}" onclick="applyPickerDayPreset('all')">All ${totalWindowDays} Days</button>
      </div>

      ${weeks.map((wkDays, wkIdx) => {
        const allWkOn = wkDays.every(d => pickerCtx.selectedDays.includes(d));
        const wkRange = `${formatHumanDate(wkDays[0])} – ${formatHumanDate(wkDays[wkDays.length - 1])}`;
        return `
          <div class="cfa-week-block">
            ${weeks.length > 1 ? `
              <div class="cfa-week-block-head">
                <span class="cfa-week-block-label num">Week ${wkIdx + 1} • ${wkRange}</span>
                <button type="button" class="cfa-week-toggle-btn" onclick="togglePickerWeek(${wkIdx})">${allWkOn ? "Clear Wk" : "All Wk"}</button>
              </div>
            ` : ""}
            <div class="cfa-day-pills">
              ${wkDays.map(dIso => {
                const isOn = pickerCtx.selectedDays.includes(dIso);
                const isPrimary = dIso === pickerCtx.iso;
                const dow = DAY_NAMES[getDowIndex(dIso)].slice(0, 3);
                const dom = parseIsoDate(dIso).getDate();
                const hasExisting = slotHasMealOnDay(dIso, pickerCtx.slot, pickerCtx.selectedPeople);
                return `
                  <button type="button" class="cfa-day-pill ${isOn ? "active" : ""} ${isPrimary ? "primary-day" : ""}" onclick="togglePickerDay('${dIso}')">
                    <span class="dow">${dow}</span>
                    <span class="dom num">${dom}</span>
                    <span class="day-has-dot" style="visibility:${hasExisting ? "visible" : "hidden"};"></span>
                  </button>
                `;
              }).join("")}
            </div>
          </div>
        `;
      }).join("")}
    </div>

    <!-- People Selector -->
    <div class="cfa-qty-card">
      <div>
        <div class="cfa-qty-title">Who's Eating?</div>
        <div class="cfa-qty-sub">${esc(peopleLabel)}</div>
      </div>

      <div class="cfa-person-grid">
        ${["p1", "p2"].map(pk => {
          const isOn = pk === "p1" ? p1Selected : p2Selected;
          const goal = Number(app.people?.[pk]?.calories) || 0;
          return `
            <button type="button" class="cfa-person-card ${pk} ${isOn ? "selected" : ""}" onclick="togglePickerPerson('${pk}')">
              <div style="min-width:0;">
                <div style="display:flex; align-items:center; gap:6px; font-size:13.5px; font-weight:700; color:var(--text-primary);">
                  <span class="p-dot ${pk}"></span>
                  <span style="white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">${esc(displayPersonName(pk))}</span>
                </div>
                <div class="num" style="font-size:11.5px; color:var(--text-muted); margin-top:2px;">${goal ? `${goal.toLocaleString()} kcal/day` : "No goal set"}</div>
              </div>
              <span class="cfa-check-circle">${isOn ? "✓" : ""}</span>
            </button>
          `;
        }).join("")}
      </div>
    </div>

    ${isEditingExisting ? `
      <button type="button" class="cfa-remove-btn" onclick="clearPickerSlot()">
        <span>Remove Meal</span>
        ${daysToRemoveCount > 1 ? `<span class="cfa-remove-pill num">${daysToRemoveCount} days</span>` : ""}
      </button>
    ` : ""}
  `;

  footer.classList.remove("hidden");
  footer.innerHTML = `
    <button type="button" class="cfa-cta-btn" onclick="confirmPickerMealBuilder()">
      <span>${isEditingExisting ? "Save Changes" : "Add to Plan"}</span>
      <span class="cfa-cta-pill num">${dayCount}d × ${peopleCount}p • ${totalMeals} meal${totalMeals > 1 ? "s" : ""}</span>
    </button>
  `;
}

window.choosePickerMeal = function(rid) {
  if (!pickerCtx) return;

  if (pickerCtx.mode === "side") {
    const { iso, slot, pk, idx } = pickerCtx;
    attachSideToSlot(iso, slot, pk, idx, rid);
    closeMealPicker();
    return;
  }

  document.getElementById("picker-search")?.blur();

  const r = getHydratedRecipe(rid);

  const mealChanged = pickerCtx.selectedMealId !== rid;
  if (mealChanged) {
    pickerCtx.selectedMealId = rid;
    pickerCtx.selectedSideIds = [];
    pickerCtx.mealPortions = defaultMealPortions(rid);
    pickerCtx.sidePortions = {};
    pickerCtx.portionsCustomized = false;
  }

  // Smart default for people based on recipe's eatenBy
  if (!pickerCtx.peopleCustomized) {
    if (r?.eatenBy === "p1") pickerCtx.selectedPeople = ["p1"];
    else if (r?.eatenBy === "p2") pickerCtx.selectedPeople = ["p2"];
    else pickerCtx.selectedPeople = ["p1", "p2"];
  }

  // Smart default for meal time when opened from Quick Add:
  // Use the recipe's category (Breakfast/Lunch/Dinner/Snack), falling back to "Meal"
  // if that main meal slot is already filled on the target day.
  if (pickerCtx.quickAdd && !pickerCtx.slotCustomized && r) {
    let defaultSlot = MEAL_SLOTS.includes(r.category) ? r.category : "Meal";
    if (!isMultiSlot(defaultSlot) && slotHasMealOnDay(pickerCtx.iso, defaultSlot, pickerCtx.selectedPeople)) {
      defaultSlot = "Meal";
    }
    pickerCtx.slot = defaultSlot;
  }

  renderPickerView({ resetScroll: mealChanged });
};

window.stepPickerItemPortion = function(e, type, rid, pk, delta) {
  if (e) e.stopPropagation();
  if (!pickerCtx) return;
  pickerCtx.portionsCustomized = true;

  if (type === "meal") {
    if (!pickerCtx.mealPortions) pickerCtx.mealPortions = { p1: 1, p2: 1 };
    const cur = Number(pickerCtx.mealPortions[pk]) || 1;
    pickerCtx.mealPortions[pk] = Math.max(0.25, Math.min(20, Math.round((cur + delta) * 4) / 4));
  } else {
    const sp = ensureSidePortions(rid);
    const cur = Number(sp[pk]) || 1;
    sp[pk] = Math.max(0.25, Math.min(20, Math.round((cur + delta) * 4) / 4));
  }
  renderPickerView();
};

window.togglePickerSide = function(sid) {
  if (!pickerCtx) return;
  const idx = pickerCtx.selectedSideIds.indexOf(sid);
  if (idx >= 0) {
    pickerCtx.selectedSideIds.splice(idx, 1);
  } else {
    pickerCtx.selectedSideIds.push(sid);
    ensureSidePortions(sid);
  }
  renderPickerView();
};

window.clearPickerSides = function() {
  if (!pickerCtx) return;
  pickerCtx.selectedSideIds = [];
  renderPickerView();
};

window.toggleShowAllSides = function() {
  if (!pickerCtx) return;
  pickerCtx.showAllAsSides = !pickerCtx.showAllAsSides;
  renderPickerView();
};

window.stepPickerDays = function(delta) {
  if (!pickerCtx) return;
  const win = pickerCtx.dayWindow || [];
  if (!win.length) return;
  const startIdx = Math.max(0, win.indexOf(pickerCtx.iso));
  const nextCount = Math.max(1, Math.min(win.length, pickerCtx.selectedDays.length + delta));
  const picked = [];
  for (let i = 0; i < nextCount; i++) {
    picked.push(win[(startIdx + i) % win.length]);
  }
  pickerCtx.selectedDays = Array.from(new Set(picked)).sort();
  renderPickerView();
};

window.applyPickerDayPreset = function(preset) {
  if (!pickerCtx) return;
  const win = pickerCtx.dayWindow || [];
  if (!win.length) return;
  if (preset === "scheduled" && pickerCtx.originalScheduledDays?.length) {
    pickerCtx.selectedDays = [...pickerCtx.originalScheduledDays];
  } else if (preset === "all") {
    pickerCtx.selectedDays = [...win];
  } else if (preset === "weekdays") {
    const wkdays = win.filter(d => getDowIndex(d) < 5);
    pickerCtx.selectedDays = wkdays.length ? wkdays : [pickerCtx.iso];
  } else {
    pickerCtx.selectedDays = [pickerCtx.iso];
  }
  renderPickerView();
};

window.togglePickerWeek = function(wkIdx) {
  if (!pickerCtx) return;
  const win = pickerCtx.dayWindow || [];
  const wkDays = win.slice(wkIdx * 7, wkIdx * 7 + 7);
  if (!wkDays.length) return;
  const allOn = wkDays.every(d => pickerCtx.selectedDays.includes(d));
  if (allOn) {
    const remaining = pickerCtx.selectedDays.filter(d => !wkDays.includes(d));
    pickerCtx.selectedDays = remaining.length ? remaining : [pickerCtx.iso];
  } else {
    pickerCtx.selectedDays = Array.from(new Set([...pickerCtx.selectedDays, ...wkDays])).sort();
  }
  renderPickerView();
};

window.togglePickerDay = function(dIso) {
  if (!pickerCtx) return;
  const idx = pickerCtx.selectedDays.indexOf(dIso);
  if (idx >= 0) {
    if (pickerCtx.selectedDays.length <= 1) return;
    pickerCtx.selectedDays.splice(idx, 1);
  } else {
    pickerCtx.selectedDays.push(dIso);
    pickerCtx.selectedDays.sort();
  }
  renderPickerView();
};

window.stepPickerPeople = function(delta) {
  if (!pickerCtx) return;
  pickerCtx.peopleCustomized = true;
  const nextCount = Math.max(1, Math.min(2, pickerCtx.selectedPeople.length + delta));
  pickerCtx.selectedPeople = nextCount === 2 ? ["p1", "p2"] : [pickerCtx.pk];
  renderPickerView();
};

window.togglePickerPerson = function(personKey) {
  if (!pickerCtx) return;
  pickerCtx.peopleCustomized = true;
  const idx = pickerCtx.selectedPeople.indexOf(personKey);
  if (idx >= 0) {
    if (pickerCtx.selectedPeople.length <= 1) return;
    pickerCtx.selectedPeople.splice(idx, 1);
  } else {
    pickerCtx.selectedPeople.push(personKey);
    pickerCtx.selectedPeople.sort();
  }
  renderPickerView();
};

function applyMealAssignment(targetDays, slot, primaryIso, primaryPk, primaryIdx, rid, sideIds, peopleToAssign, overwriteConflicts, isQuickAdd = false, mealPortions = null, sidePortions = null, portionsCustomized = false, existingIndicesByDay = null) {
  const days = getActiveSessionDays();
  targetDays.forEach(dIso => {
    if (!days[dIso]) days[dIso] = emptyDayRecord();

    peopleToAssign.forEach(pk => {
      const isPrimaryTarget = !isQuickAdd && pk === primaryPk && dIso === primaryIso;
      const dayIndices = existingIndicesByDay?.[dIso];
      const matchedIdx = (!isQuickAdd && dayIndices && dayIndices[pk] >= 0) ? dayIndices[pk] : -1;
      const isExistingTarget = isPrimaryTarget || matchedIdx >= 0;
      const chosenPort = Number(mealPortions?.[pk]) || ((!isExistingTarget) ? suggestedPortionsForPerson(rid, pk) : 1);

      if (isMultiSlot(slot)) {
        const arr = [...getPersonSlotList(days[dIso][slot], pk, slot)];
        const targetIdx = matchedIdx >= 0
          ? matchedIdx
          : (isPrimaryTarget ? primaryIdx : arr.findIndex(x => !x?.recipeId));
        const useIdx = targetIdx >= 0 ? targetIdx : arr.length;
        const existingEntry = arr[useIdx];
        const existingSidesMap = new Map((existingEntry?.sides || []).map(s => [s.recipeId, s.portions]));
        const nextSides = (sideIds || []).map(sid => ({
          recipeId: sid,
          portions: Number(sidePortions?.[sid]?.[pk]) || existingSidesMap.get(sid) || 1
        }));
        arr[useIdx] = {
          recipeId: rid,
          portions: portionsCustomized
            ? chosenPort
            : ((isExistingTarget && existingEntry?.recipeId === rid && existingEntry?.portions) ? existingEntry.portions : chosenPort),
          sides: nextSides
        };
        days[dIso][slot][pk] = arr;
      } else {
        const existing = days[dIso][slot][pk];
        if (!isExistingTarget && existing?.recipeId && existing.recipeId !== rid && !overwriteConflicts) {
          return;
        }
        const existingSidesMap = new Map((existing?.sides || []).map(s => [s.recipeId, s.portions]));
        const nextSides = (sideIds || []).map(sid => ({
          recipeId: sid,
          portions: Number(sidePortions?.[sid]?.[pk]) || existingSidesMap.get(sid) || 1
        }));
        days[dIso][slot][pk] = {
          recipeId: rid,
          portions: portionsCustomized
            ? chosenPort
            : ((isExistingTarget && existing?.recipeId === rid && existing?.portions) ? existing.portions : chosenPort),
          sides: nextSides
        };
      }
    });
  });

  if (app.autoFit && !portionsCustomized) {
    balancePortionsForDates(getActiveSessionDates());
  }
}

function removeExistingEntryForPerson(iso, slot, pk, idx = 0) {
  const rec = getActiveSessionDays()?.[iso]?.[slot];
  if (!rec) return;
  if (isMultiSlot(slot)) {
    const arr = [...getPersonSlotList(rec, pk, slot)];
    if (idx >= 0 && idx < arr.length) {
      if (arr.length > 1) arr.splice(idx, 1);
      else arr[0] = null;
      rec[pk] = arr.length ? arr : [null];
    }
  } else {
    rec[pk] = null;
  }
}

window.confirmPickerMealBuilder = function() {
  if (!pickerCtx || !pickerCtx.selectedMealId) return;

  const {
    iso, slot, originalSlot, pk, idx, originalByDay, quickAdd, existingRecipeId,
    selectedMealId, selectedSideIds, selectedDays, selectedPeople,
    mealPortions, sidePortions, portionsCustomized
  } = pickerCtx;
  const targetDays = [...selectedDays];
  const peopleToAssign = [...selectedPeople];
  const origByDayCopy = originalByDay ? JSON.parse(JSON.stringify(originalByDay)) : {};
  const sideIds = [...selectedSideIds];
  const mealPortionsCopy = mealPortions ? { ...mealPortions } : null;
  const sidePortionsCopy = sidePortions ? JSON.parse(JSON.stringify(sidePortions)) : null;

  const finishSave = () => {
    // Only affect targetDays: if editing an existing meal and moving its slot or unchecking a person, clean up those targetDays
    if (!quickAdd && existingRecipeId && originalSlot) {
      targetDays.forEach(dIso => {
        const dayOrig = origByDayCopy[dIso];
        if (!dayOrig) return;
        if (originalSlot !== slot) {
          dayOrig.people.forEach(personKey => {
            removeExistingEntryForPerson(dIso, originalSlot, personKey, dayOrig.indices?.[personKey] ?? 0);
          });
        } else {
          dayOrig.people.forEach(personKey => {
            if (!peopleToAssign.includes(personKey)) {
              removeExistingEntryForPerson(dIso, originalSlot, personKey, dayOrig.indices?.[personKey] ?? 0);
            }
          });
        }
      });
    }

    const sameSlotIndicesByDay = (!quickAdd && existingRecipeId && originalSlot === slot)
      ? Object.fromEntries(Object.entries(origByDayCopy).map(([d, info]) => [d, info.indices]))
      : null;
    applyMealAssignment(targetDays, slot, iso, pk, idx, selectedMealId, sideIds, peopleToAssign, true, quickAdd, mealPortionsCopy, sidePortionsCopy, portionsCustomized, sameSlotIndicesByDay);
    persist();
    renderPlanner();
    toast(successMsg);
  };

  const conflicts = [];
  if (!isMultiSlot(slot)) {
    const days = getActiveSessionDays();
    targetDays.forEach(dIso => {
      peopleToAssign.forEach(personKey => {
        const existing = days?.[dIso]?.[slot]?.[personKey];
        const isEditingSameMeal = !quickAdd && existingRecipeId && originalSlot === slot && existing?.recipeId === existingRecipeId;
        if (!isEditingSameMeal && existing?.recipeId && existing.recipeId !== selectedMealId) {
          conflicts.push(`${displayPersonName(personKey)} (${formatHumanDate(dIso)})`);
        }
      });
    });
  }

  const totalMeals = targetDays.length * peopleToAssign.length;
  const sideNote = sideIds.length ? ` + ${sideIds.length} side${sideIds.length > 1 ? "s" : ""}` : "";
  const isEditing = !quickAdd && Boolean(existingRecipeId);
  const successMsg = isEditing
    ? `Updated ${targetDays.length} day${targetDays.length > 1 ? "s" : ""}${sideNote}`
    : `Added ${totalMeals} meal${totalMeals > 1 ? "s" : ""}${sideNote}`;

  if (conflicts.length > 0) {
    const preview = conflicts.slice(0, 4).join(", ") + (conflicts.length > 4 ? ` +${conflicts.length - 4} more` : "");
    closeMealPicker();
    confirmAction(
      `Replace Existing ${slot}?`,
      `Existing ${slot.toLowerCase()} meals found for ${preview}. Replace them with this meal?`,
      finishSave
    );
    return;
  }

  closeMealPicker();
  finishSave();
};

window.clearPickerSlot = function() {
  if (!pickerCtx) return;
  if (pickerCtx.mode === "side") {
    closeMealPicker();
    return;
  }
  const { iso, originalSlot, slot, pk, idx, selectedDays, originalByDay, existingRecipeId } = pickerCtx;
  const targetSlot = originalSlot || slot;
  const origMap = originalByDay || {};
  const daysToRemove = (selectedDays || []).filter(d => Boolean(origMap[d]));
  const finalDays = daysToRemove.length ? daysToRemove : [iso];
  const mealName = getHydratedRecipe(existingRecipeId)?.name || "this meal";

  const doRemove = () => {
    finalDays.forEach(dIso => {
      const dayOrig = origMap[dIso];
      const targets = dayOrig?.people?.length ? dayOrig.people : [pk];
      targets.forEach(personKey => {
        const targetIdx = (dayOrig?.indices && dayOrig.indices[personKey] >= 0) ? dayOrig.indices[personKey] : idx;
        removeExistingEntryForPerson(dIso, targetSlot, personKey, targetIdx);
      });
    });
    if (app.autoFit) balancePortionsForDates(getActiveSessionDates());
    persist();
    renderPlanner();
    toast(finalDays.length > 1 ? `Removed from ${finalDays.length} days` : "Removed meal");
  };

  closeMealPicker();
  if (finalDays.length > 1) {
    confirmAction(
      `Remove from ${finalDays.length} Days?`,
      `Remove "${mealName}" from ${formatSelectedDaysSummary(finalDays)}?`,
      doRemove
    );
  } else {
    doRemove();
  }
};

window.addSnackItem = function(iso, pk) {
  const days = getActiveSessionDays();
  if (!days[iso]) days[iso] = emptyDayRecord();
  const arr = [...getPersonSlotList(days[iso].Snack, pk, "Snack"), null];
  days[iso].Snack[pk] = arr;
  persist();
  renderPlanner();
  openMealPicker(iso, "Snack", pk, arr.length - 1);
};

window.clearSlotMeal = function(iso, slot, pk, idx = 0) {
  const rec = getActiveSessionDays()?.[iso]?.[slot];
  if (!rec) return;

  if (isMultiSlot(slot)) {
    const arr = [...getPersonSlotList(rec, pk, slot)];
    if (arr.length > 1) arr.splice(idx, 1); else arr[0] = null;
    rec[pk] = arr.length ? arr : [null];
  } else {
    rec[pk] = null;
  }
  if (app.autoFit) balanceWeekForIso(iso);
  persist();
  renderPlanner();
};

window.stepSlotPortions = function(iso, slot, pk, delta, idx = 0) {
  const rec = getActiveSessionDays()?.[iso]?.[slot];
  if (!rec) return;
  const entry = isMultiSlot(slot) ? getPersonSlotList(rec, pk, slot)[idx] : rec[pk];
  if (!entry?.recipeId) return;
  entry.portions = Math.max(0.25, Math.min(20, Math.round(((Number(entry.portions) || 1) + delta) * 4) / 4));
  persist();
  renderPlanner();
};

window.inlineSetPortions = function(iso, slot, pk, val, idx = 0) {
  const rec = getActiveSessionDays()?.[iso]?.[slot];
  if (!rec) return;
  const p = (Number(val) > 0) ? Number(val) : 1;
  if (isMultiSlot(slot)) { const arr = getPersonSlotList(rec, pk, slot); if (arr[idx]?.recipeId) arr[idx].portions = p; }
  else if (rec[pk]?.recipeId) rec[pk].portions = p;
  persist();
  renderPlanner();
};
