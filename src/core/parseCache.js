const crypto = require("crypto");

const MAX_CACHE_ENTRIES = 32;
const cache = new Map();

function buildCacheKey(rawText, fileName, options = {}) {
  const hash = crypto
    .createHash("sha1")
    .update(String(rawText || ""))
    .digest("hex");

  const meta = JSON.stringify({
    file: fileName || "",
    auto: Boolean(options.allowAutoDetect),
    mode: options.sourceMode || "native",
    ro: Boolean(options.readOnly),
    sidecar: Boolean(options.sidecarActive),
    sidecarLayout: options.sidecarLayout || null
  });

  return `${hash}:${meta}`;
}

function getCachedParse(key) {
  if (!cache.has(key)) return null;
  const val = cache.get(key);
  // Refresh LRU recency
  cache.delete(key);
  cache.set(key, val);
  return val;
}

function setCachedParse(key, result) {
  if (cache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = cache.keys().next().value;
    cache.delete(oldestKey);
  }
  cache.set(key, result);
}

function clearParseCache() {
  cache.clear();
}

function getParseCacheStats() {
  return { size: cache.size, max: MAX_CACHE_ENTRIES };
}

module.exports = {
  buildCacheKey,
  getCachedParse,
  setCachedParse,
  clearParseCache,
  getParseCacheStats
};