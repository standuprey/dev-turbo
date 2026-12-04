/** Plugin discovery, loading, hook dispatch and doc resolution for dev-turbo. */
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const VALID_PLUGIN_NAME = /^[a-z0-9][a-z0-9._-]*$/i;
const real = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };

const ctxPlugins = new WeakMap();
const loadedByName = new Map();
const moduleCache = new Map();

function normalizeNames(value) {
  if (!value) return [];
  const list = Array.isArray(value) ? value : [value];
  return [...new Set(list.map((s) => String(s || "").trim()).filter(Boolean))];
}

/** Returns configured plugin names for a repo (repo entry overrides global/defaults). */
export function configuredPluginSpecs(config = {}, repoKey = "") {
  const entry = repoKey ? config?.repos?.[repoKey] : undefined;
  return entry && Object.hasOwn(entry, "plugins")
    ? normalizeNames(entry.plugins)
    : normalizeNames(config?.plugins ?? config?.defaults?.plugins);
}

/** Resolves a plugin name to DT_DIR/plugins/<name>/plugin.mjs. */
export function resolvePluginEntry(name, dtDir) {
  if (!VALID_PLUGIN_NAME.test(name) || name.includes("..")) {
    throw new Error(`invalid plugin name "${name}": install plugins at ${path.join(dtDir, "plugins", "<name>", "plugin.mjs")} and reference them by name`);
  }
  const candidate = path.join(dtDir, "plugins", name, "plugin.mjs");
  try {
    if (fs.statSync(candidate).isFile()) return real(candidate);
  } catch { /* fall through */ }
  throw new Error(`plugin "${name}" not found at ${candidate}`);
}

/** Loads an ESM plugin module, reloading when the file's mtime changes. */
export async function loadPluginModule(entryPath) {
  const resolved = real(entryPath);
  const mtime = fs.statSync(resolved).mtimeMs;
  const cached = moduleCache.get(resolved);
  if (cached && cached.mtime === mtime) return cached.plugin;
  const mod = await import(`${pathToFileURL(resolved).href}?v=${mtime}`);
  const raw = typeof mod.default === "function" ? await mod.default() : (mod.default ?? mod);
  if (!raw || typeof raw !== "object") throw new Error(`plugin ${resolved} must export an object`);
  const name = String(raw.name || path.basename(path.dirname(resolved)));
  const plugin = { ...raw, name, pluginDir: path.dirname(resolved), entryPath: resolved };
  moduleCache.set(resolved, { mtime, plugin });
  loadedByName.set(name, plugin);
  return plugin;
}

export async function loadPluginsForSpecs(names, dtDir) {
  const plugins = [];
  for (const name of names) plugins.push(await loadPluginModule(resolvePluginEntry(name, dtDir)));
  return plugins;
}

export async function loadPluginsForRepo(repoKey, config, dtDir) {
  return loadPluginsForSpecs(configuredPluginSpecs(config, repoKey), dtDir);
}

/** Associates loaded plugins with a repo context without polluting JSON output. */
export function attachPlugins(ctx, plugins) {
  if (!ctx || !plugins?.length) return ctx;
  ctxPlugins.set(ctx, plugins);
  for (const p of plugins) loadedByName.set(p.name, p);
  return ctx;
}

/** Returns loaded plugins for a repo context (tolerating shallow object spreads). */
export function getPlugins(ctx) {
  if (!ctx) return [];
  const direct = ctxPlugins.get(ctx);
  if (direct) return direct;
  if (Array.isArray(ctx.plugins)) return ctx.plugins.map((name) => loadedByName.get(name)).filter(Boolean);
  return [];
}

/** Returns the active workspace strategy, if any plugin provides one. */
export function getWorkspace(plugins) {
  for (let i = plugins.length - 1; i >= 0; i--) if (plugins[i]?.workspace) return plugins[i].workspace;
  return null;
}

/** Merges custom CLI commands registered by active plugins. */
export function getPluginCommands(plugins) {
  const out = {};
  for (const p of plugins) if (p?.commands) Object.assign(out, p.commands);
  return out;
}

export function runHookAll(plugins, name, arg) {
  const results = [];
  for (const p of plugins) {
    const fn = p?.hooks?.[name];
    if (typeof fn === "function") results.push(fn(arg));
  }
  return results;
}

export function runHookFirst(plugins, name, arg) {
  for (const p of plugins) {
    const fn = p?.hooks?.[name];
    if (typeof fn === "function") {
      const value = fn(arg);
      if (value !== undefined) return value;
    }
  }
  return undefined;
}

export function collectHookArray(plugins, name, arg) {
  const out = [];
  for (const p of plugins) {
    const v = p?.hooks?.[name];
    const items = typeof v === "function" ? v(arg) : v;
    if (Array.isArray(items)) out.push(...items);
  }
  return out;
}

export function collectHookObject(plugins, name, arg) {
  const out = {};
  for (const p of plugins) {
    const v = p?.hooks?.[name];
    const obj = typeof v === "function" ? v(arg) : v;
    if (obj && typeof obj === "object") Object.assign(out, obj);
  }
  return out;
}

/** Resolves plugin doc paths (agents, prompts, overlays) to absolute paths for JSON serialization. */
export function resolvePluginDocs(plugins) {
  const agents = [];
  const prompts = {};
  const overlays = {};
  const resolveDoc = (dir, rel) => {
    const full = path.isAbsolute(rel) ? rel : path.resolve(dir, rel);
    return fs.existsSync(full) ? full : null;
  };
  for (const p of plugins) {
    const docs = p?.docs;
    if (!docs) continue;
    if (docs.agents) {
      const file = resolveDoc(p.pluginDir, docs.agents);
      if (file) agents.push(file);
    }
    if (docs.prompts && typeof docs.prompts === "object") {
      for (const [cmd, rel] of Object.entries(docs.prompts)) {
        const file = resolveDoc(p.pluginDir, rel);
        if (file) (prompts[cmd] ||= []).push(file);
      }
    }
    if (docs.overlays && typeof docs.overlays === "object") {
      for (const [type, rel] of Object.entries(docs.overlays)) {
        const file = resolveDoc(p.pluginDir, rel);
        if (file) overlays[type] = file;
      }
    }
  }
  if (!agents.length && !Object.keys(prompts).length && !Object.keys(overlays).length) return null;
  return { agents, prompts, overlays };
}
