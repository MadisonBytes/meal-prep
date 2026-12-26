import { AISLES, APPROX_GRAMS_PER_UNIT, CUSTOM_STAGE_PALETTE, MEAL_SLOTS, MEASURE_UNITS, PREP_STAGES, PREP_STAGE_KEYS, RECIPE_CATEGORIES } from "./config.js";
import { sanitizeImageUrl, sanitizeUrl } from "./utils.js";

export function normalizeCustomStages(raw) {
  const list = Array.isArray(raw) ? raw : [];
  const seen = new Set(PREP_STAGES.map(s => s.key));
  const out = [];
  list.forEach((st, idx) => {
    if (!st || typeof st !== "object") return;
    const label = String(st.label || "").trim();
    if (!label) return;
    let key = String(st.key || "").trim();
    if (!key || seen.has(key)) {
      key = `custom_${label.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "") || idx}`;
    }
    while (seen.has(key)) key = `${key}_${idx}`;
    seen.add(key);
    const paletteFallback = CUSTOM_STAGE_PALETTE[idx % CUSTOM_STAGE_PALETTE.length];
    out.push({
      key,
      label,
      icon: String(st.icon || "✨").trim() || "✨",
      color: String(st.color || paletteFallback.color),
      bg: String(st.bg || paletteFallback.bg),
      text: String(st.text || paletteFallback.text),
      custom: true
    });
  });
  return out;
}

/* =====================================================================
   DAY DATA STRUCTURES
   ===================================================================== */
export function isMultiSlot(slot) {
  return slot === "Meal" || slot === "Snack";
}

export function emptyDayRecord() {
  const r = {};
  MEAL_SLOTS.forEach(s => { r[s] = isMultiSlot(s) ? { p1: [null], p2: [null] } : { p1: null, p2: null }; });
  return r;
}

function normalizeSidesList(rawSides) {
  if (!Array.isArray(rawSides)) return [];
  return rawSides.filter(s => s && typeof s === "object" && s.recipeId).map(s => ({
    recipeId: String(s.recipeId),
    portions: (Number(s.portions) > 0) ? Number(s.portions) : 1
  }));
}

export const TEMPLATE_SLOTS = ["Breakfast", "Lunch", "Dinner", "Snack"];

export function defaultPersonTemplate(pk = "p1") {
  // Default: Mon-Thu enabled (matching typical 4-day meal prep), Fri-Sun off
  const days = {};
  for (let d = 0; d < 7; d++) {
    const enabled = d < 4;
    days[d] = {
      enabled,
      slots: {
        Breakfast: pk === "p1" ? 0 : 1,
        Lunch: 1,
        Dinner: 1,
        Snack: pk === "p1" ? 0 : 1
      }
    };
  }
  return { days };
}

export function normalizePersonTemplate(raw, pk = "p1") {
  const def = defaultPersonTemplate(pk);
  const srcDays = (raw && typeof raw === "object" && raw.days && typeof raw.days === "object")
    ? raw.days
    : (raw && typeof raw === "object" ? raw : null);
  if (!srcDays) return def;
  const days = {};
  for (let d = 0; d < 7; d++) {
    const rawDay = srcDays[d] ?? srcDays[String(d)];
    if (!rawDay || typeof rawDay !== "object") {
      days[d] = def.days[d];
      continue;
    }
    const rawSlots = (rawDay.slots && typeof rawDay.slots === "object") ? rawDay.slots : rawDay;
    const clamp = (val, max, fallback) => {
      const n = Number(val);
      if (!Number.isFinite(n)) return fallback;
      return Math.max(0, Math.min(max, Math.round(n)));
    };
    days[d] = {
      enabled: typeof rawDay.enabled === "boolean" ? rawDay.enabled : def.days[d].enabled,
      slots: {
        Breakfast: clamp(rawSlots.Breakfast, 1, def.days[d].slots.Breakfast),
        Lunch: clamp(rawSlots.Lunch, 1, def.days[d].slots.Lunch),
        Dinner: clamp(rawSlots.Dinner, 1, def.days[d].slots.Dinner),
        Snack: clamp(rawSlots.Snack, 3, def.days[d].slots.Snack)
      }
    };
  }
  return { days };
}

export function defaultPrepBatchingRules() {
  return {
    activeBurners: 2,
    passiveBurners: 1,
    ovenTrays: 2,
    ovenTempBandF: 25,
    slowCookers: 2,
    customApplianceDefault: 2,
    customStageCapacities: {},
    startFirstMode: "all",
    wavePriority: "fastest",
    cooksCount: 1
  };
}

export function normalizePrepBatchingRules(raw) {
  const def = defaultPrepBatchingRules();
  const r = (raw && typeof raw === "object") ? raw : {};
  const clamp = (val, min, max, fallback) => {
    const n = Number(val);
    if (!Number.isFinite(n)) return fallback;
    return Math.max(min, Math.min(max, Math.round(n)));
  };
  const clampCap = (val, fallback) => {
    const n = Number(val);
    if (!Number.isFinite(n)) return fallback;
    if (n >= 99) return 99;
    return Math.max(1, Math.min(6, Math.round(n)));
  };

  const validBands = [0, 25, 50];
  const parsedBand = Number(r.ovenTempBandF);
  const ovenTempBandF = validBands.includes(parsedBand) ? parsedBand : def.ovenTempBandF;

  const validStartModes = ["all", "slow_cooker_only", "off"];
  const startFirstMode = validStartModes.includes(r.startFirstMode) ? r.startFirstMode : def.startFirstMode;

  const validPriorities = ["fastest", "clear_counters", "minimize_dishes"];
  const wavePriority = validPriorities.includes(r.wavePriority) ? r.wavePriority : def.wavePriority;

  const cooksCount = Number(r.cooksCount) === 2 ? 2 : 1;

  const customStageCapacities = {};
  if (r.customStageCapacities && typeof r.customStageCapacities === "object") {
    Object.entries(r.customStageCapacities).forEach(([k, v]) => {
      const key = String(k || "").trim();
      if (!key) return;
      customStageCapacities[key] = clampCap(v, def.customApplianceDefault);
    });
  }

  return {
    activeBurners: clamp(r.activeBurners, 1, 4, def.activeBurners),
    passiveBurners: clamp(r.passiveBurners, 0, 3, def.passiveBurners),
    ovenTrays: clamp(r.ovenTrays, 1, 4, def.ovenTrays),
    ovenTempBandF,
    slowCookers: clampCap(r.slowCookers, def.slowCookers),
    customApplianceDefault: clampCap(r.customApplianceDefault, def.customApplianceDefault),
    customStageCapacities,
    startFirstMode,
    wavePriority,
    cooksCount
  };
}

export function defaultAutofillRules() {
  return {
    Breakfast: { mode: "same_all_week", maxRepeats: 7, shared: false },
    Lunch:     { mode: "repeat_n",      maxRepeats: 2, shared: true  },
    Dinner:    { mode: "repeat_n",      maxRepeats: 2, shared: true  },
    Snack:     { mode: "same_all_week", maxRepeats: 7, shared: false },
    includeSuggestedSides: true,
    minimizeLeftovers: false,
    prepBatching: defaultPrepBatchingRules()
  };
}

export function normalizeAutofillRules(raw) {
  const def = defaultAutofillRules();
  if (!raw || typeof raw !== "object") return def;
  const out = {};
  TEMPLATE_SLOTS.forEach(slot => {
    const r = (raw[slot] && typeof raw[slot] === "object") ? raw[slot] : {};
    const validModes = ["same_all_week", "repeat_n", "no_repeats"];
    const mode = validModes.includes(r.mode) ? r.mode : def[slot].mode;
    const parsedMax = Number(r.maxRepeats);
    const maxRepeats = mode === "same_all_week"
      ? 7
      : (mode === "no_repeats" ? 1 : (Number.isFinite(parsedMax) ? Math.max(1, Math.min(7, Math.round(parsedMax))) : def[slot].maxRepeats));
    out[slot] = {
      mode,
      maxRepeats,
      shared: typeof r.shared === "boolean" ? r.shared : def[slot].shared
    };
  });
  out.includeSuggestedSides = typeof raw.includeSuggestedSides === "boolean" ? raw.includeSuggestedSides : true;
  out.minimizeLeftovers = typeof raw.minimizeLeftovers === "boolean" ? raw.minimizeLeftovers : false;
  out.prepBatching = normalizePrepBatchingRules(raw.prepBatching);
  return out;
}

function normalizePersonSlotEntries(raw, multi) {
  if (multi) {
    const arr = Array.isArray(raw) ? raw : (raw ? [raw] : []);
    const valid = arr.filter(x => x && typeof x === "object" && x.recipeId).map(x => ({
      recipeId: String(x.recipeId),
      portions: (Number(x.portions) > 0) ? Number(x.portions) : 1,
      sides: normalizeSidesList(x.sides),
      locked: Boolean(x.locked)
    }));
    return valid.length ? valid : [null];
  }
  if (Array.isArray(raw)) {
    const first = raw.find(x => x && typeof x === "object" && x.recipeId);
    return first ? {
      recipeId: String(first.recipeId),
      portions: (Number(first.portions) > 0) ? Number(first.portions) : 1,
      sides: normalizeSidesList(first.sides),
      locked: Boolean(first.locked)
    } : null;
  }
  if (raw && typeof raw === "object" && raw.recipeId) {
    return {
      recipeId: String(raw.recipeId),
      portions: (Number(raw.portions) > 0) ? Number(raw.portions) : 1,
      sides: normalizeSidesList(raw.sides),
      locked: Boolean(raw.locked)
    };
  }
  return null;
}

export function getPersonSlotList(cell, pk, slot) {
  const val = cell?.[pk];
  if (isMultiSlot(slot)) return Array.isArray(val) ? val : (val ? [val] : [null]);
  return [val || null];
}

export function sanitizeDayRecord(raw) {
  const out = emptyDayRecord();
  if (!raw || typeof raw !== "object") return out;
  MEAL_SLOTS.forEach(s => {
    const multi = isMultiSlot(s);
    out[s].p1 = normalizePersonSlotEntries(raw[s]?.p1, multi);
    out[s].p2 = normalizePersonSlotEntries(raw[s]?.p2, multi);
  });
  return out;
}

function computeRecipeTotals(r) {
  const ings = Array.isArray(r?.ingredients) ? r.ingredients : [];
  if (ings.length > 0) {
    let cal = 0, pro = 0, carb = 0, fat = 0, grams = 0;
    ings.forEach(i => {
      if (!i) return;
      cal += Number(i.calories) || 0;
      pro += Number(i.protein) || 0;
      carb += Number(i.carbs) || 0;
      fat += Number(i.fat) || 0;
      grams += Math.max(0, Number(i.qty) || 0) * (APPROX_GRAMS_PER_UNIT[i.unit] || 28.3495);
    });
    return {
      totalCalories: Math.round(cal),
      totalProtein: Number(pro.toFixed(1)),
      totalCarbs: Number(carb.toFixed(1)),
      totalFat: Number(fat.toFixed(1)),
      totalWeightGrams: Math.round(grams)
    };
  }
  return {
    totalCalories: Math.max(0, Number(r?.totalCalories) || 0),
    totalProtein: Math.max(0, Number(r?.totalProtein) || 0),
    totalCarbs: Math.max(0, Number(r?.totalCarbs) || 0),
    totalFat: Math.max(0, Number(r?.totalFat) || 0),
    totalWeightGrams: 0
  };
}

export function hydrateRecipe(raw) {
  const r = (raw && typeof raw === "object") ? raw : {};
  const servings = (Number(r.servings) > 0) ? Number(r.servings) : 1;
  const eatenBy = ["both", "p1", "p2"].includes(r.eatenBy) ? r.eatenBy : "both";

  const rawIngredients = Array.isArray(r.ingredients)
    ? r.ingredients
    : (r.ingredients && typeof r.ingredients === "object" ? Object.values(r.ingredients) : []);

  const usedIngIds = new Set();
  const ingredients = rawIngredients.filter(Boolean).map((i, idx) => {
    let ingId = String(i.id || "").trim() || `ing_${idx}`;
    while (usedIngIds.has(ingId)) ingId = `${ingId}_${idx}`;
    usedIngIds.add(ingId);
    return {
      id: ingId,
      name: String(i.name || "").trim(),
      qty: Math.max(0, Number(i.qty) || 0),
      unit: MEASURE_UNITS.includes(i.unit) ? i.unit : "oz",
      aisle: AISLES.includes(i.aisle) ? i.aisle : "Pantry & Grains",
      calories: Math.max(0, Number(i.calories) || 0),
      protein: Math.max(0, Number(i.protein) || 0),
      carbs: Math.max(0, Number(i.carbs) || 0),
      fat: Math.max(0, Number(i.fat) || 0)
    };
  });

  const validIngIdSet = new Set(ingredients.map(i => i.id));
  const rawStages = Array.isArray(r.stages)
    ? r.stages
    : (r.stages && typeof r.stages === "object" ? Object.values(r.stages) : []);

  const resolveStageIngredientIds = (st) => {
    const out = [];
    const seen = new Set();
    const pushId = (id) => {
      if (id && validIngIdSet.has(id) && !seen.has(id)) {
        seen.add(id);
        out.push(id);
      }
    };
    if (Array.isArray(st.ingredientIds)) {
      st.ingredientIds.forEach(id => pushId(String(id)));
    }
    if (!out.length && Array.isArray(st.ingredients)) {
      st.ingredients.forEach(nameOrId => {
        const s = String(nameOrId || "").trim();
        if (!s) return;
        if (validIngIdSet.has(s)) { pushId(s); return; }
        const lower = s.toLowerCase();
        const match = ingredients.find(i => i.name.toLowerCase() === lower)
          || ingredients.find(i => i.name.toLowerCase().includes(lower) || lower.includes(i.name.toLowerCase()));
        if (match) pushId(match.id);
      });
    }
    return out;
  };

  const usedStageIds = new Set();
  const rawNormalizedStages = rawStages.filter(Boolean).map((st, idx) => {
    const rawStation = String(st.station || "").trim();
    const station = rawStation || "mix";
    const instruction = String(st.instruction || "").trim();
    const ingredientIds = resolveStageIngredientIds(st);
    let stageId = String(st.id || "").trim() || `stg_${idx}`;
    while (usedStageIds.has(stageId)) stageId = `${stageId}_${idx}`;
    usedStageIds.add(stageId);
    const defaultDur = station === "slow_cooker" ? 240 : (station === "oven" ? 25 : (station === "stove" ? 15 : 10));
    const parsedDur = Number(st.durationMin ?? st.duration);
    const durationMin = (Number.isFinite(parsedDur) && parsedDur > 0) ? Math.round(parsedDur) : defaultDur;
    const parsedDelay = Number(st.delayMin);
    const delayMin = (Number.isFinite(parsedDelay) && parsedDelay > 0) ? Math.round(parsedDelay) : 0;
    return {
      id: stageId,
      station,
      instruction,
      durationMin,
      delayMin,
      rawDependsOn: Array.isArray(st.dependsOn) ? st.dependsOn : (Array.isArray(st.after) ? st.after : []),
      ingredientIds
    };
  }).filter(st => st.instruction || st.ingredientIds.length > 0);

  const validStageIdSet = new Set(rawNormalizedStages.map(s => s.id));
  const stages = rawNormalizedStages.map(st => {
    const dependsOn = [];
    st.rawDependsOn.forEach(ref => {
      let targetId = "";
      if (typeof ref === "number" && Number.isInteger(ref)) {
        // Support 0-based index or 1-based step number from AI responses
        const byZero = rawNormalizedStages[ref];
        if (byZero && byZero.id !== st.id) targetId = byZero.id;
      } else {
        const sRef = String(ref || "").trim();
        if (validStageIdSet.has(sRef) && sRef !== st.id) targetId = sRef;
      }
      if (targetId && !dependsOn.includes(targetId)) dependsOn.push(targetId);
    });
    return {
      id: st.id,
      station: st.station,
      instruction: st.instruction,
      durationMin: st.durationMin,
      delayMin: st.delayMin,
      dependsOn,
      ingredientIds: st.ingredientIds
    };
  });

  const item = {
    id: String(r.id || `r_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`),
    name: String(r.name || "").trim() || "Untitled Meal",
    category: RECIPE_CATEGORIES.includes(r.category) ? r.category : "Lunch",
    favorite: Boolean(r.favorite),
    eatenBy,
    suggestedSideIds: Array.isArray(r.suggestedSideIds) ? r.suggestedSideIds.map(String) : [],
    servings,
    imageUrl: sanitizeImageUrl(r.imageUrl || ""),
    sourceUrl: sanitizeUrl(r.sourceUrl || ""),
    ingredients,
    totalCalories: Math.max(0, Number(r.totalCalories) || 0),
    totalProtein: Math.max(0, Number(r.totalProtein) || 0),
    totalCarbs: Math.max(0, Number(r.totalCarbs) || 0),
    totalFat: Math.max(0, Number(r.totalFat) || 0),
    stages,
    steps: String(r.steps || "")
  };
  return { ...item, ...computeRecipeTotals(item) };
}

export function sampleRecipes() {
  return [
    hydrateRecipe({
      id: "r_yogurt_bowl",
      name: "Greek Yogurt & Berry Prep Bowl",
      category: "Breakfast",
      eatenBy: "both",
      suggestedSideIds: [],
      servings: 4,
      imageUrl: "https://images.unsplash.com/photo-1488477181946-6428a0291777?auto=format&fit=crop&w=900&q=80",
      sourceUrl: "https://www.eatright.org/",
      ingredients: [
        { id: "ing_0", name: "Nonfat Greek Yogurt", qty: 48, unit: "oz", aisle: "Dairy & Eggs", calories: 810, protein: 138, carbs: 54, fat: 0 },
        { id: "ing_1", name: "Mixed Berries", qty: 16, unit: "oz", aisle: "Produce", calories: 258, protein: 3, carbs: 65, fat: 1 },
        { id: "ing_2", name: "Rolled Oats", qty: 180, unit: "g", aisle: "Pantry & Grains", calories: 680, protein: 24, carbs: 120, fat: 12 }
      ],
      stages: [
        { id: "stg_0", station: "mix", instruction: "Whisk yogurt with rolled oats and divide into 4 airtight containers.", durationMin: 5, dependsOn: [], ingredientIds: ["ing_0", "ing_2"] },
        { id: "stg_1", station: "mix", instruction: "Top each container with mixed berries and refrigerate up to 4 days.", durationMin: 3, dependsOn: ["stg_0"], ingredientIds: ["ing_1"] }
      ],
      steps: "1. Whisk nonfat Greek yogurt with rolled oats.\n2. Divide evenly into 4 airtight meal-prep containers.\n3. Top each container with mixed berries and refrigerate up to 4 days."
    }),
    hydrateRecipe({
      id: "r_bowls",
      name: "Chicken & Black Bean Burrito Bowls",
      category: "Lunch",
      eatenBy: "both",
      suggestedSideIds: ["r_roasted_broccoli"],
      servings: 4,
      imageUrl: "https://images.unsplash.com/photo-1546069901-ba9599a7e63c?auto=format&fit=crop&w=900&q=80",
      sourceUrl: "https://www.eatingwell.com/",
      ingredients: [
        { id: "ing_0", name: "Chicken Breast", qty: 32, unit: "oz", aisle: "Meat & Poultry", calories: 1040, protein: 192, carbs: 0, fat: 22 },
        { id: "ing_1", name: "Jasmine Rice (dry)", qty: 300, unit: "g", aisle: "Pantry & Grains", calories: 1095, protein: 21, carbs: 240, fat: 2 },
        { id: "ing_2", name: "Black Beans", qty: 240, unit: "g", aisle: "Pantry & Grains", calories: 218, protein: 14, carbs: 40, fat: 1 }
      ],
      stages: [
        { id: "stg_0", station: "mix", instruction: "Season chicken breasts evenly with spices and olive oil.", durationMin: 5, dependsOn: [], ingredientIds: ["ing_0"] },
        { id: "stg_1", station: "oven", instruction: "Bake seasoned chicken breasts at 400°F until 165°F internal; rest 5 min.", durationMin: 25, dependsOn: ["stg_0"], ingredientIds: ["ing_0"] },
        { id: "stg_2", station: "stove", instruction: "Rinse jasmine rice and simmer in 2 cups water until tender (runs in parallel with chicken).", durationMin: 18, dependsOn: [], ingredientIds: ["ing_1"] },
        { id: "stg_3", station: "cut", instruction: "Dice rested chicken breasts into bite-sized cubes.", durationMin: 5, dependsOn: ["stg_1"], ingredientIds: ["ing_0"] },
        { id: "stg_4", station: "mix", instruction: "Combine rice, diced chicken, and rinsed black beans into 4 containers.", durationMin: 5, dependsOn: ["stg_2", "stg_3"], ingredientIds: ["ing_0", "ing_1", "ing_2"] }
      ],
      steps: "1. Rinse jasmine rice and simmer in 2 cups water for 15 minutes until tender.\n2. Season chicken breasts and bake at 400°F (205°C) for 20–22 minutes until 165°F internal; rest 5 minutes and dice.\n3. Rinse black beans and weigh cooked rice, chicken, and beans into individual containers."
    }),
    hydrateRecipe({
      id: "r_skillet",
      name: "Ground Turkey & Marinara Skillet",
      category: "Dinner",
      eatenBy: "both",
      suggestedSideIds: ["r_roasted_broccoli"],
      servings: 4,
      imageUrl: "https://images.unsplash.com/photo-1621996346565-e3dbc646d9a9?auto=format&fit=crop&w=900&q=80",
      sourceUrl: "https://www.skinnytaste.com/",
      ingredients: [
        { id: "ing_0", name: "Lean Ground Turkey (93/7)", qty: 32, unit: "oz", aisle: "Meat & Poultry", calories: 1360, protein: 176, carbs: 0, fat: 64 },
        { id: "ing_1", name: "Penne Pasta (dry)", qty: 340, unit: "g", aisle: "Pantry & Grains", calories: 1190, protein: 42, carbs: 245, fat: 5 },
        { id: "ing_2", name: "Baby Spinach", qty: 4, unit: "oz", aisle: "Produce", calories: 26, protein: 3, carbs: 4, fat: 0 }
      ],
      stages: [
        { id: "stg_0", station: "stove", instruction: "Boil penne pasta in salted water 1 min shy of package directions; drain.", durationMin: 12, dependsOn: [], ingredientIds: ["ing_1"] },
        { id: "stg_1", station: "stove", instruction: "Brown ground turkey in a large skillet over medium-high heat (parallel with pasta).", durationMin: 10, dependsOn: [], ingredientIds: ["ing_0"] },
        { id: "stg_2", station: "mix", instruction: "Fold in baby spinach until wilted, toss with pasta, and portion into containers.", durationMin: 5, dependsOn: ["stg_0", "stg_1"], ingredientIds: ["ing_0", "ing_1", "ing_2"] }
      ],
      steps: "1. Boil penne pasta in salted water 1 minute shy of package directions; drain.\n2. Brown ground turkey in a large skillet over medium-high heat for 7–8 minutes.\n3. Fold in baby spinach until wilted, toss with pasta, and portion by weight into containers."
    }),
    hydrateRecipe({
      id: "r_roasted_broccoli",
      name: "Garlic Roasted Broccoli",
      category: "Side",
      eatenBy: "both",
      suggestedSideIds: [],
      servings: 4,
      imageUrl: "https://images.unsplash.com/photo-1459411621453-7b03977f4bfc?auto=format&fit=crop&w=900&q=80",
      sourceUrl: "",
      ingredients: [
        { id: "ing_0", name: "Broccoli Florets", qty: 16, unit: "oz", aisle: "Produce", calories: 154, protein: 13, carbs: 30, fat: 2 },
        { id: "ing_1", name: "Olive Oil", qty: 1, unit: "tbsp", aisle: "Sauces & Spices", calories: 120, protein: 0, carbs: 0, fat: 14 }
      ],
      stages: [
        { id: "stg_0", station: "cut", instruction: "Trim broccoli into even bite-sized florets.", durationMin: 5, dependsOn: [], ingredientIds: ["ing_0"] },
        { id: "stg_1", station: "mix", instruction: "Toss florets with olive oil, salt, and garlic powder on a baking sheet.", durationMin: 3, dependsOn: ["stg_0"], ingredientIds: ["ing_0", "ing_1"] },
        { id: "stg_2", station: "oven", instruction: "Roast at 425°F until crisp-tender.", durationMin: 18, dependsOn: ["stg_1"], ingredientIds: ["ing_0", "ing_1"] }
      ],
      steps: "1. Toss broccoli florets with olive oil, salt, and garlic powder.\n2. Roast at 425°F for 16–18 minutes until crisp-tender."
    }),
    hydrateRecipe({
      id: "r_cottage_snack",
      name: "Cottage Cheese & Apple Snack",
      category: "Snack",
      eatenBy: "both",
      suggestedSideIds: [],
      servings: 2,
      imageUrl: "https://images.unsplash.com/photo-1568702846914-96b305d2aaeb?auto=format&fit=crop&w=900&q=80",
      sourceUrl: "https://www.loveandlemons.com/",
      ingredients: [
        { id: "ing_0", name: "Low-Fat Cottage Cheese", qty: 16, unit: "oz", aisle: "Dairy & Eggs", calories: 360, protein: 48, carbs: 16, fat: 8 },
        { id: "ing_1", name: "Apples", qty: 2, unit: "pcs", aisle: "Produce", calories: 190, protein: 1, carbs: 50, fat: 1 }
      ],
      stages: [
        { id: "stg_0", station: "mix", instruction: "Portion cottage cheese into snack cups.", durationMin: 3, dependsOn: [], ingredientIds: ["ing_0"] },
        { id: "stg_1", station: "cut", instruction: "Core and slice apples just before packing.", durationMin: 4, dependsOn: [], ingredientIds: ["ing_1"] }
      ],
      steps: "1. Portion cottage cheese into snack cups.\n2. Core and slice apples just before packing."
    }),
    hydrateRecipe({
      id: "r_egg_bites",
      name: "Turkey Sausage & Egg White Muffins",
      category: "Breakfast",
      eatenBy: "both",
      suggestedSideIds: [],
      servings: 4,
      imageUrl: "https://images.unsplash.com/photo-1525351484163-7529414344d8?auto=format&fit=crop&w=900&q=80",
      sourceUrl: "",
      ingredients: [
        { id: "ing_0", name: "Liquid Egg Whites", qty: 32, unit: "oz", aisle: "Dairy & Eggs", calories: 480, protein: 104, carbs: 8, fat: 0 },
        { id: "ing_1", name: "Turkey Breakfast Sausage", qty: 12, unit: "oz", aisle: "Meat & Poultry", calories: 540, protein: 68, carbs: 4, fat: 26 },
        { id: "ing_2", name: "Cheddar Cheese (reduced fat)", qty: 4, unit: "oz", aisle: "Dairy & Eggs", calories: 320, protein: 28, carbs: 4, fat: 20 }
      ],
      stages: [
        { id: "stg_0", station: "stove", instruction: "Brown turkey sausage in a skillet.", durationMin: 8, dependsOn: [], ingredientIds: ["ing_1"] },
        { id: "stg_1", station: "oven", instruction: "Pour egg whites, sausage, and cheese into muffin tin and bake at 375°F.", durationMin: 20, dependsOn: ["stg_0"], ingredientIds: ["ing_0", "ing_1", "ing_2"] }
      ],
      steps: "1. Brown turkey sausage.\n2. Divide into greased muffin tin with egg whites and cheddar.\n3. Bake at 375°F for 20 minutes."
    }),
    hydrateRecipe({
      id: "r_salmon_bites",
      name: "Honey Garlic Salmon Rice Bowls",
      category: "Lunch",
      eatenBy: "both",
      suggestedSideIds: ["r_roasted_broccoli"],
      servings: 4,
      imageUrl: "https://images.unsplash.com/photo-1467003909585-2f8a72700288?auto=format&fit=crop&w=900&q=80",
      sourceUrl: "",
      ingredients: [
        { id: "ing_0", name: "Atlantic Salmon Fillet", qty: 24, unit: "oz", aisle: "Meat & Poultry", calories: 1380, protein: 136, carbs: 0, fat: 88 },
        { id: "ing_1", name: "White Rice (dry)", qty: 260, unit: "g", aisle: "Pantry & Grains", calories: 950, protein: 18, carbs: 208, fat: 2 },
        { id: "ing_2", name: "Honey & Soy Glaze", qty: 4, unit: "tbsp", aisle: "Sauces & Spices", calories: 160, protein: 2, carbs: 38, fat: 0 }
      ],
      stages: [
        { id: "stg_0", station: "stove", instruction: "Cook white rice until fluffy.", durationMin: 18, dependsOn: [], ingredientIds: ["ing_1"] },
        { id: "stg_1", station: "oven", instruction: "Cube salmon, toss with glaze, and roast at 400°F.", durationMin: 14, dependsOn: [], ingredientIds: ["ing_0", "ing_2"] }
      ],
      steps: "1. Simmer rice.\n2. Cube salmon, glaze, and roast at 400°F for 12–14 min.\n3. Portion into 4 containers."
    }),
    hydrateRecipe({
      id: "r_teriyaki_chicken",
      name: "Teriyaki Chicken & Edamame Bowls",
      category: "Lunch",
      eatenBy: "both",
      suggestedSideIds: [],
      servings: 4,
      imageUrl: "https://images.unsplash.com/photo-1512058564366-18510be2db19?auto=format&fit=crop&w=900&q=80",
      sourceUrl: "",
      ingredients: [
        { id: "ing_0", name: "Chicken Thighs (boneless)", qty: 28, unit: "oz", aisle: "Meat & Poultry", calories: 1120, protein: 168, carbs: 0, fat: 48 },
        { id: "ing_1", name: "Jasmine Rice (dry)", qty: 280, unit: "g", aisle: "Pantry & Grains", calories: 1020, protein: 20, carbs: 224, fat: 2 },
        { id: "ing_2", name: "Shelled Edamame", qty: 8, unit: "oz", aisle: "Frozen", calories: 280, protein: 26, carbs: 22, fat: 12 }
      ],
      stages: [
        { id: "stg_0", station: "stove", instruction: "Sear chicken thighs and toss with light teriyaki glaze.", durationMin: 15, dependsOn: [], ingredientIds: ["ing_0"] },
        { id: "stg_1", station: "stove", instruction: "Simmer jasmine rice and steam edamame.", durationMin: 18, dependsOn: [], ingredientIds: ["ing_1", "ing_2"] }
      ],
      steps: "1. Cook rice and steam edamame.\n2. Sear chicken thighs until cooked through.\n3. Assemble 4 bowls."
    }),
    hydrateRecipe({
      id: "r_marsala_orzo",
      name: "Chicken Marsala & Orzo",
      category: "Dinner",
      eatenBy: "both",
      suggestedSideIds: ["r_roasted_broccoli"],
      servings: 4,
      imageUrl: "https://images.unsplash.com/photo-1555949258-eb67b1ef0ceb?auto=format&fit=crop&w=900&q=80",
      sourceUrl: "",
      ingredients: [
        { id: "ing_0", name: "Chicken Breast", qty: 32, unit: "oz", aisle: "Meat & Poultry", calories: 1040, protein: 192, carbs: 0, fat: 22 },
        { id: "ing_1", name: "Orzo Pasta (dry)", qty: 280, unit: "g", aisle: "Pantry & Grains", calories: 1000, protein: 35, carbs: 205, fat: 4 },
        { id: "ing_2", name: "Cremini Mushrooms", qty: 12, unit: "oz", aisle: "Produce", calories: 75, protein: 10, carbs: 11, fat: 1 },
        { id: "ing_3", name: "Light Cream Sauce", qty: 1, unit: "cup", aisle: "Dairy & Eggs", calories: 220, protein: 8, carbs: 14, fat: 14 }
      ],
      stages: [
        { id: "stg_0", station: "stove", instruction: "Sear chicken and sauté mushrooms until golden.", durationMin: 14, dependsOn: [], ingredientIds: ["ing_0", "ing_2"] },
        { id: "stg_1", station: "stove", instruction: "Simmer orzo in broth and stir in light cream sauce.", durationMin: 12, dependsOn: ["stg_0"], ingredientIds: ["ing_1", "ing_3"] }
      ],
      steps: "1. Sear diced chicken and mushrooms.\n2. Simmer orzo until al dente and stir in sauce.\n3. Portion into 4 containers."
    }),
    hydrateRecipe({
      id: "r_beef_taco_bowls",
      name: "Lean Beef Fajita Taco Bowls",
      category: "Dinner",
      eatenBy: "both",
      suggestedSideIds: [],
      servings: 4,
      imageUrl: "https://images.unsplash.com/photo-1565299585323-38d6b0865b47?auto=format&fit=crop&w=900&q=80",
      sourceUrl: "",
      ingredients: [
        { id: "ing_0", name: "Lean Ground Beef (93/7)", qty: 28, unit: "oz", aisle: "Meat & Poultry", calories: 1190, protein: 168, carbs: 0, fat: 56 },
        { id: "ing_1", name: "Brown Rice (dry)", qty: 260, unit: "g", aisle: "Pantry & Grains", calories: 960, protein: 20, carbs: 200, fat: 8 },
        { id: "ing_2", name: "Bell Peppers & Onions", qty: 16, unit: "oz", aisle: "Produce", calories: 140, protein: 4, carbs: 32, fat: 1 }
      ],
      stages: [
        { id: "stg_0", station: "stove", instruction: "Brown ground beef with taco seasoning.", durationMin: 10, dependsOn: [], ingredientIds: ["ing_0"] },
        { id: "stg_1", station: "stove", instruction: "Sauté sliced peppers and onions; cook brown rice.", durationMin: 22, dependsOn: [], ingredientIds: ["ing_1", "ing_2"] }
      ],
      steps: "1. Cook brown rice.\n2. Brown beef with taco spices.\n3. Sauté peppers and onions and divide into 4 bowls."
    }),
    hydrateRecipe({
      id: "r_mango_chia",
      name: "Mango Protein Chia Pudding",
      category: "Snack",
      eatenBy: "both",
      suggestedSideIds: [],
      servings: 4,
      imageUrl: "https://images.unsplash.com/photo-1546548970-71785318a17b?auto=format&fit=crop&w=900&q=80",
      sourceUrl: "",
      ingredients: [
        { id: "ing_0", name: "Vanilla Whey Protein", qty: 4, unit: "servings", aisle: "Pantry & Grains", calories: 480, protein: 96, carbs: 12, fat: 6 },
        { id: "ing_1", name: "Chia Seeds", qty: 8, unit: "tbsp", aisle: "Pantry & Grains", calories: 480, protein: 16, carbs: 40, fat: 28 },
        { id: "ing_2", name: "Diced Mango", qty: 12, unit: "oz", aisle: "Produce", calories: 204, protein: 3, carbs: 51, fat: 1 }
      ],
      stages: [
        { id: "stg_0", station: "mix", instruction: "Whisk protein powder, chia seeds, and almond milk; chill overnight and top with mango.", durationMin: 5, dependsOn: [], ingredientIds: ["ing_0", "ing_1", "ing_2"] }
      ],
      steps: "1. Whisk whey, chia seeds, and 2 cups almond milk.\n2. Portion into 4 jars and top with diced mango."
    })
  ];
}
