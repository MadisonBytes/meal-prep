import { AISLES, APPROX_GRAMS_PER_UNIT, MEASURE_UNITS, PREP_STAGES, PREP_STAGE_KEYS, PREP_STAGE_MAP, RECIPE_CATEGORIES } from "./config.js";
import { confirmAction, esc, openSheet, renderPersonDotsBadge, sanitizeUrl, toast, ytSearchUrl } from "./utils.js";
import { hydrateRecipe } from "./models.js";
import { app, getGeminiKey, persist } from "./state.js";
import { updateRecipeBadge } from "./navigation.js";
import { displayPersonName } from "./calendar.js";
import { extractJsonPayload } from "./agent.js";
import { readoutFor, toNorm } from "./grocery.js";
import { renderStagesListHtml } from "./portions.js";

let preAutofillSnapshot = null;

/* =====================================================================
   FULL RECIPE DETAIL VIEW + MANUAL RECIPE EDITOR & SMART AUTOFILL
   ===================================================================== */
let formEatenByVal = "both";
let formSuggestedSides = [];

window.setFormEatenBy = function(val) {
  formEatenByVal = ["both", "p1", "p2"].includes(val) ? val : "both";
  document.querySelectorAll("#f-eaten-by-seg .ios-seg-btn").forEach(btn => {
    btn.classList.toggle("active", btn.dataset.val === formEatenByVal);
  });
};

window.toggleFormSuggestedSide = function(sideId) {
  const idx = formSuggestedSides.indexOf(sideId);
  if (idx >= 0) formSuggestedSides.splice(idx, 1);
  else formSuggestedSides.push(sideId);
  renderFormSuggestedSides(document.getElementById("form-recipe-id")?.value || "");
};

function renderFormSuggestedSides(currentRecipeId) {
  const wrap = document.getElementById("f-suggested-sides-wrap");
  if (!wrap) return;
  const candidates = app.recipes.map(hydrateRecipe).filter(r => r.id !== currentRecipeId);
  // Put Side-category recipes first, followed by other recipes
  const sorted = [
    ...candidates.filter(r => r.category === "Side"),
    ...candidates.filter(r => r.category !== "Side")
  ];
  if (!sorted.length) {
    wrap.innerHTML = `<span style="font-size:12px; color:var(--text-muted);">Add more recipes (like Side dishes) to link suggestions here.</span>`;
    return;
  }
  wrap.innerHTML = sorted.map(r => {
    const active = formSuggestedSides.includes(r.id);
    return `<button type="button" class="choice-chip ${active ? "active" : ""}" style="min-height:30px; font-size:12px;" onclick="toggleFormSuggestedSide('${r.id}')">
      ${active ? "✓ " : "+ "}${esc(r.name)} (${esc(r.category)})
    </button>`;
  }).join("");
}

function refreshExistingIngredientsDatalist() {
  const dl = document.getElementById("existing-ingredients-datalist");
  if (!dl) return;
  const names = new Set();
  app.recipes.forEach(r => {
    (r.ingredients || []).forEach(i => {
      const n = String(i.name || "").trim();
      if (n) names.add(n);
    });
  });
  dl.innerHTML = Array.from(names).sort((a, b) => a.localeCompare(b)).map(n => `<option value="${esc(n)}"></option>`).join("");
}

window.openRecipeDetail = function(id) {
  const raw = app.recipes.find(x => x && x.id === id);
  if (!raw) return;
  const r = hydrateRecipe(raw);
  const s = r.servings > 0 ? r.servings : 1;
  const yt = ytSearchUrl(r.videoQuery || `how to make ${r.name}`);

  document.getElementById("detail-cat-pill").innerHTML = `${esc(r.category)} • ${s} Batch Servings ${renderPersonDotsBadge(r.eatenBy)}`;
  document.getElementById("detail-edit-btn").onclick = () => {
    closeSheet("recipe-detail-backdrop");
    openRecipeForm(r.id);
  };

  const linkedSides = (r.suggestedSideIds || [])
    .map(sid => app.recipes.find(x => x && x.id === sid))
    .filter(Boolean)
    .map(hydrateRecipe);

  const ingHtml = (r.ingredients || []).map(i => {
    const norm = toNorm(i.qty, i.unit);
    return `
      <div style="display:flex; justify-content:space-between; align-items:baseline; gap:10px; padding:6px 0; border-bottom:0.5px solid var(--separator);">
        <div>
          <strong>${esc(i.name)}</strong>
          <span style="font-size:11.5px; color:var(--text-muted); margin-left:4px;">(${esc(i.aisle)})</span>
        </div>
        <div class="num" style="font-size:13px; font-weight:700; text-align:right;">
          ${esc(readoutFor(norm.family, norm.amount, i.name))}
          <div style="font-size:11px; font-weight:500; color:var(--text-muted);">${Math.round(i.calories)} kcal • ${Math.round(i.protein)}g P</div>
        </div>
      </div>
    `;
  }).join("");

  document.getElementById("recipe-detail-body").innerHTML = `
    <div>
      <h2 style="margin:0; font-size:22px; font-weight:800; letter-spacing:-0.02em;">${esc(r.name)}</h2>
      <div class="link-pills">
        ${r.sourceUrl ? `<a class="ext-link" href="${esc(r.sourceUrl)}" target="_blank" rel="noopener noreferrer">Original Recipe ↗</a>` : ""}
        ${yt ? `<a class="ext-link" href="${esc(yt)}" target="_blank" rel="noopener noreferrer">Video Guide ↗</a>` : ""}
      </div>
    </div>

    <div class="portion-strip num">
      <div><div class="val">${Math.round(r.totalCalories / s)}</div><div class="lbl">kcal / srv</div></div>
      <div><div class="val" style="color:var(--p1-deep);">${Math.round(r.totalProtein / s)}g</div><div class="lbl">Protein / srv</div></div>
      <div><div class="val">${Math.round(r.totalCarbs / s)}g</div><div class="lbl">Carbs / srv</div></div>
      <div><div class="val">${Math.round(r.totalFat / s)}g</div><div class="lbl">Fat / srv</div></div>
    </div>

    ${linkedSides.length ? `
      <div class="prep-sub-block">
        <div class="prep-sub-title">Suggested Sides</div>
        <div style="display:flex; flex-wrap:wrap; gap:6px;">
          ${linkedSides.map(ls => `<span class="cat-pill">${esc(ls.name)} (${Math.round(ls.totalCalories / (ls.servings || 1))} kcal/srv)</span>`).join("")}
        </div>
      </div>
    ` : ""}

    <div class="prep-sub-block">
      <div class="prep-sub-title">Batch Totals (${s} Servings)</div>
      <div class="num" style="font-size:13.5px; font-weight:700;">
        ${r.totalCalories.toLocaleString()} kcal • ${r.totalProtein}g Protein • ${r.totalCarbs}g Carbs • ${r.totalFat}g Fat
      </div>
    </div>

    <div class="prep-sub-block">
      <div class="prep-sub-title">Ingredients</div>
      ${ingHtml || `<div style="font-size:13px; color:var(--text-muted);">No ingredients listed.</div>`}
    </div>

    ${r.stages?.length ? `
      <div class="prep-sub-block">
        <div style="display:flex; flex-wrap:wrap; align-items:center; justify-content:space-between; gap:6px; margin-bottom:8px;">
          <div class="prep-sub-title" style="margin-bottom:0;">Prep Stages (Stations)</div>
          <span class="cat-pill num">⏱ ${r.stages.reduce((acc, st) => acc + (Number(st.durationMin) || 0), 0)} min total</span>
        </div>
        ${renderStagesListHtml(r.stages)}
      </div>
    ` : ""}

    ${(r.steps || !r.stages?.length) ? `
      <div class="prep-sub-block">
        <div class="prep-sub-title">${r.stages?.length ? "Additional Notes" : "Directions"}</div>
        <div style="font-size:14px; color:var(--text-primary); white-space:pre-line; line-height:1.5;">${esc(r.steps || "No directions added yet.")}</div>
      </div>
    ` : ""}
  `;

  openSheet("recipe-detail-backdrop");
};

function readFormSnapshot() {
  const ingredients = [];
  document.querySelectorAll("#f-ingredients .ing-macro-card").forEach(c => {
    ingredients.push({
      name: c.querySelector(".i-name")?.value || "",
      qty: c.querySelector(".i-qty")?.value ?? "",
      unit: c.querySelector(".i-unit")?.value || "",
      aisle: c.querySelector(".i-aisle")?.value || "",
      calories: c.querySelector(".i-cal")?.value ?? 0,
      protein: c.querySelector(".i-pro")?.value ?? 0,
      carbs: c.querySelector(".i-carb")?.value ?? 0,
      fat: c.querySelector(".i-fat")?.value ?? 0
    });
  });
  const stages = [];
  document.querySelectorAll("#f-stages .stage-editor-card").forEach(c => {
    const station = c.querySelector(".s-station")?.value || "mix";
    const instruction = c.querySelector(".s-instruction")?.value || "";
    const durationMin = Math.max(0, Math.round(Number(c.querySelector(".s-duration")?.value) || 0));
    const active = c.querySelector(".s-active")?.value !== "passive";
    stages.push({ station, instruction, durationMin, active });
  });
  return {
    name: document.getElementById("f-name")?.value || "",
    category: document.getElementById("f-cat")?.value || "",
    eatenBy: formEatenByVal,
    suggestedSideIds: [...formSuggestedSides],
    servings: document.getElementById("f-servings")?.value || "",
    sourceUrl: document.getElementById("f-source-url")?.value || "",
    videoQuery: document.getElementById("f-video-query")?.value || "",
    stages,
    steps: document.getElementById("f-steps")?.value || "",
    ingredients
  };
}

export function applyFormSnapshot(snap) {
  document.getElementById("f-name").value = snap.name || "";
  const catEl = document.getElementById("f-cat");
  catEl.value = RECIPE_CATEGORIES.includes(snap.category) ? snap.category : "";
  catEl.classList.toggle("blank-select", !catEl.value);

  setFormEatenBy(snap.eatenBy || "both");
  formSuggestedSides = Array.isArray(snap.suggestedSideIds) ? [...snap.suggestedSideIds] : [];
  renderFormSuggestedSides(document.getElementById("form-recipe-id")?.value || "");

  document.getElementById("f-servings").value = snap.servings || "";
  document.getElementById("f-source-url").value = sanitizeUrl(snap.sourceUrl || "");
  document.getElementById("f-video-query").value = snap.videoQuery || (snap.name ? `how to make ${snap.name}` : "");
  document.getElementById("f-steps").value = snap.steps || "";
  const wrap = document.getElementById("f-ingredients");
  wrap.innerHTML = "";
  (snap.ingredients?.length ? snap.ingredients : [{}]).forEach(i => addIngredientField(i));

  const stagesWrap = document.getElementById("f-stages");
  if (stagesWrap) {
    stagesWrap.innerHTML = "";
    (Array.isArray(snap.stages) ? snap.stages : []).forEach(st => addStageField(st));
    updateFormStagesSummary();
  }
  recalcFormMacros();
}

window.openRecipeForm = function(id = null) {
  preAutofillSnapshot = null;
  document.getElementById("undo-autofill-btn")?.classList.add("hidden");
  document.getElementById("f-eb-p1").textContent = displayPersonName("p1");
  document.getElementById("f-eb-p2").textContent = displayPersonName("p2");
  refreshExistingIngredientsDatalist();
  openSheet("recipe-modal-backdrop");

  const found = id ? app.recipes.find(x => x && x.id === id) : null;
  if (found) {
    const h = hydrateRecipe(found);
    document.getElementById("recipe-form-title").textContent = `Edit: ${h.name}`;
    document.getElementById("form-recipe-id").value = h.id;
    applyFormSnapshot(h);
    return;
  }

  document.getElementById("recipe-form-title").textContent = "New Recipe";
  document.getElementById("form-recipe-id").value = "";
  document.getElementById("f-name").value = "";
  const catEl = document.getElementById("f-cat");
  catEl.value = "";
  catEl.classList.add("blank-select");
  setFormEatenBy("both");
  formSuggestedSides = [];
  renderFormSuggestedSides("");
  document.getElementById("f-servings").value = "";
  document.getElementById("f-source-url").value = "";
  document.getElementById("f-video-query").value = "";
  document.getElementById("f-steps").value = "";

  const wrap = document.getElementById("f-ingredients");
  wrap.innerHTML = "";
  addIngredientField({ name: "", qty: "", unit: "", aisle: "", calories: "", protein: "", carbs: "", fat: "" });
  const stagesWrap = document.getElementById("f-stages");
  if (stagesWrap) stagesWrap.innerHTML = "";
  updateFormStagesSummary();
  recalcFormMacros();
};

window.closeRecipeForm = function() { closeSheet("recipe-modal-backdrop"); };

const WEIGHT_TO_GRAMS = { g: 1, kg: 1000, oz: 28.3495, lb: 453.592 };
const VOLUME_TO_ML = { ml: 1, l: 1000, tsp: 4.92892, tbsp: 14.7868, "fl oz": 29.5735, cup: 236.588, pint: 473.176, quart: 946.353, gal: 3785.41 };
const COUNT_UNITS = new Set(["pcs", "servings"]);

function unitConversionRatio(newQty, newUnit, baseQty, baseUnit) {
  if (!(baseQty > 0) || !(newQty >= 0)) return null;
  if (newQty === 0) return 0;
  if (!newUnit || !baseUnit || newUnit === baseUnit) return newQty / baseQty;
  if (WEIGHT_TO_GRAMS[newUnit] && WEIGHT_TO_GRAMS[baseUnit]) {
    return (newQty * WEIGHT_TO_GRAMS[newUnit]) / (baseQty * WEIGHT_TO_GRAMS[baseUnit]);
  }
  if (VOLUME_TO_ML[newUnit] && VOLUME_TO_ML[baseUnit]) {
    return (newQty * VOLUME_TO_ML[newUnit]) / (baseQty * VOLUME_TO_ML[baseUnit]);
  }
  if (!COUNT_UNITS.has(newUnit) && !COUNT_UNITS.has(baseUnit) && APPROX_GRAMS_PER_UNIT[newUnit] && APPROX_GRAMS_PER_UNIT[baseUnit]) {
    return (newQty * APPROX_GRAMS_PER_UNIT[newUnit]) / (baseQty * APPROX_GRAMS_PER_UNIT[baseUnit]);
  }
  return null;
}

function findKnownIngredientNutrition(rawName) {
  const target = String(rawName || "").trim().toLowerCase();
  if (!target) return null;
  for (const r of app.recipes) {
    for (const ing of (r?.ingredients || [])) {
      if (!ing) continue;
      if (String(ing.name || "").trim().toLowerCase() !== target) continue;
      const qty = Number(ing.qty) || 0;
      const cal = Number(ing.calories) || 0;
      const pro = Number(ing.protein) || 0;
      const carb = Number(ing.carbs) || 0;
      const fat = Number(ing.fat) || 0;
      if (qty > 0 && (cal > 0 || pro > 0 || carb > 0 || fat > 0)) {
        return {
          qty,
          unit: MEASURE_UNITS.includes(ing.unit) ? ing.unit : "oz",
          aisle: AISLES.includes(ing.aisle) ? ing.aisle : "",
          cal,
          pro,
          carb,
          fat
        };
      }
    }
  }
  return null;
}

function captureIngredientBaseline(row) {
  if (!row) return;
  const qty = Number(row.querySelector(".i-qty")?.value) || 0;
  const unit = row.querySelector(".i-unit")?.value || "";
  const cal = Number(row.querySelector(".i-cal")?.value) || 0;
  const pro = Number(row.querySelector(".i-pro")?.value) || 0;
  const carb = Number(row.querySelector(".i-carb")?.value) || 0;
  const fat = Number(row.querySelector(".i-fat")?.value) || 0;
  if (qty > 0 && (cal > 0 || pro > 0 || carb > 0 || fat > 0)) {
    row._nutrBase = { qty, unit, cal, pro, carb, fat };
  }
}

window.onIngredientMacroInput = function(el) {
  const row = el?.closest?.(".ing-macro-card");
  captureIngredientBaseline(row);
  recalcFormMacros();
};

window.onIngredientPortionChange = function(el) {
  const row = el?.closest?.(".ing-macro-card");
  if (!row) {
    recalcFormMacros();
    return;
  }

  const qtyRaw = row.querySelector(".i-qty")?.value;
  const newQty = Math.max(0, Number(qtyRaw) || 0);
  const newUnit = row.querySelector(".i-unit")?.value || "";

  if (!row._nutrBase) {
    const known = findKnownIngredientNutrition(row.querySelector(".i-name")?.value);
    if (known) {
      row._nutrBase = { qty: known.qty, unit: known.unit, cal: known.cal, pro: known.pro, carb: known.carb, fat: known.fat };
      const aisleEl = row.querySelector(".i-aisle");
      if (aisleEl && !aisleEl.value && known.aisle) {
        aisleEl.value = known.aisle;
        aisleEl.classList.remove("blank-select");
      }
    }
  }

  if (row._nutrBase) {
    const ratio = unitConversionRatio(newQty, newUnit, row._nutrBase.qty, row._nutrBase.unit);
    if (ratio !== null) {
      const roundMacro = (v) => Math.round(v * 10) / 10;
      row.querySelector(".i-cal").value = Math.round(row._nutrBase.cal * ratio);
      row.querySelector(".i-pro").value = roundMacro(row._nutrBase.pro * ratio);
      row.querySelector(".i-carb").value = roundMacro(row._nutrBase.carb * ratio);
      row.querySelector(".i-fat").value = roundMacro(row._nutrBase.fat * ratio);
    } else if (newQty > 0) {
      captureIngredientBaseline(row);
    }
  }

  recalcFormMacros();
};

window.onIngredientNameChange = function(el) {
  const row = el?.closest?.(".ing-macro-card");
  if (row) {
    const hasMacros =
      (Number(row.querySelector(".i-cal")?.value) || 0) > 0 ||
      (Number(row.querySelector(".i-pro")?.value) || 0) > 0 ||
      (Number(row.querySelector(".i-carb")?.value) || 0) > 0 ||
      (Number(row.querySelector(".i-fat")?.value) || 0) > 0;

    if (!hasMacros) {
      const known = findKnownIngredientNutrition(el.value);
      if (known) {
        row._nutrBase = { qty: known.qty, unit: known.unit, cal: known.cal, pro: known.pro, carb: known.carb, fat: known.fat };
        const aisleEl = row.querySelector(".i-aisle");
        if (aisleEl && !aisleEl.value && known.aisle) {
          aisleEl.value = known.aisle;
          aisleEl.classList.remove("blank-select");
        }
        const unitEl = row.querySelector(".i-unit");
        if (unitEl && !unitEl.value && known.unit) {
          unitEl.value = known.unit;
          unitEl.classList.remove("blank-select");
        }
        if ((Number(row.querySelector(".i-qty")?.value) || 0) > 0) {
          onIngredientPortionChange(el);
          return;
        }
      }
    }
  }
  recalcFormMacros();
};

window.addIngredientField = function(ing = {}) {
  const wrap = document.getElementById("f-ingredients");
  const row = document.createElement("div");
  const unitVal = MEASURE_UNITS.includes(ing.unit) ? ing.unit : "";
  const aisleVal = AISLES.includes(ing.aisle) ? ing.aisle : "";
  row.className = "ing-macro-card";
  row.innerHTML = `
    <div class="ing-top-grid">
      <div class="full"><input type="text" list="existing-ingredients-datalist" class="control i-name" placeholder="Ingredient name" value="${esc(ing.name || "")}" oninput="onIngredientNameChange(this)" /></div>
      <div><input type="number" class="control i-qty num" step="any" min="0" placeholder="Qty" value="${ing.qty ?? ""}" oninput="onIngredientPortionChange(this)" /></div>
      <div>
        <select class="control i-unit ${unitVal ? "" : "blank-select"}" onchange="this.classList.toggle('blank-select', !this.value); onIngredientPortionChange(this);">
          <option value="" disabled ${unitVal ? "" : "selected"}>Unit…</option>
          ${MEASURE_UNITS.map(u => `<option value="${u}" ${unitVal === u ? "selected" : ""}>${u}</option>`).join("")}
        </select>
      </div>
      <div>
        <select class="control i-aisle ${aisleVal ? "" : "blank-select"}" onchange="this.classList.toggle('blank-select', !this.value);">
          <option value="" disabled ${aisleVal ? "" : "selected"}>Aisle…</option>
          ${AISLES.map(a => `<option value="${a}" ${aisleVal === a ? "selected" : ""}>${a}</option>`).join("")}
        </select>
      </div>
      <div><button type="button" class="btn btn-sm btn-danger-tint" onclick="this.closest('.ing-macro-card').remove(); recalcFormMacros();">✕</button></div>
    </div>
    <div class="ing-bottom-grid num">
      <div class="mini-field"><span>Est. kcal</span><input type="number" class="control i-cal num" style="min-height:36px;" min="0" step="1" value="${ing.calories ?? ""}" placeholder="0" oninput="onIngredientMacroInput(this)" /></div>
      <div class="mini-field"><span>Protein (g)</span><input type="number" class="control i-pro num" style="min-height:36px;" min="0" step="any" value="${ing.protein ?? ""}" placeholder="0" oninput="onIngredientMacroInput(this)" /></div>
      <div class="mini-field"><span>Carbs (g)</span><input type="number" class="control i-carb num" style="min-height:36px;" min="0" step="any" value="${ing.carbs ?? ""}" placeholder="0" oninput="onIngredientMacroInput(this)" /></div>
      <div class="mini-field"><span>Fat (g)</span><input type="number" class="control i-fat num" style="min-height:36px;" min="0" step="any" value="${ing.fat ?? ""}" placeholder="0" oninput="onIngredientMacroInput(this)" /></div>
    </div>
  `;
  captureIngredientBaseline(row);
  wrap.appendChild(row);
};

function inferStationFromText(line) {
  const s = String(line || "").toLowerCase();
  if (/\b(blend|blender|puree|food processor|smoothie|emulsify|pulse)\b/.test(s)) return "blend";
  if (/\b(bake|roast|broil|oven|sheet pan|air fry|400°|425°|375°|350°|preheat)\b/.test(s)) return "oven";
  if (/\b(boil|simmer|skillet|pan|saut[eé]|sear|brown|fry|stove|stovetop|steam|reduce|wok)\b/.test(s)) return "stove";
  if (/\b(chop|dice|slice|mince|cut|trim|peel|core|julienne|shred|grate|cube)\b/.test(s)) return "cut";
  return "mix";
}

function inferMinutesFromText(line) {
  const s = String(line || "").toLowerCase();
  const rangeMatch = s.match(/(\d+)\s*(?:-|–|to)\s*(\d+)\s*(?:min|minute)/);
  if (rangeMatch) return Math.round((Number(rangeMatch[1]) + Number(rangeMatch[2])) / 2);
  const singleMatch = s.match(/(\d+)\s*(?:min|minute)/);
  if (singleMatch) return Number(singleMatch[1]);
  const hrMatch = s.match(/(\d+(?:\.\d+)?)\s*(?:hr|hour)/);
  if (hrMatch) return Math.round(Number(hrMatch[1]) * 60);
  return 5;
}

window.updateFormStagesSummary = function() {
  const el = document.getElementById("f-stages-summary");
  if (!el) return;
  let totalMin = 0;
  let count = 0;
  document.querySelectorAll("#f-stages .stage-editor-card").forEach(c => {
    count++;
    totalMin += Math.max(0, Math.round(Number(c.querySelector(".s-duration")?.value) || 0));
  });
  el.textContent = count ? `${count} stage${count === 1 ? "" : "s"} • ${totalMin} min` : "No stages yet";
};

window.onStageStationChange = function(sel) {
  const card = sel?.closest?.(".stage-editor-card");
  const meta = PREP_STAGE_MAP[sel?.value] || PREP_STAGE_MAP.mix;
  if (card) {
    card.style.borderLeftColor = meta.color;
    const activeSel = card.querySelector(".s-active");
    if (activeSel && !activeSel.dataset.userTouched) {
      activeSel.value = meta.defaultActive ? "active" : "passive";
    }
  }
};

window.moveStageField = function(btn, dir) {
  const card = btn?.closest?.(".stage-editor-card");
  const wrap = document.getElementById("f-stages");
  if (!card || !wrap) return;
  if (dir < 0 && card.previousElementSibling) {
    wrap.insertBefore(card, card.previousElementSibling);
  } else if (dir > 0 && card.nextElementSibling) {
    wrap.insertBefore(card.nextElementSibling, card);
  }
};

window.addStageField = function(st = {}) {
  const wrap = document.getElementById("f-stages");
  if (!wrap) return;
  const station = PREP_STAGE_KEYS.includes(st.station) ? st.station : "cut";
  const meta = PREP_STAGE_MAP[station];
  const isActive = st.active !== undefined ? Boolean(st.active) : meta.defaultActive;
  const dur = st.durationMin !== undefined && st.durationMin !== "" ? st.durationMin : "";

  const card = document.createElement("div");
  card.className = "stage-editor-card";
  card.style.borderLeftColor = meta.color;
  card.innerHTML = `
    <div class="stage-editor-top">
      <select class="control s-station" style="min-height:36px; font-size:13.5px;" onchange="onStageStationChange(this)">
        ${PREP_STAGES.map(ps => `<option value="${ps.key}" ${ps.key === station ? "selected" : ""}>${ps.icon} ${ps.label}</option>`).join("")}
      </select>
      <div class="stage-min-input-wrap">
        <input type="number" class="control s-duration num" style="min-height:36px; font-size:14px;" min="0" step="1" placeholder="Min" value="${dur}" oninput="updateFormStagesSummary()" />
        <span>min</span>
      </div>
      <select class="control s-active" style="min-height:36px; font-size:13px;" onchange="this.dataset.userTouched='1'">
        <option value="active" ${isActive ? "selected" : ""}>Active</option>
        <option value="passive" ${!isActive ? "selected" : ""}>Passive</option>
      </select>
      <div style="display:flex; gap:4px;">
        <button type="button" class="btn btn-xs" onclick="moveStageField(this, -1)" title="Move up" aria-label="Move stage up">↑</button>
        <button type="button" class="btn btn-xs" onclick="moveStageField(this, 1)" title="Move down" aria-label="Move stage down">↓</button>
        <button type="button" class="btn btn-xs btn-danger-tint" onclick="this.closest('.stage-editor-card').remove(); updateFormStagesSummary();" aria-label="Remove stage">✕</button>
      </div>
    </div>
    <input type="text" class="control s-instruction" style="min-height:36px; font-size:14px;" placeholder="What happens at this station? (e.g., Dice chicken into 1-inch cubes)" value="${esc(st.instruction || "")}" />
  `;
  wrap.appendChild(card);
  updateFormStagesSummary();
};

window.autoSplitStagesFromSteps = function() {
  const rawSteps = (document.getElementById("f-steps")?.value || "").trim();
  if (!rawSteps) return toast("Add some directions text first", true);
  const lines = rawSteps
    .split(/\n+/)
    .map(l => l.replace(/^\s*(?:\d+[.)]\s*|[-•*]\s*)/, "").trim())
    .filter(Boolean);
  if (!lines.length) return toast("No steps found to split", true);

  const wrap = document.getElementById("f-stages");
  wrap.innerHTML = "";
  lines.forEach(line => {
    const station = inferStationFromText(line);
    const meta = PREP_STAGE_MAP[station];
    const durationMin = inferMinutesFromText(line);
    addStageField({
      station,
      instruction: line,
      durationMin,
      active: meta.defaultActive
    });
  });
  updateFormStagesSummary();
  toast(`Created ${lines.length} prep stage${lines.length === 1 ? "" : "s"}`);
};

window.recalcFormMacros = function() {
  let cal = 0, pro = 0, carb = 0, fat = 0;
  document.querySelectorAll("#f-ingredients .ing-macro-card").forEach(c => {
    cal += Number(c.querySelector(".i-cal")?.value) || 0;
    pro += Number(c.querySelector(".i-pro")?.value) || 0;
    carb += Number(c.querySelector(".i-carb")?.value) || 0;
    fat += Number(c.querySelector(".i-fat")?.value) || 0;
  });
  const tc = Math.round(cal), tp = Number(pro.toFixed(1)), tc2 = Number(carb.toFixed(1)), tf = Number(fat.toFixed(1));
  const s = Math.max(0.1, Number(document.getElementById("f-servings").value) || 1);
  document.getElementById("f-total-cal-top").textContent = `${tc.toLocaleString()} kcal`;
  document.getElementById("f-macro-totals-top").textContent = `${tp}g P • ${tc2}g C • ${tf}g F`;
  document.getElementById("f-per-serving-top").textContent = `1 srv = ${Math.round(tc / s)} kcal`;
};

export function localEstimate(draft) {
  const title = (draft.name || "Balanced Meal").trim();
  const lower = title.toLowerCase();
  const servings = Math.max(1, Math.min(16, Math.round(Number(draft.servings) || 6)));

  const inferredCategory =
    RECIPE_CATEGORIES.includes(draft.category) ? draft.category :
    /oat|yogurt|egg|pancake|waffle|chia|breakfast|bagel/.test(lower) ? "Breakfast" :
    /snack|bar|apple|nuts|trail|protein ball|yogurt cup/.test(lower) ? "Snack" :
    /side|broccoli|asparagus|salad|fries|slaw|roasted veg/.test(lower) ? "Side" :
    /steak|salmon|roast|skillet|casserole|curry|lasagna|dinner/.test(lower) ? "Dinner" :
    "Lunch";

  const existing = (draft.ingredients || []).filter(i => (i.name || "").trim() || Number(i.qty) > 0);
  const starter = existing.length ? existing : [
    { name: "Boneless Skinless Chicken Breast", qty: servings * 5, unit: "oz", aisle: "Meat & Poultry", calories: servings * 165, protein: servings * 31, carbs: 0, fat: servings * 3.5 },
    { name: "Jasmine Rice (uncooked)", qty: servings * 65, unit: "g", aisle: "Pantry & Grains", calories: servings * 235, protein: servings * 4.5, carbs: servings * 52, fat: servings * 0.5 },
    { name: "Broccoli Florets", qty: servings * 85, unit: "g", aisle: "Produce", calories: servings * 30, protein: servings * 2.5, carbs: servings * 6, fat: servings * 0.3 },
    { name: "Olive Oil", qty: Math.max(1, Math.round(servings * 0.5)), unit: "tbsp", aisle: "Sauces & Spices", calories: Math.max(1, Math.round(servings * 0.5)) * 120, protein: 0, carbs: 0, fat: Math.max(1, Math.round(servings * 0.5)) * 14 }
  ];

  return {
    name: title,
    category: inferredCategory,
    eatenBy: draft.eatenBy || "both",
    suggestedSideIds: draft.suggestedSideIds || [],
    servings,
    sourceUrl: sanitizeUrl(draft.sourceUrl || ""),
    videoQuery: (draft.videoQuery || `${title} meal prep recipe`).trim(),
    stages: (Array.isArray(draft.stages) && draft.stages.length) ? draft.stages : [
      { station: "cut", instruction: `Trim and chop ingredients for ${title}.`, durationMin: 10, active: true },
      { station: "mix", instruction: "Season components evenly before cooking.", durationMin: 5, active: true },
      { station: "stove", instruction: `Cook ${title} thoroughly for ${servings} batch servings.`, durationMin: 18, active: true },
      { station: "mix", instruction: "Weigh cooked components and divide evenly into meal-prep containers.", durationMin: 5, active: true }
    ],
    steps: (draft.steps || "").trim() || `1. Prep ingredients and season evenly.\n2. Cook ${title} thoroughly for ${servings} batch servings.\n3. Weigh cooked components and divide evenly into individual meal-prep containers.`,
    ingredients: starter.map(ing => {
      const unit = MEASURE_UNITS.includes(ing.unit) ? ing.unit : (ing.name && /rice|oats|pasta|quinoa|broccoli|spinach|flour/i.test(ing.name) ? "g" : "oz");
      const defaultQty =
        unit === "kg" ? Number((servings * 0.15).toFixed(2)) :
        unit === "lb" ? Number((servings * 0.35).toFixed(2)) :
        unit === "g" ? servings * 80 :
        unit === "ml" ? servings * 60 :
        unit === "l" ? Number((servings * 0.1).toFixed(2)) :
        unit === "cup" ? Math.max(0.5, Number((servings * 0.5).toFixed(2))) :
        unit === "tbsp" ? Math.max(1, servings) :
        unit === "tsp" ? Math.max(1, servings * 2) :
        unit === "pcs" ? servings :
        unit === "servings" ? servings :
        servings * 5;

      const qty = Number(ing.qty) > 0 ? Number(ing.qty) : defaultQty;
      const estCal = Number(ing.calories) > 0 ? Number(ing.calories) : Math.round(qty * (unit === "g" || unit === "ml" ? 1.5 : unit === "oz" ? 32 : 90));
      return {
        name: (ing.name || "Ingredient").trim(),
        qty,
        unit,
        aisle: AISLES.includes(ing.aisle) ? ing.aisle : "Pantry & Grains",
        calories: estCal,
        protein: Number(ing.protein) > 0 ? Number(ing.protein) : Math.round((estCal * 0.3) / 4),
        carbs: Number(ing.carbs) > 0 ? Number(ing.carbs) : Math.round((estCal * 0.45) / 4),
        fat: Number(ing.fat) > 0 ? Number(ing.fat) : Math.round((estCal * 0.25) / 9)
      };
    })
  };
}

window.runSmartRecipeAutofill = async function() {
  const snap = readFormSnapshot();
  if (!snap.name.trim() && !snap.ingredients.some(i => i.name.trim())) {
    return toast("Enter a recipe name or ingredient first", true);
  }
  preAutofillSnapshot = JSON.parse(JSON.stringify(snap));
  const btn = document.getElementById("smart-autofill-btn");
  if (btn) { btn.disabled = true; btn.textContent = "Filling…"; }

  try {
    const apiKey = getGeminiKey();
    let remote = null;

    if (apiKey) {
      const prompt =
        "You are a meal-prep chef and nutritionist. Complete or improve the recipe below with realistic batch meal-prep proportions.\n" +
        "Rules:\n" +
        "1. Pick the best category from: Breakfast, Lunch, Dinner, Snack, Side.\n" +
        "2. Set realistic batch servings (e.g., 4 to 8).\n" +
        "3. Include all needed ingredients with realistic units (g, kg, oz, lb, fl oz, ml, l, tsp, tbsp, cup, pint, quart, gal, pcs, servings) and quantities.\n" +
        "4. Set aisle to one of: Produce, Dairy & Eggs, Pantry & Grains, Sauces & Spices, Meat & Poultry, Frozen.\n" +
        "5. Provide realistic total calories, protein, carbs, and fat (in grams) for each ingredient's batch quantity.\n" +
        "6. Break the cooking workflow into ordered prep stages in 'stages', where each stage has: station (one of: cut, mix, blend, stove, oven), instruction (concise action), durationMin (integer minutes), and active (boolean: true for hands-on work, false for hands-off baking/boiling/simmering).\n" +
        "7. Also write concise summary directions in 'steps'.\n" +
        "8. Set videoQuery to a clean YouTube search query, and set sourceUrl to \"\" unless the user already supplied a URL.\n" +
        "9. Return ONLY valid JSON matching: { name, category, servings, sourceUrl, videoQuery, steps, stages: [{ station, instruction, durationMin, active }], ingredients: [{ name, qty, unit, aisle, calories, protein, carbs, fat }] }.\n\n" +
        JSON.stringify(snap);

      const res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent?key=${encodeURIComponent(apiKey)}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            contents: [{ role: "user", parts: [{ text: prompt }] }],
            generationConfig: { responseMimeType: "application/json" }
          })
        }
      );

      if (res.ok) {
        const data = await res.json();
        const text = data?.candidates?.[0]?.content?.parts?.[0]?.text || "{}";
        remote = extractJsonPayload(text);
      }
    }

    const fallback = localEstimate(snap);
    const sourceObj = (remote && typeof remote === "object") ? remote : fallback;
    const merged = {
      name: snap.name.trim() || sourceObj.name || fallback.name,
      category: RECIPE_CATEGORIES.includes(snap.category) ? snap.category : (RECIPE_CATEGORIES.includes(sourceObj.category) ? sourceObj.category : fallback.category),
      eatenBy: snap.eatenBy,
      suggestedSideIds: snap.suggestedSideIds,
      servings: Number(snap.servings) > 0 ? Number(snap.servings) : (Number(sourceObj.servings) > 0 ? Number(sourceObj.servings) : fallback.servings),
      sourceUrl: sanitizeUrl(snap.sourceUrl) || sanitizeUrl(sourceObj.sourceUrl || ""),
      videoQuery: snap.videoQuery.trim() || sourceObj.videoQuery || `${snap.name.trim() || sourceObj.name || fallback.name} meal prep`,
      stages: (Array.isArray(snap.stages) && snap.stages.some(s => s.instruction.trim())) ? snap.stages : ((Array.isArray(sourceObj.stages) && sourceObj.stages.length) ? sourceObj.stages : fallback.stages),
      steps: snap.steps.trim() || sourceObj.steps || fallback.steps,
      ingredients: (Array.isArray(sourceObj.ingredients) && sourceObj.ingredients.length) ? sourceObj.ingredients : fallback.ingredients
    };

    applyFormSnapshot(merged);
    document.getElementById("undo-autofill-btn")?.classList.remove("hidden");
    toast(apiKey && remote ? "Filled with Gemini" : "Filled smart estimates");
  } catch (_) {
    applyFormSnapshot(localEstimate(snap));
    document.getElementById("undo-autofill-btn")?.classList.remove("hidden");
    toast("Filled local estimates");
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = "✦ Smart Autofill"; }
  }
};

window.undoSmartAutofill = function() {
  if (!preAutofillSnapshot) return;
  applyFormSnapshot(preAutofillSnapshot);
  preAutofillSnapshot = null;
  document.getElementById("undo-autofill-btn")?.classList.add("hidden");
  toast("Undid autofill");
};

window.saveRecipeForm = function() {
  const name = document.getElementById("f-name").value.trim() || "Untitled Meal";
  const servings = Math.max(0.25, Number(document.getElementById("f-servings").value) || 1);
  const sourceUrl = sanitizeUrl(document.getElementById("f-source-url").value);
  const videoQuery = document.getElementById("f-video-query").value.trim() || `how to make ${name}`;
  const steps = document.getElementById("f-steps").value.trim();
  const ingredients = [];
  document.querySelectorAll("#f-ingredients .ing-macro-card").forEach(c => {
    const iName = c.querySelector(".i-name").value.trim();
    const iQty = Number(c.querySelector(".i-qty").value) || 0;
    const iCal = Number(c.querySelector(".i-cal").value) || 0;
    const iPro = Number(c.querySelector(".i-pro").value) || 0;
    const iCarb = Number(c.querySelector(".i-carb").value) || 0;
    const iFat = Number(c.querySelector(".i-fat").value) || 0;
    if (iName || iQty > 0 || iCal > 0) {
      ingredients.push({
        name: iName || "Ingredient",
        qty: iQty,
        unit: c.querySelector(".i-unit").value || "oz",
        aisle: c.querySelector(".i-aisle").value || "Pantry & Grains",
        calories: iCal, protein: iPro, carbs: iCarb, fat: iFat
      });
    }
  });

  const stages = [];
  document.querySelectorAll("#f-stages .stage-editor-card").forEach(c => {
    const station = c.querySelector(".s-station")?.value || "mix";
    const instruction = (c.querySelector(".s-instruction")?.value || "").trim();
    const durationMin = Math.max(0, Math.round(Number(c.querySelector(".s-duration")?.value) || 0));
    const active = c.querySelector(".s-active")?.value !== "passive";
    if (instruction || durationMin > 0) {
      stages.push({ station, instruction, durationMin, active });
    }
  });

  const editId = document.getElementById("form-recipe-id").value;
  const item = hydrateRecipe({
    id: editId || `r_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    name,
    category: document.getElementById("f-cat").value || "Lunch",
    eatenBy: formEatenByVal,
    suggestedSideIds: [...formSuggestedSides],
    servings,
    sourceUrl,
    videoQuery,
    ingredients,
    stages,
    steps
  });

  if (editId) {
    const idx = app.recipes.findIndex(r => r && r.id === editId);
    if (idx > -1) app.recipes[idx] = item;
  } else {
    app.recipes.push(item);
  }

  closeRecipeForm();
  persist();
  renderRecipes();
  toast(`Saved "${name}"`);
};

window.deleteRecipe = function(e, id) {
  if (e) e.stopPropagation();
  const r = app.recipes.find(x => x && x.id === id);
  if (!r) return;
  confirmAction("Delete Recipe?", `Remove "${r.name}"?`, () => {
    app.recipes = app.recipes.filter(x => x && x.id !== id);
    persist();
    renderRecipes();
    toast("Deleted recipe");
  });
};

window.clearAllRecipes = function() {
  confirmAction("Clear All Recipes?", "Remove every recipe from your library?", () => {
    app.recipes = [];
    persist();
    renderRecipes();
  });
};

window.renderRecipes = function() {
  updateRecipeBadge();
  const q = (document.getElementById("r-search")?.value || "").toLowerCase().trim();
  const cat = document.getElementById("r-filter")?.value || "ALL";
  const list = app.recipes.map(hydrateRecipe).filter(r => {
    const catOk = cat === "ALL" || r.category === cat;
    const ingOk = (r.ingredients || []).some(i => (i.name || "").toLowerCase().includes(q));
    return catOk && (!q || r.name.toLowerCase().includes(q) || ingOk);
  });
  const wrap = document.getElementById("recipes-list");
  if (!list.length) {
    wrap.innerHTML = `<div class="ios-card" style="grid-column:1/-1; text-align:center; padding:28px;">No recipes found.</div>`;
    return;
  }
  wrap.innerHTML = list.map(r => {
    const s = r.servings > 0 ? r.servings : 1;
    const uniqueStations = [...new Set((r.stages || []).map(st => st.station))];
    const totalStageMin = (r.stages || []).reduce((acc, st) => acc + (Number(st.durationMin) || 0), 0);
    const stationsHtml = uniqueStations.length ? `
      <div class="recipe-station-row">
        ${uniqueStations.map(key => {
          const meta = PREP_STAGE_MAP[key] || PREP_STAGE_MAP.mix;
          return `<span class="stage-mini-pill" style="background:${meta.bg}; color:${meta.text};">${meta.icon} ${esc(meta.label)}</span>`;
        }).join("")}
        ${totalStageMin > 0 ? `<span class="stage-mini-time num">⏱ ${totalStageMin}m</span>` : ""}
      </div>
    ` : "";
    return `
      <div class="recipe-card" onclick="openRecipeDetail('${r.id}')">
        <div>
          <div style="display:flex; align-items:center; justify-content:space-between; gap:6px; font-size:12px; color:var(--text-muted); font-weight:600;" class="num">
            <div style="display:flex; align-items:center; gap:6px;">
              <span class="cat-pill">${esc(r.category)}</span>
              <span>${s} srv batch</span>
              <span>• ${r.totalCalories} kcal</span>
            </div>
            ${renderPersonDotsBadge(r.eatenBy)}
          </div>
          <h3 style="margin:6px 0 4px; font-size:17px; font-weight:700;">${esc(r.name)}</h3>
          ${stationsHtml}
        </div>
        <div class="portion-strip num">
          <div><div class="val">${Math.round(r.totalCalories / s)}</div><div class="lbl">kcal/srv</div></div>
          <div><div class="val" style="color:var(--p1-deep);">${Math.round(r.totalProtein / s)}g</div><div class="lbl">Protein</div></div>
          <div><div class="val">${Math.round(r.totalCarbs / s)}g</div><div class="lbl">Carbs</div></div>
          <div><div class="val">${Math.round(r.totalFat / s)}g</div><div class="lbl">Fat</div></div>
        </div>
        <div style="font-size:12.5px; color:var(--text-secondary);">
          ${esc((r.ingredients || []).map(i => `${i.name} (${i.qty} ${i.unit})`).join(", ") || "No ingredients")}
        </div>
        <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; padding-top:8px; border-top:0.5px solid var(--separator);" onclick="event.stopPropagation()">
          <button type="button" class="btn btn-sm" onclick="openRecipeForm('${r.id}')">Edit</button>
          <button type="button" class="btn btn-sm btn-danger-tint" onclick="deleteRecipe(event, '${r.id}')">Delete</button>
        </div>
      </div>
    `;
  }).join("");
};
