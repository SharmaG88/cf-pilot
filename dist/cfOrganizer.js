"use strict";
const crypto = require("node:crypto");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const https = require("node:https");
const path = require("node:path");
const vscode = require("vscode");

const RATING_FOLDER_RE = /^(\d{3,4}|Unrated)$/;
const SOLUTION_EXTS = new Set([".cpp", ".c", ".py", ".java", ".rs", ".go", ".js"]);
const RATINGS_TTL_MS = 24 * 60 * 60 * 1000;
const ACCEPTED_TTL_MS = 15 * 1000;

function fetchJson(url, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers: { "User-Agent": "CF-Pilot/1.0" } }, (res) => {
      if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        fetchJson(res.headers.location, timeoutMs).then(resolve, reject);
        return;
      }
      if (res.statusCode !== 200) {
        res.resume();
        reject(new Error(`HTTP ${res.statusCode} for ${url}`));
        return;
      }
      const chunks = [];
      res.on("data", (d) => chunks.push(d));
      res.on("end", () => {
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
        } catch (err) {
          reject(err);
        }
      });
    });
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`Timeout fetching ${url}`));
    });
    req.on("error", reject);
  });
}

function normalizeName(name) {
  return String(name || "").replace(/[^a-zA-Z0-9]/g, "").toLowerCase();
}

function normalizeDriveLower(p) {
  return p.replace(/^([A-Z]):/, (_, d) => `${d.toLowerCase()}:`);
}

function md5Hex(text) {
  return crypto.createHash("md5").update(text, "utf8").digest("hex");
}

function parseCodeforcesUrl(url) {
  if (!url || /codeforces\.com\/group\//.test(url)) return null;
  const m = /codeforces\.com\/(?:contest|problemset\/problem)\/(\d+)\/(?:problem\/)?([A-Za-z0-9]+)/.exec(url);
  if (!m) return null;
  return { contestId: m[1], index: m[2].toUpperCase() };
}

async function readJsonSafe(filePath) {
  try {
    return JSON.parse(await fsp.readFile(filePath, "utf8"));
  } catch {
    return null;
  }
}

async function loadRatingsIndex(storageDir, force = false) {
  const cachePath = path.join(storageDir, "cf-ratings-cache.json");
  let cached = await readJsonSafe(cachePath);
  const fresh = cached && typeof cached.fetchedAt === "number" && Date.now() - cached.fetchedAt < RATINGS_TTL_MS;

  if (!fresh || force) {
    try {
      const payload = await fetchJson("https://codeforces.com/api/problemset.problems");
      if (payload?.status === "OK" && Array.isArray(payload.result?.problems)) {
        const byKey = {};
        const byName = {};
        for (const p of payload.result.problems) {
          if (!p.contestId || !p.index) continue;
          const key = `${p.contestId}/${String(p.index).toUpperCase()}`;
          const rating = p.rating ? String(p.rating) : "Unrated";
          byKey[key] = rating;
          const norm = normalizeName(p.name);
          if (norm) {
            if (!byName[norm]) byName[norm] = [];
            byName[norm].push(key);
          }
        }
        cached = { fetchedAt: Date.now(), byKey, byName };
        await fsp.mkdir(storageDir, { recursive: true });
        await fsp.writeFile(cachePath, JSON.stringify(cached), "utf8");
      }
    } catch {
      // Fall back to existing cache if offline
    }
  }
  return cached;
}

async function loadAcceptedSet(storageDir, handle, force = false) {
  if (!handle) return new Set();
  const cachePath = path.join(storageDir, "cf-accepted-cache.json");
  let cached = await readJsonSafe(cachePath);
  const sameHandle = cached && cached.handle === handle;
  const recent = sameHandle && typeof cached.fetchedAt === "number" && Date.now() - cached.fetchedAt < ACCEPTED_TTL_MS;

  if (recent && !force) {
    return new Set(cached.accepted || []);
  }

  const accepted = new Set(sameHandle ? cached.accepted || [] : []);
  const url = sameHandle
    ? `https://codeforces.com/api/user.status?handle=${encodeURIComponent(handle)}&from=1&count=50`
    : `https://codeforces.com/api/user.status?handle=${encodeURIComponent(handle)}`;

  try {
    const payload = await fetchJson(url);
    if (payload?.status === "OK" && Array.isArray(payload.result)) {
      for (const sub of payload.result) {
        if (sub.verdict === "OK" && sub.problem?.contestId && sub.problem?.index) {
          accepted.add(`${sub.problem.contestId}/${String(sub.problem.index).toUpperCase()}`);
        }
      }
      await fsp.mkdir(storageDir, { recursive: true });
      await fsp.writeFile(
        cachePath,
        JSON.stringify({ handle, fetchedAt: Date.now(), accepted: Array.from(accepted) }),
        "utf8"
      );
    }
  } catch {
    // Keep existing accepted set if request fails
  }
  return accepted;
}

async function collectMetadataUrls(rootDir) {
  const metaByFile = new Map();

  for (const metaDirName of [".cp-pilot", ".cpforge"]) {
    const dir = path.join(rootDir, metaDirName);
    const entries = await fsp.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
      const fileName = entry.name.slice(0, -5);
      const ext = path.extname(fileName).toLowerCase();
      if (!SOLUTION_EXTS.has(ext)) continue;
      const j = await readJsonSafe(path.join(dir, entry.name));
      if (j?.url) metaByFile.set(fileName, j.url);
    }
  }

  const cphDirs = [path.join(rootDir, ".cph")];
  const rootEntries = await fsp.readdir(rootDir, { withFileTypes: true }).catch(() => []);
  for (const entry of rootEntries) {
    if (entry.isDirectory() && RATING_FOLDER_RE.test(entry.name)) {
      cphDirs.push(path.join(rootDir, entry.name, ".cph"));
    }
  }
  for (const cphDir of cphDirs) {
    const entries = await fsp.readdir(cphDir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".prob")) continue;
      const m = /^\.(.*?)(?:_[0-9a-f]+)?\.prob$/.exec(entry.name);
      if (!m) continue;
      const fileName = m[1];
      if (!SOLUTION_EXTS.has(path.extname(fileName).toLowerCase())) continue;
      const j = await readJsonSafe(path.join(cphDir, entry.name));
      if (j?.url && (!metaByFile.has(fileName) || /codeforces\.com\/(?:contest|problemset)/.test(j.url))) {
        metaByFile.set(fileName, j.url);
      }
    }
  }

  return metaByFile;
}

async function syncCphMetadata(rootDir, movedPathsByName) {
  const rootCph = path.join(rootDir, ".cph");
  const entries = await fsp.readdir(rootCph, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const m = /^\.(.*?)_([0-9a-f]+)\.prob$/.exec(entry.name);
    if (!m) continue;
    const fileName = m[1];
    const newFullPath = movedPathsByName.get(fileName);
    if (!newFullPath) continue;
    const fullEntryPath = path.join(rootCph, entry.name);
    const j = await readJsonSafe(fullEntryPath);
    if (!j?.url || !/codeforces\.com\/(?:contest|problemset)/.test(j.url)) continue;
    if (j.srcPath && fs.existsSync(j.srcPath)) continue;
    const newSrc = normalizeDriveLower(newFullPath);
    const newHash = md5Hex(newSrc);
    const newProbPath = path.join(rootCph, `.${fileName}_${newHash}.prob`);
    j.srcPath = newSrc;
    await fsp.writeFile(newProbPath, JSON.stringify(j), "utf8");
    if (fullEntryPath !== newProbPath) {
      await fsp.unlink(fullEntryPath).catch(() => {});
    }
  }
}

async function hasPendingRootFiles(rootDir) {
  const entries = await fsp.readdir(rootDir, { withFileTypes: true }).catch(() => []);
  return entries.some((e) => e.isFile() && SOLUTION_EXTS.has(path.extname(e.name).toLowerCase()));
}

async function organizeWorkspace(context, { force = false, interactive = false } = {}) {
  const rootDir = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  if (!rootDir) return { moved: 0 };

  const cfg = vscode.workspace.getConfiguration("cpPilot.codeforces");
  const handle = String(cfg.get("handle", "Baku_13") || "").trim();
  const requireAccepted = Boolean(cfg.get("requireAcceptedToOrganize", true));
  const storageDir = context.globalStorageUri.fsPath;

  let ratings = await loadRatingsIndex(storageDir, force);
  if (!ratings?.byKey) {
    if (interactive) {
      vscode.window.showWarningMessage("CF Pilot: could not fetch Codeforces problemset ratings.");
    }
    return { moved: 0 };
  }

  const rootEntries = await fsp.readdir(rootDir, { withFileTypes: true }).catch(() => []);
  const candidates = [];
  let hasRootFiles = false;

  for (const entry of rootEntries) {
    if (entry.isFile() && SOLUTION_EXTS.has(path.extname(entry.name).toLowerCase())) {
      candidates.push({ name: entry.name, fullPath: path.join(rootDir, entry.name), dir: rootDir, isRoot: true });
      hasRootFiles = true;
    } else if (entry.isDirectory() && RATING_FOLDER_RE.test(entry.name)) {
      const subDir = path.join(rootDir, entry.name);
      const subEntries = await fsp.readdir(subDir, { withFileTypes: true }).catch(() => []);
      for (const sub of subEntries) {
        if (sub.isFile() && SOLUTION_EXTS.has(path.extname(sub.name).toLowerCase())) {
          candidates.push({ name: sub.name, fullPath: path.join(subDir, sub.name), dir: subDir, isRoot: false });
        }
      }
    }
  }

  if (candidates.length === 0) return { moved: 0 };

  let acceptedSet = new Set();
  if (requireAccepted && hasRootFiles) {
    if (!handle) {
      if (interactive) {
        vscode.window.showInformationMessage('CF Pilot: set "cpPilot.codeforces.handle" in Settings to organize Accepted problems.');
      }
    } else {
      acceptedSet = await loadAcceptedSet(storageDir, handle, force);
    }
  }

  const metaByFile = await collectMetadataUrls(rootDir);
  const movedPathsByName = new Map();
  let moved = 0;
  let retriedRatings = false;

  for (const file of candidates) {
    const stat = await fsp.stat(file.fullPath).catch(() => null);
    if (!stat) continue;
    if (file.isRoot && requireAccepted && stat.size === 0) continue;

    let parsed = parseCodeforcesUrl(metaByFile.get(file.name));
    if (!parsed && file.isRoot) {
      const stem = path.basename(file.name, path.extname(file.name));
      const guess = normalizeName(stem.replace(/^[A-Za-z]\d?_/, ""));
      const matches = ratings.byName?.[guess];
      if (Array.isArray(matches) && matches.length === 1) {
        const [contestId, index] = matches[0].split("/");
        parsed = { contestId, index };
      }
    }
    if (!parsed) continue;

    const key = `${parsed.contestId}/${parsed.index}`;
    if (file.isRoot && requireAccepted && (!handle || !acceptedSet.has(key))) {
      continue;
    }

    if (!ratings.byKey[key] && !retriedRatings) {
      retriedRatings = true;
      ratings = (await loadRatingsIndex(storageDir, true)) || ratings;
    }

    const targetFolder = ratings.byKey[key];
    if (!targetFolder) continue;

    const targetDir = path.join(rootDir, targetFolder);
    const targetPath = path.join(targetDir, file.name);
    if (file.dir === targetDir) continue;

    await fsp.mkdir(targetDir, { recursive: true });

    const destStat = await fsp.stat(targetPath).catch(() => null);
    if (destStat) {
      if (destStat.size === 0 && stat.size > 0) {
        await fsp.rename(file.fullPath, targetPath);
        movedPathsByName.set(file.name, targetPath);
        moved++;
      }
    } else {
      await fsp.rename(file.fullPath, targetPath);
      movedPathsByName.set(file.name, targetPath);
      moved++;
    }
  }

  if (movedPathsByName.size > 0) {
    await syncCphMetadata(rootDir, movedPathsByName);
  }

  if (moved > 0) {
    vscode.window.setStatusBarMessage(`CF Pilot: organized ${moved} Codeforces file(s) by rating.`, 5000);
  } else if (interactive) {
    vscode.window.showInformationMessage("CF Pilot: all eligible Codeforces files are already organized.");
  }

  return { moved };
}

function registerCodeforcesOrganizer(context) {
  let debounceTimer = null;
  let pollTimer = null;
  let running = false;

  const triggerOrganize = async (opts = {}) => {
    if (running) return;
    running = true;
    try {
      await organizeWorkspace(context, opts);
    } finally {
      running = false;
    }
  };

  const scheduleOrganize = (delayMs = 2000, opts = {}) => {
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      const enabled = vscode.workspace.getConfiguration("cpPilot.codeforces").get("autoOrganizeByRating", true);
      if (enabled) void triggerOrganize(opts);
    }, delayMs);
  };

  context.subscriptions.push(
    vscode.commands.registerCommand("cpPilot.codeforces.organizeNow", async () => {
      await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: "CF Pilot: organizing Codeforces problems by rating..." },
        () => triggerOrganize({ force: true, interactive: true })
      );
    }),
    vscode.workspace.onDidSaveTextDocument((doc) => {
      if (doc.uri.scheme !== "file") return;
      const rootDir = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
      if (!rootDir) return;
      if (path.dirname(doc.uri.fsPath) === rootDir && SOLUTION_EXTS.has(path.extname(doc.uri.fsPath).toLowerCase())) {
        scheduleOrganize(2000);
      }
    })
  );

  // Initial pass if autoOrganizeByRating is enabled
  if (vscode.workspace.getConfiguration("cpPilot.codeforces").get("autoOrganizeByRating", true)) {
    scheduleOrganize(3000);
  }

  // Light background check every 20s only when root solution files are pending
  pollTimer = setInterval(async () => {
    const enabled = vscode.workspace.getConfiguration("cpPilot.codeforces").get("autoOrganizeByRating", true);
    const rootDir = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (!enabled || !rootDir) return;
    if (await hasPendingRootFiles(rootDir)) {
      void triggerOrganize();
    }
  }, 20000);

  context.subscriptions.push({
    dispose: () => {
      if (debounceTimer) clearTimeout(debounceTimer);
      if (pollTimer) clearInterval(pollTimer);
    }
  });
}

module.exports = { registerCodeforcesOrganizer, organizeWorkspace };
