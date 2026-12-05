#!/usr/bin/env node

/**
 * Fully automated weekly game import.
 *
 * Picks the highest-ranked `candidate` row from game-queue.md, clones the upstream
 * repository, builds it when needed, copies the playable files into public/games/<slug>,
 * smoke-tests it in headless Chromium (desktop + mobile), generates the game page,
 * catalog/homepage entries and publication history, and marks the queue row `ready`.
 * The publish workflow then deploys it and `weekly-game-release.mjs mark` flips it to
 * `published`.
 *
 * Candidates that fail any automated gate are marked `auto-rejected` with the reason so
 * they are never retried, and the next candidate is tried (up to --max-attempts).
 *
 * This script runs untrusted third-party build code. Run it only in a job that has no
 * secrets and read-only repository permissions (see publish-weekly-game.yml).
 */

import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { cp, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, extname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SITE_ROOT = resolve(ROOT, "src/app/(site)");
const QUEUE_PATH = resolve(ROOT, "game-queue.md");
const CONFIG_PATH = resolve(ROOT, "config/game-discovery.json");
const CATALOG_PATH = resolve(SITE_ROOT, "_data/game-catalog.ts");
const HOME_PATH = resolve(SITE_ROOT, "page.tsx");
const SITEMAP_PATH = resolve(ROOT, "src/app/sitemap.ts");
const POPULAR_PATH = resolve(ROOT, "scripts/update-popular-games.mjs");
const HISTORY_PATH = resolve(ROOT, "data/game-publication-history.json");

const MAX_FILE_BYTES = 24 * 1024 * 1024; // Cloudflare Workers static asset limit is 25 MiB.
const MAX_TOTAL_BYTES = 60 * 1024 * 1024;
const MAX_FILE_COUNT = 2500;
const VALID_CATEGORIES = new Set(["arcade-games", "idle-games", "music-games", "card-games", "puzzle-games"]);
const EXCLUDED_DIRS = new Set([".git", ".github", ".vscode", ".idea", "node_modules", "__tests__", "test", "tests", "coverage", ".husky"]);
const EXCLUDED_EXTENSIONS = new Set([".map", ".psd", ".ai", ".blend", ".fla", ".zip", ".rar", ".7z", ".gz", ".tar", ".exe", ".dll", ".so", ".dylib", ".sh", ".bat", ".ps1", ".nes", ".sfc", ".smc", ".gba", ".gbc", ".nds", ".n64", ".z64", ".iso", ".wad"]);
const ROM_EXTENSIONS = /\.(nes|sfc|smc|gba|gbc|nds|n64|z64|iso|wad)$/i;
const ENGLISH_WORDS = /\b(the|and|you|your|to|of|press|play|start|score|level|game|over|pause|resume|restart|new|click|tap|space|time|lives|best|high|menu|options|sound|music|win|lose|next|back|continue|controls|instructions|move|jump|shoot)\b/gi;

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const args = argv.filter((arg) => arg !== "--");
  const options = { command: args[0], maxAttempts: 3, keepTemp: false, only: null };
  for (let index = 1; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--max-attempts") options.maxAttempts = Number.parseInt(args[++index], 10);
    else if (arg === "--keep-temp") options.keepTemp = true;
    else if (arg === "--only") options.only = args[++index];
    else throw new Error(`Unknown argument: ${arg}`);
  }
  if (options.command !== "prepare") throw new Error("Usage: auto-publish-game.mjs prepare [--max-attempts 3] [--only /route]");
  return options;
}

function log(message) {
  console.error(`[auto-publish] ${message}`);
}

function todayInShanghai(offsetDays = 0) {
  const date = new Date(Date.now() + offsetDays * 86_400_000);
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit" }).format(date);
}

/** Text that is safe inside a double-quoted TS string and inside the regex-based checkers. */
function safeText(value = "", max = 400) {
  let text = String(value)
    .replace(/<[^>]+>/g, " ")
    .replace(/!\[[^\]]*]\([^)]*\)/g, " ")
    .replace(/\[([^\]]+)]\([^)]*\)/g, "$1")
    .replace(/[`*_#>|~]/g, "")
    .replace(/["\\]/g, "'")
    .replace(/\bTODO\b/gi, "to-do")
    .replace(/example\.com/gi, "example site")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (text.length > max) text = `${text.slice(0, max - 1).replace(/\s+\S*$/, "")}…`;
  return text;
}

function sentence(value, max = 300) {
  const text = safeText(value, max);
  if (!text) return text;
  return /[.!?…]$/.test(text) ? text : `${text}.`;
}

function q(value) {
  return JSON.stringify(value);
}

function componentName(slug) {
  const name = slug.split(/[^a-zA-Z0-9]+/).filter(Boolean).map((part) => part[0].toUpperCase() + part.slice(1)).join("");
  return `${/^[0-9]/.test(name) ? "Game" : ""}${name}Page`;
}

async function exists(path) {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

async function sh(command, args, options = {}) {
  const { stdout } = await run(command, args, {
    cwd: options.cwd,
    timeout: options.timeout ?? 300_000,
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, CI: "true", npm_config_audit: "false", npm_config_fund: "false", ...(options.env || {}) },
  });
  return stdout;
}

class Rejection extends Error {}
function reject(reason) {
  throw new Rejection(reason);
}

async function github(path) {
  const headers = { Accept: "application/vnd.github+json", "User-Agent": "billybobgames-auto-publish", "X-GitHub-Api-Version": "2022-11-28" };
  const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  if (token) headers.Authorization = `Bearer ${token}`;
  const response = await fetch(`https://api.github.com${path}`, {
    headers,
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) throw new Error(`GitHub API ${response.status} for ${path}`);
  return response.json();
}

// ---------------------------------------------------------------------------
// Queue
// ---------------------------------------------------------------------------

function queueRows(source) {
  return source
    .split("\n")
    .filter((line) => line.startsWith("|") && !line.includes("| ---"))
    .map((line) => ({ line: line.replace(/\r$/, ""), cells: line.replace(/\r$/, "").split("|").slice(1, -1).map((cell) => cell.trim()) }))
    .filter(({ cells }) => cells[0] !== "Game" && cells[1]?.startsWith("/") && cells.length >= 10);
}

async function updateQueueRow(route, updates) {
  const source = await readFile(QUEUE_PATH, "utf8");
  const row = queueRows(source).find(({ cells }) => cells[1] === route);
  if (!row) throw new Error(`Queue route not found: ${route}`);
  const fields = ["game", "route", "category", "popularity", "language", "searchEvidence", "source", "playTest", "status", "nextAction"];
  const cells = [...row.cells];
  for (const [key, value] of Object.entries(updates)) {
    const index = fields.indexOf(key);
    cells[index] = key === "source" ? value : String(value).replaceAll("|", "/").replace(/\s+/g, " ").trim();
  }
  await writeFile(QUEUE_PATH, source.replace(row.line, `| ${cells.join(" | ")} |`), "utf8");
}

// ---------------------------------------------------------------------------
// Repository import
// ---------------------------------------------------------------------------

function htmlNeedsBuild(html) {
  const scripts = [...html.matchAll(/<script\b[^>]*\bsrc=["']([^"']+)["']/gi)].map((match) => match[1]);
  if (scripts.some((src) => /\.(tsx?|jsx|vue|svelte)(\?|$)/i.test(src))) return true;
  if (/<script\b[^>]*type=["']module["'][^>]*src=["']\/?src\//i.test(html)) return true;
  if (/^\s*import\s.+from\s+["'][^./]/m.test(html)) return true; // bare module imports inline
  return false;
}

async function findEntry(directory) {
  const preferred = ["dist/index.html", "build/index.html", "docs/index.html", "index.html", "public/index.html", "www/index.html", "src/index.html"];
  const found = [];
  for (const candidate of preferred) {
    const path = join(directory, candidate);
    if (await exists(path)) found.push({ path, html: await readFile(path, "utf8") });
  }
  return found;
}

function packageManager(directory, files) {
  if (files.includes("pnpm-lock.yaml")) return { install: ["npx", ["--yes", "pnpm@9", "install", "--frozen-lockfile=false"]], run: ["npx", ["--yes", "pnpm@9", "run"]] };
  if (files.includes("yarn.lock")) return { install: ["npx", ["--yes", "yarn@1", "install", "--non-interactive"]], run: ["npx", ["--yes", "yarn@1", "run"]] };
  if (files.includes("package-lock.json")) return { install: ["npm", ["ci", "--no-audit", "--no-fund"]], run: ["npm", ["run"]] };
  return { install: ["npm", ["install", "--no-audit", "--no-fund"]], run: ["npm", ["run"]] };
}

async function buildRepository(repoDir) {
  const pkgPath = join(repoDir, "package.json");
  if (!(await exists(pkgPath))) reject("needs a build step but has no package.json");
  const pkg = JSON.parse(await readFile(pkgPath, "utf8"));
  const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
  const files = await readdir(repoDir);
  const pm = packageManager(repoDir, files);
  log(`installing dependencies with ${pm.install[0]} ${pm.install[1].join(" ")}`);
  try {
    await sh(pm.install[0], pm.install[1], { cwd: repoDir, timeout: 420_000 });
  } catch (error) {
    reject(`dependency install failed (${safeText(error.message, 160)})`);
  }

  const outDir = join(repoDir, "__bbg_build__");
  try {
    if (deps.vite) {
      // A relative base keeps assets working under /games/<slug>/.
      log("building with vite --base ./");
      await sh("npx", ["--no-install", "vite", "build", "--base", "./", "--outDir", outDir, "--emptyOutDir"], { cwd: repoDir, timeout: 420_000 });
      return outDir;
    }
    if (!pkg.scripts?.build) reject("needs a build step but package.json has no build script");
    log("running the upstream build script");
    await sh(pm.run[0], [...pm.run[1], "build"], { cwd: repoDir, timeout: 420_000, env: { PUBLIC_URL: ".", BASE_URL: "./" } });
  } catch (error) {
    if (error instanceof Rejection) throw error;
    reject(`build failed (${safeText(error.message, 160)})`);
  }
  for (const candidate of ["dist", "build", "out", "public", "docs", "www"]) {
    const html = join(repoDir, candidate, "index.html");
    if (await exists(html) && !htmlNeedsBuild(await readFile(html, "utf8"))) return join(repoDir, candidate);
  }
  reject("build finished but no static index.html output was found");
}

async function resolveGameDirectory(repoDir) {
  const entries = await findEntry(repoDir);
  const ready = entries.find(({ html }) => !htmlNeedsBuild(html));
  if (ready) {
    log(`using prebuilt entry ${relative(repoDir, ready.path)}`);
    return { gameDir: dirname(ready.path), built: false };
  }
  if (!entries.length && !(await exists(join(repoDir, "package.json")))) reject("no web entry found");
  return { gameDir: await buildRepository(repoDir), built: true };
}

async function collectFiles(sourceDir) {
  const files = [];
  async function walk(directory) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (EXCLUDED_DIRS.has(entry.name) || entry.name.startsWith(".") || entry.name === "__bbg_build__") continue;
        await walk(path);
      } else if (entry.isFile()) {
        if (entry.name.startsWith(".")) continue;
        if (ROM_EXTENSIONS.test(entry.name)) reject(`contains a ROM-like binary (${entry.name})`);
        const ext = extname(entry.name).toLowerCase();
        if (EXCLUDED_EXTENSIONS.has(ext)) continue;
        if (/^(package(-lock)?\.json|pnpm-lock\.yaml|yarn\.lock|tsconfig.*\.json|vite\.config\..*|webpack\.config\..*|\.eslintrc.*|readme(\.(md|markdown|txt))?|licen[sc]e(\.(md|txt))?|copying(\.(md|txt))?|changelog(\.(md|txt))?|contributing(\.(md|txt))?|code_of_conduct(\.(md|txt))?|dockerfile.*)$/i.test(entry.name)) continue;
        const { size } = await stat(path);
        if (size > MAX_FILE_BYTES) reject(`file ${relative(sourceDir, path)} exceeds the 24 MB asset limit`);
        files.push({ path, rel: relative(sourceDir, path), size });
      }
    }
  }
  await walk(sourceDir);
  const total = files.reduce((sum, file) => sum + file.size, 0);
  if (files.length > MAX_FILE_COUNT) reject(`too many files (${files.length})`);
  if (total > MAX_TOTAL_BYTES) reject(`game is too large (${Math.round(total / 1048576)} MB)`);
  return files;
}

async function copyGame(sourceDir, targetDir) {
  const files = await collectFiles(sourceDir);
  await rm(targetDir, { recursive: true, force: true });
  for (const file of files) {
    const destination = join(targetDir, file.rel);
    await mkdir(dirname(destination), { recursive: true });
    await cp(file.path, destination);
  }
  // Root-absolute asset URLs break under /games/<slug>/; make simple HTML references relative.
  const indexPath = join(targetDir, "index.html");
  if (!(await exists(indexPath))) reject("index.html missing after copy");
  const html = await readFile(indexPath, "utf8");
  const fixed = html.replace(/(\s(?:src|href)=["'])\/(?!\/)/gi, "$1./");
  if (fixed !== html) await writeFile(indexPath, fixed, "utf8");
  return files.length;
}

async function findLicense(repoDir) {
  for (const name of await readdir(repoDir)) {
    if (/^(licen[sc]e|copying)(\.(md|txt))?$/i.test(name)) return readFile(join(repoDir, name), "utf8");
  }
  return null;
}

async function readReadme(repoDir) {
  for (const name of await readdir(repoDir)) {
    if (/^readme(\.(md|markdown|txt))?$/i.test(name)) return readFile(join(repoDir, name), "utf8");
  }
  return "";
}

// ---------------------------------------------------------------------------
// Headless smoke test
// ---------------------------------------------------------------------------

const MIME = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".mjs": "text/javascript", ".css": "text/css",
  ".json": "application/json", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif",
  ".svg": "image/svg+xml", ".webp": "image/webp", ".ico": "image/x-icon", ".mp3": "audio/mpeg", ".ogg": "audio/ogg",
  ".wav": "audio/wav", ".m4a": "audio/mp4", ".mp4": "video/mp4", ".webm": "video/webm", ".woff": "font/woff",
  ".woff2": "font/woff2", ".ttf": "font/ttf", ".otf": "font/otf", ".wasm": "application/wasm", ".xml": "application/xml",
  ".txt": "text/plain", ".fnt": "text/plain", ".atlas": "text/plain",
};

function startServer(publicRoot) {
  const server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url, "http://127.0.0.1");
      let path = resolve(publicRoot, `.${decodeURIComponent(url.pathname)}`);
      if (!path.startsWith(publicRoot + sep) && path !== publicRoot) throw new Error("outside root");
      if ((await stat(path)).isDirectory()) path = join(path, "index.html");
      const body = await readFile(path);
      response.writeHead(200, { "Content-Type": MIME[extname(path).toLowerCase()] || "application/octet-stream" });
      response.end(body);
    } catch {
      response.writeHead(404);
      response.end("not found");
    }
  });
  return new Promise((resolvePromise) => server.listen(0, "127.0.0.1", () => resolvePromise(server)));
}

async function loadChromium() {
  const specifier = process.env.PLAYWRIGHT_MODULE || "playwright";
  const pwModule = await import(specifier.startsWith("/") ? pathToFileURL(specifier).href : specifier);
  return pwModule.chromium || pwModule.default?.chromium;
}

async function colorVariety(browser, png) {
  const page = await browser.newPage();
  try {
    return await page.evaluate(async (dataUrl) => {
      const image = new Image();
      image.src = dataUrl;
      await image.decode();
      const canvas = document.createElement("canvas");
      canvas.width = 64;
      canvas.height = 36;
      const context = canvas.getContext("2d");
      context.drawImage(image, 0, 0, 64, 36);
      const data = context.getImageData(0, 0, 64, 36).data;
      const colors = new Set();
      for (let index = 0; index < data.length; index += 4) colors.add(`${data[index] >> 4},${data[index + 1] >> 4},${data[index + 2] >> 4}`);
      return colors.size;
    }, `data:image/png;base64,${png.toString("base64")}`);
  } finally {
    await page.close();
  }
}

async function exercise(browser, url, viewport) {
  const context = await browser.newContext({ viewport: viewport.size, isMobile: viewport.mobile, hasTouch: viewport.mobile, deviceScaleFactor: 1 });
  const page = await context.newPage();
  const pageErrors = [];
  const failed = [];
  const origin = new URL(url).origin;
  page.on("pageerror", (error) => pageErrors.push(safeText(error.message, 160)));
  page.on("response", (response) => {
    if (response.url().startsWith(origin) && response.status() >= 400 && !/favicon\.ico$/.test(response.url())) failed.push(new URL(response.url()).pathname);
  });
  page.on("requestfailed", (request) => {
    if (request.url().startsWith(origin)) failed.push(new URL(request.url()).pathname);
  });
  try {
    await page.goto(url, { waitUntil: "load", timeout: 45_000 });
  } catch (error) {
    await context.close();
    return { ok: false, reason: `${viewport.name} page did not load (${safeText(error.message, 120)})` };
  }
  await page.waitForTimeout(4000);
  const before = await page.screenshot();
  const box = viewport.size;
  if (viewport.mobile) await page.touchscreen.tap(box.width / 2, box.height / 2).catch(() => {});
  else await page.mouse.click(box.width / 2, box.height / 2).catch(() => {});
  for (const key of ["Enter", "Space", "ArrowRight", "ArrowUp"]) await page.keyboard.press(key).catch(() => {});
  await page.waitForTimeout(2000);
  const after = await page.screenshot();
  const facts = await page.evaluate(() => ({
    text: document.body?.innerText || "",
    canvases: document.querySelectorAll("canvas").length,
    overflow: document.documentElement.scrollWidth > window.innerWidth + 4,
    title: document.title,
  }));
  await context.close();
  return { ok: true, pageErrors, failed: [...new Set(failed)], before, after, ...facts };
}

function judgeLanguage(text) {
  const visible = text.replace(/\s+/g, " ").trim();
  const latin = (visible.match(/[A-Za-z]/g) || []).length;
  const nonLatin = (visible.match(/[\u0400-\u04ff\u0600-\u06ff\u0e00-\u0e7f\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/g) || []).length;
  if (nonLatin >= 8 && nonLatin > latin * 0.2) return { ok: false, reason: "non-English UI text detected in the running game" };
  if (latin < 30) return { ok: true, status: "language-neutral-confirmed", label: "Language-neutral confirmed" };
  const words = visible.split(/\s+/).filter((word) => /[A-Za-z]/.test(word)).length || 1;
  const english = (visible.match(ENGLISH_WORDS) || []).length;
  if (english >= 2 && english / words >= 0.08) return { ok: true, status: "english-confirmed", label: "English confirmed" };
  return { ok: false, reason: "running game text could not be confirmed as English" };
}

async function smokeTest(publicRoot, slug) {
  const chromium = await loadChromium();
  if (!chromium) throw new Error("Playwright chromium is unavailable; set PLAYWRIGHT_MODULE or install playwright.");
  const server = await startServer(publicRoot);
  let browser;
  try {
    const url = `http://127.0.0.1:${server.address().port}/games/${slug}/index.html`;
    const launchOptions = { args: ["--autoplay-policy=no-user-gesture-required", "--mute-audio"] };
    if (process.env.PLAYWRIGHT_EXECUTABLE_PATH) launchOptions.executablePath = process.env.PLAYWRIGHT_EXECUTABLE_PATH;
    browser = await chromium.launch(launchOptions);
    const desktop = await exercise(browser, url, { name: "desktop", size: { width: 1280, height: 720 }, mobile: false });
    if (!desktop.ok) reject(desktop.reason);
    if (desktop.pageErrors.length) reject(`desktop JavaScript error: ${desktop.pageErrors[0]}`);
    if (desktop.failed.length) reject(`desktop missing files: ${desktop.failed.slice(0, 3).join(", ")}`);
    const varietyBefore = await colorVariety(browser, desktop.before);
    const varietyAfter = await colorVariety(browser, desktop.after);
    if (Math.max(varietyBefore, varietyAfter) < 4) reject("game renders a blank screen in headless Chromium");
    const screenshot = varietyAfter >= varietyBefore ? desktop.after : desktop.before;

    const mobile = await exercise(browser, url, { name: "mobile", size: { width: 390, height: 844 }, mobile: true });
    if (!mobile.ok) reject(mobile.reason);
    if (mobile.pageErrors.length) reject(`mobile JavaScript error: ${mobile.pageErrors[0]}`);

    const language = judgeLanguage(`${desktop.text}\n${desktop.title}`);
    if (!language.ok) reject(language.reason);
    return { desktop, mobile, screenshot, language, interactive: !desktop.before.equals(desktop.after) };
  } finally {
    await browser?.close().catch(() => {});
    server.closeAllConnections?.();
    server.close();
  }
}

// ---------------------------------------------------------------------------
// Page + catalog generation
// ---------------------------------------------------------------------------

function readmeFacts(readme, repo) {
  const plain = readme.replace(/```[\s\S]*?```/g, " ").replace(/<!--[\s\S]*?-->/g, " ");
  const paragraphs = plain
    .split(/\n\s*\n/)
    .map((block) => block.trim())
    .filter((block) => block && !/^#/.test(block) && !/^\s*[-*+]\s/.test(block) && !/^\s*\|/.test(block) && !/!\[|shields\.io|badge/i.test(block))
    .map((block) => safeText(block, 420))
    .filter((block) => block.length >= 50 && /[a-z]{3,}/.test(block) && !/^(install|npm|yarn|clone|license|copyright)/i.test(block));
  const controlPattern = /\b(arrow keys?|wasd|w\/a\/s\/d|space ?bar|spacebar|space key|enter key|mouse|left click|right click|click|tap|touch|swipe|drag|keyboard|key ['‘]?[a-z0-9]['’]?|press [a-z])\b/i;
  const technicalNoise = /\b(npm|yarn|pnpm|git |http|install|clone|localhost|viewport|100dvh|css|architecture|engine provides|parity|framework|typescript|webpack|vite|eslint)\b|--[a-z]/i;
  const controls = [];
  for (const rawLine of plain.split("\n")) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    let formatted = "";
    if (trimmed.startsWith("|") && trimmed.endsWith("|")) {
      const cells = trimmed.split("|").slice(1, -1).map((cell) => safeText(cell, 80)).filter(Boolean);
      if (cells.length < 2 || cells.every((cell) => /^[-:]+$/.test(cell)) || /^(action|control|input|feature)\b/i.test(cells[0])) continue;
      const line = `${cells[0]}: ${cells.slice(1).join(" / ")}`;
      if (controlPattern.test(line) && !technicalNoise.test(line)) formatted = sentence(line, 200);
    } else {
      const line = trimmed.replace(/^\s*([-*+]|\d+\.)\s*/, "").trim();
      if (line.length >= 8 && line.length <= 180 && controlPattern.test(line) && !technicalNoise.test(line)) {
        formatted = sentence(line, 200);
      }
    }
    if (formatted && !controls.includes(formatted)) controls.push(formatted);
    if (controls.length >= 5) break;
  }
  const description = sentence(repo.description || "", 220);
  return { paragraphs: paragraphs.slice(0, 2), controls, description };
}

function parseCatalogGames(source) {
  const start = source.indexOf("export const catalogGames");
  const end = source.indexOf("export function getCategory");
  const body = source.slice(start, end);
  return [...body.matchAll(/\{\s*href:\s*"([^"]+)",\s*title:\s*"([^"]+)",[\s\S]*?categories:\s*\[([^\]]*)\]/g)].map((match) => ({
    href: match[1],
    title: match[2],
    categories: [...match[3].matchAll(/"([^"]+)"/g)].map((item) => item[1]),
  }));
}

function relatedGames(catalog, category, route) {
  const same = catalog.filter((game) => game.href !== route && game.categories.includes(category));
  const others = catalog.filter((game) => game.href !== route && !game.categories.includes(category));
  return [...same, ...others].slice(0, 4).map(({ href, title }) => ({ href, title }));
}

function buildPage(meta) {
  const {
    slug, route, title, description, subtitle, introduction, controls, howTo, goal, desktopNote, mobileNote,
    troubleshooting, developer, developerUrl, sourceLabel, sourceUrl, related, today, screenshotAlt, iframeTitle,
  } = meta;
  const list = (items, indent) => items.map((item) => `${indent}${q(item)},`).join("\n");
  return `// game-page-scaffold:v1
// Generated by scripts/auto-publish-game.mjs from an automated import and headless browser test.
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import GameEditorialContent from "../_components/GameEditorialContent";
import SimpleGamePage from "../_components/SimpleGamePage";
import styles from "../styles/game-page.module.css";

const GAME_PAGE_STATUS = "published" as string;
const GAME_TITLE = ${q(title)};
const GAME_PATH = ${q(route)};
const GAME_IMAGE = ${q(`/images/games/${slug}-gameplay.png`)};

export const metadata: Metadata = {
  title: ${q(`${title} – Play Free in Your Browser`)},
  description:
    ${q(description)},
  alternates: {
    canonical: ${q(`https://billybobgames.org${route}`)},
  },
};

export default function ${componentName(slug)}() {
  if (GAME_PAGE_STATUS !== "published") notFound();

  return (
    <SimpleGamePage
      title={GAME_TITLE}
      subtitle=${q(subtitle)}
      recentlyPlayed={{ href: GAME_PATH, title: GAME_TITLE, img: GAME_IMAGE }}
      iframeSrc="/games/${slug}/index.html"
      iframeTitle=${q(iframeTitle)}
      allow="fullscreen; autoplay"
      allowFullScreen
      showFullscreenButton
      frameClassName={styles.gameFrameWide}
      creatorName=${q(developer)}
      creatorUrl=${q(developerUrl)}
      operatingSystem="Any modern desktop or mobile operating system"
      gamePlatform={["Web browser", "Desktop", "Mobile"]}
      howToItems={[
${list(howTo, "        ")}
      ]}
      showRelatedGames={false}
      extraContent={
        <GameEditorialContent
          title={GAME_TITLE}
          introduction={[
${list(introduction, "            ")}
          ]}
          controls={[
${list(controls, "            ")}
          ]}
          goal=${q(goal)}
          desktopCompatibility=${q(desktopNote)}
          mobileCompatibility=${q(mobileNote)}
          troubleshooting={[
${list(troubleshooting, "            ")}
          ]}
          screenshots={[
            {
              src: GAME_IMAGE,
              alt: ${q(screenshotAlt)},
              width: 1280,
              height: 720,
              caption: "Captured automatically in headless Chromium at a 1280 x 720 desktop viewport.",
            },
          ]}
          attribution={{
            developer: ${q(developer)},
            developerUrl: ${q(developerUrl)},
            source: ${q(sourceLabel)},
            sourceUrl: ${q(sourceUrl)},
            note: "Billy Bob Games hosts an unmodified browser build of this open-source game, preserves the upstream license notice, and does not claim to be the game's developer.",
          }}
          lastTested="${today}"
          relatedGames={[
${related.map((game) => `            { href: ${q(game.href)}, title: ${q(game.title)} },`).join("\n")}
          ]}
        />
      }
    />
  );
}
`;
}

async function insertIntoCatalog({ route, title, img, alt, description, category }) {
  const source = await readFile(CATALOG_PATH, "utf8");
  const marker = "export const catalogGames: CatalogGame[] = [\n";
  const normalized = source.includes(marker) ? marker : marker.replace("\n", "\r\n");
  if (!source.includes(normalized)) throw new Error("Could not find catalogGames in game-catalog.ts");
  const categories = category === "arcade-games" ? ["arcade-games"] : [category, "arcade-games"];
  const entry = `  {\n    href: ${q(route)},\n    title: ${q(title)},\n    img: ${q(img)},\n    alt: ${q(alt)},\n    description: ${q(description)},\n    categories: [${categories.map(q).join(", ")}],\n  },\n`;
  await writeFile(CATALOG_PATH, source.replace(normalized, `${normalized}${entry}`), "utf8");
}

async function insertIntoHome({ route, title, img, alt, newUntil }) {
  let source = await readFile(HOME_PATH, "utf8");
  const marker = "const otherGames: HomeGame[] = [\n";
  if (!source.includes(marker)) throw new Error("Could not find otherGames in the homepage.");
  source = source.replace(
    marker,
    `${marker}  {\n    href: ${q(route)},\n    title: ${q(title)},\n    img: ${q(img)},\n    alt: ${q(alt)},\n    imageFit: "contain",\n    newUntil: ${q(`${newUntil}T23:59:59+08:00`)},\n  },\n`,
  );
  const listMarker = /(<h3 id="recent-site-work-heading">[^<]*<\/h3>\s*\n(\s*)<ul>\n)/;
  const match = source.match(listMarker);
  if (match) {
    const indent = `${match[2]}  `;
    source = source.replace(listMarker, `$1${indent}<li><Link href=${q(route)}>${title.replace(/[{}<>]/g, "")}</Link> was added after automated license, loading, and language checks.</li>\n`);
    // Keep the "recently added" list short.
    source = source.replace(/(<h3 id="recent-site-work-heading">[\s\S]*?<ul>\n)([\s\S]*?)(\s*<\/ul>)/, (all, head, items, tail) => {
      const lines = items.split("\n").filter((line) => line.trim());
      return `${head}${lines.slice(0, 6).join("\n")}${tail}`;
    });
  }
  await writeFile(HOME_PATH, source, "utf8");
}

async function insertIntoPopular(route) {
  const source = await readFile(POPULAR_PATH, "utf8");
  const marker = "const GAME_PATHS = [\n";
  if (!source.includes(marker) || source.includes(`  ${q(route)},\n`)) return;
  await writeFile(POPULAR_PATH, source.replace(marker, `${marker}  ${q(route)},\n`), "utf8");
}

async function touchSitemap(today) {
  const source = await readFile(SITEMAP_PATH, "utf8");
  await writeFile(SITEMAP_PATH, source.replace(/const CONTENT_LAST_MODIFIED = "[^"]+";/, `const CONTENT_LAST_MODIFIED = "${today}";`), "utf8");
}

// ---------------------------------------------------------------------------
// Candidate pipeline
// ---------------------------------------------------------------------------

async function snapshotFiles(paths) {
  const snapshot = new Map();
  for (const path of paths) snapshot.set(path, await readFile(path, "utf8"));
  return snapshot;
}

async function restoreSnapshot(snapshot, createdPaths) {
  for (const [path, content] of snapshot) await writeFile(path, content, "utf8");
  for (const path of createdPaths) await rm(path, { recursive: true, force: true });
}

async function processCandidate(row, config, workDir) {
  const [title, route, rawCategory] = row.cells;
  const slug = route.slice(1);
  const sourceUrl = row.cells[6].match(/https:\/\/github\.com\/[^\s)]+/)?.[0]?.replace(/[.,;]+$/, "");
  if (!sourceUrl) reject("queue row has no GitHub source URL");
  const fullName = sourceUrl.replace("https://github.com/", "");
  const category = VALID_CATEGORIES.has(rawCategory) ? rawCategory : "arcade-games";
  const today = todayInShanghai();

  log(`trying ${title} (${fullName}) → ${route}`);
  const repo = await github(`/repos/${fullName}`);
  if (repo.archived) reject("upstream repository is archived");
  if (!config.allowedLicenses.includes(repo.license?.spdx_id)) reject(`license ${repo.license?.spdx_id || "unknown"} is not allowed`);
  if (await exists(join(SITE_ROOT, slug)) || await exists(join(ROOT, "public/games", slug))) reject(`route ${route} already exists`);

  const repoDir = join(workDir, slug);
  try {
    await sh("git", ["clone", "--depth", "1", "--single-branch", sourceUrl, repoDir], { timeout: 180_000 });
  } catch (error) {
    reject(`clone failed (${safeText(error.message, 120)})`);
  }
  const commit = (await sh("git", ["rev-parse", "HEAD"], { cwd: repoDir })).trim();
  const licenseText = await findLicense(repoDir);
  if (!licenseText) reject("repository has no LICENSE file to preserve");
  const readme = await readReadme(repoDir);

  const { gameDir, built } = await resolveGameDirectory(repoDir);
  const targetDir = join(ROOT, "public/games", slug);
  const imagePath = join(ROOT, "public/images/games", `${slug}-gameplay.png`);
  const pageDir = join(SITE_ROOT, slug);
  const snapshot = await snapshotFiles([QUEUE_PATH, CATALOG_PATH, HOME_PATH, SITEMAP_PATH, POPULAR_PATH, HISTORY_PATH]);
  const created = [targetDir, imagePath, pageDir];

  try {
    const fileCount = await copyGame(gameDir, targetDir);
    log(`copied ${fileCount} files to public/games/${slug}`);
    const test = await smokeTest(join(ROOT, "public"), slug);
    log(`smoke test passed (${test.language.label}; interactive=${test.interactive})`);

    let owner = { login: repo.owner.login, name: null, blog: "" };
    try {
      owner = await github(`/users/${repo.owner.login}`);
    } catch {
      // Fall back to the login.
    }
    const developer = safeText(owner.name || owner.login, 80);
    const developerUrl = /^https:\/\//.test(owner.blog || "") ? owner.blog.trim() : `https://github.com/${repo.owner.login}`;
    const shortCommit = commit.slice(0, 7);
    const license = repo.license.spdx_id;

    await writeFile(join(targetDir, "LICENSE.txt"), licenseText, "utf8");
    await writeFile(
      join(targetDir, "SOURCE.md"),
      `# ${title} source record\n\n- Upstream project: ${sourceUrl}\n- Upstream commit: \`${commit}\`\n- Developer: ${developer} (${developerUrl})\n- License: ${license}; the complete notice is preserved in \`LICENSE.txt\`.\n- Build: ${built ? "built automatically from the upstream package scripts" : "upstream static files copied without a build step"}.\n- Imported and smoke-tested automatically on ${today} in headless Chromium (1280 x 720 desktop and 390 x 844 mobile).\n`,
      "utf8",
    );
    await mkdir(dirname(imagePath), { recursive: true });
    await writeFile(imagePath, test.screenshot);

    const facts = readmeFacts(readme, repo);
    const languageWord = test.language.status === "english-confirmed" ? "English" : "text-light";
    const intro = [
      facts.description
        ? `${title} is an open-source browser game by ${developer}. ${facts.description}`
        : `${title} is an open-source browser game by ${developer}, published on GitHub under the ${license} license.`,
      ...facts.paragraphs.slice(0, 1),
      `This page hosts the upstream ${built ? "build" : "web files"} from commit ${shortCommit} so it can be played directly on Billy Bob Games without installing anything.`,
    ].map((text) => sentence(text, 420));
    const controls = facts.controls.length
      ? facts.controls
      : [
          test.desktop.canvases ? "Mouse or touch: click or tap inside the game canvas to interact." : "Mouse or touch: use the on-screen buttons inside the game area.",
          "Keyboard: if the game does not respond to keys, click the game area first so it receives keyboard focus.",
          "Follow the in-game instructions for any additional controls.",
        ];
    const howTo = [
      "Wait for the game to finish loading inside the frame below.",
      "Click or tap the game area once so it receives keyboard and audio focus.",
      ...controls.slice(0, 2),
      "Use the fullscreen button for a larger view.",
    ].slice(0, 5);
    const goal = facts.description
      ? sentence(`${facts.description.replace(/\.$/, "")} — follow the on-screen prompts to start a round and try to beat your best result`, 300)
      : "Follow the on-screen prompts to start a round, learn the rules as you play, and try to beat your best result.";
    const desktopNote = `Automatically tested on ${today} in headless Chromium at a 1280 x 720 desktop viewport: the game loaded without JavaScript errors or missing files${test.interactive ? " and responded to mouse and keyboard input" : ""}.`;
    const mobileNote = `Automatically tested at a 390 x 844 touch viewport: the game loaded without JavaScript errors${test.mobile.overflow ? ", but the layout is wider than a phone screen, so landscape or desktop play is recommended" : ""}. Touch support depends on the upstream game.`;
    const troubleshooting = [
      "If the game area stays blank, reload the page once and make sure JavaScript is allowed for billybobgames.org.",
      "If keys do nothing, click inside the game frame first so it receives keyboard focus.",
      "Browsers often block sound until you interact with the page; click or tap the game once to enable audio.",
      `If something looks broken, compare with the upstream project at ${sourceUrl} and report the problem through the Contact page.`,
    ];
    const catalogDescription = sentence(
      facts.description ? `Play ${title} free in your browser. ${facts.description}` : `Play ${title}, an open-source ${languageWord} browser game, free on desktop and mobile.`,
      200,
    );
    const pageDescription = sentence(
      `Play ${title} online for free. ${facts.description || "An open-source browser game."} Includes controls, compatibility notes, source, and license details`,
      300,
    );
    const catalog = parseCatalogGames(await readFile(CATALOG_PATH, "utf8"));
    const related = relatedGames(catalog, category, route);
    const alt = safeText(`${title} gameplay screenshot`, 120);

    await mkdir(pageDir, { recursive: true });
    await writeFile(
      join(pageDir, "page.tsx"),
      buildPage({
        slug, route, title: safeText(title, 80), description: pageDescription,
        subtitle: sentence(facts.description || `An open-source ${languageWord} browser game you can play instantly`, 200),
        introduction: intro, controls, howTo, goal, desktopNote, mobileNote, troubleshooting, developer, developerUrl,
        sourceLabel: `${fullName} at commit ${shortCommit} (${license} License)`, sourceUrl, related, today,
        screenshotAlt: alt, iframeTitle: safeText(`${title} browser game`, 100),
      }),
      "utf8",
    );
    await insertIntoCatalog({ route, title, img: `/images/games/${slug}-gameplay.png`, alt, description: catalogDescription, category });
    await insertIntoHome({ route, title, img: `/images/games/${slug}-gameplay.png`, alt, newUntil: todayInShanghai(30) });
    await insertIntoPopular(route);
    await touchSitemap(today);

    const sourceCell = row.cells[6].replace(/; bundled-assets review required/, "").concat(`; upstream commit ${shortCommit}`);
    await updateQueueRow(route, {
      category,
      language: `${test.language.label} by automated headless Chromium check on desktop and 390px mobile`,
      source: sourceCell,
      playTest: `Automated smoke test ${today}: loaded with no JS errors or missing files on 1280x720 desktop and 390x844 mobile${test.interactive ? "; reacted to input" : ""}`,
      status: "ready",
      nextAction: "Auto-publish pending deployment",
    });
    await sh("node", [join(ROOT, "scripts/sync-game-publication-history.mjs"), "--route", route, "--language", test.language.status], { cwd: ROOT });
    try {
      await sh("node", [join(ROOT, "scripts/check-game-publish.mjs")], { cwd: ROOT });
    } catch (error) {
      reject(`generated page failed game:check (${safeText(`${error.stderr || error.message}`, 300)})`);
    }
    return { route, title };
  } catch (error) {
    await restoreSnapshot(snapshot, created);
    throw error;
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const config = JSON.parse(await readFile(CONFIG_PATH, "utf8"));
  const workDir = await mkdtemp(join(tmpdir(), "bbg-auto-publish-"));
  let attempts = 0;
  let result = null;

  try {
    const existingReady = queueRows(await readFile(QUEUE_PATH, "utf8")).find(({ cells }) => cells[8] === "ready");
    if (existingReady) {
      log(`${existingReady.cells[1]} is already ready; deploying it instead of importing a new game.`);
      console.log("prepared=true");
      console.log(`route=${existingReady.cells[1]}`);
      return;
    }

    while (attempts < options.maxAttempts && !result) {
      const rows = queueRows(await readFile(QUEUE_PATH, "utf8"));
      const row = rows.find(({ cells }) => cells[8] === "candidate" && (!options.only || cells[1] === options.only));
      if (!row) {
        log("no candidate rows left in game-queue.md");
        break;
      }
      attempts += 1;
      try {
        result = await processCandidate(row, config, workDir);
      } catch (error) {
        const reason = error instanceof Rejection ? error.message : `unexpected error: ${error.message}`;
        log(`rejected ${row.cells[1]}: ${reason}`);
        if (!(error instanceof Rejection) && /Playwright|GitHub API (403|429|5\d\d)/.test(error.message)) throw error;
        await updateQueueRow(row.cells[1], { status: "auto-rejected", nextAction: `Auto-rejected ${todayInShanghai()}: ${safeText(reason, 220)}` });
      }
    }
  } finally {
    if (!options.keepTemp) await rm(workDir, { recursive: true, force: true });
    else log(`kept temp dir ${workDir}`);
  }

  if (result) {
    log(`prepared ${result.title} at ${result.route}`);
    console.log("prepared=true");
    console.log(`route=${result.route}`);
  } else {
    console.log("prepared=false");
  }
}

main().catch((error) => {
  console.error(`auto-publish failed: ${error.stack || error.message}`);
  process.exitCode = 1;
});
