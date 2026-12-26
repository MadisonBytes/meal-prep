import { initializeApp } from "https://www.gstatic.com/firebasejs/13.4.0/firebase-app.js";
import { getAuth } from "https://www.gstatic.com/firebasejs/13.4.0/firebase-auth.js";
import { getFirestore, initializeFirestore } from "https://www.gstatic.com/firebasejs/13.4.0/firebase-firestore.js";

const firebaseConfig = {
  apiKey: "AIzaSyAFUxfAJ5hOjMYViDX825bPkGQeffxft5k",
  authDomain: "meal-prep-d66ed.firebaseapp.com",
  projectId: "meal-prep-d66ed",
  storageBucket: "meal-prep-d66ed.firebasestorage.app",
  messagingSenderId: "1019197084580",
  appId: "1:1019197084580:web:cd1b38f435610760672731"
};

export const SHARED_DOC_ID = "shared_couple_v1";
export const GEMINI_KEY_STORAGE = "meal_prep_gemini_api_key_v1";
export const PASSWORD_UNLOCKED_KEY = "meal_prep_password_unlocked_v1";
export const CURRENT_USER_STORAGE = "meal_prep_current_user_v1";

const firebaseApp = initializeApp(firebaseConfig);
export const auth = getAuth(firebaseApp);
let firestoreDb;
try {
  firestoreDb = initializeFirestore(firebaseApp, {
    experimentalAutoDetectLongPolling: true
  });
} catch (_) {
  firestoreDb = getFirestore(firebaseApp);
}
export const db = firestoreDb;

export const DEVICE_ID = "dev_" + Math.random().toString(36).slice(2, 10);

export const KEY = "meal_prep_mobile_v15_state";

export const TAB_TITLES = {
  planner: "Calendar",
  grocery: "Groceries",
  portions: "Prep Guide",
  recipes: "Recipes",
  profile: "Profile"
};

export const TAB_SUBTITLES = {
  planner: "This Week",
  grocery: "Shopping list",
  portions: "Batch prep & containers",
  recipes: "Meal library & AI agent",
  profile: "Targets & backups"
};

export const DAY_NAMES = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
export const MONTH_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
export const MEAL_SLOTS = ["Breakfast", "Lunch", "Dinner", "Meal", "Snack"];
export const RECIPE_CATEGORIES = ["Breakfast", "Lunch", "Dinner", "Snack", "Side"];
export const SLOT_CALORIE_WEIGHTS = { Breakfast: 0.25, Lunch: 0.32, Dinner: 0.33, Meal: 0.30, Snack: 0.10 };
export const AISLES = ["Produce", "Dairy & Eggs", "Pantry & Grains", "Sauces & Spices", "Meat & Poultry", "Frozen"];
export const MEASURE_UNITS = ["g", "kg", "oz", "lb", "fl oz", "ml", "l", "tsp", "tbsp", "cup", "pint", "quart", "gal", "pcs", "servings"];

export const PREP_STAGES = [
  { key: "cut",         label: "Cut",         icon: "🔪", color: "#0ea5e9", bg: "#e0f2fe", text: "#0369a1" },
  { key: "mix",         label: "Mix",         icon: "🥣", color: "#8b5cf6", bg: "#ede9fe", text: "#5b21b6" },
  { key: "blend",       label: "Blend",       icon: "🌀", color: "#ec4899", bg: "#fce7f3", text: "#9d174d" },
  { key: "stove",       label: "Stove",       icon: "🔥", color: "#f97316", bg: "#ffedd5", text: "#c2410c" },
  { key: "oven",        label: "Oven",        icon: "♨️", color: "#ef4444", bg: "#fee2e2", text: "#b91c1c" },
  { key: "slow_cooker", label: "Slow Cooker", icon: "🍲", color: "#0d9488", bg: "#ccfbf1", text: "#115e59" }
];
export const PREP_STAGE_KEYS = PREP_STAGES.map(s => s.key);
export const PREP_STAGE_MAP = Object.fromEntries(PREP_STAGES.map(s => [s.key, s]));

export const CUSTOM_STAGE_PALETTE = [
  { name: "Teal",    color: "#0d9488", bg: "#ccfbf1", text: "#115e59" },
  { name: "Amber",   color: "#d97706", bg: "#fef3c7", text: "#92400e" },
  { name: "Emerald", color: "#10b981", bg: "#d1fae5", text: "#065f46" },
  { name: "Indigo",  color: "#6366f1", bg: "#e0e7ff", text: "#3730a3" },
  { name: "Rose",    color: "#f43f5e", bg: "#ffe4e6", text: "#9f1239" },
  { name: "Sky",     color: "#0284c7", bg: "#e0f2fe", text: "#075985" },
  { name: "Purple",  color: "#9333ea", bg: "#f3e8ff", text: "#6b21a8" },
  { name: "Slate",   color: "#475569", bg: "#f1f5f9", text: "#1e293b" }
];

export const DEFAULT_PERSON_COLORS = {
  p1: "#ec4899", // Pink
  p2: "#2563eb"  // Blue
};

export const PERSON_COLOR_PALETTE = [
  { name: "Pink",   hex: "#ec4899" },
  { name: "Blue",   hex: "#2563eb" },
  { name: "Rose",   hex: "#e11d48" },
  { name: "Coral",  hex: "#f97316" },
  { name: "Amber",  hex: "#d97706" },
  { name: "Teal",   hex: "#0d9488" },
  { name: "Purple", hex: "#9333ea" },
  { name: "Slate",  hex: "#475569" }
];

export const CUSTOM_STAGE_ICONS = [
  "🍲", "🥘", "🫕", "💨", "❄️", "🧊", "🧂", "🥗",
  "🍗", "🍚", "⏱️", "🥡", "🍳", "♨️", "🔥", "🥣",
  "🔪", "🌀", "🫧", "🍖"
];

export const UNIT_META = {
  g: { family: "weight_metric", toBase: 1 },
  kg: { family: "weight_metric", toBase: 1000 },
  oz: { family: "weight_us", toBase: 1 },
  lb: { family: "weight_us", toBase: 16 },
  "fl oz": { family: "vol_us", toBase: 2 },
  ml: { family: "vol_metric", toBase: 1 },
  l: { family: "vol_metric", toBase: 1000 },
  tsp: { family: "vol_us", toBase: 1 / 3 },
  tbsp: { family: "vol_us", toBase: 1 },
  cup: { family: "vol_us", toBase: 16 },
  pint: { family: "vol_us", toBase: 32 },
  quart: { family: "vol_us", toBase: 64 },
  gal: { family: "vol_us", toBase: 256 },
  pcs: { family: "count_pcs", toBase: 1 },
  servings: { family: "count_srv", toBase: 1 }
};

export const APPROX_GRAMS_PER_UNIT = {
  g: 1, kg: 1000, oz: 28.3495, lb: 453.592,
  "fl oz": 29.5735, ml: 1, l: 1000, tsp: 5, tbsp: 15, cup: 240,
  pint: 473.176, quart: 946.353, gal: 3785.41,
  pcs: 115, servings: 250
};

export const GROCERY_FILLER_WORDS = new Set([
  "whole", "skim", "low", "fat", "lowfat", "nonfat", "reduced", "organic", "fresh", "dry", "dried",
  "uncooked", "cooked", "boneless", "skinless", "chopped", "diced", "sliced", "minced", "ground",
  "raw", "frozen", "canned", "lean", "extra", "virgin", "unsalted", "salted", "large", "small",
  "medium", "baby", "shredded", "grated", "plain", "greek", "wild", "ripe", "sweet", "unsweetened",
  "black", "green", "red", "white", "yellow", "brown", "dark", "light", "2%", "1%"
]);

export const LIQUID_KEYWORDS = [
  "milk", "water", "broth", "stock", "juice", "oil", "vinegar", "cream", "half and half",
  "buttermilk", "coffee", "tea", "soda", "wine", "beer", "sauce", "soy sauce", "liquid", "syrup"
];
