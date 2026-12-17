"use strict";

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const vscode = require("vscode");
const { parseCodeforcesInput } = require("./cfOrganizer.js");

const SOURCE_EXTS = new Set([".cpp", ".cc", ".cxx", ".c", ".py", ".java", ".rs", ".go", ".js"]);
const CACHE_TTL_MS = 12 * 60 * 60 * 1000;
const HTTP_TIMEOUT_MS = 12000;
const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

let descriptionPanel = null;
let currentState = null;

function isSourceFile(filePath) {
  return Boolean(filePath && SOURCE_EXTS.has(path.extname(filePath).toLowerCase()));
}

function readJsonSafe(filePath) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function writeJsonSafe(filePath, data) {
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify(data, null, 2), "utf8");
  } catch {
    // Ignore cache write errors
  }
}

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function normalizeTitle(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/^[a-z]\d?\s*[.\-_]\s*/i, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function findWorkspaceRoot(filePath) {
  if (filePath) {
    const folder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(filePath));
    if (folder) return folder.uri.fsPath;
  }
  const first = vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders[0];
  return first ? first.uri.fsPath : filePath ? path.dirname(filePath) : "";
}

function md5Hex(input) {
  return crypto.createHash("md5").update(String(input)).digest("hex");
}

/**
 * Find local problem metadata stored in .cp-pilot/, .cpforge/, or .cph/ folders
 * across both the active file's folder and workspace root.
 */
function findLocalMetadata(filePath) {
  if (!filePath) return null;
  const fileName = path.basename(filePath);
  const baseName = path.basename(filePath, path.extname(filePath));
  const searchRoots = [];
  const fileDir = path.dirname(filePath);
  const wsRoot = findWorkspaceRoot(filePath);
  if (fileDir) searchRoots.push(fileDir);
  if (wsRoot && wsRoot !== fileDir) searchRoots.push(wsRoot);

  for (const root of searchRoots) {
    const cpPilot = readJsonSafe(path.join(root, ".cp-pilot", `${fileName}.json`));
    if (cpPilot) return { data: cpPilot, metadataPath: path.join(root, ".cp-pilot", `${fileName}.json`), origin: ".cp-pilot" };
  }

  for (const root of searchRoots) {
    for (const candidate of [`${baseName}.json`, `${fileName}.json`]) {
      const cpForge = readJsonSafe(path.join(root, ".cpforge", candidate));
      if (cpForge) return { data: cpForge, metadataPath: path.join(root, ".cpforge", candidate), origin: ".cpforge" };
    }
  }

  const lowerPath = filePath.length >= 2 && filePath[1] === ":"
    ? filePath[0].toLowerCase() + filePath.slice(1)
    : filePath;
  const exactHashes = [md5Hex(filePath), md5Hex(lowerPath)];

  for (const root of searchRoots) {
    const cphDir = path.join(root, ".cph");
    if (!fs.existsSync(cphDir)) continue;
    for (const h of exactHashes) {
      const exactPath = path.join(cphDir, `.${fileName}_${h}.prob`);
      const data = readJsonSafe(exactPath);
      if (data) return { data, metadataPath: exactPath, origin: ".cph" };
    }
    const plainPath = path.join(cphDir, `.${fileName}.prob`);
    const plainData = readJsonSafe(plainPath);
    if (plainData) return { data: plainData, metadataPath: plainPath, origin: ".cph" };

    try {
      const prefix = `.${fileName}_`;
      const entries = fs.readdirSync(cphDir);
      const match = entries.find((name) => name.startsWith(prefix) && name.endsWith(".prob"));
      if (match) {
        const probPath = path.join(cphDir, match);
        const data = readJsonSafe(probPath);
        if (data) return { data, metadataPath: probPath, origin: ".cph" };
      }
    } catch {
      // Ignore directory read errors
    }
  }

  return null;
}

/**
 * Load cached Codeforces problem metadata (rating, tags, solvedCount, contestId, index, name).
 * Refreshes from Codeforces API at most once every 12 hours when needed.
 */
async function loadCodeforcesCatalog(storageDir) {
  const cachePath = storageDir ? path.join(storageDir, "cf-meta-cache.json") : "";
  const cached = cachePath ? readJsonSafe(cachePath) : null;
  if (cached && cached.fetchedAt && Date.now() - cached.fetchedAt < CACHE_TTL_MS && cached.byKey) {
    return cached;
  }

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), HTTP_TIMEOUT_MS);
    const res = await fetch("https://codeforces.com/api/problemset.problems", {
      signal: controller.signal,
      headers: { Accept: "application/json", "User-Agent": USER_AGENT },
    }).finally(() => clearTimeout(timer));
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const payload = await res.json();
    if (payload.status !== "OK" || !payload.result || !Array.isArray(payload.result.problems)) {
      throw new Error(payload.comment || "Unexpected Codeforces API response");
    }

    const statsMap = Object.create(null);
    for (const st of payload.result.problemStatistics || []) {
      statsMap[`${st.contestId}:${st.index}`] = Number(st.solvedCount || 0);
    }

    const byKey = Object.create(null);
    for (const p of payload.result.problems) {
      if (!p.contestId || !p.index) continue;
      const key = `${p.contestId}:${String(p.index).toUpperCase()}`;
      byKey[key] = {
        contestId: p.contestId,
        index: String(p.index).toUpperCase(),
        name: p.name || "",
        rating: typeof p.rating === "number" ? p.rating : null,
        points: typeof p.points === "number" ? p.points : null,
        tags: Array.isArray(p.tags) ? p.tags : [],
        solvedCount: statsMap[key] ?? null,
      };
    }

    const fresh = { fetchedAt: Date.now(), byKey };
    if (cachePath) writeJsonSafe(cachePath, fresh);
    return fresh;
  } catch {
    if (cached && cached.byKey) return cached;
    return null;
  }
}

function lookupInRatingsCache(storageDir, key) {
  if (!storageDir || !key) return null;
  const ratingsCache = readJsonSafe(path.join(storageDir, "cf-ratings-cache.json"));
  const compactKey = key.replace(":", "");
  if (ratingsCache && ratingsCache.problems && ratingsCache.problems[compactKey]) {
    const entry = ratingsCache.problems[compactKey];
    return typeof entry === "number" ? { rating: entry } : entry;
  }
  return null;
}

function matchCatalogByFilename(catalog, filePath) {
  if (!catalog || !catalog.byKey || !filePath) return null;
  const baseName = path.basename(filePath, path.extname(filePath));
  const parsedFromName = parseCodeforcesInput(baseName);
  if (parsedFromName && catalog.byKey[`${parsedFromName.contestId}:${parsedFromName.index}`]) {
    return catalog.byKey[`${parsedFromName.contestId}:${parsedFromName.index}`];
  }

  const normalizedFile = normalizeTitle(baseName);
  if (!normalizedFile) return null;
  const indexMatch = baseName.match(/^([A-Z]\d?)[_-]/i);
  const desiredIndex = indexMatch ? indexMatch[1].toUpperCase() : "";

  let fallback = null;
  for (const item of Object.values(catalog.byKey)) {
    if (normalizeTitle(item.name) !== normalizedFile) continue;
    if (!desiredIndex || item.index === desiredIndex) return item;
    if (!fallback) fallback = item;
  }
  return fallback;
}

/**
 * Resolve unified problem metadata for the active file or an explicit problem input.
 */
async function resolveProblemContext(filePath, storageDir) {
  const local = findLocalMetadata(filePath);
  const localData = local ? local.data : {};
  let url = localData.url || "";
  let parsed = url ? parseCodeforcesInput(url) : null;

  if (!parsed && filePath) {
    parsed = parseCodeforcesInput(path.basename(filePath, path.extname(filePath)));
  }
  if (parsed && parsed.contestId) {
    parsed = { ...parsed, contestId: Number(parsed.contestId), index: String(parsed.index).toUpperCase() };
  }

  const catalog = await loadCodeforcesCatalog(storageDir);
  let apiEntry = null;
  if (parsed && catalog && catalog.byKey) {
    apiEntry = catalog.byKey[`${parsed.contestId}:${parsed.index}`] || null;
  } else if (!parsed && filePath && catalog) {
    apiEntry = matchCatalogByFilename(catalog, filePath);
    if (apiEntry) {
      parsed = { contestId: apiEntry.contestId, index: apiEntry.index };
    }
  }

  if (!url && parsed) {
    url = `https://codeforces.com/problemset/problem/${parsed.contestId}/${parsed.index}`;
  }

  const ratingFallback = parsed ? lookupInRatingsCache(storageDir, `${parsed.contestId}:${parsed.index}`) : null;
  const tests = Array.isArray(localData.tests) ? localData.tests : [];
  const rawName =
    localData.name ||
    (apiEntry ? `${apiEntry.index}. ${apiEntry.name}` : "") ||
    (parsed ? `Codeforces ${parsed.contestId}${parsed.index}` : path.basename(filePath || "Problem"));

  const id = parsed
    ? `cf:${parsed.contestId}:${parsed.index}`
    : url
    ? `url:${url}`
    : `file:${filePath || rawName}`;

  return {
    id,
    filePath: filePath || "",
    fileName: filePath ? path.basename(filePath) : "",
    metadataOrigin: local ? local.origin : "",
    metadataPath: local ? local.metadataPath : "",
    name: rawName,
    group: localData.group || (parsed ? `Codeforces Round / Contest ${parsed.contestId}` : ""),
    url,
    contestId: parsed ? parsed.contestId : null,
    index: parsed ? parsed.index : "",
    timeLimit: Number(localData.timeLimit || 0) || null,
    memoryLimit: Number(localData.memoryLimit || 0) || null,
    interactive: Boolean(localData.interactive),
    rating: apiEntry && apiEntry.rating !== null ? apiEntry.rating : ratingFallback ? ratingFallback.rating ?? null : null,
    points: apiEntry ? apiEntry.points : null,
    tags: apiEntry ? apiEntry.tags : [],
    solvedCount: apiEntry ? apiEntry.solvedCount : null,
    tests,
  };
}

/**
 * Extract the inner HTML of a <div ...> starting at `openTagStart`, handling nested divs.
 */
function extractBalancedDiv(html, openTagStart) {
  if (openTagStart < 0) return "";
  const firstClose = html.indexOf(">", openTagStart);
  if (firstClose < 0) return "";
  const tagRe = /<\/?div\b[^>]*>/gi;
  tagRe.lastIndex = firstClose + 1;
  let depth = 1;
  let match;
  while ((match = tagRe.exec(html))) {
    if (match[0].startsWith("</")) {
      depth -= 1;
      if (depth === 0) {
        return html.slice(firstClose + 1, match.index);
      }
    } else if (!match[0].endsWith("/>")) {
      depth += 1;
    }
  }
  return html.slice(firstClose + 1);
}

function findDivByClass(html, className) {
  const re = new RegExp(`<div\\b[^>]*class=["'][^"']*\\b${className}\\b[^"']*["'][^>]*>`, "i");
  const m = re.exec(html);
  return m ? extractBalancedDiv(html, m.index) : "";
}

function findAllDivsByClass(html, className) {
  const re = new RegExp(`<div\\b[^>]*class=["'][^"']*\\b${className}\\b[^"']*["'][^>]*>`, "gi");
  const out = [];
  let m;
  while ((m = re.exec(html))) {
    const inner = extractBalancedDiv(html, m.index);
    out.push(inner);
  }
  return out;
}

function decodeHtmlEntities(text) {
  return String(text || "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCharCode(parseInt(h, 16)));
}

function stripTags(html) {
  return decodeHtmlEntities(
    String(html || "")
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/(p|div|li|tr)>/gi, "\n")
      .replace(/<[^>]+>/g, ""),
  );
}

/**
 * Normalize Codeforces HTML fragment for safe display inside the Webview.
 */
function sanitizeStatementFragment(fragmentHtml, baseUrl) {
  if (!fragmentHtml) return "";
  let clean = String(fragmentHtml)
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, "")
    .replace(/<span[^>]*class=["'][^"']*MathJax[^"']*["'][^>]*>[\s\S]*?<\/span>/gi, "")
    .replace(/<div[^>]*class=["'][^"']*section-title[^"']*["'][^>]*>[\s\S]*?<\/div>/i, "");

  clean = clean.replace(/\$\$\$([\s\S]*?)\$\$\$/g, (_, tex) => `<code class="math-tex">${escapeHtml(tex.trim())}</code>`);

  if (baseUrl) {
    clean = clean.replace(/(<img\b[^>]*\ssrc=["'])(\/[^"']+)(["'])/gi, (_, p1, rel, p3) => {
      try {
        return `${p1}${new URL(rel, baseUrl).href}${p3}`;
      } catch {
        return `${p1}${rel}${p3}`;
      }
    });
  }
  return clean.trim();
}

function extractSamplePreText(preHtml) {
  if (!preHtml) return "";
  if (/test-example-line/i.test(preHtml)) {
    const lines = findAllDivsByClass(preHtml, "test-example-line");
    if (lines.length > 0) {
      return lines.map((line) => stripTags(line).replace(/\r\n/g, "\n").trimEnd()).join("\n");
    }
  }
  return stripTags(preHtml).replace(/\r\n/g, "\n").trim();
}

/**
 * Parse Codeforces <div class="problem-statement"> HTML into structured sections.
 */
function parseCodeforcesStatementHtml(html, baseUrl = "https://codeforces.com") {
  const statementHtml = findDivByClass(html, "problem-statement");
  if (!statementHtml) return null;

  const headerHtml = findDivByClass(statementHtml, "header");
  const title = stripTags(findDivByClass(headerHtml, "title")).trim();
  const timeLimitText = stripTags(findDivByClass(headerHtml, "time-limit")).replace(/^time limit per test\s*/i, "").trim();
  const memoryLimitText = stripTags(findDivByClass(headerHtml, "memory-limit")).replace(/^memory limit per test\s*/i, "").trim();
  const inputFile = stripTags(findDivByClass(headerHtml, "input-file")).replace(/^input\s*/i, "").trim();
  const outputFile = stripTags(findDivByClass(headerHtml, "output-file")).replace(/^output\s*/i, "").trim();

  // Legend is the anonymous <div> right after <div class="header"> and before input-specification/sample-tests
  const headerCloseMatch = /<div\b[^>]*class=["'][^"']*\bheader\b[^"']*["'][^>]*>/i.exec(statementHtml);
  let afterHeader = statementHtml;
  if (headerCloseMatch) {
    const afterStart = headerCloseMatch.index + headerCloseMatch[0].length + extractBalancedDiv(statementHtml, headerCloseMatch.index).length + "</div>".length;
    afterHeader = statementHtml.slice(afterStart);
  }
  const firstNamedIdx = afterHeader.search(/<div\b[^>]*class=["'][^"']*\b(?:input-specification|output-specification|sample-tests|note)\b/i);
  const legendRegion = firstNamedIdx >= 0 ? afterHeader.slice(0, firstNamedIdx) : afterHeader;
  const legendMatch = /<div\b[^>]*>/i.exec(legendRegion);
  const legendRaw = legendMatch ? extractBalancedDiv(legendRegion, legendMatch.index) : legendRegion;

  const inputSpecRaw = findDivByClass(statementHtml, "input-specification");
  const outputSpecRaw = findDivByClass(statementHtml, "output-specification");
  const noteRaw = findDivByClass(statementHtml, "note");

  const sampleContainer = findDivByClass(statementHtml, "sample-tests");
  const sampleInputs = findAllDivsByClass(sampleContainer, "input");
  const sampleOutputs = findAllDivsByClass(sampleContainer, "output");
  const samples = [];
  const count = Math.max(sampleInputs.length, sampleOutputs.length);
  for (let i = 0; i < count; i += 1) {
    const inPre = (sampleInputs[i] || "").match(/<pre\b[^>]*>([\s\S]*?)<\/pre>/i);
    const outPre = (sampleOutputs[i] || "").match(/<pre\b[^>]*>([\s\S]*?)<\/pre>/i);
    const input = inPre ? extractSamplePreText(inPre[1]) : "";
    const output = outPre ? extractSamplePreText(outPre[1]) : "";
    if (input || output) samples.push({ input, output });
  }

  return {
    provider: "codeforces",
    title,
    timeLimitText,
    memoryLimitText,
    inputFile,
    outputFile,
    legendHtml: sanitizeStatementFragment(legendRaw, baseUrl),
    inputSpecHtml: sanitizeStatementFragment(inputSpecRaw, baseUrl),
    outputSpecHtml: sanitizeStatementFragment(outputSpecRaw, baseUrl),
    noteHtml: sanitizeStatementFragment(noteRaw, baseUrl),
    samples,
  };
}

/**
 * Parse CSES <div class="content"> problem HTML into the same structured shape.
 */
function parseCsesStatementHtml(html, baseUrl = "https://cses.fi") {
  const contentHtml = findDivByClass(html, "content");
  if (!contentHtml || !/constraints/i.test(contentHtml)) return null;
  const h1 = html.match(/<h1>([\s\S]*?)<\/h1>/i);
  const constraints = findDivByClass(contentHtml, "constraints");
  let timeLimitText = "";
  let memoryLimitText = "";
  if (constraints) {
    const tl = constraints.match(/Time limit:\s*([^<\n]+)/i);
    const ml = constraints.match(/Memory limit:\s*([^<\n]+)/i);
    if (tl) timeLimitText = decodeHtmlEntities(tl[1]).trim();
    if (ml) memoryLimitText = decodeHtmlEntities(ml[1]).trim();
  }
  const md = findDivByClass(contentHtml, "md") || contentHtml;
  return {
    provider: "cses",
    title: h1 ? stripTags(h1[1]).trim() : "",
    timeLimitText,
    memoryLimitText,
    inputFile: "standard input",
    outputFile: "standard output",
    legendHtml: sanitizeStatementFragment(md, baseUrl),
    inputSpecHtml: "",
    outputSpecHtml: "",
    noteHtml: "",
    samples: [],
  };
}

function isAntiBotChallenge(status, html) {
  if (status === 403 || status === 429 || status === 503) return true;
  const head = String(html || "").slice(0, 4000);
  return /cf-browser-verification|Just a moment\.\.\.|Checking your browser|cf_chl_opt/i.test(head);
}

function getStatementsCachePath(storageDir) {
  return storageDir ? path.join(storageDir, "cf-statements-cache.json") : "";
}

function readCachedStatement(storageDir, problemId) {
  const cachePath = getStatementsCachePath(storageDir);
  if (!cachePath) return null;
  const cache = readJsonSafe(cachePath);
  return cache && cache[problemId] ? cache[problemId] : null;
}

function writeCachedStatement(storageDir, problemId, record) {
  const cachePath = getStatementsCachePath(storageDir);
  if (!cachePath) return;
  const cache = readJsonSafe(cachePath) || {};
  cache[problemId] = record;
  writeJsonSafe(cachePath, cache);
}

function buildFetchCandidates(problem) {
  const urls = [];
  if (problem.url) urls.push(problem.url);
  if (problem.contestId && problem.index) {
    const pUrl = `https://codeforces.com/problemset/problem/${problem.contestId}/${problem.index}`;
    const cUrl = `https://codeforces.com/contest/${problem.contestId}/problem/${problem.index}`;
    if (!urls.includes(pUrl)) urls.push(pUrl);
    if (!urls.includes(cUrl)) urls.push(cUrl);
  }
  return urls;
}

async function fetchStatement(problem, storageDir, forceRefresh = false) {
  if (!forceRefresh) {
    const cached = readCachedStatement(storageDir, problem.id);
    if (cached && cached.statement) {
      return { status: "ok", source: cached.source || "cache", statement: cached.statement, fetchedAt: cached.fetchedAt };
    }
  }

  const candidates = buildFetchCandidates(problem);
  let lastStatus = 0;
  let lastError = "";
  let blocked = false;

  for (const candidateUrl of candidates) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), HTTP_TIMEOUT_MS);
      const res = await fetch(candidateUrl, {
        signal: controller.signal,
        headers: {
          Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
          "Accept-Language": "en-US,en;q=0.9",
          "User-Agent": USER_AGENT,
        },
      }).finally(() => clearTimeout(timer));

      lastStatus = res.status;
      const html = await res.text();
      if (isAntiBotChallenge(res.status, html)) {
        blocked = true;
        continue;
      }
      if (!res.ok) {
        lastError = `HTTP ${res.status}`;
        continue;
      }

      const parsed = candidateUrl.includes("cses.fi")
        ? parseCsesStatementHtml(html, candidateUrl)
        : parseCodeforcesStatementHtml(html, candidateUrl);

      if (parsed && (parsed.legendHtml || parsed.inputSpecHtml || parsed.samples.length > 0)) {
        const record = { source: "live", fetchedAt: Date.now(), statement: parsed };
        writeCachedStatement(storageDir, problem.id, record);
        return { status: "ok", source: "live", statement: parsed, fetchedAt: record.fetchedAt };
      }
      lastError = "Problem statement container not found in response";
    } catch (err) {
      lastError = err && err.message ? err.message : String(err);
    }
  }

  return {
    status: blocked ? "blocked" : candidates.length ? "error" : "no-url",
    httpStatus: lastStatus,
    error: blocked
      ? `Codeforces returned HTTP ${lastStatus || 403} (Cloudflare browser check).`
      : lastError || "No problem URL configured for this file.",
    statement: null,
  };
}

function ratingTierClass(rating) {
  if (!rating) return "tier-unrated";
  if (rating < 1200) return "tier-newbie";
  if (rating < 1400) return "tier-pupil";
  if (rating < 1600) return "tier-specialist";
  if (rating < 1900) return "tier-expert";
  if (rating < 2100) return "tier-cm";
  if (rating < 2400) return "tier-master";
  return "tier-gm";
}

function formatPlainTextStatement(rawText, title) {
  const trimmed = String(rawText || "").trim();
  if (!trimmed) return null;
  if (/<div\b[^>]*class=["'][^"']*\bproblem-statement\b/i.test(trimmed)) {
    const parsed = parseCodeforcesStatementHtml(trimmed, "https://codeforces.com");
    if (parsed) return parsed;
  }
  const paragraphs = trimmed
    .split(/\n{2,}/)
    .map((block) => `<p>${escapeHtml(block).replace(/\n/g, "<br/>")}</p>`)
    .join("\n");
  return {
    provider: "manual",
    title: title || "",
    timeLimitText: "",
    memoryLimitText: "",
    inputFile: "",
    outputFile: "",
    legendHtml: paragraphs,
    inputSpecHtml: "",
    outputSpecHtml: "",
    noteHtml: "",
    samples: [],
  };
}

function renderDescriptionHtml(problem, fetchResult, nonce) {
  const stmt = fetchResult && fetchResult.statement ? fetchResult.statement : null;
  const samples = (stmt && stmt.samples && stmt.samples.length ? stmt.samples : problem.tests) || [];
  const timeText = (stmt && stmt.timeLimitText) || (problem.timeLimit ? `${problem.timeLimit} ms` : "");
  const memText = (stmt && stmt.memoryLimitText) || (problem.memoryLimit ? `${problem.memoryLimit} MB` : "");
  const titleText = (stmt && stmt.title) || problem.name || "Problem Description";

  const badges = [];
  if (problem.contestId && problem.index) {
    badges.push(`<span class="badge">${escapeHtml(`${problem.contestId}${problem.index}`)}</span>`);
  }
  if (problem.rating) {
    badges.push(`<span class="badge ${ratingTierClass(problem.rating)}">Rating ${problem.rating}</span>`);
  }
  if (problem.points) {
    badges.push(`<span class="badge">${problem.points} pts</span>`);
  }
  if (problem.solvedCount !== null && problem.solvedCount !== undefined) {
    badges.push(`<span class="badge">Solved: ${Number(problem.solvedCount).toLocaleString("en-US")}</span>`);
  }
  if (problem.interactive) {
    badges.push(`<span class="badge badge-warn">interactive</span>`);
  }

  const limits = [];
  if (timeText) limits.push(`Time limit: <strong>${escapeHtml(timeText)}</strong>`);
  if (memText) limits.push(`Memory limit: <strong>${escapeHtml(memText)}</strong>`);
  if (stmt && stmt.inputFile) limits.push(`Input: <strong>${escapeHtml(stmt.inputFile)}</strong>`);
  if (stmt && stmt.outputFile) limits.push(`Output: <strong>${escapeHtml(stmt.outputFile)}</strong>`);
  if (problem.fileName) limits.push(`File: <code>${escapeHtml(problem.fileName)}</code>`);

  const tagsHtml = (problem.tags || []).length
    ? `<div class="tags">${problem.tags.map((t) => `<span class="tag">${escapeHtml(t)}</span>`).join("")}</div>`
    : "";

  const samplesHtml = samples.length
    ? `<section class="section">
        <h2>Sample Tests (${samples.length})</h2>
        <div class="samples">
          ${samples
            .map(
              (s, i) => `
            <div class="sample-card">
              <div class="sample-head">Sample ${i + 1}</div>
              <div class="sample-grid">
                <div class="io-col">
                  <div class="io-title">
                    <span>Input</span>
                    <button class="mini-btn" data-copy="in-${i}">Copy</button>
                  </div>
                  <pre id="in-${i}">${escapeHtml(s.input || "")}</pre>
                </div>
                <div class="io-col">
                  <div class="io-title">
                    <span>Output</span>
                    <button class="mini-btn" data-copy="out-${i}">Copy</button>
                  </div>
                  <pre id="out-${i}">${escapeHtml(s.output || "")}</pre>
                </div>
              </div>
            </div>`,
            )
            .join("")}
        </div>
      </section>`
    : "";

  let statementBodyHtml = "";
  if (stmt) {
    statementBodyHtml = `
      ${stmt.legendHtml ? `<section class="section statement-text">${stmt.legendHtml}</section>` : ""}
      ${stmt.inputSpecHtml ? `<section class="section"><h2>Input</h2><div class="statement-text">${stmt.inputSpecHtml}</div></section>` : ""}
      ${stmt.outputSpecHtml ? `<section class="section"><h2>Output</h2><div class="statement-text">${stmt.outputSpecHtml}</div></section>` : ""}
      ${samplesHtml}
      ${stmt.noteHtml ? `<section class="section"><h2>Note</h2><div class="statement-text">${stmt.noteHtml}</div></section>` : ""}
    `;
  } else {
    const noticeTitle =
      fetchResult && fetchResult.status === "blocked"
        ? "Codeforces Blocked Direct HTML Fetch"
        : "Problem Statement Unavailable Offline";
    const noticeDetail =
      fetchResult && fetchResult.error
        ? fetchResult.error
        : "Could not download the HTML statement directly.";
    statementBodyHtml = `
      <div class="notice">
        <div class="notice-title">${escapeHtml(noticeTitle)}</div>
        <p>${escapeHtml(noticeDetail)}</p>
        <p class="muted">Showing problem metadata, tags, rating, and saved test cases from ${escapeHtml(problem.metadataOrigin || "local workspace / Codeforces API")}. Use <strong>Open on Codeforces</strong> to read the full statement in your browser, or paste &amp; save it below for offline viewing.</p>
      </div>
      ${samplesHtml}
    `;
  }

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src https: data:; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <style>
    body {
      font-family: var(--vscode-font-family, sans-serif);
      font-size: var(--vscode-font-size, 14px);
      line-height: 1.55;
      color: var(--vscode-foreground);
      background: var(--vscode-editor-background);
      margin: 0;
      padding: 18px 22px 36px;
      max-width: 920px;
    }
    .header { border-bottom: 1px solid var(--vscode-widget-border, rgba(128,128,128,0.3)); padding-bottom: 14px; margin-bottom: 16px; }
    .group { color: var(--vscode-descriptionForeground); font-size: 0.9em; margin-bottom: 4px; }
    h1 { margin: 0 0 10px; font-size: 1.45em; line-height: 1.25; }
    .badges, .tags, .actions { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 8px; }
    .badge, .tag {
      display: inline-block;
      padding: 2px 8px;
      border-radius: 999px;
      font-size: 0.85em;
      font-weight: 600;
      background: var(--vscode-badge-background);
      color: var(--vscode-badge-foreground);
    }
    .tag { font-weight: 500; opacity: 0.9; background: color-mix(in srgb, var(--vscode-foreground) 10%, transparent); color: var(--vscode-foreground); }
    .tier-newbie { background: #6e7681; color: #fff; }
    .tier-pupil { background: #2ea043; color: #fff; }
    .tier-specialist { background: #00a99d; color: #fff; }
    .tier-expert { background: #2f6bff; color: #fff; }
    .tier-cm { background: #9b4dff; color: #fff; }
    .tier-master { background: #d9822b; color: #fff; }
    .tier-gm { background: #e53935; color: #fff; }
    .limits { margin-top: 10px; color: var(--vscode-descriptionForeground); font-size: 0.92em; display: flex; flex-wrap: wrap; gap: 14px; }
    .actions { margin-top: 14px; }
    button {
      border: none;
      border-radius: 4px;
      padding: 6px 12px;
      font-family: inherit;
      font-size: 0.92em;
      cursor: pointer;
      background: var(--vscode-button-secondaryBackground, rgba(128,128,128,0.22));
      color: var(--vscode-button-secondaryForeground, var(--vscode-foreground));
    }
    button.primary { background: var(--vscode-button-background); color: var(--vscode-button-foreground); }
    button:hover { filter: brightness(1.08); }
    .mini-btn { padding: 2px 8px; font-size: 0.8em; }
    .section { margin-top: 18px; }
    h2 { font-size: 1.1em; margin: 0 0 8px; border-bottom: 1px solid color-mix(in srgb, var(--vscode-foreground) 14%, transparent); padding-bottom: 4px; }
    .statement-text p { margin: 8px 0; }
    .statement-text img { max-width: 100%; height: auto; background: #fff; padding: 4px; border-radius: 4px; }
    code, .math-tex { font-family: var(--vscode-editor-font-family, monospace); background: color-mix(in srgb, var(--vscode-foreground) 10%, transparent); padding: 1px 5px; border-radius: 3px; }
    .notice {
      border-left: 3px solid var(--vscode-editorWarning-foreground, #cca700);
      background: color-mix(in srgb, var(--vscode-editorWarning-foreground, #cca700) 10%, transparent);
      padding: 10px 14px;
      border-radius: 4px;
      margin: 12px 0;
    }
    .notice-title { font-weight: 700; margin-bottom: 4px; }
    .muted { color: var(--vscode-descriptionForeground); }
    .sample-card { border: 1px solid var(--vscode-widget-border, rgba(128,128,128,0.35)); border-radius: 6px; margin-bottom: 12px; overflow: hidden; }
    .sample-head { font-weight: 600; padding: 6px 10px; background: color-mix(in srgb, var(--vscode-foreground) 6%, transparent); }
    .sample-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 1px; background: var(--vscode-widget-border, rgba(128,128,128,0.25)); }
    .io-col { background: var(--vscode-editor-background); padding: 8px 10px; }
    .io-title { display: flex; justify-content: space-between; align-items: center; margin-bottom: 6px; font-size: 0.88em; color: var(--vscode-descriptionForeground); }
    pre { margin: 0; font-family: var(--vscode-editor-font-family, monospace); white-space: pre-wrap; word-break: break-word; font-size: 0.92em; }
    .paste-box { margin-top: 14px; padding: 12px; border: 1px solid var(--vscode-widget-border, rgba(128,128,128,0.35)); border-radius: 6px; display: none; }
    .paste-box.open { display: block; }
    textarea { width: 100%; min-height: 140px; box-sizing: border-box; font-family: var(--vscode-editor-font-family, monospace); background: var(--vscode-input-background); color: var(--vscode-input-foreground); border: 1px solid var(--vscode-input-border, rgba(128,128,128,0.4)); border-radius: 4px; padding: 8px; }
    .paste-actions { margin-top: 8px; display: flex; gap: 8px; }
  </style>
</head>
<body>
  <header class="header">
    ${problem.group ? `<div class="group">${escapeHtml(problem.group)}</div>` : ""}
    <h1>${escapeHtml(titleText)}</h1>
    ${badges.length ? `<div class="badges">${badges.join("")}</div>` : ""}
    ${tagsHtml}
    ${limits.length ? `<div class="limits">${limits.map((item) => `<span>${item}</span>`).join("")}</div>` : ""}
    <div class="actions">
      ${problem.filePath ? `<button class="primary" id="btn-run">Run All Tests</button>` : ""}
      ${problem.url ? `<button id="btn-open">Open on Codeforces</button>` : ""}
      ${problem.url ? `<button id="btn-refresh">Refresh Statement</button>` : ""}
      <button id="btn-toggle-paste">Paste / Save Statement</button>
    </div>
    <div class="paste-box" id="paste-box">
      <div class="muted" style="margin-bottom:6px;">Paste problem text or copied HTML (&lt;div class="problem-statement"&gt;...&lt;/div&gt;) to cache it locally for this problem:</div>
      <textarea id="paste-input" placeholder="Paste Codeforces problem statement text or HTML..."></textarea>
      <div class="paste-actions">
        <button class="primary" id="btn-save-paste">Save Statement</button>
        <button id="btn-clear-paste">Clear Saved</button>
      </div>
    </div>
  </header>

  <main>
    ${statementBodyHtml}
  </main>

  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    const pasteBox = document.getElementById("paste-box");
    const pasteInput = document.getElementById("paste-input");
    const byId = (id) => document.getElementById(id);

    if (byId("btn-run")) byId("btn-run").addEventListener("click", () => vscode.postMessage({ type: "runTests" }));
    if (byId("btn-open")) byId("btn-open").addEventListener("click", () => vscode.postMessage({ type: "openExternal" }));
    if (byId("btn-refresh")) byId("btn-refresh").addEventListener("click", () => vscode.postMessage({ type: "refresh" }));
    byId("btn-toggle-paste").addEventListener("click", () => pasteBox.classList.toggle("open"));
    byId("btn-save-paste").addEventListener("click", () => {
      vscode.postMessage({ type: "saveManualStatement", text: pasteInput.value });
    });
    byId("btn-clear-paste").addEventListener("click", () => {
      pasteInput.value = "";
      vscode.postMessage({ type: "clearManualStatement" });
    });

    document.querySelectorAll("[data-copy]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const el = document.getElementById(btn.getAttribute("data-copy"));
        if (!el) return;
        navigator.clipboard?.writeText(el.textContent || "");
        const prev = btn.textContent;
        btn.textContent = "Copied";
        setTimeout(() => { btn.textContent = prev; }, 1200);
      });
    });
  </script>
</body>
</html>`;
}

function getActiveSourceFile(arg) {
  if (arg && typeof arg === "object" && arg.fsPath && isSourceFile(arg.fsPath)) return arg.fsPath;
  if (typeof arg === "string" && isSourceFile(arg)) return arg;
  const active = vscode.window.activeTextEditor;
  if (active && isSourceFile(active.document.uri.fsPath)) return active.document.uri.fsPath;
  for (const group of vscode.window.tabGroups?.all || []) {
    const activeTab = group.activeTab;
    const uri = activeTab && activeTab.input && activeTab.input.uri;
    if (uri && isSourceFile(uri.fsPath)) return uri.fsPath;
  }
  return "";
}

async function updatePanelForTarget(context, filePath, forceRefresh = false) {
  const storageDir = context && context.globalStorageUri ? context.globalStorageUri.fsPath : "";
  const problem = await resolveProblemContext(filePath, storageDir);
  if (!problem.url && !problem.metadataPath) {
    const entered = await vscode.window.showInputBox({
      prompt: "No linked Codeforces problem found for this file. Enter a Codeforces ID or URL (e.g. 1839C):",
      placeHolder: "1839C or https://codeforces.com/problemset/problem/1839/C",
    });
    if (!entered) return null;
    const parsed = parseCodeforcesInput(entered);
    if (!parsed) {
      vscode.window.showErrorMessage("CF Pilot: Invalid Codeforces problem ID or URL.");
      return null;
    }
    problem.contestId = Number(parsed.contestId);
    problem.index = String(parsed.index).toUpperCase();
    problem.url = `https://codeforces.com/problemset/problem/${problem.contestId}/${problem.index}`;
    problem.id = `cf:${problem.contestId}:${problem.index}`;
    const catalog = await loadCodeforcesCatalog(storageDir);
    const entry = catalog && catalog.byKey ? catalog.byKey[`${problem.contestId}:${problem.index}`] : null;
    if (entry) {
      problem.name = `${entry.index}. ${entry.name}`;
      problem.rating = entry.rating;
      problem.points = entry.points;
      problem.tags = entry.tags;
      problem.solvedCount = entry.solvedCount;
    }
  }

  const fetchResult = await fetchStatement(problem, storageDir, forceRefresh);
  currentState = { filePath: problem.filePath, problem, fetchResult };

  if (!descriptionPanel) {
    descriptionPanel = vscode.window.createWebviewPanel(
      "cpPilot.problemDescription",
      `CF: ${problem.name}`,
      vscode.ViewColumn.Beside,
      { enableScripts: true, retainContextWhenHidden: true },
    );
    descriptionPanel.onDidDispose(() => {
      descriptionPanel = null;
      currentState = null;
    });
    descriptionPanel.webview.onDidReceiveMessage(async (msg) => {
      if (!msg || !currentState) return;
      if (msg.type === "runTests") {
        await vscode.commands.executeCommand("cpPilot.runTests");
      } else if (msg.type === "openExternal" && currentState.problem.url) {
        await vscode.env.openExternal(vscode.Uri.parse(currentState.problem.url));
      } else if (msg.type === "refresh") {
        await updatePanelForTarget(context, currentState.filePath, true);
      } else if (msg.type === "saveManualStatement") {
        const parsed = formatPlainTextStatement(msg.text, currentState.problem.name);
        if (!parsed) {
          vscode.window.showWarningMessage("CF Pilot: Paste some statement text or HTML first.");
          return;
        }
        const record = { source: "manual", fetchedAt: Date.now(), statement: parsed };
        writeCachedStatement(storageDir, currentState.problem.id, record);
        currentState.fetchResult = { status: "ok", source: "manual", statement: parsed, fetchedAt: record.fetchedAt };
        descriptionPanel.webview.html = renderDescriptionHtml(currentState.problem, currentState.fetchResult, crypto.randomBytes(16).toString("hex"));
      } else if (msg.type === "clearManualStatement") {
        const cachePath = getStatementsCachePath(storageDir);
        const cache = readJsonSafe(cachePath);
        if (cache && cache[currentState.problem.id]) {
          delete cache[currentState.problem.id];
          writeJsonSafe(cachePath, cache);
        }
        await updatePanelForTarget(context, currentState.filePath, true);
      }
    });
  } else {
    descriptionPanel.title = `CF: ${problem.name}`;
    descriptionPanel.reveal(vscode.ViewColumn.Beside, true);
  }

  descriptionPanel.webview.html = renderDescriptionHtml(problem, fetchResult, crypto.randomBytes(16).toString("hex"));
  return currentState;
}

function registerDescriptionViewer(context) {
  context.subscriptions.push(
    vscode.commands.registerCommand("cpPilot.codeforces.showDescription", async (arg) => {
      const target = getActiveSourceFile(arg);
      return updatePanelForTarget(context, target, false);
    }),
  );

  context.subscriptions.push(
    vscode.window.onDidChangeActiveTextEditor((editor) => {
      if (!descriptionPanel || !editor) return;
      const fsPath = editor.document && editor.document.uri ? editor.document.uri.fsPath : "";
      if (!isSourceFile(fsPath)) return;
      if (currentState && currentState.filePath === fsPath) return;
      updatePanelForTarget(context, fsPath, false);
    }),
  );
}

module.exports = {
  registerDescriptionViewer,
  resolveProblemContext,
  findLocalMetadata,
  parseCodeforcesStatementHtml,
  parseCsesStatementHtml,
  renderDescriptionHtml,
  fetchStatement,
};
