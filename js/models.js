import { AISLES, APPROX_GRAMS_PER_UNIT, MEAL_SLOTS, MEASURE_UNITS, PREP_STAGE_KEYS, PREP_STAGE_MAP, RECIPE_CATEGORIES } from "./config.js";
import { sanitizeUrl } from "./utils.js";

/* =====================================================================
   WEEKLY TEMPLATE & DAY DATA STRUCTURES
   ===================================================================== */
export function defaultWeeklyTemplate() {
  const days = {};
  for (let i = 0; i < 7; i++) {
    days[i] = { Breakfast: true, Lunch: true, Dinner: true, snacks: 1 };
  }
  return {
    days,
    pinned: [] // [{ id, dayMask: [0..6], slot: "Breakfast"|"Lunch"|"Dinner"|"Snack", recipeId, portions }]
  };
}

export function normalizeWeeklyTemplate(raw) {
  const base = defaultWeeklyTemplate();
  if (!raw || typeof raw !== "object") return base;
  if (raw.days && typeof raw.days === "object") {
    for (let i = 0; i < 7; i++) {
      const d = raw.days[i] || raw.days[String(i)] || {};
      base.days[i] = {
        Breakfast: d.Breakfast !== undefined ? Boolean(d.Breakfast) : true,
        Lunch: d.Lunch !== undefined ? Boolean(d.Lunch) : true,
        Dinner: d.Dinner !== undefined ? Boolean(d.Dinner) : true,
        snacks: Math.max(0, Math.min(6, Number(d.snacks ?? 1)))
      };
    }
  }
  if (Array.isArray(raw.pinned)) {
    base.pinned = raw.pinned.filter(p => p && p.recipeId).map(p => ({
      id: String(p.id || `pin_${Math.random().toString(36).slice(2, 8)}`),
      dayMask: Array.isArray(p.dayMask) ? p.dayMask.map(Number).filter(n => n >= 0 && n <= 6) : [0, 1, 2, 3, 4, 5, 6],
      slot: MEAL_SLOTS.includes(p.slot) ? p.slot : "Snack",
      recipeId: String(p.recipeId),
      portions: (Number(p.portions) > 0) ? Number(p.portions) : 1
    }));
  }
  return base;
}

export function emptyDayRecord() {
  const r = {};
  MEAL_SLOTS.forEach(s => { r[s] = s === "Snack" ? { p1: [null], p2: [null] } : { p1: null, p2: null }; });
  r._cleared = {};
  return r;
}

function normalizeSidesList(rawSides) {
  if (!Array.isArray(rawSides)) return [];
  return rawSides.filter(s => s && typeof s === "object" && s.recipeId).map(s => ({
    recipeId: String(s.recipeId),
    portions: (Number(s.portions) > 0) ? Number(s.portions) : 1
  }));
}

function normalizePersonSlotEntries(raw, isSnack) {
  if (isSnack) {
    const arr = Array.isArray(raw) ? raw : (raw ? [raw] : []);
    const valid = arr.filter(x => x && typeof x === "object" && x.recipeId).map(x => ({
      recipeId: String(x.recipeId),
      portions: (Number(x.portions) > 0) ? Number(x.portions) : 1,
      sides: normalizeSidesList(x.sides),
      pinnedId: x.pinnedId ? String(x.pinnedId) : undefined
    }));
    return valid.length ? valid : [null];
  }
  if (Array.isArray(raw)) {
    const first = raw.find(x => x && typeof x === "object" && x.recipeId);
    return first ? {
      recipeId: String(first.recipeId),
      portions: (Number(first.portions) > 0) ? Number(first.portions) : 1,
      sides: normalizeSidesList(first.sides),
      pinnedId: first.pinnedId ? String(first.pinnedId) : undefined
    } : null;
  }
  if (raw && typeof raw === "object" && raw.recipeId) {
    return {
      recipeId: String(raw.recipeId),
      portions: (Number(raw.portions) > 0) ? Number(raw.portions) : 1,
      sides: normalizeSidesList(raw.sides),
      pinnedId: raw.pinnedId ? String(raw.pinnedId) : undefined
    };
  }
  return null;
}

export function getPersonSlotList(cell, pk, slot) {
  const val = cell?.[pk];
  if (slot === "Snack") return Array.isArray(val) ? val : (val ? [val] : [null]);
  return [val || null];
}

export function sanitizeDayRecord(raw) {
  const out = emptyDayRecord();
  if (!raw || typeof raw !== "object") return out;
  MEAL_SLOTS.forEach(s => {
    out[s].p1 = normalizePersonSlotEntries(raw[s]?.p1, s === "Snack");
    out[s].p2 = normalizePersonSlotEntries(raw[s]?.p2, s === "Snack");
  });
  if (raw._cleared && typeof raw._cleared === "object") {
    out._cleared = { ...raw._cleared };
  }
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

  const stages = rawStages.filter(Boolean).map((st, idx) => {
    const station = PREP_STAGE_KEYS.includes(st.station) ? st.station : "mix";
    const instruction = String(st.instruction || "").trim();
    const ingredientIds = resolveStageIngredientIds(st);
    return {
      id: String(st.id || `stg_${idx}`),
      station,
      instruction,
      ingredientIds
    };
  }).filter(st => st.instruction || st.ingredientIds.length > 0);

  const item = {
    id: String(r.id || `r_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`),
    name: String(r.name || "").trim() || "Untitled Meal",
    category: RECIPE_CATEGORIES.includes(r.category) ? r.category : "Lunch",
    eatenBy,
    suggestedSideIds: Array.isArray(r.suggestedSideIds) ? r.suggestedSideIds.map(String) : [],
    servings,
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
      sourceUrl: "https://www.eatright.org/",
      ingredients: [
        { id: "ing_0", name: "Nonfat Greek Yogurt", qty: 48, unit: "oz", aisle: "Dairy & Eggs", calories: 810, protein: 138, carbs: 54, fat: 0 },
        { id: "ing_1", name: "Mixed Berries", qty: 16, unit: "oz", aisle: "Produce", calories: 258, protein: 3, carbs: 65, fat: 1 },
        { id: "ing_2", name: "Rolled Oats", qty: 180, unit: "g", aisle: "Pantry & Grains", calories: 680, protein: 24, carbs: 120, fat: 12 }
      ],
      stages: [
        { station: "mix", instruction: "Whisk yogurt with rolled oats and divide into 4 airtight containers.", ingredientIds: ["ing_0", "ing_2"] },
        { station: "mix", instruction: "Top each container with mixed berries and refrigerate up to 4 days.", ingredientIds: ["ing_1"] }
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
      sourceUrl: "https://www.eatingwell.com/",
      ingredients: [
        { id: "ing_0", name: "Chicken Breast", qty: 32, unit: "oz", aisle: "Meat & Poultry", calories: 1040, protein: 192, carbs: 0, fat: 22 },
        { id: "ing_1", name: "Jasmine Rice (dry)", qty: 300, unit: "g", aisle: "Pantry & Grains", calories: 1095, protein: 21, carbs: 240, fat: 2 },
        { id: "ing_2", name: "Black Beans", qty: 240, unit: "g", aisle: "Pantry & Grains", calories: 218, protein: 14, carbs: 40, fat: 1 }
      ],
      stages: [
        { station: "stove", instruction: "Rinse jasmine rice and simmer in 2 cups water until tender.", ingredientIds: ["ing_1"] },
        { station: "oven", instruction: "Season chicken breasts and bake at 400°F until 165°F internal; rest 5 min.", ingredientIds: ["ing_0"] },
        { station: "cut", instruction: "Dice rested chicken breasts into bite-sized cubes.", ingredientIds: ["ing_0"] },
        { station: "mix", instruction: "Rinse black beans and portion rice, chicken, and beans into containers.", ingredientIds: ["ing_0", "ing_1", "ing_2"] }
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
      sourceUrl: "https://www.skinnytaste.com/",
      ingredients: [
        { id: "ing_0", name: "Lean Ground Turkey (93/7)", qty: 32, unit: "oz", aisle: "Meat & Poultry", calories: 1360, protein: 176, carbs: 0, fat: 64 },
        { id: "ing_1", name: "Penne Pasta (dry)", qty: 340, unit: "g", aisle: "Pantry & Grains", calories: 1190, protein: 42, carbs: 245, fat: 5 },
        { id: "ing_2", name: "Baby Spinach", qty: 4, unit: "oz", aisle: "Produce", calories: 26, protein: 3, carbs: 4, fat: 0 }
      ],
      stages: [
        { station: "stove", instruction: "Boil penne pasta in salted water 1 min shy of package directions; drain.", ingredientIds: ["ing_1"] },
        { station: "stove", instruction: "Brown ground turkey in a large skillet over medium-high heat.", ingredientIds: ["ing_0"] },
        { station: "mix", instruction: "Fold in baby spinach until wilted, toss with pasta, and portion into containers.", ingredientIds: ["ing_0", "ing_1", "ing_2"] }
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
      sourceUrl: "",
      ingredients: [
        { id: "ing_0", name: "Broccoli Florets", qty: 16, unit: "oz", aisle: "Produce", calories: 154, protein: 13, carbs: 30, fat: 2 },
        { id: "ing_1", name: "Olive Oil", qty: 1, unit: "tbsp", aisle: "Sauces & Spices", calories: 120, protein: 0, carbs: 0, fat: 14 }
      ],
      stages: [
        { station: "cut", instruction: "Trim broccoli into even bite-sized florets.", ingredientIds: ["ing_0"] },
        { station: "mix", instruction: "Toss florets with olive oil, salt, and garlic powder on a baking sheet.", ingredientIds: ["ing_0", "ing_1"] },
        { station: "oven", instruction: "Roast at 425°F until crisp-tender.", ingredientIds: ["ing_0", "ing_1"] }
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
      sourceUrl: "https://www.loveandlemons.com/",
      ingredients: [
        { id: "ing_0", name: "Low-Fat Cottage Cheese", qty: 16, unit: "oz", aisle: "Dairy & Eggs", calories: 360, protein: 48, carbs: 16, fat: 8 },
        { id: "ing_1", name: "Apples", qty: 2, unit: "pcs", aisle: "Produce", calories: 190, protein: 1, carbs: 50, fat: 1 }
      ],
      stages: [
        { station: "mix", instruction: "Portion cottage cheese into snack cups.", ingredientIds: ["ing_0"] },
        { station: "cut", instruction: "Core and slice apples just before packing.", ingredientIds: ["ing_1"] }
      ],
      steps: "1. Portion cottage cheese into snack cups.\n2. Core and slice apples just before packing."
    })
  ];
}
