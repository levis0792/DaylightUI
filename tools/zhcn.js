"use strict";
// Maintain the zhCN localization in a fork of DaylightUI. (runtime keys, forced backfill)
//
// Commands:
//   node tools/zhcn.js check
//   node tools/zhcn.js missing
//   node tools/zhcn.js translate
//   node tools/zhcn.js apply translations/zhCN-<version>.json
//
// translate needs an OpenAI-compatible chat endpoint:
//   OPENAI_API_KEY=...
//   OPENAI_BASE_URL=https://api.openai.com/v1   (optional)
//   OPENAI_MODEL=gpt-4.1-mini                   (optional)
//
// Existing reviewed entries are the translation memory. Only keys absent from
// zhCN.lua are sent to the model, in small batches, and every result is checked
// for placeholders and color codes before it is written.

const fs = require("node:fs");
const path = require("node:path");
const defaultRoot = path.resolve(__dirname, "..");
const root = path.resolve(process.env.ZHCN_ROOT || defaultRoot);
const localePath = path.join(root, "Locales", "zhCN.lua");
const toolRoot = process.env.ZHCN_TOOL_ROOT ? path.resolve(process.env.ZHCN_TOOL_ROOT) : defaultRoot;
const { extract } = require(path.join(toolRoot, "tools", "lib", "catalog"));
const { decodeShortString, luaQuote } = require(path.join(toolRoot, "tools", "lib", "lua"));
const { formatOk, specifiers, codesOk } = require(path.join(toolRoot, "tools", "lib", "format"));
const LOCALE_LINE = /^\s*L\[("(?:\\.|[^"\\])*")\]\s*=\s*("(?:\\.|[^"\\])*")\s*;?\s*$/;
const checkpointPath = process.env.ZHCN_CHECKPOINT
  ? path.resolve(process.env.ZHCN_CHECKPOINT)
  : path.join(root, ".zhcn-cache", "checkpoint.json");

// One locale line, decoded with Lua's escaping rules. Keeping one parser means
// check, sync, dedupe and apply cannot disagree about what the file contains.
function localeLine(line) {
  const m = line.match(LOCALE_LINE);
  if (!m) return null;
  try {
    return { key: decodeShortString(m[1]), value: decodeShortString(m[2]) };
  } catch (e) {
    return null;
  }
}

function edgeSpacesMatch(key, value) {
  const leadKey = String(key).match(/^\s*/)[0];
  const leadVal = String(value).match(/^\s*/)[0];
  const trailKey = String(key).match(/\s*$/)[0];
  const trailVal = String(value).match(/\s*$/)[0];
  return leadKey === leadVal && trailKey === trailVal;
}

function sameEdgeFormat(srcKey, memKey) {
  const leadSrc = String(srcKey).match(/^\s*/)[0];
  const leadMem = String(memKey).match(/^\s*/)[0];
  const trailSrc = String(srcKey).match(/[\s.:!?…]*$/)[0];
  const trailMem = String(memKey).match(/[\s.:!?…]*$/)[0];
  return leadSrc === leadMem && trailSrc === trailMem;
}

function isLockedOverrideValue(key, value) {
  const overrides = readReviewedOverrides();
  return Object.prototype.hasOwnProperty.call(overrides, key) && overrides[key] === value;
}

// Hard errors that can NEVER be soft-allowed under any circumstances:
// 1. Empty translation or replacement characters
// 2. Format specifier / placeholder mismatches (count, order, types)
// 3. Color or texture code mismatches
// 4. Leading / trailing whitespace mismatches
// 5. Generic UI action words left untranslated (UI_ACTION_WORDS: Open, Save, etc.)
// 6. Entire sentence left in English with no Han characters (unless whitelisted)
function isHardTranslationError(key, value) {
  if (typeof value !== "string" || !value.trim() || value.includes("\uFFFD")) {
    return "Empty translation or replacement character";
  }
  if (!formatOk(key, value)) {
    return "Format specifier / placeholder mismatch";
  }
  if (!codesOk(key, value)) {
    return "Color or texture code mismatch";
  }
  if (!edgeSpacesMatch(key, value)) {
    return "Leading/trailing space mismatch";
  }
  if (isLockedOverrideValue(key, value)) {
    return false;
  }
  const stripped = stripCommandsAndCode(value);
  const words = stripped.split(/\s+/).filter((w) => /[A-Za-z]/.test(w));
  for (const w of words) {
    const lower = w.toLowerCase();
    if (UI_ACTION_WORDS.has(lower) && !ALLOWED_ENGLISH.has(w)) {
      return `UI action word left in English: ${w}`;
    }
  }
  if (!hasHan(value) && !ALLOWED_ENGLISH.has(String(value).trim())) {
    return "Entire sentence left in English without translation";
  }
  return false;
}

function validTranslation(key, value) {
  if (typeof value !== "string" || !value.trim() || value.includes("\uFFFD")) return false;
  if (!formatOk(key, value) || !codesOk(key, value)) return false;
  if (!edgeSpacesMatch(key, value)) return false;
  if (isLockedOverrideValue(key, value)) return true;
  if (isSoftAllowed(key, value)) return true;
  return !englishLeftover(key, value);
}

function readLocale() {
  const src = fs.readFileSync(localePath, "utf8").replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  const entries = new Map();
  const duplicates = [];
  for (const line of src.split("\n")) {
    const row = localeLine(line);
    if (!row) continue;
    const { key, value } = row;
    if (entries.has(key)) duplicates.push(key);
    else entries.set(key, value);
  }
  return { src, entries, duplicates };
}

const ALLOWED_ENGLISH = new Set([
  // Native language selector names intentionally stay as written in the player's language picker.
  "Deutsch", "English", "Français", "Español", "Italiano", "Português",
  "Português (Brasil)", "Español (México)", "Español (España)",
  "Polski", "Nederlands", "Svenska", "Türkçe",
  "Brasil", "México", "España",
  "PvP", "PvE", "RP", "DPS", "HPS", "NPC", "UI", "AFK", "AP", "AOE", "AoE", "GUID", "ID", "PVP", "PVE",
  "Daylight UI", "Daylight", "TW", "CN", "US", "EU", "CDM",
  // Client terms and units that are correct and clearer in English.
  "PTR", "Beta", "WoW", "XP", "HUD", "ms", "Alt", "Ctrl", "Shift", "Esc", "Delete", "DELETE",
  "FPS", "RGB", "RGBA", "HEX", "URL", "API", "LUA", "XML", "CPU", "GPU", "KB", "MB", "GB", "px", "pt", "dpi", "IDs", "v2", "v3",
  // AddOn and font names stay as published so players can find them.
  "Ace3", "Attune", "Auctionator", "Baganator", "Bagnon", "BigWigs", "BuffLedger", "DBM", "Deadly Boss Mods",
  "Dewdrop", "Forever Dungeon Journal", "Hekili", "NeedRoll", "OPie", "Plater", "Platynator", "PrettyTooltip",
  "Questie", "Raider.IO", "RestedXP Guides", "Spoken", "Spoken: Places", "Threat Plates", "TSM",
  "Archivo Narrow", "Arial Narrow", "Barlow Condensed", "Expressway",
  "Fira Sans", "Lato", "PT Sans Narrow", "Poppins", "Russo One",
  // Font preview label shown by the picker; keep the rendered sample.
  "Aa",
  "Bb",
  "DaylightUI", "DaylightUI Discord",
  // Style and addon names users see in the UI, plus the donation page.
  "Jiberish", "Fabled", "Icons", "JiberishUI", "Calm", "Punchy", "Classic",
  "Alfa Slab One", "Anton", "Archivo Black", "Audiowide", "Baloo 2", "Bangers",
  "Bebas Neue", "Big Shoulders", "Black Ops One", "Bowlby One", "Bungee",
  "Chakra Petch", "Changa One", "Chewy", "Cinzel", "Coiny", "Comfortaa",
  "Delius", "Dosis", "Fabled Class", "Fabled Core", "Fabled Dimension",
  "Fabled Myth", "Fabled Pixels", "Fabled Pixels v2", "Fabled Realm",
  "Fabled Realm v2", "Fabled Regalia", "Fizzle", "Fredoka", "Gluten",
  "Grandstander", "Itim", "Kanit Black Italic", "Lilita One", "Luckiest Guy",
  "M PLUS Rounded", "Mali", "MedievalSharp", "Metamorphous", "Nunito Black",
  "Orbitron", "Oswald", "Passion One", "Permanent Marker", "Pirata One",
  "Press Start 2P", "Quicksand", "Righteous", "Rubik", "Rubik Glitch",
  "Rubik Mono", "Sniglet", "Squada One", "Staatliches", "Teko", "Titan One",
  "Varela Round", "Flat", "Custom", "Patreon", "Ko-fi",
  "EllesmereUI", "DaylightMogul", "SkillUp", "SkillUp Forever",
  // Real addon names that are allowed to appear untranslated in a Chinese sentence.
  "Clique", "Bartender", "Blizzard", "ElvUI", "WeakAuras", "Details", "OmniCC", "Masque", "GatherMate2", "HandyNotes",
  "Does It Die", "Does It Die's",
  // Keyboard and controller/gamepad button labels shown as-is by the game.
  "ALT", "CTRL", "SHIFT", "shop",
  "LB", "LT", "RB", "RT", "L1", "L2", "L3", "R1", "R2", "R3", "LS", "RS", "D-Pad", "DPad",
  // Resting indicator icon text and Blizzard platform name.
  "Zzz", "Battle.net",
]);

function hasHan(s) {
  return /[\u3400-\u9fff]/.test(String(s));
}

// Words that are actual UI actions. Brand names, addon names, key names and
// command arguments do not belong in this list, so a mixed translation such as
// "Open 商店" is still caught while "DaylightUI" and "/dui install" are not.
const UI_ACTION_WORDS = new Set([
  "open", "close", "save", "cancel", "apply", "reset", "enable", "enabled",
  "disable", "disabled", "show", "hide", "load", "delete", "remove", "edit",
  "copy", "paste", "search", "select", "clear", "next", "previous", "back",
  "yes", "no", "on", "off", "default", "advanced", "general", "profile",
  "profiles", "import", "export", "update", "install", "ready", "warning",
  "error", "settings", "setting", "shelf",
]);

// Short ASCII bits that legitimately sit inside a Chinese sentence:
// search syntax (q>rare, ilvl>20), key names (Alt+Up, Ctrl+C), dimensions
// (240 x 60), channel tags ([1. G]), and the like. They count as allowed
// words, not as untranslated English.
const MIXED_ASCII_WORDS = new Set([
  'q', 'ilvl', 'x', 'g', 't', 'p', 's', 'y', 'w', 'c', 'a', 'z', 'n', 'l', 'r', 'boe', 'bou',
  'set', 'h', 'm', 'k', 'id', 'frame', 'npcs', 'npc', 'up', 'down', 'left', 'right',
  'zoom', 'in', 'out', 'shift', 'ctrl', 'alt', 'esc', 'del', 'ins', 'tab', '1c',
  '1k', '2k', '3k', '4k', '5k', '6k', '7k', '8k', '9k',
]);

// These are vocabulary values in a technical enum, not prose. They are
// allowed only when the English key actually contains "kind (...)".
const TECHNICAL_ENUM_WORDS = new Set(['unit', 'item', 'spell', 'world', 'compare', 'kind', 'function']);

function stripCommandsAndCode(value) {
  return String(value)
    .replace(/\|c[0-9a-fA-F]{8}|\|r|\|T[^|]*\|t/g, "")
    .replace(/%(?:%|[-+0#]*\d*(?:\.\d+)?[cdiouxXeEfgGqs])/g, "")
    .replace(/https?:\/\/\S+/g, "")
    .replace(/`[^`]*`/g, "")
    // Remove a command and its ASCII arguments; the rest of the sentence is
    // still checked, so text after a command is not silently skipped.
    .replace(/\/[A-Za-z][A-Za-z0-9_-]*(?:\s+[A-Za-z0-9_%<>=|.-]+)*/g, "")
    .replace(/[/_.\[\]{}()<>:=+*\-:，、。；：！？（）【】《》“”‘’…—]+/g, " ")
    .trim();
}

// Ordinary UI labels that can look Title Case but are not addon names. They
// must never unlock by the proper-name heuristic below.
const NON_PROPER_UI_WORDS = new Set([
  "open", "save", "use", "with", "the", "shelf", "groups", "buff", "debuff",
  "order", "settings", "setting", "profile", "profiles", "general", "advanced", "custom",
]);

function addonNamePhrasesFromSource(key, value) {
  if (!hasHan(value)) return [];
  const source = String(key);
  const translated = String(value);
  const phrases = new Set();
  const patterns = [
    /\b((?:[A-Z][A-Za-z0-9.]+)(?:\s+[A-Z][A-Za-z0-9.]+)+)\s+addon\b/g,
    /\b((?:[A-Z][A-Za-z0-9.]+)(?:\s+[A-Z][A-Za-z0-9.]+)+)(?:(?:'s|’s)(?:\s+[A-Za-z][A-Za-z0-9.-]*)?)?\b/g,
  ];
  for (const pattern of patterns) {
    let match;
    while ((match = pattern.exec(source)) !== null) {
      let phrase = String(match[1] || "").trim();
      let parts = phrase.split(/\s+/).filter(Boolean);
      if (parts.length < 2) continue;
      while (parts.length > 2 && NON_PROPER_UI_WORDS.has(parts[0].toLowerCase())) {
        parts = parts.slice(1);
      }
      phrase = parts.join(" ");
      if (parts.length < 2) continue;
      if (parts.slice(0, -1).some((word) => NON_PROPER_UI_WORDS.has(word.toLowerCase()))) continue;
      const variants = phrase.split(/\s+/).length >= 3
        ? [phrase, phrase + "'s", phrase + "’s"]
        : [phrase, phrase + "'s", phrase + "’s", translated];
      const present = variants.filter((variant) => variant && translated.includes(variant));
      if (!present.length) continue;
      for (const variant of present) phrases.add(variant);
    }
  }
  return [...phrases].sort((a, b) => b.length - a.length);
}

function maskAllowedAddonNames(text, phrases) {
  let out = String(text);
  for (const phrase of phrases) {
    const pattern = new RegExp(escapeRegExp(phrase) + "(?:'s|’s)?(?![A-Za-z])", "g");
    out = out.replace(pattern, "ZZKEEPZZ");
  }
  return out;
}

// CamelCase names such as ItemTree, DaylightUI and QuestieDB are proper nouns.
// Only mask them when the translated value contains Chinese and the exact
// spelling also exists in the English source; ordinary labels such as Shelf
// or Open cannot qualify because they have no internal capital letter.
function camelCaseProperNamesFromSource(key, value) {
  if (!hasHan(value)) return [];
  const translated = String(value);
  const found = new Set();
  for (const token of String(key).match(/[A-Za-z][A-Za-z0-9]*/g) || []) {
    if (!/[A-Z]/.test(token) || !/[a-z]/.test(token)) continue;
    if (!/\b[A-Z][a-z0-9]*[A-Z]/.test(token)) continue;
    if (!translated.includes(token)) continue;
    found.add(token);
  }
  return [...found].sort((a, b) => b.length - a.length);
}

// Search/help prose often lists literal commands the user must type. Keep
// those lowercase words only when the source introduces a word list with
// Search/Search for/Type and the translated value preserves each word.
function searchKeywordTermsFromSource(key, value) {
  if (!hasHan(value)) return [];
  const translated = String(value);
  const source = String(key);
  const match = source.match(/\b(?:Search|Type)\s+(?:for\s+)?([^.!?]+)(?:[.!?]|$)/i);
  if (!match) return [];
  const stopWords = new Set(["to", "find", "them", "for", "the", "and", "in", "on", "a", "an", "is", "are", "it"]);
  const terms = new Set();
  for (const piece of match[1].split(/,|\bor\b|、|，|\band\b/i)) {
    const term = piece.trim().replace(/['"“”‘’]/g, "");
    if (!/^[A-Za-z][A-Za-z0-9_-]*$/.test(term)) continue;
    if (stopWords.has(term.toLowerCase())) continue;
    if (!translated.includes(term)) continue;
    terms.add(term);
  }
  return [...terms].sort((a, b) => b.length - a.length);
}

// Technical literals in code/syntax/configuration that must remain unchanged in Chinese text.
// Only applied when the translated value contains Chinese and the exact tokens originate from English source.
function technicalLiteralsFromSource(key, value) {
  if (!hasHan(value)) return [];
  const source = String(key);
  const translated = String(value);
  const found = new Set();

  // 1. File extensions and filename fragments originating from English source (e.g. .toc, .lua, .png)
  const fileMatches = source.match(/(?:[A-Za-z0-9_-]+)?\.[A-Za-z][A-Za-z0-9]{1,5}\b/g) || [];
  for (const m of fileMatches) {
    if (translated.includes(m)) {
      found.add(m);
    }
  }

  // 2. Quoted code/directive literals originating from English source
  // Particularly starting with ##, /, --, or containing colons/format specifiers
  const quotePattern = /"([^"\r\n]+)"|'([^'\r\n]+)'|“([^”\r\n]+)”|‘([^’\r\n]+)’/g;
  let match;
  while ((match = quotePattern.exec(source)) !== null) {
    const rawQuote = match[0];
    const inner = (match[1] || match[2] || match[3] || match[4] || "").trim();
    if (!inner) continue;

    const isDirectiveOrCode =
      /^(?:##|\/|--)/.test(inner) ||
      /:[ \t]*%\w/.test(inner) ||
      /^[A-Za-z0-9_#-]+:[ \t]*.+$/.test(inner) ||
      /%(?:%|[-+0#]*\d*(?:\.\d+)?[cdiouxXeEfgGqs])/.test(inner);

    if (isDirectiveOrCode) {
      if (translated.includes(rawQuote)) found.add(rawQuote);
      if (translated.includes(inner)) found.add(inner);
      const curly = `“${inner}”`;
      if (translated.includes(curly)) found.add(curly);
    }
  }

  // 2b. Controller buttons (LB+LT, RT), the resting Zzz, and other bare ASCII
  //     marks the source uses. They stay as written inside a Chinese sentence.
  for (const m of source.match(/(?<![A-Za-z0-9])(?:LB|LT|RB|RT)(?:\+(?:LB|LT|RB|RT))*(?![A-Za-z0-9])/g) || []) {
    if (translated.includes(m)) found.add(m);
  }
  // The resting mark the source writes as Zzz (any case tail) is a symbol, not prose.
  for (const m of source.match(/(?<![A-Za-z])Zz+(?![A-Za-z])/gi) || []) {
    if (translated.includes(m)) found.add(m);
  }

  // 3. Brace-enclosed code/table literals originating from English source (e.g. { r, g, b })
  const braceMatches = source.match(/\{[ \t]*[A-Za-z_][A-Za-z0-9_]*(?:[ \t]*,[ \t]*[A-Za-z_][A-Za-z0-9_]*)*[ \t]*\}/g) || [];
  for (const m of braceMatches) {
    if (translated.includes(m)) {
      found.add(m);
    }
  }

  return [...found].sort((a, b) => b.length - a.length);
}

const KEY_SHORTCUT_RE = /^(?:(?:Ctrl|Alt|Shift|Cmd|Meta)(?:\s*\+\s*|\s+|-\s*))+(?:[A-Z0-9]|F(?:[1-9]|1[0-2])|Esc|Tab|Space|Enter|Backspace|Delete|Del|Insert|Ins|Home|End|PgUp|PgDn|Up|Down|Left|Right)$/i;

function sameKeyShortcut(key, value) {
  if (!KEY_SHORTCUT_RE.test(key) || !KEY_SHORTCUT_RE.test(value)) return false;
  const norm = (s) => s.toUpperCase().split(/[\s+-]+/).filter(Boolean).join("+");
  return norm(key) === norm(value);
}

function englishLeftover(key, value) {
  if (!value || !/[A-Za-z]/.test(value)) return false;
  if (isLockedOverrideValue(key, value)) return false;
  // Exact, non-prose UI samples and numeric marks are not untranslated
  // English. Require the source and value to agree so real words such as
  // "Up" or "Open" never slip through this fast path.
  const raw = String(value).trim();
  const original = String(key).trim();
  if (raw === original && (/^([A-Za-z])\1$/.test(raw)
    || /^\d+(?:\.\d+)?(?:px|pt|ms|fps|kb|mb|gb|x|%)$/i.test(raw)
    || /^\d+\s*:\s*\d+$/.test(raw))) return false;
  if (sameKeyShortcut(original, raw)) return false;
  // Placeholder labels such as "G%d" and "%s x%d" have no prose. English
  // letters inside a printf specifier are not an untranslated sentence.
  if (/^[%A-Za-z0-9_+./ ()-]*$/.test(String(key)) && !String(key).replace(/%%|%(?:[-+0#]*\d*(?:\.\d+)?[cdiouxXeEfgGqs])/g, "").trim().match(/[A-Za-z]{2,}/)) return false;
  const allowedProperTerms = [...new Set([
    ...addonNamePhrasesFromSource(key, value),
    ...camelCaseProperNamesFromSource(key, value),
    ...searchKeywordTermsFromSource(key, value),
    ...technicalLiteralsFromSource(key, value),
  ])].sort((a, b) => b.length - a.length);
  let stripped = stripCommandsAndCode(maskAllowedAddonNames(value, allowedProperTerms)).replace(/ZZKEEPZZ/g, "");
  if (!stripped) return false;
  const allTokens = stripped.split(/\s+/).filter(Boolean);
  const words = allTokens.filter((w) => /[A-Za-z]/.test(w));
  if (!words.length) return false;
  // A cached value exactly equal to its English source is not a translation.
  // Missing keys are handled separately. Bare permitted terms (PTR, PvP) are
  // the exception: those are intentionally unchanged labels.
  // A value that carries Chinese prose is a translation; only the quoted
  // technical tokens inside it (addon names, LB/LT, %s) may stay English.
  // Guard against an English sentence that merely ends in a Chinese word: the
  // English words must not form a run of two or more in a row.
  if (words.length && hasHan(stripped) && words.every((w) => allowedProperTerms.some((t) => t.includes(w)))
      && !/\b[A-Za-z]{2,}[ \t]+[A-Za-z]{2,}\b(?!.*[\u4e00-\u9fff])/.test(stripped)) return false;
  const exactKey = String(value).trim() === String(key).trim();
  if (exactKey && !/^[\w.-]+\.(?:png|tga|blp|ttf|otf)$/i.test(String(value).trim()) && !/^[A-Za-z0-9]+ PvP$/.test(String(value).trim()) && !ALLOWED_ENGLISH.has(String(value).trim())) return true;
  if (ALLOWED_ENGLISH.has(String(value).trim())) return false;
  if (String(key).startsWith("Daylight UI: ") && String(value).startsWith("Daylight UI")) return false;
  if (words.every((w) => ALLOWED_ENGLISH.has(w))) return false;
  if (allowedProperTerms.length) {
    const residual = stripCommandsAndCode(maskAllowedAddonNames(value, allowedProperTerms));
    const residualWords = residual.replace(/ZZKEEPZZ/g, "").split(/\s+/).filter((w) => /[A-Za-z]/.test(w));
    if (residualWords.some((w) => UI_ACTION_WORDS.has(w.toLowerCase()) && !ALLOWED_ENGLISH.has(w))) return true;
    const residualProse = residualWords.filter((w) =>
      !hasHan(w) &&
      !ALLOWED_ENGLISH.has(w) &&
      !MIXED_ASCII_WORDS.has(w.toLowerCase()) &&
      !UI_ACTION_WORDS.has(w.toLowerCase()) &&
      !TECHNICAL_ENUM_WORDS.has(w.toLowerCase())
    );
    if (!residualProse.length) return false;
  }

  // Proper names, slash commands and addon commands intentionally stay as written.
  if (String(key).startsWith("/") || String(value).startsWith("/")) return false;
  if (/^Daylight UI\s*:/.test(String(value))) return false;
  if (/^[\w.-]+\.(?:png|tga|blp|ttf|otf)$/i.test(String(value))) return false;
  if (/^[A-Za-z0-9]+ PvP$/.test(String(value))) return false;
  if (/^skins profile\b/i.test(String(value))) return false;
  if (/^skins\s+[a-z]/i.test(String(value))) return false;
  if (/^(?:BFD|RFC|VC|DM|WC|SFK|RFK|ULD|ZF|ST|Mara|BRD|LBRS|UBRS|DME|DMN|DMW|Scholo|Strat|Live|UD|BRS|MC|BWL|AQ20|AQ40|NAXX|PSI|SSC|TK|BH|BT|SWP)$/i.test(String(value))) return false;

  // A value with Chinese must not still contain English. Two checks:
  // 1) three or more ordinary English words in a row means an untranslated
  //    sentence such as "types: gear, weapon, armor";
  // 2) a single UI action word such as "Open" or "Save" is never allowed.
  if (hasHan(value)) {
    // The search grammar is deliberately documented in English. Its words
    // are keywords, not an untranslated sentence; ordinary prose still fails.
    const isTechnicalEnum = /\bkind\s*\(/i.test(String(key));
    const isAllowedTechnical = (w) => isTechnicalEnum && TECHNICAL_ENUM_WORDS.has(w.toLowerCase());
    const isOrdinary = (w) =>
      !ALLOWED_ENGLISH.has(w) &&
      !MIXED_ASCII_WORDS.has(w.toLowerCase()) &&
      !isAllowedTechnical(w) &&
      !UI_ACTION_WORDS.has(w.toLowerCase());
    const isKeywordPage = /\b(?:q>|ilvl>|boe\s*&|gear\s*,)/i.test(String(key));
    const isBoundary = (w) => !isOrdinary(w);
    const ascii = words.filter((w) => !hasHan(w));
    if (ascii.length && words.some((w) => hasHan(w)) && ascii.every((w) => ALLOWED_ENGLISH.has(w) || MIXED_ASCII_WORDS.has(w.toLowerCase()) || isAllowedTechnical(w))) return false;
    let run = 0;
    let longest = 0;
    for (const w of allTokens) {
      run = /[A-Za-z]/.test(w) && !hasHan(w) && isOrdinary(w) && !isBoundary(w) ? run + 1 : 0;
      if (run > longest) longest = run;
    }
    if (longest >= 3 && !isKeywordPage) return true;
    const englishProse = ascii.filter((w) => !MIXED_ASCII_WORDS.has(w.toLowerCase()) && !ALLOWED_ENGLISH.has(w) && !isAllowedTechnical(w));
    if (englishProse.some((w) => /^(?:by|from|with|for|and|or|the|of)$/i.test(w))) return true;
    return words.some((w) => UI_ACTION_WORDS.has(w.toLowerCase()) && !ALLOWED_ENGLISH.has(w));
  }

  return words.some((w) => w.length >= 2);
}

function catalog() {
  return extract(root);
}

// Remove duplicate `L["..."]` definitions while keeping the last one, which
// is the value Lua actually uses. Upstream occasionally adds a string that
// already exists near the top of the locale file; without this, every later
// strict check fails even when coverage is complete.
function dedupe() {
  const { src, duplicates } = readLocale();
  if (!duplicates.length) return 0;
  const lines = src.split("\n");
  const last = new Map();
  for (let i = 0; i < lines.length; i++) {
    const row = localeLine(lines[i]);
    if (row) last.set(row.key, i);
  }
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const row = localeLine(lines[i]);
    if (row && last.get(row.key) !== i) continue;
    out.push(lines[i]);
  }
  fs.writeFileSync(localePath, out.join("\n"), "utf8");
  const removed = duplicates.length;
  console.log(`Removed ${removed} duplicate locale entr${removed === 1 ? "y" : "ies"} (kept the last definition).`);
  return removed;
}

function report({ missingOnly = false } = {}) {
  const cat = catalog();
  const { entries, duplicates } = readLocale();
  const missing = [...cat.keys()].filter((k) => !entries.has(k));
  const stale = [...entries.keys()].filter((k) => !cat.has(k));
  const bad = [...entries].filter(([k, v]) => !v.trim() || v.includes("\uFFFD") || !formatOk(k, v) || !codesOk(k, v));
  const untranslatedValues = [...cat.keys()].filter((k) => {
    if (!entries.has(k)) return false;
    const value = entries.get(k);
    return !isLockedOverrideValue(k, value) && !isSoftAllowed(k, value) && englishLeftover(k, value);
  });
  const english = untranslatedValues;
  const terminology = terminologyViolations(entries);

  console.log(`Current UI strings: ${cat.size}`);
  console.log(`zhCN entries: ${entries.size}`);
  console.log(`Missing keys: ${missing.length}`);
  console.log(`Removed keys: ${stale.length}`);
  console.log(`Untranslated: ${missing.length + english.length}`);
  console.log(`English leftovers: ${english.length}`);
  console.log(`Duplicate keys: ${duplicates.length}`);
  console.log(`Format/empty errors: ${bad.length}`);
  console.log(`Terminology violations: ${terminology.length}`);

  if (duplicates.length) for (const k of duplicates) console.log(`  duplicate ${JSON.stringify(k)}`);
  if (bad.length) for (const [k, v] of bad.slice(0, 80)) console.log(`  invalid ${JSON.stringify(k)} -> ${JSON.stringify(v)}`);
  if (english.length && !missingOnly) for (const k of english) console.log(`  english ${JSON.stringify(k)} -> ${JSON.stringify(entries.get(k))}`);
  if (missing.length && !missingOnly) for (const k of missing) console.log(`  missing ${JSON.stringify(k)}`);
  if (terminology.length && !missingOnly) {
    for (const item of terminology.slice(0, 80)) {
      console.log(`  terminology ${JSON.stringify(item.key)} -> ${JSON.stringify(item.value)} expected ${JSON.stringify(item.expected)}`);
    }
  }
  if (stale.length && !missingOnly && stale.length <= 80) for (const k of stale) console.log(`  removed ${JSON.stringify(k)}`);

  if (missing.length) {
    const out = path.join(root, "tools", "reports", "zhcn-missing.tsv");
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, missing.map((k) => `${JSON.stringify(k)}\t${cat.get(k).refs.join(",")}`).join("\n") + "\n", "utf8");
    console.log(`Report: ${path.relative(root, out)}`);
  }

  return { cat, entries, duplicates, missing, stale, bad, english, terminology };
}

// High-precision multi-word or domain-specific terms that must also be enforced
// inside longer sentences (using whole-term boundary matching and longest-match
// masking so "General channel" does not trigger "General").
const PROSE_LOCKED_TERMS = new Set([
  "usual price", "buyout", "deposit", "undercut", "full scan", "price memory",
  "auction length", "deal price", "loot rolls", "pick ticks", "roll bars",
  "flight timer", "welcome on landing", "landing welcome", "flight point",
  "main hand bar", "off hand bar", "own angle", "fight pill", "full card key",
  "portrait look", "portrait ring", "set into the frame", "micro menu",
  "layer flattening", "auction house", "cast bar", "cast bars", "nameplates",
  "unit frames", "critical strike", "air totem", "earth totem", "fire totem",
  "water totem", "general channel", "daylight special",
  "loadout", "loadouts", "big defensive", "big defensives", "phase icon",
  "talking head", "talking heads", "talking head voices", "boss warnings",
  "endeavors", "follower dungeons", "house", "houses", "auction houses",
  "plunderstore", "recrafting", "recruit a friend", "ascendant venomstone", "weyrnstone",
]);

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function termBoundary(term) {
  const escaped = escapeRegExp(term);
  return new RegExp(`(?<![A-Za-z0-9_])${escaped}(?![A-Za-z0-9_])`, "ig");
}

// Locked glossary terms are checked across both exact keys and prose sentences.
// Reviewed overrides take precedence so intentional exceptions never false-alarm.
// Glossary values may be a string or an array of valid Chinese renderings.
function straightenValue(s) {
  return String(s)
    .replace(/[“”]/g, '"')
    .replace(/[‘’]/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

function terminologyViolations(entries) {
  let glossary;
  try {
    glossary = readGlossary();
  } catch (e) {
    return [{ key: "<glossary>", value: e.message, expected: "valid JSON glossary" }];
  }
  const overrides = readReviewedOverrides();
  const violations = [];
  const accepted = (value) => (Array.isArray(value) ? value : [value])
    .map(straightenValue)
    .filter((item) => item && hasHan(item));
  const straighten = (s) => straightenValue(s);
  const matchesTerm = (term, expectedValues, actual) => {
    const text = /^loadouts?$/i.test(term) ? actual.replaceAll("配置方案", "") : actual;
    return expectedValues.some((expected) => text.includes(expected));
  };

  // 1) Exact-key check for every glossary entry with Chinese target.
  for (const [term, expectedRaw] of Object.entries(glossary)) {
    const expectedValues = accepted(expectedRaw);
    if (!expectedValues.length) continue;
    if (!entries.has(term)) continue;
    if (Object.prototype.hasOwnProperty.call(overrides, term)) continue;
    const rawActual = String(entries.get(term) || "");
    const actual = straighten(rawActual);
    if (matchesTerm(term, expectedValues, actual)) continue;
    violations.push({ key: term, term, value: rawActual, expected: expectedRaw });
  }

  // 2) Prose scan for high-precision domain terms, sorted longest-first so a
  //    longer phrase masks its sub-phrases on the same text span.
  const proseRules = [];
  const seenLower = new Set();
  for (const [term, expectedRaw] of Object.entries(glossary)) {
    const lower = term.toLowerCase();
    const expectedValues = accepted(expectedRaw);
    if (!expectedValues.length || !PROSE_LOCKED_TERMS.has(lower) || seenLower.has(lower)) continue;
    seenLower.add(lower);
    proseRules.push({ term, expectedValues, expectedRaw, re: termBoundary(term) });
  }
  proseRules.sort((a, b) => b.term.length - a.term.length);

  for (const [key, rawActual] of entries.entries()) {
    if (Object.prototype.hasOwnProperty.call(glossary, key)) continue;
    if (Object.prototype.hasOwnProperty.call(overrides, key)) continue;
    const actual = straighten(rawActual || "");
    if (!actual) continue;
    let maskedKey = String(key);
    for (const rule of proseRules) {
      rule.re.lastIndex = 0;
      if (!rule.re.test(maskedKey)) continue;
      maskedKey = maskedKey.replace(rule.re, (m) => " ".repeat(m.length));
      if (!matchesTerm(rule.term, rule.expectedValues, actual)) {
        violations.push({ key, term: rule.term, value: rawActual, expected: rule.expectedRaw });
      }
    }
  }
  return violations;
}

// Remove translations whose English key the author no longer ships. This is
// the one operation that must delete lines from the author's file; everything
// else is append/replace so comments and order stay intact.
function prune() {
  const cat = catalog();
  const { src } = readLocale();
  const out = [];
  let removed = 0;
  for (const line of src.split("\n")) {
    const row = localeLine(line);
    if (row && !cat.has(row.key)) {
      removed++;
      continue;
    }
    out.push(line);
  }
  if (removed) fs.writeFileSync(localePath, out.join("\n"), "utf8");
  console.log(`Removed ${removed} locale entr${removed === 1 ? "y" : "ies"} no longer in the author's source.`);
  return removed;
}

function appendAdditionsToLocale(src, additions, marker = "-- More translated lines.") {
  if (!additions || !additions.length) return src;
  const isCrlf = src.includes("\r\n");
  const fileEol = isCrlf ? "\r\n" : "\n";
  const lines = src.split(/\r?\n/);

  // 1. Detect existing indentation from the last L[...] line
  let indent = "";
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = lines[i].match(/^(\s*)L\[/);
    if (m) {
      indent = m[1];
      break;
    }
  }

  // 2. Format the lines to insert
  const formattedAdditions = [];
  if (marker && !src.includes(marker)) {
    formattedAdditions.push(indent + marker);
  }
  const sorted = [...additions].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  for (const [k, v] of sorted) {
    formattedAdditions.push(`${indent}L[${luaQuote(k)}] = ${luaQuote(v)}`);
  }

  // 3. Find the closing boundary line (e.g. "end)", "end", "return")
  // Scan backwards, skipping blank lines and comments
  let closingIndex = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    const trimmed = lines[i].replace(/--.*$/, "").trim();
    if (!trimmed) continue;
    if (/^(?:end\s*\)|end|return\b.*)$/.test(trimmed)) {
      closingIndex = i;
    }
    break;
  }

  if (closingIndex !== -1) {
    // Insert additions before the closing statement
    const before = lines.slice(0, closingIndex);
    const after = lines.slice(closingIndex);
    while (before.length && before[before.length - 1].trim() === "") {
      before.pop();
    }
    const combined = [
      ...before,
      "",
      ...formattedAdditions,
      "",
      ...after,
    ];
    let res = combined.join(fileEol);
    if (!res.endsWith(fileEol)) res += fileEol;
    return res;
  } else {
    // Legacy flat file structure
    let out = src;
    if (!out.endsWith("\n") && !out.endsWith("\r\n")) {
      out += fileEol;
    }
    if (marker && !out.includes(marker)) {
      out += fileEol + marker + fileEol;
    }
    out += formattedAdditions.join(fileEol) + fileEol;
    return out;
  }
}

function appendMoreLinesMarker(text) {
  const marker = "-- More translated lines.";
  let out = text.replace(/\n?$/, "\n");
  if (!out.includes(marker)) {
    out += "\n" + marker + "\n";
  }
  return out;
}

function applyData(data, label, opts = {}) {
  const { src, entries } = readLocale();
  const toApply = Object.entries(data).filter(([k]) => opts.replace || !entries.has(k));
  const bad = toApply.filter(([k, v]) => typeof v !== "string" || !v.trim() || v.includes("\uFFFD") || !formatOk(k, v) || !codesOk(k, v));
  if (bad.length) {
    console.error(`Refusing to apply ${bad.length} invalid entries:`);
    for (const [k, v] of bad.slice(0, 40)) console.error(`  ${JSON.stringify(k)} -> ${JSON.stringify(v)}`);
    process.exit(1);
  }

  let out = src.replace(/\n?$/, "\n");
  for (const [k, v] of toApply) {
    if (!entries.has(k)) continue;
    const quoted = escapeRegExp(luaQuote(k));
    const lineRe = new RegExp("^[ \\t]*L\\[" + quoted + "\\][ \\t]*=[ \\t]*\"(?:\\\\.|[^\"\\\\])*\"[ \\t]*$", "m");
    // Use a replacement callback so '$' sequences in translations are never
    // interpreted as RegExp replacement tokens ($&, $$, $1, etc.).
    out = out.replace(lineRe, () => `L[${luaQuote(k)}] = ${luaQuote(v)}`);
  }

  const toAdd = toApply.filter(([k]) => !entries.has(k));
  if (toAdd.length) {
    out = appendAdditionsToLocale(out, toAdd);
  }

  fs.writeFileSync(localePath, out, "utf8");
  console.log(`Added ${toAdd.length} entries; ${toApply.length - toAdd.length} replaced.`);
  return toApply.length;
}

// Keep the author's locale exactly as written. Only keys the runtime now ships
// and the current file is missing are appended at the end, in alphabetical
// order, from the reviewed fork baseline. Existing order, comments and
// translations are never rewritten.
function baseline(file) {
  const source = path.resolve(root, file || "");
  const from = parseLocaleFile(source);
  if (!from.size) throw new Error("no locale entries in " + source);
  const { cat } = report({ missingOnly: true });
  const { src, entries } = readLocale();
  for (const [key, value] of entries) {
    if (!value.trim() || value.includes("\uFFFD") || !formatOk(key, value) || !codesOk(key, value)) throw new Error("Invalid baseline translation for " + JSON.stringify(key));
  }
  const additions = [];
  for (const key of cat.keys()) {
    if (entries.has(key) || !from.has(key)) continue;
    const value = from.get(key);
    if (!value.trim() || value.includes("\uFFFD") || !formatOk(key, value) || !codesOk(key, value)) throw new Error("Invalid baseline translation for " + JSON.stringify(key));
    additions.push([key, value]);
  }
  additions.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  if (!additions.length) {
    console.log("Baseline adds no new entries; the author file is unchanged.");
    return 0;
  }
  let text = appendAdditionsToLocale(src, additions);
  fs.writeFileSync(localePath, text, "utf8");
  console.log("Baseline appended " + additions.length + " new entries; existing file kept byte-for-byte.");
  return additions.length;
}

function parseLocaleFile(file) {
  const src = fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  const entries = new Map();
  for (const line of src.split("\n")) {
    const row = localeLine(line);
    if (row) entries.set(row.key, row.value);
  }
  return entries;
}

// Add only the entries the current locale does not have yet. Upstream keeps
// whatever it already translated, so a merged upstream never gets rewritten.
function merge(file) {
  const source = path.resolve(root, file || "");
  const entries = parseLocaleFile(source);
  if (!entries.size) throw new Error("no locale entries in " + source);
  applyData(Object.fromEntries(entries), "merged " + path.basename(source));
  report();
}

// Bring the reviewed baseline into the author's current file. Exact source
// keys win; baseline fills missing keys and repairs empty, malformed, stale
// English values. There is no case-insensitive matching: the game looks up the
// exact Lua string, so "search" does not satisfy "Search".
function sync(file) {
  const source = path.resolve(root, file || "");
  const from = parseLocaleFile(source);
  if (!from.size) throw new Error("no locale entries in " + source);
  const { cat, entries } = report({ missingOnly: true });
  const allowed = new Set(cat.keys());
  const data = {};
  for (const [key, baselineVal] of from) {
    if (!allowed.has(key)) continue;
    if (!validTranslation(key, entries.get(key))) data[key] = baselineVal;
  }
  applyData(data, "synced " + path.basename(source), { replace: true });
  prune();
  report();
}

function readProtectedUpstreamEntries(upstreamFile = process.env.ZHCN_UPSTREAM_LOCALE) {
  if (!upstreamFile) return new Map();
  const resolved = path.resolve(root, upstreamFile);
  if (!fs.existsSync(resolved)) return new Map();
  const parsed = parseLocaleFile(resolved);
  const protectedEntries = new Map();
  for (const [key, value] of parsed instanceof Map ? parsed.entries() : Object.entries(parsed || {})) {
    if (validTranslation(key, value)) protectedEntries.set(key, value);
  }
  return protectedEntries;
}

// Force reviewed values (for example fixed game terms) over AI ones, while
// preserving valid manual translations already shipped by upstream unless forced.
function override(file, opts = {}) {
  const data = JSON.parse(fs.readFileSync(path.resolve(root, file || ""), "utf8"));
  const { cat } = report({ missingOnly: true });
  const allowed = new Set(cat.keys());
  const protectedUpstream = opts.forceUpstream === true
    ? new Map()
    : readProtectedUpstreamEntries(opts.upstreamFile);
  const reviewedEntries = [];
  let preservedUpstream = 0;
  for (const [key, value] of Object.entries(data)) {
    if (!allowed.has(key)) continue;
    if (protectedUpstream.has(key)) {
      const upVal = protectedUpstream.get(key);
      if (upVal !== value) {
        console.log(`::warning::Preserved upstream translation for ${JSON.stringify(key)} instead of overriding it.`);
      }
      preservedUpstream++;
      continue;
    }
    reviewedEntries.push([key, value]);
  }
  if (preservedUpstream) {
    console.log(`Upstream preservation: kept ${preservedUpstream} upstream entr${preservedUpstream === 1 ? "y" : "ies"}`);
  }
  applyData(Object.fromEntries(reviewedEntries), "overrides " + path.basename(file), { replace: true });
  report();
}

function apply(file) {
  const data = JSON.parse(fs.readFileSync(path.resolve(root, file || ""), "utf8"));
  applyData(data, path.basename(file));
  report();
}

function normal(s) {
  return String(s).toLowerCase().replace(/\s+/g, " ").trim();
}

// Pull only related reviewed pairs for this batch, rather than resending the
// whole memory table on every request.
function relatedMemory(memory, batch, limit = 24) {
  const words = new Set();
  for (const [key] of batch) {
    for (const word of String(key).toLowerCase().match(/[a-z]{3,}/g) || []) words.add(word);
  }
  if (!words.size) return [];
  const scored = [];
  for (const [key, value] of memory.exact) {
    const lower = String(key).toLowerCase();
    let score = 0;
    for (const word of words) if (lower.includes(word)) score += 1;
    if (score) scored.push([score, key, value]);
  }
  scored.sort((a, b) => b[0] - a[0] || a[1].localeCompare(b[1]));
  return scored.slice(0, limit).map(([, key, value]) => [key, value]);
}

function translationMemory(entries) {
  const exact = new Map(entries);
  const approx = new Map();
  for (const [k, v] of entries) {
    const n = normal(k);
    if (!approx.has(n)) approx.set(n, { key: k, value: v });
  }
  return { exact, approx };
}

function readGlossary() {
  const glossaryPath = path.join(toolRoot, "tools", "zhcn-glossary.json");
  if (!fs.existsSync(glossaryPath)) throw new Error("zhCN glossary is missing: " + glossaryPath);
  let glossary;
  try {
    glossary = JSON.parse(fs.readFileSync(glossaryPath, "utf8"));
  } catch (e) {
    throw new Error("zhCN glossary is invalid JSON: " + glossaryPath + ": " + e.message);
  }
  if (!glossary || typeof glossary !== "object" || Array.isArray(glossary) || !Object.keys(glossary).length) {
    throw new Error("zhCN glossary must be a non-empty JSON object: " + glossaryPath);
  }
  return glossary;
}

function readReviewedOverrides() {
  // Exact reviewed translations are the highest priority source. The workflow
  // applies this file before translating, and every model path re-applies it
  // afterward so a model can never downgrade a vetted line.
  const file = path.join(toolRoot, "tools", "zhcn-overrides.json");
  if (!fs.existsSync(file)) return {};
  const data = JSON.parse(fs.readFileSync(file, "utf8"));
  if (!data || typeof data !== "object" || Array.isArray(data)) return {};
  return data;
}

function enforceReviewedOverrides(data, allowedKeys, opts = {}) {
  const overrides = readReviewedOverrides();
  const protectedUpstream = opts.preserveUpstream === false
    ? new Map()
    : readProtectedUpstreamEntries(opts.upstreamFile);
  let locked = 0;
  let preservedUpstream = 0;
  for (const [key, value] of Object.entries(overrides)) {
    if (!allowedKeys.has(key)) continue;
    if (typeof value !== "string" || !value.trim()) continue;
    if (protectedUpstream.has(key)) {
      const upVal = protectedUpstream.get(key);
      if (upVal !== value) {
        console.log(`::warning::Skipped reviewed override for ${JSON.stringify(key)} to preserve upstream translation.`);
      }
      preservedUpstream++;
      continue;
    }
    data[key] = value;
    locked++;
  }
  if (preservedUpstream) console.log(`Upstream preservation: kept ${preservedUpstream} upstream entr${preservedUpstream === 1 ? "y" : "ies"}`);
  if (locked) console.log(`Reviewed override lock: ${locked} entr${locked === 1 ? "y" : "ies"}`);
  return data;
}

function retryable(error) {
  return error && (error.retryable === true || error.timeout === true || error.status === 408 || error.status === 409 || error.status === 425 || error.status === 429 || error.status >= 500);
}

const softAllowedTranslations = new Map();

function isSoftAllowed(key, value) {
  return softAllowedTranslations.has(key) && softAllowedTranslations.get(key) === value;
}

function markSoftAllowed(key, value) {
  softAllowedTranslations.set(key, value);
}

function clearSoftAllowed() {
  softAllowedTranslations.clear();
}

const exhaustedModels = new Set();

function isModelExhausted(model) {
  return typeof model === "string" && exhaustedModels.has(model);
}

function markModelExhausted(model) {
  if (typeof model === "string" && model.trim()) {
    exhaustedModels.add(model.trim());
  }
}

function clearExhaustedModels() {
  exhaustedModels.clear();
}

function shouldSwitchModelImmediately(error) {
  if (!error) return false;
  const message = String(error.message || error);
  if (error.status === 404) return true;
  if (error.status === 429) {
    return /limit\s*:\s*0|per day|generate_content_free_tier_requests/i.test(message);
  }
  return false;
}

function envTrim(name) {
  const value = process.env[name];
  return typeof value === "string" ? value.trim() : "";
}

function requestModel() {
  return envTrim("OPENAI_MODEL") || "deepseek-v4.1-flash";
}

function reviewModels() {
  const configured = [
    envTrim("ZHCN_REVIEW_MODEL") || "deepseek-v4.1-flash",
    envTrim("ZHCN_REVIEW_FALLBACK_MODEL") || "deepseek-v4.1-flash",
    envTrim("ZHCN_REVIEW_LAST_MODEL") || "deepseek-v4.1-flash",
  ];
  const review = [...new Set(configured.filter(Boolean))];
  if (!envTrim("REVIEW_API_KEY")) return review;
  // Keep distinct model names, but reserve the final slot for the primary API
  // fallback even when it uses the same model name as a review stage. The
  // caller recognizes that last slot by index, so no marker is needed here.
  const primaryModel = requestModel();
  return [...review.filter((model) => model !== primaryModel), primaryModel];
}

function reviewModel() {
  return reviewModels()[0];
}

function batchSize() {
  return integerEnv("ZHCN_BATCH_SIZE", 12, 1);
}

function concurrency() {
  return integerEnv("ZHCN_CONCURRENCY", 1, 1);
}

function timeBudgetMs() {
  return integerEnv("ZHCN_TIME_BUDGET_MS", 0, 0);
}

function contextWindow() {
  return integerEnv("ZHCN_CONTEXT_LINES", 6, 0);
}

function requestTemperature() {
  const raw = process.env.AI_TEMPERATURE;
  if (raw == null || raw === "") return 0.15;
  const val = Number(raw);
  return Number.isFinite(val) && val >= 0 && val <= 2 ? val : 0.15;
}

function highRisk(key, ref) {
  const text = String(key);
  const holes = (text.match(/%(?:%|[-+0#]*\d*(?:\.\d+)?[cdiouxXeEfgGqs])/g) || []).length;
  const clauses = (text.match(/[.;:!?]|\b(?:and|or|but|if|when|while|unless|before|after)\b/gi) || []).length;
  const moduleName = String(ref || "").split(/[/:]/)[0];
  const technicalEnum = /\bkind\s*\([^)]*\b(?:unit|item|spell|world|compare)\b/i.test(text);
  const commandHeavy = /^\/[A-Za-z]/.test(text) && (/--/.test(text) || clauses >= 1 || text.length >= 40);
  // Short domain-sensitive terms frequently mistranslated out of context.
  const domainSensitive = /\b(?:passed|pass|roll|rolled|rolling|need|greed|post|posted|posting|buyout|deal|undercut|pill|ring|ticks|flight|landing|swing|usual)\b/i.test(text)
    || /\bpassed\b/i.test(String(ref || ""));
  const words = text.trim().split(/\s+/).filter(Boolean);
  const shortLabel = words.length > 0 && words.length <= 3 && /[A-Za-z]{2,}/.test(text);
  return text.length >= 80 || holes >= 2 || clauses >= 2 || /(?:^|[/_-])(?:new|unreleased)(?:[/_.-]|$)/i.test(moduleName) || technicalEnum || commandHeavy || domainSensitive || shortLabel;
}

function nearbyContext(cat, key, refs) {
  const window = contextWindow();
  if (!window) return [];
  const anchor = String((refs && refs[0]) || "");
  if (!anchor) return [];
  const file = anchor.replace(/:\d+$/, "");
  const line = Number((anchor.match(/:(\d+)$/) || [])[1] || 0);
  if (!file || !line) return [];
  const rows = [];
  for (const [other, item] of cat) {
    for (const at of item.refs) {
      const m = String(at).match(/^(.*):(\d+)$/);
      if (!m || m[1] !== file) continue;
      const n = Number(m[2]);
      if (other === key || Math.abs(n - line) > window) continue;
      rows.push([Math.abs(n - line), n, other]);
    }
  }
  rows.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  return rows.slice(0, window).map((row) => row[2]);
}

function buildReviewReferenceContext(cat, keys, translations, opts = {}) {
  const rawMaxItems = opts.maxItems == null ? process.env.ZHCN_REVIEW_CONTEXT_MAX_ITEMS : opts.maxItems;
  const rawMaxChars = opts.maxChars == null ? process.env.ZHCN_REVIEW_CONTEXT_MAX_CHARS : opts.maxChars;
  const maxItems = rawMaxItems == null || rawMaxItems === "" ? 20 : Number(rawMaxItems);
  const maxChars = rawMaxChars == null || rawMaxChars === "" ? 2500 : Number(rawMaxChars);
  if (!Number.isInteger(maxItems) || maxItems < 0 || !Number.isInteger(maxChars) || maxChars < 0) {
    throw new Error("Review reference limits must be non-negative integers");
  }
  if (!maxItems || !maxChars) return [];

  const targetKeys = new Set((keys || []).map((key) => String(key)));
  const sourceFiles = new Set();
  const keywords = new Set();
  for (const key of targetKeys) {
    const refs = (cat.get(key) && cat.get(key).refs) || [];
    for (const ref of refs) {
      const file = String(ref).replace(/:\d+$/, "");
      if (file) sourceFiles.add(file);
    }
    for (const word of String(key).toLowerCase().match(/[a-z]{3,}/g) || []) keywords.add(word);
  }
  if (!sourceFiles.size && !keywords.size) return [];

  const pairs = translations instanceof Map ? translations : new Map(Object.entries(translations || {}));
  const scored = [];
  for (const [key, value] of pairs) {
    if (targetKeys.has(key)) continue;
    if (typeof value !== "string" || !value.trim() || !/[\u3400-\u9fff]/.test(value)) continue;
    const item = cat.get(key);
    if (!item) continue;
    const english = String(key);
    const clauses = (english.match(/[.;:!?]|\b(?:and|or|but|if|when|while|unless|before|after)\b/gi) || []).length;
    if (english.length < 80 && !(english.length >= 50 && clauses >= 2)) continue;
    const refs = Array.isArray(item.refs) ? item.refs : [];
    const sourceLocation = String(refs[0] || "");
    const file = sourceLocation.replace(/:\d+$/, "");
    const lower = english.toLowerCase();
    let shared = 0;
    for (const word of keywords) if (lower.includes(word)) shared += 1;
    const sameFile = !!file && sourceFiles.has(file);
    if (!sameFile && !shared) continue;
    scored.push({
      en: english,
      zhCN: value,
      source_location: sourceLocation,
      score: (sameFile ? 5 : 0) + shared,
    });
  }
  scored.sort((a, b) => b.score - a.score || b.en.length - a.en.length || a.en.localeCompare(b.en));

  const out = [];
  let used = 0;
  for (const item of scored) {
    if (out.length >= maxItems) break;
    const cost = item.en.length + item.zhCN.length;
    if (used + cost > maxChars) continue;
    out.push({ en: item.en, zhCN: item.zhCN, source_location: item.source_location });
    used += cost;
  }
  return out;
}

function readCheckpoint() {
  try {
    const data = JSON.parse(fs.readFileSync(checkpointPath, "utf8"));
    const sha = process.env.ZHCN_CHECKPOINT_SHA || "";
    if (sha && data.sha && data.sha !== sha) return { sha, translations: {} };
    return { sha, translations: data.translations && typeof data.translations === "object" ? data.translations : {} };
  } catch (e) {
    return { sha: process.env.ZHCN_CHECKPOINT_SHA || "", translations: {} };
  }
}

function writeCheckpoint(translations) {
  const clean = {};
  for (const [key, value] of Object.entries(translations || {})) {
    if (validTranslation(key, value)) clean[key] = value;
  }
  fs.mkdirSync(path.dirname(checkpointPath), { recursive: true });
  fs.writeFileSync(checkpointPath, JSON.stringify({ sha: process.env.ZHCN_CHECKPOINT_SHA || "", translations: clean }, null, 2) + "\n", "utf8");
}

function clearCheckpoint() {
  try { fs.rmSync(checkpointPath, { force: true }); } catch (e) {}
}

function parseModelJson(responseText, singleKey = null) {
  let content;
  try {
    const data = JSON.parse(responseText);
    content = String(data.choices[0].message.content || "").trim();
  } catch (e) {
    throw Object.assign(new Error("AI returned unreadable response wrapper: " + String(responseText).slice(0, 1000)), { outputError: true });
  }
  const stripped = content.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
  let candidate = stripped;
  const first = candidate.indexOf("{");
  const last = candidate.lastIndexOf("}");
  if (first >= 0 && last > first) candidate = candidate.slice(first, last + 1);
  try {
    const parsed = JSON.parse(candidate);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
  } catch (_) {}
  if (singleKey !== null && stripped && !stripped.startsWith("{")) {
    return { [singleKey]: stripped };
  }
  throw Object.assign(new Error("AI returned invalid JSON: " + String(responseText).slice(0, 1000)), { outputError: true });
}

function buildSystemPrompt(glossary, opts = {}) {
  const baseRules = [
    "You translate World of Warcraft addon UI text (DaylightUI) from English to Simplified Chinese (zhCN).",
    "Return ONLY a valid JSON object mapping every input original_english key to its Simplified Chinese string; no markdown fences or extra commentary.",
    "Preserve every printf placeholder (%s, %d, %.1f, %02d, %%) and WoW color/texture code (|cAARRGGBB, |r, |T...|t) in the EXACT same count and order (do not rewrite as %1$s because LuaJIT tests run against standard format).",
    "While keeping placeholder order unchanged, structure the Chinese sentence naturally so each %s/%d refers to the exact same semantic role as in English (e.g. 'put up %s at %s' -> '上架了 %s，单价 %s', never swap item and price).",
    "Preserve exact leading and trailing whitespace of original_english (e.g. ' You passed.' -> ' 你已放弃。').",
    "Use natural, concise mainland Chinese World of Warcraft UI wording, full-width Chinese punctuation (，。：（）“”), ASCII ellipsis (...), and consistent terminology across both short labels and long descriptions.",
    "Domain disambiguation rules:",
    "- Auction House: Post=上架 (never 邮寄), Buyout=一口价 (never 直购价), Deposit=保管费, Undercut=压价, Undercut by (setting)=压价幅度, Deal price=优惠价阈值 (never 成交价), Usual price=常规价格 (never mix 通常/常见/平时).",
    "- Loot Rolls: Need=需求, Greed=贪婪, Pass=放弃 (never 通过), Pick ticks=选择标记 (never 跳数), With one roll=单个掷骰时.",
    "- UI & Bars: Fight pill=战斗胶囊 (never 药丸), portrait ring=头像环 (never 光环), Flight timer=飞行计时器, Welcome on landing=抵达欢迎, Swing timer=攻击计时条, Power bar=资源条, bar=计量条/计时条 except action bars and controller trigger bars=动作条, handle=控制柄; Ring color=环颜色; a ring of light / ripple=光圈 (never 光环, which means Aura in WoW); Daylight Special=Daylight 精选 (preset layout name, NEVER 特价); bare keyboard shortcut badges (e.g. Ctrl F, Alt+F4)=keep compact as Ctrl+F without adding explanatory words like （搜索）.",
    "- Unit frames: healer thresholds refer to 法力值, not health. A list grows up=向上延伸. Up / down and left / right are position offsets 上/下 and 左/右, not availability or alignment. Icons per row is a count; time left only under a minute hides only the timer, not the icon.",
    "- Mythic+ runs: key=钥石, rating=评分, best here=本地下城最佳成绩, over time=超时. Do not apply these to key bindings, PvP ratings or periodic damage/healing. A player's place is 地点. Talent loadout=配置, not 配装, 方案 or 配置方案. In specialization profile messages the first %s names a 专精, not a place.",
    "- Totems: Air totem=空气图腾, Earth totem=大地图腾, Fire totem=火焰图腾, Water totem=水之图腾.",
    "- Controller / Gamepad: Trigger / Trigger hints = 扳机键 / 扳机键提示 (NEVER 触发提示); Targeting markers (controller L/R friend/enemy indicators) = 选目标标记 (distinct from raid Target markers = 目标标记); shoulder button = 肩键.",
    "- WoW Classic / Forever windows & notices: stable = 兽栏 (NEVER 马厩); Layering = 位面 (NEVER 分层); Battle.net = 战网; Group finder = 队伍查找器 (NEVER 组队查找器); Scrapper = 拆解机; 'Game's ...' restyle switches = 游戏自带的... (keep uniform across sibling switches).",
    "WoW: Forever / Classic / SoD dungeon & LFG slang: translate idiomatic player phrases naturally instead of literally (e.g. 'Lava skip' = '跳岩浆', 'reels'/'reals' referring to Tarnished Undermine Real dungeon currency = '牌子' or '雷亚尔', NEVER fishing '卷线器').",
    "Group Finder & filter disambiguation: in Group Finder / filter UI, 'set'/'Sets' = '方案' (NEVER '套装', '集合', '组合', or '配置'); 'filter' = '筛选器' while 'Filters' / 'Filters %d' / 'Filters %s' button labels = '筛选' / '筛选 %d' / '筛选 %s' (NEVER '过滤器' or '过滤'); 'Groups' = '队伍' (NEVER '分组'); 'Only with ...' = '仅包含 ...' (parallel to 'Without ...' = '不含 ...'); 'have'/'need' for party role/class filters = '已有'/'缺少' (distinct from Loot Roll 'Need' = '需求'); 'Ask to Join' = '申请加入', 'Asked' = '已申请', 'group's leader' = '队长'.",
    "UI & technical disambiguation: 'key' in plugin/API registration errors = '键名' (NEVER keyboard '按键'); 'letters' in name-length limits = '字符'; 'Watch a reputation' = '追踪声望'; 'swing' (attack swing) = '平砍' (NEVER '挥砍'); 'Dialogue' in WoW frame strata (Background/Low/Medium/High/Dialogue) = '对话框'; 'Incoming heals' / 'Incoming heal' = '预估治疗' (NEVER '即将到来的治疗', '在途治疗', or '受到的治疗'); 'Border glow' = '边框发光' (NEVER '边框光效'/'边框辉光'/'边框光晕'), 'Glow color' = '发光颜色' (NEVER '光效颜色'/'光晕颜色'); 'Report chat' = '举报聊天'.",
    "Cross-entry consistency: when a description refers to localized in-game UI state text (e.g. DEAD -> '死亡' from L[\"DEAD\"]) or quotes sibling UI option labels (such as 'Empties from full' = '从满条清空', 'Fills up' = '像施法一样逐渐填满', 'Glow tip' = '亮边', 'One color' = '单色', 'General' = '常规'), use their actual Chinese UI labels rather than raw English words, and keep '重载界面' / '新增：' / '满条' / whisper-tab ('“密语”标签页') phrasing consistent across parallel strings.",
    "Legacy terminology lock: 'Dishonorable kills' = '非荣誉击杀' (NEVER '不名誉击杀'); 'minimap' = '小地图' (NEVER '微缩地图', distinct from 'small map' = non-maximized World Map '缩小后的地图'); 'Leader tools' = '队长工具' (NEVER '领袖工具'); 'crown' / 'Leader crown' = '皇冠' / '队长皇冠' (NEVER '王冠' / '领袖皇冠'); 'Raid leader' = '团长' (NEVER '团队领袖'); 'Swing timer' = '攻击计时条' (NEVER '平砍计时条'/'挥砍计时条'); 'reload' = '重载界面' (NEVER '重新加载'); 'Flat' = '平面' (NEVER '填充').",
    "Keep PvP, PvE, RP, DPS, HPS, NPC, UI, slash commands, font names, URLs and code identifiers in English. Add-on names (Hekili, Spoken, Auctionator, BigWigs, Deadly Boss Mods, Baganator, Bagnon, Questie, Attune, OPie, NeedRoll, PrettyTooltip, RestedXP Guides, Forever Dungeon Journal, Raider.IO, TSM, etc.) must NEVER be translated, paraphrased, or extended with parenthetical notes (e.g. keep 'Hekili' as 'Hekili', never 'Hekili（技能循环助手）'; keep 'Spoken' as 'Spoken', never '语音').",
    "Exact reviewed entries in approved_translation_memory outrank guesses. Use source_location and nearby_ui_text to disambiguate short UI labels; never return them as translations.",
  ];

  if (opts.review) {
    baseRules.unshift(
      "You are the senior Simplified Chinese reviewer for DaylightUI (World of Warcraft addon). Each item includes original_english, source_location, nearby_ui_text, and draft_zhCN. Do NOT rubber-stamp draft_zhCN: first understand original_english in context, then actively rewrite draft_zhCN whenever you spot (1) typos, extra/missing characters, or broken Chinese grammar; (2) stiff machine-translation phrasing — polish into crisp, idiomatic mainland China WoW UI wording; (3) context mistranslations (e.g. Set=套装 on item cards, Show from=起显层数 for stack threshold, bubble's line=强调线, official zhCN spell names like Redoubt=盾牌壁垒); (4) symbol/direction mismatches (e.g. / vs \\); or (5) inconsistent wording across sibling options in the same panel. Preserve placeholders, WoW escape codes, and exact leading/trailing spaces."
    );
    baseRules.push(
      "long_description_reference is READ-ONLY CONTEXT (只读参考，禁止输出到返回的 JSON 中). Use it only to review strings_to_translate: (a) short option labels and Chinese names quoted in long descriptions must agree (e.g. 最长优先, 装备方案); (b) symmetric options in one group must use consistent wording (e.g. Buff order / Debuff order both use 排序); (c) use long explanations to resolve ambiguous English in this UI (Channel ticks = cast-bar tick marks, Groups = bag grouping, not party grouping). Return ONLY keys from strings_to_translate; never output long_description_reference keys."
    );
  }

  if (opts.feedback) {
    const feedback = String(opts.feedback);
    baseRules.push("A previous validated attempt failed: " + feedback);
    if (/Placeholder mismatch:/i.test(feedback)) {
      let sequenceText = null;
      const sequenceMatch = feedback.match(/expected placeholder order\s+(\[[^\]]*\])/i);
      if (sequenceMatch) {
        sequenceText = sequenceMatch[1];
      } else {
        const mismatch = feedback.match(/Placeholder mismatch:\s*("(?:\\.|[^"\\])*")/i);
        if (mismatch) {
          try {
            sequenceText = JSON.stringify(specifiers(JSON.parse(mismatch[1])));
          } catch (_) {}
        }
      }
      if (sequenceText) {
        baseRules.push("The original English placeholder sequence, in strict left-to-right order, is " + sequenceText + ". Rewrite the Chinese word order so the translated placeholders appear in EXACTLY this same sequence.");
      }
      baseRules.push("Never repeat the previously failed translation unchanged; fix the exact placeholder-order mismatch.");
    }
    baseRules.push("Correct that exact problem and return the full JSON object again.");
  }

  baseRules.push("Required glossary: " + JSON.stringify(glossary));
  return baseRules.join("\n");
}

async function requestOnce(batch, memory, fetchImpl = globalThis.fetch, opts = {}) {
  const reviewKey = envTrim("REVIEW_API_KEY");
  const model = opts.model || (opts.review === true ? reviewModel() : requestModel());
  const useReviewEndpoint = opts.review === true && !!reviewKey && opts.route !== "primary";
  const key = useReviewEndpoint
    ? reviewKey
    : (envTrim("API_KEY") || envTrim("OPENAI_API_KEY"));
  if (!key) throw new Error("Repository secret API_KEY is not set");
  const base = (useReviewEndpoint
    ? (envTrim("REVIEW_BASE_URL") || envTrim("OPENAI_BASE_URL") || "https://ai.levis0792.cn:18787/v1")
    : (envTrim("OPENAI_BASE_URL") || "https://ai.levis0792.cn:18787/v1")).replace(/\/$/, "");
  const context = relatedMemory(memory, batch);
  const glossary = readGlossary();
  const system = buildSystemPrompt(glossary, opts);
  const requested = batch.map(([original_english, source_location, nearby_ui_text, draft_zhCN]) => {
    const row = { original_english, source_location, nearby_ui_text: nearby_ui_text || [] };
    if (opts.review && typeof draft_zhCN === "string" && draft_zhCN) {
      row.draft_zhCN = draft_zhCN;
    }
    return row;
  });
  const userData = { approved_translation_memory: context, strings_to_translate: requested };
  if (opts.review && Array.isArray(opts.reviewReferences) && opts.reviewReferences.length) {
    userData.long_description_reference_note = "只读参考，禁止输出到返回的 JSON 中；仅用于核对短选项名、对称术语和多义词语境。";
    userData.long_description_reference = opts.reviewReferences.map((item) => ({
      en: String(item.en || ""),
      zhCN: String(item.zhCN || ""),
      source_location: String(item.source_location || ""),
    }));
  }
  const user = JSON.stringify(userData, null, 2);
  const payload = {
    model,
    temperature: requestTemperature(),
    messages: [{ role: "system", content: system }, { role: "user", content: user }],
  };
  if (process.env.AI_JSON_MODE === "true") {
    payload.response_format = { type: "json_object" };
  }
  let res;
  try {
    res = await fetchImpl(base + "/chat/completions", {
      signal: AbortSignal.timeout(Number(process.env.AI_TIMEOUT_MS || 120000)),
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + key },
      body: JSON.stringify(payload),
    });
  } catch (e) {
    if (e && (e.name === "TimeoutError" || e.name === "AbortError")) e.timeout = true;
    throw e;
  }
  const text = await res.text();
  if (!res.ok) {
    const error = new Error("AI request failed (" + res.status + "): " + text.slice(0, 1000));
    error.status = res.status;
    throw error;
  }
  const parsed = parseModelJson(text, batch.length === 1 ? batch[0][0] : null);
  const out = {};
  for (const [k] of batch) {
    let v = parsed[k];
    if ((typeof v !== "string" || !v.trim()) && batch.length === 1) {
      const values = Object.entries(parsed).filter(
        ([, item]) => typeof item === "string" && item.trim(),
      );
      if (
        values.length === 1 &&
        (values[0][0] === k || normal(values[0][0]) === normal(k))
      ) {
        v = values[0][1];
      }
    }
    if (typeof v !== "string" || !v.trim()) throw Object.assign(new Error("AI omitted: " + JSON.stringify(k) + "; returned keys: " + JSON.stringify(Object.keys(parsed))), { outputError: true });
    if (v.includes("\uFFFD")) throw Object.assign(new Error("AI returned a replacement character: " + JSON.stringify(k)), { outputError: true });
    if (!formatOk(k, v)) {
      const expectedOrder = specifiers(k);
      throw Object.assign(
        new Error("Placeholder mismatch: " + JSON.stringify(k) + " -> " + JSON.stringify(v) + "; expected placeholder order " + JSON.stringify(expectedOrder)),
        { outputError: true, placeholderOrder: expectedOrder, originalEnglish: k, failedTranslation: v },
      );
    }
    if (!codesOk(k, v)) throw Object.assign(new Error("Color/texture code mismatch: " + JSON.stringify(k) + " -> " + JSON.stringify(v)), { outputError: true });
    if (!edgeSpacesMatch(k, v)) throw Object.assign(new Error("Leading/trailing space mismatch: " + JSON.stringify(k) + " -> " + JSON.stringify(v)), { outputError: true });
    if (!isLockedOverrideValue(k, v) && !isSoftAllowed(k, v) && englishLeftover(k, v)) {
      const hardErr = isHardTranslationError(k, v);
      if (hardErr) {
        throw Object.assign(new Error(`AI left the string in English (${hardErr}): ${JSON.stringify(k)} -> ${JSON.stringify(v)}`), { outputError: true, hardError: true });
      }
      if (opts.isRepair === true) {
        markSoftAllowed(k, v);
        console.log(`Warning: Soft-allowing confirmed English technical/proper literal after repair pass: ${JSON.stringify(k)} -> ${JSON.stringify(v)}`);
      } else {
        throw Object.assign(new Error("AI left the string in English: " + JSON.stringify(k) + " -> " + JSON.stringify(v)), { outputError: true, needsRepair: true });
      }
    }
    out[k] = v;
  }
  return out;
}

function integerEnv(name, fallback, minimum) {
  const raw = process.env[name];
  if (raw == null || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || !Number.isInteger(value) || value < minimum) {
    throw new Error(name + " must be an integer >= " + minimum);
  }
  return value;
}

async function requestBatch(batch, memory, opts = {}) {
  const targetModel = opts.model || (opts.review === true ? reviewModel() : requestModel());
  if (isModelExhausted(targetModel)) {
    const exhaustedErr = new Error(`Model ${targetModel} is exhausted for this run; skipping`);
    exhaustedErr.status = 429;
    exhaustedErr.exhausted = true;
    throw exhaustedErr;
  }
  const fetchImpl = opts.fetchImpl || globalThis.fetch;
  const tries = opts.retries || integerEnv("AI_RETRIES", 3, 1);
  const wait = opts.wait || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const logLevel = opts.logLevel || "error";
  const annotate = opts.annotateErrors !== false && logLevel === "error";
  const logAttempt = (message) => {
    if (logLevel === "silent") return;
    if (logLevel === "warning") console.log("Warning: " + message);
    else {
      console.error(message);
      if (annotate) console.log("::error::" + message);
    }
  };
  let last;
  for (let attempt = 1; attempt <= tries; attempt++) {
    try {
      return await requestOnce(batch, memory, fetchImpl, {
        review: opts.review === true,
        route: opts.route,
        model: opts.model,
        feedback: opts.feedback,
        reviewReferences: opts.reviewReferences,
        isRepair: opts.isRepair === true,
      });
    } catch (e) {
      last = e;
      if (e.outputError) break;
      const switchNow = shouldSwitchModelImmediately(e);
      if (switchNow) {
        const usedModel = opts.model || (opts.review === true ? reviewModel() : requestModel());
        markModelExhausted(usedModel);
      }
      const canRetry = retryable(e);
      const message = "AI batch attempt " + attempt + "/" + tries + " failed: " + (e.message || e);
      logAttempt(switchNow ? message + "; switching model immediately" : message);
      if (switchNow || !canRetry || attempt === tries) break;
      const delay = Math.min(30000, integerEnv("AI_RETRY_BASE_MS", 1500, 0) * (2 ** (attempt - 1)));
      if (logLevel === "error") console.error("Retrying in " + delay + "ms");
      await wait(delay);
    }
  }
  if (last && last.outputError && batch.length > 1) {
    console.error("Retrying the failed batch one string at a time.");
    const out = {};
    const failed = [];
    for (const row of batch) {
      try { Object.assign(out, await requestBatch([row], memory, { ...opts, retries: tries, wait })); }
      catch (e) { failed.push({ key: row[0], error: e.message || String(e) }); }
    }
    if (!failed.length) return out;
    const error = new Error("AI failed for " + failed.length + " of " + batch.length + " strings: " + failed.map((x) => JSON.stringify(x.key) + " (" + x.error + ")").join("; "));
    error.outputError = true;
    error.translations = out;
    error.failedKeys = failed.map((x) => x.key);
    throw error;
  }
  if (last && last.outputError) throw last;
  if (last && !retryable(last)) throw last;
  const deferred = new Error("AI batch failed after " + tries + " attempts: " + (last && (last.message || last)));
  deferred.deferred = true;
  deferred.retryable = true;
  if (last) {
    deferred.status = last.status;
    deferred.timeout = last.timeout;
  }
  throw deferred;
}

function orderRemainingForContext(keys, cat) {
  const byFile = new Map();
  for (const k of keys) {
    const ref = String(((cat.get(k) && cat.get(k).refs) || [])[0] || "");
    const file = ref.replace(/:\d+$/, "") || "__misc__";
    if (!byFile.has(file)) byFile.set(file, []);
    byFile.get(file).push(k);
  }
  const ordered = [];
  const files = [...byFile.keys()].sort();
  for (const file of files) {
    const group = byFile.get(file);
    group.sort((a, b) => b.length - a.length || a.localeCompare(b));
    ordered.push(...group);
  }
  return ordered;
}


async function consistencyPass(keys, result, opts = {}) {
  if (!Array.isArray(keys) || keys.length < 2) return 0;
  if (process.env.ZHCN_CONSISTENCY === "false" || process.env.ZHCN_REVIEW === "false") return 0;
  const fetchImpl = opts.fetchImpl || globalThis.fetch;
  const reviewKey = envTrim("REVIEW_API_KEY");
  const model = opts.model || reviewModel();
  if (isModelExhausted(model)) return 0;
  const useReviewEndpoint = !!reviewKey && opts.route !== "primary";
  const key = useReviewEndpoint ? reviewKey : (envTrim("API_KEY") || envTrim("OPENAI_API_KEY"));
  if (!key) return 0;
  const base = (useReviewEndpoint
    ? (envTrim("REVIEW_BASE_URL") || envTrim("OPENAI_BASE_URL") || "https://ai.levis0792.cn:18787/v1")
    : (envTrim("OPENAI_BASE_URL") || "https://ai.levis0792.cn:18787/v1")).replace(/\/$/, "");
  const chunkMax = integerEnv("ZHCN_CONSISTENCY_MAX", 150, 2);
  const glossary = readGlossary();
  const system = [
    "You are the final Simplified Chinese (zhCN) consistency editor for DaylightUI (World of Warcraft addon).",
    "You are given ALL newly translated entries from this update as a JSON object mapping original_english -> current_zhCN.",
    "Inspect the entire set together and fix ONLY entries that have real defects:",
    "1. Cross-entry terminology drift: if the same English feature/UI concept was translated inconsistently across entries (e.g. 占领标签 vs 占领标记 vs 胶囊标记, 概览 vs 统计 vs 摘要, 开局倒计时 vs 开始倒计时), unify ALL of them to the single best Chinese term, and ensure long descriptions quote the exact short option label.",
    "2. Symmetric/paired options: keep paired controls aligned (e.g. 设为置顶 / 取消置顶, +1 级 / +%d 级, 今日信息 / 今日信息：%s).",
    "3. Official mainland China WoW terminology for battleground locations, buffs, spells, and UI terms (e.g. Stables=兽栏, Well Fed=进食充分, Rank=会阶, Message of the day=今日信息).",
    "4. Multi-placeholder semantic order (never swap %d/%s roles, e.g. 'Missing on %d of %d' -> '有 %d 名缺少（共 %d 名）'), typos, and stray spaces inside Chinese phrases (e.g. '预览 最后之光' -> '预览最后之光').",
    "Return ONLY a valid JSON object containing the subset of keys that need changes: { \"original_english\": \"improved_zhCN\" }.",
    "If everything is already consistent and accurate, return {}.",
    "Never invent keys not in the input. Preserve all printf placeholders (%s, %d, etc.) in exact count and order, WoW escape codes, and leading/trailing spaces.",
    "Required glossary: " + JSON.stringify(glossary),
  ].join("\n");

  let applied = 0;
  for (let i = 0; i < keys.length; i += chunkMax) {
    if (opts.budgetMs > 0 && opts.startedAt && Date.now() - opts.startedAt >= opts.budgetMs) {
      console.log("Consistency pass skipped due to soft time budget.");
      break;
    }
    const slice = keys.slice(i, i + chunkMax);
    const translations = {};
    for (const k of slice) {
      if (typeof result[k] === "string") translations[k] = result[k];
    }
    if (Object.keys(translations).length < 2) continue;
    const payload = {
      model,
      temperature: requestTemperature(),
      messages: [
        { role: "system", content: system },
        { role: "user", content: JSON.stringify({ translations }, null, 2) },
      ],
    };
    if (process.env.AI_JSON_MODE === "true") {
      payload.response_format = { type: "json_object" };
    }
    try {
      const res = await fetchImpl(base + "/chat/completions", {
        signal: AbortSignal.timeout(Number(process.env.AI_TIMEOUT_MS || 120000)),
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + key },
        body: JSON.stringify(payload),
      });
      const text = await res.text();
      if (!res.ok) {
        console.log(`::warning::Consistency pass request failed (${res.status}); keeping reviewed translations.`);
        continue;
      }
      const parsed = parseModelJson(text);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
      for (const [k, v] of Object.entries(parsed)) {
        if (!Object.prototype.hasOwnProperty.call(translations, k)) continue;
        if (typeof v !== "string" || !v.trim() || v === result[k]) continue;
        if (!validTranslation(k, v)) continue;
        if (englishLeftover(k, v)) continue;
        result[k] = v;
        applied++;
      }
    } catch (e) {
      console.log("::warning::Consistency pass skipped after error: " + (e && (e.message || e)));
    }
  }
  return applied;
}

async function translate(opts = {}) {
  const fetchImpl = opts.fetchImpl || globalThis.fetch;
  const reviewKeyEnabled = !!envTrim("REVIEW_API_KEY");
  const reviewBaseEnabled = !!envTrim("REVIEW_BASE_URL");
  console.log(
    "AI config: primary model=" + requestModel() +
    ", review models=" + reviewModels().join(",") +
    ", independent REVIEW_API_KEY=" + (reviewKeyEnabled ? "enabled" : "disabled") +
    ", REVIEW_BASE_URL=" + (reviewBaseEnabled ? "enabled" : "disabled"),
  );
  const { cat, entries, english } = report({ missingOnly: true });
  const missing = [...new Set([
    ...[...cat.keys()].filter((k) => !entries.has(k)),
    ...english,
  ])];
  if (!missing.length) return;

  const memory = translationMemory(entries);
  const checkpoint = readCheckpoint();
  const result = {};
  for (const k of missing) {
    const saved = checkpoint.translations[k];
    const hit = memory.approx.get(normal(k));
    if (saved && validTranslation(k, saved)) {
      result[k] = saved;
    } else if (hit && sameEdgeFormat(k, hit.key) && validTranslation(k, hit.value)) {
      result[k] = hit.value;
    }
  }
  writeCheckpoint(result);

  const rawRemaining = missing.filter((k) => !(k in result));
  const remaining = orderRemainingForContext(rawRemaining, cat);
  console.log(`Translation memory reused: ${missing.length - remaining.length}`);
  console.log(`AI translation needed: ${remaining.length}`);

  const startedAt = Date.now();
  const budgetMs = opts.timeBudgetMs !== undefined ? Math.max(0, Number(opts.timeBudgetMs) || 0) : timeBudgetMs();
  const exitFn = typeof opts.exit === "function" ? opts.exit : (code) => process.exit(code);
  const size = batchSize();
  const workerCount = opts.concurrency !== undefined ? Math.max(1, Number(opts.concurrency) || 1) : concurrency();
  const batches = [];
  for (let i = 0; i < remaining.length; i += size) {
    batches.push({
      index: i / size + 1,
      rows: remaining.slice(i, i + size).map((k) => [k, cat.get(k).refs.slice(0, 3).join(", "), nearbyContext(cat, k, cat.get(k).refs)]),
    });
  }
  const failed = [];
  let nextBatch = 0;
  let budgetExceeded = false;

  async function processOneBatch(item) {
    const batch = item.rows;
    console.log(`AI batch ${item.index}/${batches.length} (${batch.length} strings)`);
    const batchMemory = translationMemory(new Map([...entries, ...Object.entries(result)]));
    try {
      Object.assign(result, await requestBatch(batch, batchMemory, { fetchImpl }));
      writeCheckpoint(result);
    } catch (e) {
      console.error(`AI batch ${item.index} still failed: ${e.message || e}`);
      const recovered = e.translations || {};
      Object.assign(result, recovered);
      writeCheckpoint(result);
      const retryRows = batch.filter(([key]) => !(key in recovered));
      let repaired = {};
      if (retryRows.length) {
        const useReviewRepair = !!envTrim("REVIEW_API_KEY");
        const isTransientFailure = e.deferred === true || e.timeout === true || retryable(e);
        const primary = requestModel();
        const altModels = reviewModels().filter((m) => m !== primary && !isModelExhausted(m));
        // On transient/timeout failures, never waste another full retry cycle on the exact
        // same primary model that just timed out; switch straight to an alternate model if one exists.
        const repairModels = isTransientFailure
          ? altModels
          : (useReviewRepair ? reviewModels() : [primary]);
        let repairLastError;
        for (let modelIndex = 0; modelIndex < repairModels.length; modelIndex++) {
          const model = repairModels[modelIndex];
          if (isModelExhausted(model)) continue;
          const primaryFallback = useReviewRepair && modelIndex === repairModels.length - 1 && model === primary;
          if (isTransientFailure) {
            console.log("AI transient fallback from " + primary + " to " + model + " for batch " + item.index);
          } else if (primaryFallback && repairLastError && modelIndex > 0) {
            console.log("AI repair fallback to primary model " + model + " after review model failure: " + (repairLastError.message || repairLastError));
          }
          try {
            repaired = await requestBatch(
              retryRows,
              translationMemory(new Map([...entries, ...Object.entries(result)])),
              {
                fetchImpl,
                feedback: isTransientFailure
                  ? undefined
                  : "若为漏翻请补译；若确认是专有名词/插件名/字体名/语言原名/代码指令，则保留英文。硬性要求：严禁返回空译文，严禁遗漏或破坏%s等占位符，严禁通用UI动作词如Open/Save原样未翻。原失败详情: " + String(e.message || e),
                review: useReviewRepair && !primaryFallback,
                isRepair: !isTransientFailure,
                route: primaryFallback ? "primary" : (useReviewRepair ? "review" : "primary"),
                model,
                logLevel: modelIndex < repairModels.length - 1 ? "warning" : "silent",
                annotateErrors: false,
              },
            );
            repairLastError = undefined;
            Object.assign(result, repaired);
            writeCheckpoint(result);
            break;
          } catch (repairError) {
            repairLastError = repairError;
            if (shouldSwitchModelImmediately(repairError)) {
              markModelExhausted(model);
            }
            if (modelIndex === repairModels.length - 1) {
              const message = `AI repair pass failed after all fallback models: ${repairError.message || repairError}`;
              console.error(message);
              console.log("::error::" + message);
            }
          }
        }
      }
      for (const [key] of retryRows) {
        if (!(key in repaired)) {
          failed.push({
            key,
            error: String(e.message || e),
            deferred: e.deferred === true || retryable(e),
          });
        }
      }
    }
  }

  const workers = Array.from({ length: Math.min(workerCount, Math.max(1, batches.length)) }, async () => {
    while (nextBatch < batches.length) {
      if (budgetMs > 0 && Date.now() - startedAt >= budgetMs) {
        budgetExceeded = true;
        return;
      }
      const item = batches[nextBatch++];
      await processOneBatch(item);
    }
  });
  await Promise.all(workers);

  if (budgetExceeded && nextBatch < batches.length) {
    writeCheckpoint(result);
    const pendingCount = batches.slice(nextBatch).reduce((sum, b) => sum + b.rows.length, 0);
    const reportPath = path.join(root, "tools", "reports", "zhcn-ai.json");
    fs.mkdirSync(path.dirname(reportPath), { recursive: true });
    fs.writeFileSync(reportPath, JSON.stringify({
      status: "deferred",
      reason: "time-budget",
      translations: result,
      failed,
      reviewFailures: [],
    }, null, 2) + "\n", "utf8");
    console.error(`Translation deferred: time budget reached (${Math.round((Date.now() - startedAt) / 1000)}s); ${pendingCount} string(s) remaining. Progress checkpoint kept for the next run.`);
    console.log("::notice::Translation deferred after reaching the soft time budget; progress checkpoint saved for the next run.");
    return exitFn(2);
  }

  if (failed.length) {
    const deferred = failed.filter((item) => item.deferred).length;
    const reportPath = path.join(root, "tools", "reports", "zhcn-ai.json");
    fs.mkdirSync(path.dirname(reportPath), { recursive: true });
    fs.writeFileSync(reportPath, JSON.stringify({
      status: deferred === failed.length ? "deferred" : "failed",
      translations: result,
      failed,
      reviewFailures: [],
    }, null, 2) + "\n", "utf8");
    if (deferred === failed.length) {
      console.error(`Translation deferred: ${deferred} temporary API failure(s). Progress checkpoint kept for the next run.`);
      console.log("::notice::Translation deferred because of a temporary API issue; this run is not a translation-quality failure.");
      return exitFn(2);
    }
    console.error(`Translation incomplete: ${failed.length} AI failures (${deferred} deferred). Progress checkpoint kept for the next run.`);
    return exitFn(1);
  }

  // Second pass (Draft-Review): for normal incremental updates (<= ZHCN_REVIEW_ALL_MAX),
  // review every new string so typos and stiff phrasing never slip through; for huge
  // releases, focus on high-risk rows and terminology violations.
  const preReviewMap = new Map(Object.entries(result));
  const termViolationKeys = new Set(terminologyViolations(preReviewMap).map((item) => item.key));
  const reviewAllMax = integerEnv("ZHCN_REVIEW_ALL_MAX", 0, 0);
  const reviewAll = reviewAllMax > 0 && remaining.length <= reviewAllMax;
  const risky = reviewAll
    ? [...remaining]
    : remaining.filter((k) => highRisk(k, (cat.get(k).refs || [])[0]) || termViolationKeys.has(k));
  const reviewFailures = [];
  if (risky.length && process.env.ZHCN_REVIEW !== "false") {
    const reviewMemory = translationMemory(new Map([...entries, ...Object.entries(result)]));
    const reviewTranslations = new Map([...entries, ...Object.entries(result)]);
    const models = reviewModels();
    const reviewBatchSize = integerEnv("ZHCN_REVIEW_BATCH_SIZE", 6, 1);
    const reviewBatches = [];
    for (let i = 0; i < risky.length; i += reviewBatchSize) {
      reviewBatches.push({ index: i / reviewBatchSize + 1, keys: risky.slice(i, i + reviewBatchSize) });
    }
    let nextReview = 0;
    const reviewWorkers = Array.from({ length: Math.min(workerCount, Math.max(1, reviewBatches.length)) }, async () => {
      while (nextReview < reviewBatches.length) {
        if (budgetMs > 0 && Date.now() - startedAt >= budgetMs) {
          console.log(`Review time budget reached after ${nextReview}/${reviewBatches.length} review batches; keeping completed translations.`);
          return;
        }
        const batchItem = reviewBatches[nextReview++];
        const keys = batchItem.keys;
        const rows = keys.map((k) => [
          k,
          cat.get(k).refs.slice(0, 3).join(", "),
          nearbyContext(cat, k, cat.get(k).refs),
          result[k],
        ]);
        const reviewReferences = buildReviewReferenceContext(cat, keys, reviewTranslations);
        let reviewed;
        let lastError;
        let previousReviewError;
        for (let modelIndex = 0; modelIndex < models.length; modelIndex++) {
          const model = models[modelIndex];
          if (isModelExhausted(model)) continue;
          const primaryFallback = !!envTrim("REVIEW_API_KEY") && modelIndex === models.length - 1 && model === requestModel();
          if (primaryFallback && previousReviewError && modelIndex > 0) {
            console.log("Review fallback to primary model " + model + " after review model failure: " + (previousReviewError.message || previousReviewError));
          }
          try {
            reviewed = await requestBatch(rows, reviewMemory, {
              fetchImpl,
              review: true,
              route: primaryFallback ? "primary" : "review",
              model,
              reviewReferences,
              logLevel: modelIndex < models.length - 1 ? "warning" : "silent",
              annotateErrors: false,
            });
            previousReviewError = undefined;
            break;
          } catch (e) {
            lastError = e;
            previousReviewError = e;
            if (shouldSwitchModelImmediately(e)) {
              markModelExhausted(model);
            }
            if (modelIndex === models.length - 1) {
              const message = "Review failed after all fallback models for batch " + batchItem.index + ": " + (e.message || e);
              console.error(message);
              console.log("::error::" + message);
            }
          }
        }
        if (reviewed) Object.assign(result, reviewed);
        else for (const k of keys) reviewFailures.push({ key: k, error: String((lastError && lastError.message) || lastError || "review omitted") });
      }
    });
    await Promise.all(reviewWorkers);
  }
  console.log("High-risk strings reviewed: " + risky.length + (reviewFailures.length ? " (" + reviewFailures.length + " failed)" : ""));
  const consistencyEdits = await consistencyPass(remaining, result, { fetchImpl, budgetMs, startedAt });
  console.log("Consistency pass adjustments: " + consistencyEdits);

  enforceReviewedOverrides(result, new Set(cat.keys()));
  const terminology = terminologyViolations(new Map([...entries, ...Object.entries(result)]));

  const reportPath = path.join(root, "tools", "reports", "zhcn-ai.json");
  fs.mkdirSync(path.dirname(reportPath), { recursive: true });
  fs.writeFileSync(reportPath, JSON.stringify({
    status: "success",
    translations: result,
    failed,
    reviewFailures,
    terminology,
  }, null, 2) + "\n", "utf8");

  applyData(result, "AI translation", { replace: true });
  const after = report();
  if (after.missing.length || after.english.length || after.bad.length || after.stale.length) {
    console.error(`Translation incomplete: ${after.missing.length} missing, ${after.english.length} English leftovers, ${after.bad.length} invalid, ${after.stale.length} removed. Progress checkpoint kept for the next run.`);
    process.exit(1);
  }
  clearCheckpoint();
}

// Full consensus pass: ask several models for the same source, then ask a
// judge model to choose the best candidate. Progress is checkpointed so a
// GitHub job timeout can resume on the next run instead of starting over.
function consensusFile() {
  return path.join(root, "tools", "reports", "zhcn-consensus.json");
}

function readConsensus() {
  const file = consensusFile();
  if (!fs.existsSync(file)) return { batches: {} };
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function writeConsensus(data) {
  const file = consensusFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data, null, 2) + "\n", "utf8");
}

async function judgeCandidates(judge, candidates, keys, fetchImpl = globalThis.fetch) {
  const key = envTrim("API_KEY") || envTrim("OPENAI_API_KEY");
  if (!key) throw new Error("Repository secret API_KEY is not set");
  const base = (envTrim("OPENAI_BASE_URL") || "https://ai.levis0792.cn:18787/v1").replace(/\/$/, "");
  const glossary = readGlossary();
  const prompt = [
    {
      role: "system",
      content: [
        "You are the senior Simplified Chinese reviewer for a World of Warcraft addon (DaylightUI).",
        "Pick or merge the best translation for each English key.",
        "Preserve every printf placeholder, color/texture code, and leading/trailing whitespace exactly.",
        "Return ONLY a valid JSON object mapping each English key to the final Chinese string; no markdown.",
        "Required glossary: " + JSON.stringify(glossary),
      ].join("\n"),
    },
    { role: "user", content: JSON.stringify({ candidates }, null, 2) },
  ];
  const payload = { model: judge, temperature: requestTemperature(), messages: prompt };
  if (process.env.AI_JSON_MODE === "true") {
    payload.response_format = { type: "json_object" };
  }
  const res = await fetchImpl(base + "/chat/completions", {
    signal: AbortSignal.timeout(Number(process.env.AI_TIMEOUT_MS || 120000)),
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + key },
    body: JSON.stringify(payload),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Judge ${judge} failed (${res.status}): ${text.slice(0, 1000)}`);
  const parsed = parseModelJson(text, keys.length === 1 ? keys[0] : null);
  for (const k of keys) {
    if (!validTranslation(k, parsed[k])) {
      throw new Error("Judge returned an invalid translation for " + JSON.stringify(k));
    }
  }
  return parsed;
}

async function translateConsensus(opts = {}) {
  const fetchImpl = opts.fetchImpl || globalThis.fetch;
  const { cat, entries } = report({ missingOnly: true });
  const missing = [...cat.keys()].filter((k) => !entries.has(k));
  if (!missing.length) {
    console.log("Consensus pass: nothing missing.");
    return;
  }
  const size = integerEnv("ZHCN_CONSENSUS_BATCH_SIZE", 10, 1);
  const judge = process.env.ZHCN_JUDGE_MODEL || "deepseek-v4.1-flash";
  const models = (process.env.ZHCN_CONSENSUS_MODELS || "deepseek-v4.1-flash")
    .split(",").map((x) => x.trim()).filter(Boolean);
  const state = readConsensus();
  state.batches = state.batches || {};
  const total = Math.ceil(missing.length / size);
  for (let i = 0; i < missing.length; i += size) {
    const keys = missing.slice(i, i + size);
    const id = keys[0];
    if (state.batches[id] && state.batches[id].complete) {
      console.log(`Consensus batch ${i / size + 1}/${total}: already done.`);
      continue;
    }
    const memory = translationMemory(entries);
    const rows = keys.map((k) => [k, cat.get(k).refs.slice(0, 3).join(", "), nearbyContext(cat, k, cat.get(k).refs)]);
    const candidates = {};
    for (const model of models) {
      console.log(`Consensus batch ${i / size + 1}/${total}: ${model}`);
      try { candidates[model] = await requestBatch(rows, memory, { fetchImpl, model }); }
      catch (e) { console.error(`Candidate ${model} failed: ${e.message || e}`); }
    }
    if (!Object.keys(candidates).length) throw new Error("Every consensus candidate failed for this batch");
    const parsed = await judgeCandidates(judge, candidates, keys, fetchImpl);
    state.batches[id] = { complete: true, translations: parsed };
    writeConsensus(state);
  }
  const allowed = new Set(cat.keys());
  const final = {};
  for (const batch of Object.values(state.batches)) {
    for (const [key, value] of Object.entries(batch.translations || {})) {
      if (allowed.has(key)) final[key] = value;
    }
  }
  enforceReviewedOverrides(final, allowed);
  applyData(final, "multi-model consensus", { replace: true });
  prune();
  console.log(`Consensus pass wrote ${Object.keys(final).length} entries.`);
}

function consensusAllFile() {
  return path.join(root, "tools", "reports", "zhcn-consensus-all.json");
}

function readConsensusAll() {
  const file = consensusAllFile();
  if (!fs.existsSync(file)) return { batches: {} };
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function writeConsensusAll(data) {
  const file = consensusAllFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data, null, 2) + "\n", "utf8");
}

// Rebuild every key through several models and a judge. Only this mode
// retranslates text that the author already has. Progress is checkpointed.
async function rebuildAll(opts = {}) {
  const fetchImpl = opts.fetchImpl || globalThis.fetch;
  const { cat } = report({ missingOnly: true });
  const keys = [...cat.keys()];
  const size = integerEnv("ZHCN_REBUILD_BATCH_SIZE", 10, 1);
  const judge = process.env.ZHCN_JUDGE_MODEL || "deepseek-v4.1-flash";
  const models = (process.env.ZHCN_CONSENSUS_MODELS || "deepseek-v4.1-flash")
    .split(",").map((x) => x.trim()).filter(Boolean);
  const state = readConsensusAll();
  state.batches = state.batches || {};
  const total = Math.ceil(keys.length / size);
  for (let i = 0; i < keys.length; i += size) {
    const batchKeys = keys.slice(i, i + size);
    const id = batchKeys[0];
    if (state.batches[id] && state.batches[id].complete) {
      console.log(`Rebuild batch ${i / size + 1}/${total}: already done.`);
      continue;
    }
    const emptyMemory = translationMemory(new Map());
    const rows = batchKeys.map((k) => [k, cat.get(k).refs.slice(0, 3).join(", "), nearbyContext(cat, k, cat.get(k).refs)]);
    const candidates = {};
    for (const model of models) {
      console.log(`Rebuild batch ${i / size + 1}/${total}: ${model}`);
      try { candidates[model] = await requestBatch(rows, emptyMemory, { fetchImpl, model }); }
      catch (e) { console.error(`Candidate ${model} failed: ${e.message || e}`); }
    }
    if (!Object.keys(candidates).length) throw new Error("Every rebuild candidate failed for this batch");
    const parsed = await judgeCandidates(judge, candidates, batchKeys, fetchImpl);
    state.batches[id] = { complete: true, translations: parsed };
    writeConsensusAll(state);
  }
  const allowed = new Set(cat.keys());
  const final = {};
  for (const batch of Object.values(state.batches)) {
    for (const [key, value] of Object.entries(batch.translations || {})) {
      if (allowed.has(key)) final[key] = value;
    }
  }
  console.log(`Rebuild finished with ${Object.keys(final).length} entries.`);
  enforceReviewedOverrides(final, allowed, { preserveUpstream: false });
  const ordered = Object.keys(final).sort().map((k) => `L[${luaQuote(k)}] = ${luaQuote(final[k])}`);
  let header = "-- Simplified Chinese (zhCN).\nlocal _, DUI = ...\nif DUI.LOCALE ~= \"zhCN\" then return end\nlocal L = DUI.L\n\n";
  let footer = "\n";
  if (fs.existsSync(localePath)) {
    const existing = fs.readFileSync(localePath, "utf8");
    if (/DUI\.AddLanguage\s*\(\s*["']zhCN["']\s*,\s*function\s*\(\s*L\s*\)/.test(existing)) {
      const m = existing.match(/^([\s\S]*?DUI\.AddLanguage\s*\(\s*["']zhCN["']\s*,\s*function\s*\(\s*L\s*\)[\r\n]+)/);
      header = m ? m[1] : '-- Simplified Chinese (zhCN).\nlocal _, DUI = ...\nDUI.AddLanguage("zhCN", function(L)\n\n';
      footer = "\nend)\n";
    }
  }
  fs.writeFileSync(localePath, header + ordered.join("\n") + footer, "utf8");
  report();
}

if (require.main === module) {
  const cmd = process.argv[2] || "check";
  if (cmd === "missing") report({ missingOnly: true });
  else if (cmd === "check") {
    const result = report();
    if (result.missing.length || result.english.length || result.bad.length || result.duplicates.length || result.stale.length) process.exit(1);
  }
  else if (cmd === "apply") apply(process.argv[3]);
  else if (cmd === "baseline") baseline(process.argv[3]);
  else if (cmd === "sync") sync(process.argv[3]);
  else if (cmd === "prune") prune();
  else if (cmd === "merge") merge(process.argv[3]);
  else if (cmd === "dedupe") dedupe();
  else if (cmd === "override") override(process.argv[3], { forceUpstream: process.argv.includes("--force-upstream") });
  else if (cmd === "translate") translate().catch((e) => { console.error(e.stack || e); process.exit(1); });
  else if (cmd === "consensus") translateConsensus().catch((e) => { console.error(e.stack || e); process.exit(1); });
  else if (cmd === "rebuild") rebuildAll().catch((e) => { console.error(e.stack || e); process.exit(1); });
  else {
    console.error("Usage: node tools/zhcn.js check|missing|translate|consensus|rebuild|apply|baseline <file>|sync <file>|prune|merge|dedupe|override <json>");
    process.exit(2);
  }
}

module.exports = { appendAdditionsToLocale, isHardTranslationError, isSoftAllowed, markSoftAllowed, clearSoftAllowed, exhaustedModels, isModelExhausted, markModelExhausted, clearExhaustedModels, readGlossary, readReviewedOverrides, readProtectedUpstreamEntries, enforceReviewedOverrides, override, retryable, shouldSwitchModelImmediately, requestOnce, requestBatch, integerEnv, englishLeftover, terminologyViolations, dedupe, highRisk, nearbyContext, relatedMemory, requestModel, reviewModel, reviewModels, batchSize, concurrency, timeBudgetMs, consistencyPass, translate, translateConsensus, rebuildAll, baseline, sync, prune, validTranslation, readCheckpoint, writeCheckpoint, clearCheckpoint, applyData, parseModelJson, edgeSpacesMatch, sameEdgeFormat, buildSystemPrompt, buildReviewReferenceContext, orderRemainingForContext, specifiers };
