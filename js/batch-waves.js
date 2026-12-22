import { GROCERY_FILLER_WORDS } from "./config.js";
import { computeStageSchedule, formatDurationMin, getPrepStageMeta } from "./stages.js";

/* =====================================================================
   GUIDED KITCHEN WAVES — BATCHING & RESOURCE-CONSTRAINED SCHEDULER
   - Wave 1: Start First (no-dep passive / long cooks: slow cooker, rice, etc.)
   - Wave 2: Cutting Board & Prep (Produce -> Raw Proteins -> Marinades/Sauces)
   - Wave 3+: Cooking Rounds (max 2 active burners + 1 passive burner,
              oven grouped by temp band, shared equipment grouped)
   - Final Wave: Weigh, Portion & Label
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
function compareByPriority(a, b) {
  if (a.isMergedBatch !== b.isMergedBatch) return a.isMergedBatch ? -1 : 1;
  if (b.criticalPathMin !== a.criticalPathMin) return b.criticalPathMin - a.criticalPathMin;
  if (b.downstreamMin !== a.downstreamMin) return b.downstreamMin - a.downstreamMin;
  if (b.durationMin !== a.durationMin) return b.durationMin - a.durationMin;
  return a.unitId.localeCompare(b.unitId);
}

function makeGroupCard({ id, title, subtitle = "", meta, badgeTexts = [], units = [], entries = null, totalQtyText = "" }) {
  const flatEntries = entries || units.flatMap(u => u.entries);
  const distinctRecipes = new Set(flatEntries.map(e => e.recipeId));
  return {
    id,
    title,
    subtitle,
    meta,
    recipeCount: distinctRecipes.size,
    totalQtyText,
    badgeTexts,
    entries: flatEntries
  };
}

export function buildBatchedKitchenWaves(batches, buildStagesFn) {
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

  const scheduled = new Set();
  const isReady = (u) => {
    for (const d of u.depUnitIds) {
      if (!scheduled.has(d)) return false;
    }
    return true;
  };

  const waves = [];

  /* -----------------------------------------------------------------
     WAVE 1: START FIRST (PASSIVE / LONG NO-DEP COOKS)
     Kick off slow cooker, simmering grains/rice, and long no-dep roasts
     so they run in the background while you chop.
     ----------------------------------------------------------------- */
  const wave1Candidates = workUnits.filter(u =>
    u.depUnitIds.size === 0 && (
      u.station === "slow_cooker" ||
      (u.station === "stove" && u.isPassiveStove) ||
      (u.station === "oven" && u.durationMin >= 15)
    )
  ).sort(compareByPriority);

  const wave1Picked = [];
  let w1PassiveBurners = 0;
  let w1OvenTemp = null;
  let w1OvenTrays = 0;

  wave1Candidates.forEach(u => {
    if (u.station === "slow_cooker") {
      wave1Picked.push(u);
    } else if (u.station === "stove") {
      if (w1PassiveBurners < MAX_ACTIVE_BURNERS) {
        wave1Picked.push(u);
        w1PassiveBurners++;
      }
    } else if (u.station === "oven") {
      const tempOk = w1OvenTemp === null || u.ovenTempF === null || Math.abs(u.ovenTempF - w1OvenTemp) <= OVEN_TEMP_BAND_F;
      if (tempOk && w1OvenTrays < MAX_OVEN_TRAYS) {
        if (w1OvenTemp === null && u.ovenTempF !== null) w1OvenTemp = u.ovenTempF;
        wave1Picked.push(u);
        w1OvenTrays++;
      }
    }
  });

  if (wave1Picked.length) {
    wave1Picked.forEach(u => scheduled.add(u.unitId));
    const groups = buildWaveGroups(wave1Picked, "w1", { ovenTempF: w1OvenTemp });
    const badges = [];
    if (w1PassiveBurners > 0) badges.push(`🔥 ${w1PassiveBurners} passive burner${w1PassiveBurners === 1 ? "" : "s"}`);
    if (w1OvenTrays > 0) badges.push(`♨️ Oven${w1OvenTemp ? ` ${w1OvenTemp}°F` : ""}`);
    if (wave1Picked.some(u => u.station === "slow_cooker")) badges.push("🍲 Slow Cooker");

    waves.push({
      id: "wave_start_first",
      phaseTitle: "Start First — Passive & Long Cooks",
      subtitle: "Kick these off first so they cook in the background while you prep.",
      badges,
      estMin: Math.max(...wave1Picked.map(u => u.durationMin), 0),
      groups
    });
  }

  /* -----------------------------------------------------------------
     WAVE 2: PREP & CUTTING BOARD (HYGIENE + BLOCKER ORDER)
     1. Cut: Produce & Clean Board (sorted by downstream cooking time)
     2. Cut: Raw Proteins (all Meat & Poultry together before washing board)
     3. Prep Sauces, Marinades & Blender steps ready before cooking
     ----------------------------------------------------------------- */
  const readyForPrep = workUnits.filter(u => !scheduled.has(u.unitId) && isReady(u));
  const produceCuts = readyForPrep.filter(u => u.station === "cut" && u.cutKind !== "protein").sort(compareByPriority);
  const proteinCuts = readyForPrep.filter(u => u.station === "cut" && u.cutKind === "protein").sort(compareByPriority);
  const prepMixes = readyForPrep.filter(u => (u.station === "mix" || u.station === "blend") && (u.isPrepSauce || u.unblocksCook)).sort(compareByPriority);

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
        entries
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
        entries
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
        units: prepBlends
      }));
    }

    if (prepSauces.length) {
      groups.push(makeGroupCard({
        id: "w2_prep_mix",
        title: "Marinades, Rubs & Prep Sauces",
        subtitle: "Measure oils, spices & marinades together before cooking.",
        meta: getPrepStageMeta("mix"),
        units: prepSauces
      }));
    }

    const prepBadges = [];
    if (produceCuts.length) prepBadges.push(`🔪 ${produceCuts.length} produce`);
    if (proteinCuts.length) prepBadges.push(`🥩 ${proteinCuts.length} protein`);
    if (prepMixes.length) prepBadges.push(`🥣 ${prepMixes.length} sauce/mix`);

    waves.push({
      id: "wave_prep",
      phaseTitle: "Cutting Board & Active Prep",
      subtitle: "Produce before raw proteins, prioritizing steps that unblock cooking.",
      badges: prepBadges,
      estMin: wave2Picked.reduce((sum, u) => sum + u.durationMin, 0),
      groups
    });
  }

  /* -----------------------------------------------------------------
     WAVE 3+: COOKING ROUNDS (BURNER & OVEN CONSTRAINED)
     Max 2 active burners (+ 1 passive burner), 1 oven temp band (<=2 trays)
     ----------------------------------------------------------------- */
  let cookRoundNum = 0;
  const maxSafetyRounds = workUnits.length + 5;

  while (scheduled.size < workUnits.length && cookRoundNum < maxSafetyRounds) {
    let ready = workUnits.filter(u => !scheduled.has(u.unitId) && isReady(u)).sort(compareByPriority);
    if (!ready.length) {
      // Fallback: if anything remains unready due to odd data, pick remaining unscheduled
      ready = workUnits.filter(u => !scheduled.has(u.unitId)).sort(compareByPriority);
    }

    cookRoundNum++;
    const roundPicked = [];
    let activeBurners = 0;
    let passiveBurners = 0;
    let ovenTempF = null;
    let ovenTrays = 0;
    const customCounts = new Map();

    for (const u of ready) {
      if (u.station === "stove") {
        if (u.isPassiveStove) {
          if (passiveBurners < MAX_PASSIVE_BURNERS) {
            roundPicked.push(u);
            passiveBurners++;
          } else if (activeBurners < MAX_ACTIVE_BURNERS) {
            roundPicked.push(u);
            activeBurners++;
          }
        } else {
          if (activeBurners < MAX_ACTIVE_BURNERS) {
            roundPicked.push(u);
            activeBurners++;
          }
        }
      } else if (u.station === "oven") {
        const tempOk = ovenTempF === null || u.ovenTempF === null || Math.abs(u.ovenTempF - ovenTempF) <= OVEN_TEMP_BAND_F;
        if (tempOk && ovenTrays < MAX_OVEN_TRAYS) {
          if (ovenTempF === null && u.ovenTempF !== null) ovenTempF = u.ovenTempF;
          roundPicked.push(u);
          ovenTrays++;
        }
      } else if (u.station === "slow_cooker" || u.station === "blend" || u.station === "mix" || u.station === "cut") {
        roundPicked.push(u);
      } else {
        const cnt = customCounts.get(u.station) || 0;
        if (cnt < 2) {
          roundPicked.push(u);
          customCounts.set(u.station, cnt + 1);
        }
      }
    }

    // Guarantee forward progress
    if (!roundPicked.length && ready.length) {
      roundPicked.push(ready[0]);
    }

    roundPicked.forEach(u => scheduled.add(u.unitId));
    const hasCook = roundPicked.some(u => COOKING_STATIONS.has(u.station));
    const badges = [];
    if (activeBurners > 0) badges.push(`🔥 ${activeBurners}/${MAX_ACTIVE_BURNERS} active burner${activeBurners === 1 ? "" : "s"}`);
    if (passiveBurners > 0) badges.push(`🫧 +${passiveBurners} simmer`);
    if (ovenTrays > 0) badges.push(`♨️ Oven${ovenTempF ? ` ${ovenTempF}°F` : ""} (${ovenTrays} tray${ovenTrays === 1 ? "" : "s"})`);
    if (roundPicked.some(u => u.station === "blend")) badges.push("🌀 Blender");

    const groups = buildWaveGroups(roundPicked, `cook_${cookRoundNum}`, { ovenTempF });

    waves.push({
      id: `wave_cook_${cookRoundNum}`,
      phaseTitle: hasCook ? `Cook Round ${cookRoundNum}` : `Finish & Assembly`,
      subtitle: hasCook
        ? (cookRoundNum === 1
          ? "Uses at most 2 active burners so everything stays easy to watch."
          : "Start once burners or oven space free up from the previous round.")
        : "Final mixing, blending, or slicing before portioning.",
      badges,
      estMin: Math.max(...roundPicked.map(u => u.durationMin), 0),
      groups
    });
  }

  /* -----------------------------------------------------------------
     FINAL WAVE: WEIGH, PORTION & LABEL
     ----------------------------------------------------------------- */
  if (portionUnits.length) {
    const entries = portionUnits.flatMap(u => u.entries);
    const totalContainers = entries.reduce((sum, e) => sum + (e.item.portionLabels?.length || 0), 0);
    waves.push({
      id: "wave_portion",
      phaseTitle: "Weigh, Portion & Label",
      subtitle: "Bring out the food scale, containers & labels once and pack everything.",
      badges: totalContainers > 0 ? [`🏷️ ${totalContainers} container${totalContainers === 1 ? "" : "s"}`] : [],
      estMin: entries.reduce((sum, e) => sum + (e.item.durationMin || 0), 0),
      groups: [
        makeGroupCard({
          id: "w_final_portion",
          title: "Scale & Container Station",
          meta: getPrepStageMeta("portion_label"),
          entries
        })
      ]
    });
  }

  // Assign sequential Wave 1..N numbering
  return waves.map((w, idx) => ({
    ...w,
    waveNum: idx + 1,
    totalWaves: waves.length
  }));
}

/* =====================================================================
   GROUP UNITS INSIDE A COOKING / START-FIRST WAVE INTO CLEAN CARDS
   ===================================================================== */
function buildWaveGroups(units, prefix, { ovenTempF = null } = {}) {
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
      units: [u]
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
        units: stUnits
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
        units: stUnits
      }));
    } else if (st === "blend") {
      groups.push(makeGroupCard({
        id: `${prefix}_blend`,
        title: stUnits.length > 1 ? "Blender — Use & Wash Once" : "Blender",
        meta,
        units: stUnits
      }));
    } else if (st === "slow_cooker") {
      groups.push(makeGroupCard({
        id: `${prefix}_slow_cooker`,
        title: "Slow Cooker",
        meta,
        units: stUnits
      }));
    } else if (st === "cut") {
      groups.push(makeGroupCard({
        id: `${prefix}_cut`,
        title: "Post-Cook Slicing & Prep",
        meta,
        units: stUnits
      }));
    } else if (st === "mix") {
      groups.push(makeGroupCard({
        id: `${prefix}_mix`,
        title: "Mix & Toss",
        meta,
        units: stUnits
      }));
    } else {
      groups.push(makeGroupCard({
        id: `${prefix}_${st}`,
        title: meta.label,
        meta,
        units: stUnits
      }));
    }
  });

  return groups;
}
