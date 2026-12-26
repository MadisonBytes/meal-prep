import { GROCERY_FILLER_WORDS } from "./config.js";
import { normalizePrepBatchingRules } from "./models.js";
import { computeStageSchedule, formatDurationMin, getPrepStageMeta } from "./stages.js";

/* =====================================================================
   GUIDED KITCHEN WAVES — BATCHING & RESOURCE-CONSTRAINED SCHEDULER
   - Wave 1: Start First (no-dep passive / long cooks: slow cooker, rice, etc.)
   - Wave 2: Cutting Board & Prep (Produce -> Raw Proteins -> Marinades/Sauces)
   - Wave 3+: Cooking Rounds (max 2 active burners + 1 passive burner,
              oven grouped by temp band, shared equipment grouped)
   - Clean-As-You-Go: Portion & Label each meal as soon as all its steps finish
     so counters stay clear; slow-cooker meals portion when ready at the end.
   - Rollup: Total predicted kitchen time across all waves (accounting for
     Wave 1 running in parallel with Wave 2, plus separate slow-cooker note).
   ===================================================================== */

export const MAX_ACTIVE_BURNERS = 2;
export const MAX_PASSIVE_BURNERS = 1;
export const MAX_OVEN_TRAYS = 2;
export const OVEN_TEMP_BAND_F = 25;

const BATCH_MODIFIER_WORDS = new Set([
  ...GROCERY_FILLER_WORDS,
  "jasmine", "basmati", "arborio", "long", "short", "medium", "grain", "instant", "quick", "minute",
  "breast", "thigh", "tenderloin", "drumstick", "wing", "fillet", "filet", "steak", "loin", "chop",
  "floret", "crown", "stalk", "rib", "clove", "head", "bunch", "wedge", "cube", "strip", "chunk",
  "penne", "rotini", "spaghetti", "fusilli", "rigatoni", "macaroni", "elbow", "farfalle", "linguine",
  "fettuccine", "orzo", "noodle", "rolled", "steel", "cut", "old", "fashioned",
  "russet", "yukon", "gold", "roma", "cherry", "grape", "english", "persian", "italian", "mexican"
]);

const SEASONING_RE = /\b(water|salt|pepper|olive oil|avocado oil|oil|butter|ghee|garlic powder|onion powder|paprika|cumin|oregano|thyme|basil|parsley|cilantro|chili powder|cayenne|cinnamon|soy sauce|tamari|vinegar|lemon juice|lime juice|honey|maple|sugar|seasoning|spice|broth|stock)\b/i;
const ASSEMBLY_RE = /\b(combine|assemble|portion|divide|pack|plate|serve|top each|fold in|toss with|layer)\b/i;
const PROTEIN_RE = /\b(chicken|turkey|beef|steak|pork|sausage|bacon|salmon|tilapia|cod|tuna|shrimp|prawn|fish|lamb|veal|duck|meat|poultry|ham|ground)\b/i;
const PRODUCE_RE = /\b(onion|garlic|pepper|broccoli|carrot|potato|sweet potato|tomato|spinach|kale|lettuce|cucumber|zucchini|squash|mushroom|celery|scallion|green onion|cilantro|parsley|herb|ginger|avocado|lime|lemon|apple|berry|cauliflower|cabbage|asparagus|green bean|corn|jalapeno|veggie|vegetable)\b/i;
const PASSIVE_STOVE_RE = /\b(rice|quinoa|pasta|noodle|oat|oatmeal|lentil|bean|barley|farro|couscous|bulgur|boil|simmer|steam|poach|hard.?boil|soft.?boil|broth|soup|stew|chili)\b/i;
const ACTIVE_STOVE_RE = /\b(stir.?fry|sear|saute|sauté|brown|scramble|flip|fry|pan.?fry|toast|reduce|glaze|caramelize|char|blacken)\b/i;
const MARINADE_RE = /\b(marinade|marinate|rub|season|dressing|sauce|glaze|whisk|vinaigrette|dip|salsa|aioli|slaw|spice mix|coating|batter)\b/i;

const COOKING_STATIONS = new Set(["stove", "oven", "slow_cooker"]);

function singularizeWord(w) {
  if (w.endsWith("ies") && w.length > 4) return w.slice(0, -3) + "y";
  if (w.endsWith("oes") && w.length > 4) return w.slice(0, -2);
  if (w.endsWith("es") && w.length > 4 && !w.endsWith("cheese") && !w.endsWith("rice")) return w.slice(0, -2);
  if (w.endsWith("s") && w.length > 3 && !w.endsWith("ss") && !w.endsWith("ous")) return w.slice(0, -1);
  return w;
}

function canonicalFoodKey(rawName) {
  let s = String(rawName || "").toLowerCase().trim();
  s = s.replace(/\([^)]*\)/g, " ");
  s = s.replace(/[^a-z0-9\s-]/g, " ").replace(/\s+/g, " ").trim();
  if (!s) return "";
  const tokens = s.split(/\s+/).map(singularizeWord).filter(Boolean);
  const core = tokens.filter(t => t.length > 1 && !BATCH_MODIFIER_WORDS.has(t));
  if (core.length) return core[core.length - 1];
  const fallback = tokens.filter(t => t.length > 1 && !GROCERY_FILLER_WORDS.has(t));
  return fallback.length ? fallback[fallback.length - 1] : tokens[tokens.length - 1] || "";
}

function isSeasoningIngredient(ing) {
  if (!ing) return true;
  if (ing.aisle === "Sauces & Spices") return true;
  return SEASONING_RE.test(String(ing.name || ""));
}

function titleCase(s) {
  return String(s || "").replace(/\b\w/g, c => c.toUpperCase());
}

function parseOvenTempF(instruction) {
  const txt = String(instruction || "");
  // Match 300-525 °F / F / degrees
  const m = txt.match(/\b([2-5]\d{2})\s*(?:°\s*F|degrees?\s*F|deg\s*F|°|degrees?|F\b)/i);
  if (m) {
    const val = Number(m[1]);
    if (val >= 200 && val <= 550) return Math.round(val / 25) * 25;
  }
  return null;
}

function getLinkedIngredients(item, ingMap) {
  return (Array.isArray(item.ingredientIds) ? item.ingredientIds : [])
    .map(id => ingMap.get(id))
    .filter(Boolean);
}

function classifyCutKind(item, ingMap) {
  const linked = getLinkedIngredients(item, ingMap);
  if (linked.some(ing => ing.aisle === "Meat & Poultry")) return "protein";
  const instr = String(item.instruction || "");
  if (!linked.length && PROTEIN_RE.test(instr) && !PRODUCE_RE.test(instr)) return "protein";
  if (linked.some(ing => PROTEIN_RE.test(String(ing.name || "")))) return "protein";
  if (linked.some(ing => ing.aisle === "Produce")) return "produce";
  if (PRODUCE_RE.test(instr)) return "produce";
  return "produce"; // Clean-board items (tofu, cheese, bread, etc.) go before raw meat
}

function isPassiveStoveStep(item, ingMap) {
  if (item.station !== "stove") return false;
  const instr = String(item.instruction || "");
  if (ACTIVE_STOVE_RE.test(instr)) return false;
  if (PASSIVE_STOVE_RE.test(instr)) return true;
  const linked = getLinkedIngredients(item, ingMap).filter(i => !isSeasoningIngredient(i));
  if (linked.length && linked.every(i => i.aisle === "Pantry & Grains")) return true;
  return false;
}

function isPrepSauceOrMarinade(item, ingMap) {
  if (item.station !== "mix" && item.station !== "blend") return false;
  const instr = String(item.instruction || "");
  if (MARINADE_RE.test(instr)) return true;
  const linked = getLinkedIngredients(item, ingMap);
  if (linked.length > 0 && linked.every(i => isSeasoningIngredient(i) || i.aisle === "Dairy & Eggs")) {
    return true;
  }
  return false;
}

export function extractStageBatchSignature(item, ingredients) {
  if (!item || item.station === "portion_label") return null;
  if (item.station === "mix" && ASSEMBLY_RE.test(String(item.instruction || ""))) return null;

  const ingMap = new Map((ingredients || []).filter(Boolean).map(i => [i.id, i]));
  const linked = getLinkedIngredients(item, ingMap);
  const primaries = linked.filter(ing => !isSeasoningIngredient(ing));

  let foodKey = "";
  if (primaries.length > 0) {
    const keys = [...new Set(primaries.map(i => canonicalFoodKey(i.name)).filter(Boolean))];
    if (keys.length === 1) {
      foodKey = keys[0];
    } else {
      return null;
    }
  } else if (linked.length === 0) {
    const instr = String(item.instruction || "").toLowerCase();
    if (ASSEMBLY_RE.test(instr)) return null;
    const staples = ["rice", "quinoa", "pasta", "oat", "broccoli", "potato", "chicken", "turkey", "beef", "salmon", "egg", "bean", "lentil", "onion", "carrot", "pepper"];
    const found = staples.filter(st => new RegExp(`\\b${st}s?\\b`, "i").test(instr));
    if (found.length === 1) foodKey = found[0];
  }

  if (!foodKey) return null;
  return {
    batchKey: `${item.station}::${foodKey}`,
    station: item.station,
    foodKey,
    foodLabel: titleCase(foodKey)
  };
}

function summarizeBatchQuantities(entries) {
  const byUnit = new Map();
  entries.forEach(entry => {
    const linked = getLinkedIngredients(entry.item, entry.ingMap)
      .filter(ing => !isSeasoningIngredient(ing));
    linked.forEach(ing => {
      const scaledQty = (Number(ing.qty) || 0) * (Number(entry.mult) || 1);
      if (!(scaledQty > 0)) return;
      const unit = String(ing.unit || "").trim();
      byUnit.set(unit, (byUnit.get(unit) || 0) + scaledQty);
    });
  });

  if (!byUnit.size) return "";
  return Array.from(byUnit.entries())
    .map(([unit, sum]) => {
      const rounded = Number(sum.toFixed(2));
      return unit ? `${rounded} ${unit}` : `${rounded}`;
    })
    .join(" + ");
}

function summarizeSharedFoodTotals(entries) {
  // Finds ingredients appearing across >= 2 distinct recipes within a group (e.g., Cut: Produce)
  const byFood = new Map();
  entries.forEach(entry => {
    const linked = getLinkedIngredients(entry.item, entry.ingMap)
      .filter(ing => !isSeasoningIngredient(ing));
    linked.forEach(ing => {
      const fk = canonicalFoodKey(ing.name);
      if (!fk) return;
      if (!byFood.has(fk)) byFood.set(fk, { label: titleCase(fk), recipes: new Set(), byUnit: new Map() });
      const rec = byFood.get(fk);
      rec.recipes.add(entry.recipeId);
      const scaledQty = (Number(ing.qty) || 0) * (Number(entry.mult) || 1);
      if (scaledQty > 0) {
        const unit = String(ing.unit || "").trim();
        rec.byUnit.set(unit, (rec.byUnit.get(unit) || 0) + scaledQty);
      }
    });
  });

  const parts = [];
  byFood.forEach(rec => {
    if (rec.recipes.size < 2) return;
    const qtyStr = Array.from(rec.byUnit.entries())
      .map(([u, s]) => {
        const r = Number(s.toFixed(2));
        return u ? `${r} ${u}` : `${r}`;
      })
      .join(" + ");
    if (qtyStr) parts.push(`${qtyStr} ${rec.label}`);
  });
  return parts.slice(0, 3).join(" · ");
}

/* =====================================================================
   CRITICAL PATH & DEPENDENCY ANALYSIS PER RECIPE
   ===================================================================== */
function computeDownstreamMetrics(schedItems) {
  const byId = new Map(schedItems.map(it => [it.id, it]));
  const memo = new Map();

  const calc = (id) => {
    if (memo.has(id)) return memo.get(id);
    const node = byId.get(id);
    if (!node) return { downstreamMin: 0, unblocksCook: false };
    let maxDown = 0;
    let unblocksCook = false;
    (node.dependents || []).forEach(depId => {
      const child = byId.get(depId);
      if (!child || child.station === "portion_label") return;
      const childRes = calc(depId);
      const pathLen = child.durationMin + childRes.downstreamMin;
      if (pathLen > maxDown) maxDown = pathLen;
      if (COOKING_STATIONS.has(child.station) || childRes.unblocksCook) {
        unblocksCook = true;
      }
    });
    const res = { downstreamMin: maxDown, unblocksCook };
    memo.set(id, res);
    return res;
  };

  schedItems.forEach(it => calc(it.id));
  return memo;
}

/* =====================================================================
   BUILD TASK UNITS (MERGING EXACT SAME-INGREDIENT CROSS-RECIPE BATCHES)
   ===================================================================== */
function buildTaskUnits(allEntries) {
  // Group mergeable cooking/prep steps by (station, foodKey) across >= 2 recipes.
  // Note: cut steps stay individual inside the Cutting Board wave (sorted by blocker priority)
  // while still highlighting shared totals, whereas cooking/boiling/roasting/mixing shared
  // ingredients merge into a single resource slot (1 burner / 1 oven tray).
  const mergeableStations = new Set(["stove", "oven", "slow_cooker", "blend", "mix"]);
  const bySig = new Map();

  allEntries.forEach(entry => {
    if (!entry.sig || !mergeableStations.has(entry.item.station)) return;
    const k = entry.sig.batchKey;
    if (!bySig.has(k)) bySig.set(k, []);
    bySig.get(k).push(entry);
  });

  const entryToUnitId = new Map();
  const units = [];

  bySig.forEach((entries, batchKey) => {
    const distinctRecipes = new Set(entries.map(e => e.recipeId));
    if (distinctRecipes.size < 2) return;

    const unitId = `batch::${batchKey}`;
    entries.forEach(e => entryToUnitId.set(e.masterKey, unitId));

    const first = entries[0];
    const temps = entries.map(e => e.ovenTempF).filter(Boolean);
    const ovenTempF = temps.length ? temps[0] : null;
    const durationMin = Math.max(...entries.map(e => e.item.durationMin || 0));
    const downstreamMin = Math.max(...entries.map(e => e.downstreamMin || 0));

    units.push({
      unitId,
      isMergedBatch: true,
      batchLabel: `Batch ${first.sig.foodLabel}`,
      totalQtyText: summarizeBatchQuantities(entries),
      station: first.item.station,
      meta: getPrepStageMeta(first.item.station),
      cutKind: null,
      isPassiveStove: entries.every(e => e.isPassiveStove),
      isPrepSauce: entries.every(e => e.isPrepSauce),
      ovenTempF,
      durationMin,
      downstreamMin,
      criticalPathMin: durationMin + downstreamMin,
      unblocksCook: entries.some(e => e.unblocksCook),
      entries,
      depUnitIds: new Set()
    });
  });

  // Remaining unmerged entries become 1-entry task units
  allEntries.forEach(entry => {
    if (entryToUnitId.has(entry.masterKey)) return;
    const unitId = `single::${entry.masterKey}`;
    entryToUnitId.set(entry.masterKey, unitId);

    units.push({
      unitId,
      isMergedBatch: false,
      batchLabel: "",
      totalQtyText: "",
      station: entry.item.station,
      meta: entry.item.meta || getPrepStageMeta(entry.item.station),
      cutKind: entry.cutKind,
      isPassiveStove: entry.isPassiveStove,
      isPrepSauce: entry.isPrepSauce,
      ovenTempF: entry.ovenTempF,
      durationMin: entry.item.durationMin || 0,
      downstreamMin: entry.downstreamMin || 0,
      criticalPathMin: (entry.item.durationMin || 0) + (entry.downstreamMin || 0),
      unblocksCook: entry.unblocksCook,
      entries: [entry],
      depUnitIds: new Set()
    });
  });

  // Wire unit-level dependencies from entry-level dependsOn
  const unitById = new Map(units.map(u => [u.unitId, u]));
  units.forEach(unit => {
    unit.entries.forEach(entry => {
      (entry.item.dependsOn || []).forEach(depStageId => {
        const depMasterKey = `${entry.recipeId}::${depStageId}`;
        const depUnitId = entryToUnitId.get(depMasterKey);
        if (depUnitId && depUnitId !== unit.unitId) {
          unit.depUnitIds.add(depUnitId);
        }
      });
    });
  });

  // Break any accidental cross-recipe cycle caused by merging (rare safety guard)
  const visited = new Set();
  const inStack = new Set();
  const breakCycles = (uId) => {
    if (visited.has(uId)) return;
    visited.add(uId);
    inStack.add(uId);
    const u = unitById.get(uId);
    if (u) {
      for (const dId of Array.from(u.depUnitIds)) {
        if (inStack.has(dId)) {
          u.depUnitIds.delete(dId);
        } else {
          breakCycles(dId);
        }
      }
    }
    inStack.delete(uId);
  };
  units.forEach(u => breakCycles(u.unitId));

  return units;
}

/* =====================================================================
   MAIN GUIDED WAVES BUILDER
   ===================================================================== */
const DISH_STATION_RANK = {
  slow_cooker: 0,
  oven: 1,
  stove: 2,
  blend: 3,
  cut: 5,
  mix: 6
};

function getMinRemainingForUnit(unit, remainingWorkByRecipe) {
  if (!remainingWorkByRecipe) return 99;
  let minRem = 99;
  unit.entries.forEach(e => {
    const r = remainingWorkByRecipe.get(e.recipeId);
    if (typeof r === "number" && r < minRem) minRem = r;
  });
  return minRem;
}

function compareByPriority(a, b, remainingWorkByRecipe = null, wavePriority = "fastest") {
  if (wavePriority === "clear_counters") {
    const aRem = getMinRemainingForUnit(a, remainingWorkByRecipe);
    const bRem = getMinRemainingForUnit(b, remainingWorkByRecipe);
    if (aRem !== bRem) return aRem - bRem;
    if (a.durationMin !== b.durationMin) return a.durationMin - b.durationMin;
    if (a.isMergedBatch !== b.isMergedBatch) return a.isMergedBatch ? -1 : 1;
    if (b.criticalPathMin !== a.criticalPathMin) return b.criticalPathMin - a.criticalPathMin;
    return a.unitId.localeCompare(b.unitId);
  }

  if (wavePriority === "minimize_dishes") {
    if (a.isMergedBatch !== b.isMergedBatch) return a.isMergedBatch ? -1 : 1;
    const ra = Object.prototype.hasOwnProperty.call(DISH_STATION_RANK, a.station) ? DISH_STATION_RANK[a.station] : 4;
    const rb = Object.prototype.hasOwnProperty.call(DISH_STATION_RANK, b.station) ? DISH_STATION_RANK[b.station] : 4;
    if (ra !== rb) return ra - rb;
    if (a.station !== b.station) return a.station.localeCompare(b.station);
    if (a.station === "oven" && (a.ovenTempF || 0) !== (b.ovenTempF || 0)) {
      return (a.ovenTempF || 0) - (b.ovenTempF || 0);
    }
    if (b.criticalPathMin !== a.criticalPathMin) return b.criticalPathMin - a.criticalPathMin;
    if (b.durationMin !== a.durationMin) return b.durationMin - a.durationMin;
    return a.unitId.localeCompare(b.unitId);
  }

  if (a.isMergedBatch !== b.isMergedBatch) return a.isMergedBatch ? -1 : 1;
  // Favor finishing recipes that only have 1 work step left (clear counters sooner)
  if (remainingWorkByRecipe) {
    const aFinishes = a.entries.some(e => (remainingWorkByRecipe.get(e.recipeId) || 99) === 1);
    const bFinishes = b.entries.some(e => (remainingWorkByRecipe.get(e.recipeId) || 99) === 1);
    if (aFinishes !== bFinishes) return aFinishes ? -1 : 1;
  }
  if (b.criticalPathMin !== a.criticalPathMin) return b.criticalPathMin - a.criticalPathMin;
  if (b.downstreamMin !== a.downstreamMin) return b.downstreamMin - a.downstreamMin;
  if (b.durationMin !== a.durationMin) return b.durationMin - a.durationMin;
  return a.unitId.localeCompare(b.unitId);
}

function scaleManualDurations(durations, cooksCount = 1) {
  if (!Array.isArray(durations) || !durations.length) return 0;
  const sum = durations.reduce((acc, d) => acc + (Number(d) || 0), 0);
  if (cooksCount <= 1 || durations.length <= 1) return sum;
  const maxOne = Math.max(...durations.map(d => Number(d) || 0));
  return Math.max(maxOne, Math.ceil(sum / cooksCount));
}

function estimateEntriesTime(entries, cooksCount = 1) {
  if (!Array.isArray(entries) || !entries.length) {
    return { estMin: 0, nonSlowMin: 0, slowMin: 0 };
  }
  const slowEntries = entries.filter(e => e.item.station === "slow_cooker");
  const parallelCookEntries = entries.filter(e => ["stove", "oven", "blend"].includes(e.item.station));
  const manualEntries = entries.filter(e => !["slow_cooker", "stove", "oven", "blend"].includes(e.item.station));

  const cookMin = parallelCookEntries.length ? Math.max(...parallelCookEntries.map(e => e.item.durationMin || 0)) : 0;
  const manualMin = scaleManualDurations(manualEntries.map(e => e.item.durationMin || 0), cooksCount);
  const slowMin = slowEntries.length ? Math.max(...slowEntries.map(e => e.item.durationMin || 0)) : 0;
  const nonSlowMin = (cooksCount >= 2 && cookMin > 0 && manualMin > 0)
    ? Math.max(cookMin, manualMin)
    : (cookMin + manualMin);
  return {
    estMin: nonSlowMin || slowMin,
    nonSlowMin,
    slowMin
  };
}

function makeGroupCard({ id, title, subtitle = "", meta, badgeTexts = [], units = [], entries = null, totalQtyText = "", cooksCount = 1 }) {
  const flatEntries = entries || units.flatMap(u => u.entries);
  const distinctRecipes = new Set(flatEntries.map(e => e.recipeId));
  const timing = estimateEntriesTime(flatEntries, cooksCount);
  return {
    id,
    title,
    subtitle,
    meta,
    estMin: timing.estMin,
    recipeCount: distinctRecipes.size,
    totalQtyText,
    badgeTexts,
    entries: flatEntries
  };
}

export function buildBatchedKitchenPlan(batches, buildStagesFn, rawPrepRules = null) {
  const rules = normalizePrepBatchingRules(rawPrepRules);
  const maxActiveBurners = rules.activeBurners;
  const maxPassiveBurners = rules.passiveBurners;
  const maxOvenTrays = rules.ovenTrays;
  const ovenTempBandF = rules.ovenTempBandF;
  const maxSlowCookers = rules.slowCookers;
  const cooksCount = rules.cooksCount;
  const startFirstMode = rules.startFirstMode;
  const wavePriority = rules.wavePriority;
  const getCustomCap = (station) => rules.customStageCapacities?.[station] ?? rules.customApplianceDefault;

  const allEntries = [];

  batches.forEach(b => {
    const r = b.recipe;
    const srv = r.servings > 0 ? r.servings : 1;
    const mult = b.batchMult || Math.max(1, Math.ceil((b.totalSrv / srv) - 1e-6));
    const { stages } = buildStagesFn(b);
    const sched = computeStageSchedule(stages);
    const downstreamMap = computeDownstreamMetrics(sched.items);
    const ingMap = new Map((r.ingredients || []).filter(Boolean).map(i => [i.id, i]));

    sched.items.forEach(item => {
      const dm = downstreamMap.get(item.id) || { downstreamMin: 0, unblocksCook: false };
      allEntries.push({
        masterKey: `${r.id}::${item.id}`,
        recipeId: r.id,
        recipeName: r.name,
        mult,
        item,
        ingMap,
        sig: extractStageBatchSignature(item, r.ingredients),
        cutKind: item.station === "cut" ? classifyCutKind(item, ingMap) : null,
        isPassiveStove: isPassiveStoveStep(item, ingMap),
        isPrepSauce: isPrepSauceOrMarinade(item, ingMap),
        ovenTempF: item.station === "oven" ? parseOvenTempF(item.instruction) : null,
        downstreamMin: dm.downstreamMin,
        unblocksCook: dm.unblocksCook
      });
    });
  });

  const units = buildTaskUnits(allEntries);
  const portionUnits = units.filter(u => u.station === "portion_label");
  const workUnits = units.filter(u => u.station !== "portion_label");

  // Track which recipes have a slow_cooker step (they finish much later, so portion at the end)
  const slowCookerRecipeIds = new Set();
  workUnits.forEach(u => {
    if (u.station === "slow_cooker") {
      u.entries.forEach(e => slowCookerRecipeIds.add(e.recipeId));
    }
  });

  // Track work units per recipe so we know the exact wave when a recipe finishes
  const recipeWorkUnitIds = new Map();
  workUnits.forEach(u => {
    u.entries.forEach(e => {
      if (!recipeWorkUnitIds.has(e.recipeId)) recipeWorkUnitIds.set(e.recipeId, new Set());
      recipeWorkUnitIds.get(e.recipeId).add(u.unitId);
    });
  });

  const portionUnitByRecipeId = new Map();
  portionUnits.forEach(u => {
    const rid = u.entries[0]?.recipeId;
    if (rid) portionUnitByRecipeId.set(rid, u);
  });

  const scheduled = new Set();
  const portionedRecipes = new Set();

  const isReady = (u) => {
    for (const d of u.depUnitIds) {
      if (!scheduled.has(d)) return false;
    }
    return true;
  };

  const getRemainingWorkByRecipe = () => {
    const map = new Map();
    recipeWorkUnitIds.forEach((uSet, rid) => {
      let rem = 0;
      uSet.forEach(uid => { if (!scheduled.has(uid)) rem++; });
      map.set(rid, rem);
    });
    return map;
  };

  // Collect portion cards for recipes whose work steps are now 100% scheduled
  const collectNewlyFinishedPortions = ({ allowSlowCooker = false } = {}) => {
    const readyPortions = [];
    portionUnitByRecipeId.forEach((pUnit, rid) => {
      if (portionedRecipes.has(rid)) return;
      if (!allowSlowCooker && slowCookerRecipeIds.has(rid)) return;
      const reqUnits = recipeWorkUnitIds.get(rid);
      if (!reqUnits || reqUnits.size === 0) return; // 0-work-step recipes go in final wave
      let allDone = true;
      reqUnits.forEach(uid => { if (!scheduled.has(uid)) allDone = false; });
      if (allDone) {
        portionedRecipes.add(rid);
        readyPortions.push(pUnit);
      }
    });
    return readyPortions;
  };

  const makePortionGroupCard = (pUnits, id, title = "Portion & Clear Counter") => {
    const entries = pUnits.flatMap(u => u.entries);
    const totalContainers = entries.reduce((sum, e) => sum + (e.item.portionLabels?.length || 0), 0);
    return {
      card: makeGroupCard({
        id,
        title,
        subtitle: `${pUnits.length} meal${pUnits.length === 1 ? "" : "s"} finished — weigh, pack & clear pans now.`,
        meta: getPrepStageMeta("portion_label"),
        entries,
        cooksCount
      }),
      totalContainers,
      portionMin: scaleManualDurations(entries.map(e => e.item.durationMin || 0), cooksCount)
    };
  };

  const waves = [];
  let wave1NonSlowMin = 0;
  let wave1SlowCookerMin = 0;
  let wave2EstMin = 0;

  /* -----------------------------------------------------------------
     WAVE 1: START FIRST (PASSIVE / LONG NO-DEP COOKS)
     Controlled by startFirstMode ("all" | "slow_cooker_only" | "off")
     and equipment capacities (slowCookers, burners, oven trays & temp band).
     ----------------------------------------------------------------- */
  const wave1Candidates = startFirstMode === "off"
    ? []
    : workUnits.filter(u => {
        if (u.depUnitIds.size !== 0) return false;
        if (startFirstMode === "slow_cooker_only") return u.station === "slow_cooker";
        return (
          u.station === "slow_cooker" ||
          (u.station === "stove" && u.isPassiveStove) ||
          (u.station === "oven" && u.durationMin >= 15)
        );
      }).sort((a, b) => compareByPriority(a, b, null, wavePriority));

  const wave1Picked = [];
  let w1SlowCookers = 0;
  let w1PassiveBurners = 0;
  const w1MaxStove = Math.max(1, Math.max(maxPassiveBurners, maxActiveBurners));
  let w1OvenTemp = null;
  let w1OvenTrays = 0;

  wave1Candidates.forEach(u => {
    if (u.station === "slow_cooker") {
      if (w1SlowCookers < maxSlowCookers) {
        wave1Picked.push(u);
        w1SlowCookers++;
      }
    } else if (u.station === "stove") {
      if (w1PassiveBurners < w1MaxStove) {
        wave1Picked.push(u);
        w1PassiveBurners++;
      }
    } else if (u.station === "oven") {
      const tempOk = w1OvenTemp === null || u.ovenTempF === null || Math.abs(u.ovenTempF - w1OvenTemp) <= ovenTempBandF;
      if (tempOk && w1OvenTrays < maxOvenTrays) {
        if (w1OvenTemp === null && u.ovenTempF !== null) w1OvenTemp = u.ovenTempF;
        wave1Picked.push(u);
        w1OvenTrays++;
      }
    }
  });

  if (wave1Picked.length) {
    wave1Picked.forEach(u => scheduled.add(u.unitId));
    const groups = buildWaveGroups(wave1Picked, "w1", { ovenTempF: w1OvenTemp, cooksCount });
    const badges = [];
    if (w1PassiveBurners > 0) badges.push(`🔥 ${w1PassiveBurners} passive burner${w1PassiveBurners === 1 ? "" : "s"}`);
    if (w1OvenTrays > 0) badges.push(`♨️ Oven${w1OvenTemp ? ` ${w1OvenTemp}°F` : ""}`);
    if (w1SlowCookers > 0) badges.push(`🍲 ${w1SlowCookers} Slow Cooker${w1SlowCookers === 1 ? "" : "s"}`);

    const nonSlow = wave1Picked.filter(u => u.station !== "slow_cooker");
    const slowOnly = wave1Picked.filter(u => u.station === "slow_cooker");
    wave1NonSlowMin = nonSlow.length ? Math.max(...nonSlow.map(u => u.durationMin)) : 0;
    wave1SlowCookerMin = slowOnly.length ? Math.max(...slowOnly.map(u => u.durationMin)) : 0;

    waves.push({
      id: "wave_start_first",
      phaseTitle: "Start First — Passive & Long Cooks",
      subtitle: "Kick these off first so they cook in the background while you prep.",
      badges,
      estMin: wave1NonSlowMin || wave1SlowCookerMin,
      isPassiveWave: true,
      groups
    });
  }

  /* -----------------------------------------------------------------
     WAVE 2: PREP & CUTTING BOARD (HYGIENE + BLOCKER ORDER)
     1. Cut: Produce & Clean Board (sorted by priority rule)
     2. Cut: Raw Proteins (all Meat & Poultry together before washing board)
     3. Prep Sauces, Marinades & Blender steps ready before cooking
     4. Portion any no-cook / Wave-1-only meals that are now finished
     ----------------------------------------------------------------- */
  const readyForPrep = workUnits.filter(u => !scheduled.has(u.unitId) && isReady(u));
  const prepRemByRecipe = getRemainingWorkByRecipe();
  const produceCuts = readyForPrep.filter(u => u.station === "cut" && u.cutKind !== "protein").sort((a, b) => compareByPriority(a, b, prepRemByRecipe, wavePriority));
  const proteinCuts = readyForPrep.filter(u => u.station === "cut" && u.cutKind === "protein").sort((a, b) => compareByPriority(a, b, prepRemByRecipe, wavePriority));
  const prepMixes = readyForPrep.filter(u => (u.station === "mix" || u.station === "blend") && (u.isPrepSauce || u.unblocksCook)).sort((a, b) => compareByPriority(a, b, prepRemByRecipe, wavePriority));

  const wave2Picked = [...produceCuts, ...proteinCuts, ...prepMixes];
  if (wave2Picked.length) {
    wave2Picked.forEach(u => scheduled.add(u.unitId));
    const groups = [];

    if (produceCuts.length) {
      const entries = produceCuts.flatMap(u => u.entries);
      const sharedTotals = summarizeSharedFoodTotals(entries);
      groups.push(makeGroupCard({
        id: "w2_cut_produce",
        title: "Cut: Produce & Clean Board",
        subtitle: "Chop all veggies & aromatics first while the board is clean (cooking blockers first).",
        meta: getPrepStageMeta("cut"),
        totalQtyText: sharedTotals,
        entries,
        cooksCount
      }));
    }

    if (proteinCuts.length) {
      const entries = proteinCuts.flatMap(u => u.entries);
      const sharedTotals = summarizeSharedFoodTotals(entries);
      groups.push(makeGroupCard({
        id: "w2_cut_protein",
        title: "Cut: Raw Proteins",
        subtitle: "Trim & cut all meat/poultry together, then wash board, knife & hands once.",
        meta: { key: "cut_protein", label: "Raw Protein", icon: "🥩", color: "#e11d48", bg: "#ffe4e6", text: "#9f1239" },
        totalQtyText: sharedTotals,
        entries,
        cooksCount
      }));
    }

    const prepBlends = prepMixes.filter(u => u.station === "blend");
    const prepSauces = prepMixes.filter(u => u.station === "mix");

    if (prepBlends.length) {
      groups.push(makeGroupCard({
        id: "w2_prep_blend",
        title: prepBlends.length > 1 ? "Blender — Use & Wash Once" : "Prep Blend",
        subtitle: prepBlends.length > 1 ? "Run blender steps back-to-back (mild before spicy/garlicky)." : "",
        meta: getPrepStageMeta("blend"),
        units: prepBlends,
        cooksCount
      }));
    }

    if (prepSauces.length) {
      groups.push(makeGroupCard({
        id: "w2_prep_mix",
        title: "Marinades, Rubs & Prep Sauces",
        subtitle: "Measure oils, spices & marinades together before cooking.",
        meta: getPrepStageMeta("mix"),
        units: prepSauces,
        cooksCount
      }));
    }

    const prepBadges = [];
    if (produceCuts.length) prepBadges.push(`🔪 ${produceCuts.length} produce`);
    if (proteinCuts.length) prepBadges.push(`🥩 ${proteinCuts.length} protein`);
    if (prepMixes.length) prepBadges.push(`🥣 ${prepMixes.length} sauce/mix`);
    if (cooksCount >= 2) prepBadges.push("👥 2 cooks");

    // Portion any no-cook (or Wave-1-only non-slow-cooker) meals now finished
    let portionExtraMin = 0;
    const finishedAfterPrep = collectNewlyFinishedPortions({ allowSlowCooker: false });
    if (finishedAfterPrep.length) {
      const p = makePortionGroupCard(finishedAfterPrep, "w2_portion_clear");
      groups.push(p.card);
      portionExtraMin = p.portionMin;
      prepBadges.push(`🏷️ Clear ${finishedAfterPrep.length} meal${finishedAfterPrep.length === 1 ? "" : "s"}`);
    }

    wave2EstMin = scaleManualDurations(wave2Picked.map(u => u.durationMin), cooksCount) + portionExtraMin;

    waves.push({
      id: "wave_prep",
      phaseTitle: "Cutting Board & Active Prep",
      subtitle: cooksCount >= 2
        ? "Split produce, proteins & sauces across 2 cooks before firing up the stove."
        : "Produce before raw proteins, prioritizing steps that unblock cooking.",
      badges: prepBadges,
      estMin: wave2EstMin,
      groups
    });
  } else if (wave1Picked.length) {
    // If there was no Wave 2 prep, check if any Wave 1 non-slow-cooker meals are ready to portion
    const finishedW1 = collectNewlyFinishedPortions({ allowSlowCooker: false });
    if (finishedW1.length) {
      const p = makePortionGroupCard(finishedW1, "w1_portion_clear");
      waves[waves.length - 1].groups.push(p.card);
      waves[waves.length - 1].badges.push(`🏷️ Clear ${finishedW1.length} meal${finishedW1.length === 1 ? "" : "s"}`);
      wave1NonSlowMin += p.portionMin;
      waves[waves.length - 1].estMin = wave1NonSlowMin || wave1SlowCookerMin;
    }
  }

  /* -----------------------------------------------------------------
     WAVE 3+: COOKING ROUNDS (EQUIPMENT-CONSTRAINED)
     Respects activeBurners, passiveBurners, ovenTrays, ovenTempBandF,
     slowCookers, and per-custom-stage capacities.
     As each meal finishes, portion it at the end of that round to clear pans!
     ----------------------------------------------------------------- */
  let cookRoundNum = 0;
  let cookRoundsTotalMin = 0;
  const maxSafetyRounds = workUnits.length + 5;

  while (scheduled.size < workUnits.length && cookRoundNum < maxSafetyRounds) {
    const remByRecipe = getRemainingWorkByRecipe();
    let ready = workUnits.filter(u => !scheduled.has(u.unitId) && isReady(u)).sort((a, b) => compareByPriority(a, b, remByRecipe, wavePriority));
    if (!ready.length) {
      ready = workUnits.filter(u => !scheduled.has(u.unitId)).sort((a, b) => compareByPriority(a, b, remByRecipe, wavePriority));
    }

    cookRoundNum++;
    const roundPicked = [];
    let activeBurners = 0;
    let passiveBurners = 0;
    let ovenTempF = null;
    let ovenTrays = 0;
    let roundSlowCookers = 0;
    const customCounts = new Map();

    for (const u of ready) {
      if (u.station === "stove") {
        if (u.isPassiveStove) {
          if (passiveBurners < maxPassiveBurners) {
            roundPicked.push(u);
            passiveBurners++;
          } else if (activeBurners < maxActiveBurners) {
            roundPicked.push(u);
            activeBurners++;
          }
        } else {
          if (activeBurners < maxActiveBurners) {
            roundPicked.push(u);
            activeBurners++;
          }
        }
      } else if (u.station === "oven") {
        const tempOk = ovenTempF === null || u.ovenTempF === null || Math.abs(u.ovenTempF - ovenTempF) <= ovenTempBandF;
        if (tempOk && ovenTrays < maxOvenTrays) {
          if (ovenTempF === null && u.ovenTempF !== null) ovenTempF = u.ovenTempF;
          roundPicked.push(u);
          ovenTrays++;
        }
      } else if (u.station === "slow_cooker") {
        if (roundSlowCookers < maxSlowCookers) {
          roundPicked.push(u);
          roundSlowCookers++;
        }
      } else if (u.station === "blend" || u.station === "mix" || u.station === "cut") {
        roundPicked.push(u);
      } else {
        const cnt = customCounts.get(u.station) || 0;
        const cap = getCustomCap(u.station);
        if (cnt < cap) {
          roundPicked.push(u);
          customCounts.set(u.station, cnt + 1);
        }
      }
    }

    if (!roundPicked.length && ready.length) {
      roundPicked.push(ready[0]);
    }

    roundPicked.forEach(u => scheduled.add(u.unitId));
    const hasCook = roundPicked.some(u => COOKING_STATIONS.has(u.station));
    const badges = [];
    if (activeBurners > 0) badges.push(`🔥 ${activeBurners}/${maxActiveBurners} active burner${activeBurners === 1 ? "" : "s"}`);
    if (passiveBurners > 0) badges.push(`🫧 +${passiveBurners} simmer`);
    if (ovenTrays > 0) badges.push(`♨️ Oven${ovenTempF ? ` ${ovenTempF}°F` : ""} (${ovenTrays} tray${ovenTrays === 1 ? "" : "s"})`);
    if (roundSlowCookers > 0) badges.push(`🍲 ${roundSlowCookers} Slow Cooker${roundSlowCookers === 1 ? "" : "s"}`);
    if (roundPicked.some(u => u.station === "blend")) badges.push("🌀 Blender");

    const groups = buildWaveGroups(roundPicked, `cook_${cookRoundNum}`, { ovenTempF, cooksCount });

    // Portion & clear any meals that just finished in this round!
    let roundPortionMin = 0;
    const finishedNow = collectNewlyFinishedPortions({ allowSlowCooker: false });
    if (finishedNow.length) {
      const p = makePortionGroupCard(finishedNow, `cook_${cookRoundNum}_portion_clear`);
      groups.push(p.card);
      roundPortionMin = p.portionMin;
      badges.push(`🏷️ Portion ${finishedNow.length} meal${finishedNow.length === 1 ? "" : "s"}`);
    }

    const roundTiming = estimateEntriesTime(roundPicked.flatMap(u => u.entries), cooksCount);
    const cookMin = roundTiming.nonSlowMin;
    if (roundTiming.slowMin > wave1SlowCookerMin) wave1SlowCookerMin = roundTiming.slowMin;
    const roundEstMin = (cooksCount >= 2 && cookMin > 0 && roundPortionMin > 0)
      ? Math.max(cookMin, roundPortionMin)
      : (cookMin + roundPortionMin);
    cookRoundsTotalMin += roundEstMin;

    waves.push({
      id: `wave_cook_${cookRoundNum}`,
      phaseTitle: hasCook ? `Cook Round ${cookRoundNum}` : `Finish & Assembly`,
      subtitle: hasCook
        ? (finishedNow.length
          ? `Max ${maxActiveBurners} active burner${maxActiveBurners === 1 ? "" : "s"} — portion finished meals at the end of this round to clear pans.`
          : (cookRoundNum === 1
            ? `Uses at most ${maxActiveBurners} active burner${maxActiveBurners === 1 ? "" : "s"} so everything stays easy to watch.`
            : "Start once burners or oven space free up from the previous round."))
        : "Final mixing, blending, or slicing, then pack finished meals.",
      badges,
      estMin: roundEstMin,
      groups
    });
  }

  /* -----------------------------------------------------------------
     FINAL WAVE: REMAINING PORTION & LABEL (SLOW COOKER / 0-STEP MEALS)
     ----------------------------------------------------------------- */
  const remainingPortions = portionUnits.filter(u => !portionedRecipes.has(u.entries[0]?.recipeId));
  let finalWaveMin = 0;

  if (remainingPortions.length) {
    const hasSlow = remainingPortions.some(u => slowCookerRecipeIds.has(u.entries[0]?.recipeId));
    const p = makePortionGroupCard(
      remainingPortions,
      "w_final_portion",
      hasSlow ? "When Slow Cooker Finishes — Portion & Label" : "Final Portion & Label"
    );
    finalWaveMin = p.portionMin;
    waves.push({
      id: "wave_portion",
      phaseTitle: hasSlow ? "When Slow Cooker Finishes" : "Final Portion & Label",
      subtitle: hasSlow
        ? "Pack slow-cooker meals once they finish cooking."
        : "Pack remaining containers.",
      badges: p.totalContainers > 0 ? [`🏷️ ${p.totalContainers} container${p.totalContainers === 1 ? "" : "s"}`] : [],
      estMin: finalWaveMin,
      groups: [p.card]
    });
  }

  // Total predicted kitchen time:
  // Wave 1 non-slow-cooker passive cooks overlap with Wave 2 active prep.
  const prepAndStartMin = Math.max(wave1NonSlowMin, wave2EstMin);
  const totalKitchenMin = prepAndStartMin + cookRoundsTotalMin + finalWaveMin;
  const sequentialSumMin = allEntries.reduce((sum, e) => sum + (e.item.durationMin || 0), 0);
  const nonSlowSequentialMin = allEntries
    .filter(e => e.item.station !== "slow_cooker")
    .reduce((sum, e) => sum + (e.item.durationMin || 0), 0);
  const timeSavedMin = Math.max(0, nonSlowSequentialMin - totalKitchenMin);

  const numberedWaves = waves.map((w, idx) => ({
    ...w,
    waveNum: idx + 1,
    totalWaves: waves.length
  }));

  return {
    waves: numberedWaves,
    summary: {
      totalKitchenMin,
      slowCookerMin: wave1SlowCookerMin,
      sequentialSumMin,
      timeSavedMin,
      waveCount: numberedWaves.length,
      totalSteps: allEntries.length,
      recipeCount: batches.length,
      cooksCount
    }
  };
}

export function buildBatchedKitchenWaves(batches, buildStagesFn, rawPrepRules = null) {
  return buildBatchedKitchenPlan(batches, buildStagesFn, rawPrepRules).waves;
}

const RAW_PROTEIN_META = {
  key: "cut_protein",
  label: "Raw Protein",
  icon: "🥩",
  color: "#e11d48",
  bg: "#ffe4e6",
  text: "#9f1239"
};

export function getBatchSectionMeta(stationKey) {
  if (stationKey === "cut_protein") return RAW_PROTEIN_META;
  return getPrepStageMeta(stationKey || "mix");
}

export function serializeWavesToCustomLayout(waves) {
  return {
    waves: (Array.isArray(waves) ? waves : []).map((w, wIdx) => ({
      id: String(w.id || `wave_${wIdx + 1}`),
      sections: (Array.isArray(w.groups) ? w.groups : []).map((g, gIdx) => ({
        id: String(g.id || `sec_${wIdx + 1}_${gIdx + 1}`),
        stationKey: String(g.meta?.key || g.entries?.[0]?.item?.station || "mix"),
        entryKeys: (Array.isArray(g.entries) ? g.entries : []).map(e => e.masterKey).filter(Boolean)
      }))
    }))
  };
}

function computeCustomSectionQtyText(entries) {
  if (!entries.length) return "";
  const distinctRecipes = new Set(entries.map(e => e.recipeId));
  if (distinctRecipes.size < 2) return "";
  const firstKey = entries[0]?.sig?.batchKey;
  if (firstKey && entries.every(e => e.sig?.batchKey === firstKey)) {
    return summarizeBatchQuantities(entries);
  }
  return summarizeSharedFoodTotals(entries);
}

function estimateCustomWaveTime(entries, cooksCount = 1) {
  return estimateEntriesTime(entries, cooksCount);
}

export function resolveBatchedKitchenPlan(batches, buildStagesFn, customLayout = null, rawPrepRules = null) {
  const rules = normalizePrepBatchingRules(rawPrepRules);
  const cooksCount = rules.cooksCount;
  const autoPlan = buildBatchedKitchenPlan(batches, buildStagesFn, rules);
  if (!customLayout || !Array.isArray(customLayout.waves) || !customLayout.waves.length) {
    return { ...autoPlan, isCustom: false };
  }

  const allEntries = autoPlan.waves.flatMap(w => w.groups.flatMap(g => g.entries));
  const entryByKey = new Map(allEntries.map(e => [e.masterKey, e]));
  const placedKeys = new Set();

  const resolvedWaves = customLayout.waves.map((cw, wIdx) => {
    const rawSections = Array.isArray(cw?.sections) ? cw.sections : [];
    const groups = rawSections.map((cs, sIdx) => {
      const entries = [];
      (Array.isArray(cs?.entryKeys) ? cs.entryKeys : []).forEach(k => {
        if (!placedKeys.has(k) && entryByKey.has(k)) {
          placedKeys.add(k);
          entries.push(entryByKey.get(k));
        }
      });
      const stationKey = cs?.stationKey || entries[0]?.item?.station || "mix";
      const meta = getBatchSectionMeta(stationKey);
      const distinctRecipes = new Set(entries.map(e => e.recipeId));
      const timing = estimateEntriesTime(entries, cooksCount);
      return {
        id: String(cs?.id || `sec_${wIdx + 1}_${sIdx + 1}`),
        title: meta.label,
        subtitle: "",
        meta,
        estMin: timing.estMin,
        recipeCount: distinctRecipes.size,
        totalQtyText: computeCustomSectionQtyText(entries),
        badgeTexts: [],
        entries
      };
    });

    return {
      id: String(cw?.id || `wave_${wIdx + 1}`),
      phaseTitle: "",
      subtitle: "",
      badges: [],
      groups
    };
  });

  // Append any newly added meal steps not yet in the custom layout so nothing is lost
  const unplaced = allEntries.filter(e => !placedKeys.has(e.masterKey));
  if (unplaced.length) {
    let targetWave = resolvedWaves[resolvedWaves.length - 1];
    if (!targetWave) {
      targetWave = { id: `wave_${Date.now()}`, phaseTitle: "", subtitle: "", badges: [], groups: [] };
      resolvedWaves.push(targetWave);
    }
    const byStation = new Map();
    unplaced.forEach(e => {
      const st = e.item.station || "mix";
      if (!byStation.has(st)) byStation.set(st, []);
      byStation.get(st).push(e);
    });
    byStation.forEach((entries, st) => {
      const existingGroup = targetWave.groups.find(g => g.meta?.key === st);
      if (existingGroup) {
        existingGroup.entries.push(...entries);
        existingGroup.estMin = estimateEntriesTime(existingGroup.entries, cooksCount).estMin;
        existingGroup.recipeCount = new Set(existingGroup.entries.map(e => e.recipeId)).size;
        existingGroup.totalQtyText = computeCustomSectionQtyText(existingGroup.entries);
      } else {
        const meta = getBatchSectionMeta(st);
        targetWave.groups.push({
          id: `sec_auto_${st}_${Date.now()}`,
          title: meta.label,
          subtitle: "",
          meta,
          estMin: estimateEntriesTime(entries, cooksCount).estMin,
          recipeCount: new Set(entries.map(e => e.recipeId)).size,
          totalQtyText: computeCustomSectionQtyText(entries),
          badgeTexts: [],
          entries
        });
      }
    });
  }

  let totalKitchenMin = 0;
  let slowCookerMin = 0;
  const numberedWaves = resolvedWaves.map((w, idx) => {
    const waveEntries = w.groups.flatMap(g => g.entries);
    const t = estimateCustomWaveTime(waveEntries, cooksCount);
    totalKitchenMin += t.nonSlowMin;
    if (t.slowMin > slowCookerMin) slowCookerMin = t.slowMin;
    return {
      ...w,
      waveNum: idx + 1,
      totalWaves: resolvedWaves.length,
      estMin: t.estMin
    };
  });

  const sequentialSumMin = allEntries.reduce((sum, e) => sum + (e.item.durationMin || 0), 0);
  const nonSlowSequentialMin = allEntries
    .filter(e => e.item.station !== "slow_cooker")
    .reduce((sum, e) => sum + (e.item.durationMin || 0), 0);
  const timeSavedMin = Math.max(0, nonSlowSequentialMin - totalKitchenMin);

  return {
    waves: numberedWaves,
    summary: {
      totalKitchenMin,
      slowCookerMin,
      sequentialSumMin,
      timeSavedMin,
      waveCount: numberedWaves.length,
      totalSteps: allEntries.length,
      recipeCount: batches.length,
      cooksCount
    },
    isCustom: true
  };
}

/* =====================================================================
   GROUP UNITS INSIDE A COOKING / START-FIRST WAVE INTO CLEAN CARDS
   ===================================================================== */
function buildWaveGroups(units, prefix, { ovenTempF = null, cooksCount = 1 } = {}) {
  const groups = [];
  const used = new Set();

  // 1. Merged cross-recipe batches get their own highlighted cards first
  units.filter(u => u.isMergedBatch).forEach((u, idx) => {
    used.add(u.unitId);
    groups.push(makeGroupCard({
      id: `${prefix}_batch_${idx}`,
      title: u.batchLabel,
      subtitle: u.station === "stove"
        ? (u.isPassiveStove ? "Shared batch · 1 passive burner" : "Shared batch · 1 active burner")
        : (u.station === "oven" ? `Shared batch · 1 oven tray${u.ovenTempF ? ` (${u.ovenTempF}°F)` : ""}` : "Shared across recipes"),
      meta: u.meta,
      totalQtyText: u.totalQtyText,
      units: [u],
      cooksCount
    }));
  });

  const remaining = units.filter(u => !used.has(u.unitId));

  // 2. Group remaining by station
  const byStation = new Map();
  remaining.forEach(u => {
    if (!byStation.has(u.station)) byStation.set(u.station, []);
    byStation.get(u.station).push(u);
  });

  const stationOrder = ["slow_cooker", "oven", "stove", "blend", "cut", "mix"];
  const orderedStations = [
    ...stationOrder.filter(st => byStation.has(st)),
    ...Array.from(byStation.keys()).filter(st => !stationOrder.includes(st))
  ];

  orderedStations.forEach(st => {
    const stUnits = byStation.get(st);
    const meta = getPrepStageMeta(st);

    if (st === "oven") {
      const tempLabel = ovenTempF ? ` (${ovenTempF}°F)` : "";
      groups.push(makeGroupCard({
        id: `${prefix}_oven`,
        title: `Oven${tempLabel}`,
        subtitle: stUnits.length > 1 ? "Roast/bake together on one preheat." : "",
        meta,
        units: stUnits,
        cooksCount
      }));
    } else if (st === "stove") {
      const activeCount = stUnits.filter(u => !u.isPassiveStove).length;
      const passiveCount = stUnits.length - activeCount;
      let title = "Stove";
      if (activeCount > 0 && passiveCount > 0) title = `Stove (${activeCount} Active + ${passiveCount} Simmer)`;
      else if (activeCount > 0) title = `Stove (${activeCount} Active Burner${activeCount === 1 ? "" : "s"})`;
      else if (passiveCount > 0) title = `Stove (${passiveCount} Passive Simmer)`;
      groups.push(makeGroupCard({
        id: `${prefix}_stove`,
        title,
        meta,
        units: stUnits,
        cooksCount
      }));
    } else if (st === "blend") {
      groups.push(makeGroupCard({
        id: `${prefix}_blend`,
        title: stUnits.length > 1 ? "Blender — Use & Wash Once" : "Blender",
        meta,
        units: stUnits,
        cooksCount
      }));
    } else if (st === "slow_cooker") {
      groups.push(makeGroupCard({
        id: `${prefix}_slow_cooker`,
        title: "Slow Cooker",
        meta,
        units: stUnits,
        cooksCount
      }));
    } else if (st === "cut") {
      groups.push(makeGroupCard({
        id: `${prefix}_cut`,
        title: "Post-Cook Slicing & Prep",
        meta,
        units: stUnits,
        cooksCount
      }));
    } else if (st === "mix") {
      groups.push(makeGroupCard({
        id: `${prefix}_mix`,
        title: "Mix & Toss",
        meta,
        units: stUnits,
        cooksCount
      }));
    } else {
      groups.push(makeGroupCard({
        id: `${prefix}_${st}`,
        title: meta.label,
        meta,
        units: stUnits,
        cooksCount
      }));
    }
  });

  return groups;
}
