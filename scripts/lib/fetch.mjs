/**
 * The plumbing every `fetch-*` script had been copying.
 *
 * Six scripts each carried their own `stop()`, their own `argOf()`, their own
 * repo-root line, and two of them carried byte-identical copies of `perMillion`
 * with a comment asking that they be kept in step. This is that code, once.
 *
 * The one thing genuinely new here is the error type. The old scripts called
 * `stop()`, which exits the process — fine when a script reads one source, wrong
 * now that one program reads a dozen. A source that has changed shape should take
 * its own entry down and leave the rest alone, so drift is thrown, not exited on,
 * and the caller decides what a failure costs.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

/** The vendors vary in what they serve a bot; this string keeps them consistent. */
export const UA = "Mozilla/5.0 (compatible; kiwano-price-check)";

/** Long enough for a slow docs host, short enough that a dead one cannot hang the run. */
export const TIMEOUT = 20_000;

/** A source that no longer looks like the shape its adapter knows. */
export class Drift extends Error {}

export const drift = (msg) => {
  throw new Drift(msg);
};

/**
 * A source this *network* cannot reach — as opposed to one that changed.
 *
 * The two are different kinds of fact about one run and were being reported as
 * the same thing, which cost a day of attention when they first diverged:
 * `platform.stepfun.com` refused GitHub's US runner while the page itself was
 * fine, and the run said "this entry is broken" every morning from then on. A
 * connection or timeout failure says nothing about the vendor's page; a 404
 * says the page is gone; a parse failure says it changed shape. Only the network
 * kind gets this class.
 */
export class Network extends Error {}

export const network = (msg) => {
  throw new Network(msg);
};

/** How many times a 429 is retried before it drifts, and the backoff base.
    Small on purpose: this is to ride out a per-IP throttle on a paginated
    feed, not to fight a host that has decided to refuse this runner. */
const RATE_LIMIT_RETRIES = 3;
const RATE_LIMIT_BASE_MS = 2000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Wait for a 429: the host's `Retry-After` (seconds or a date) when it states
    one, else an exponential backoff. Capped so a hostile header cannot stall a
    run for minutes. */
const retryDelayMs = (res, attempt) => {
  const base = RATE_LIMIT_BASE_MS * 2 ** attempt;
  const header = res.headers?.get?.("retry-after");
  if (header) {
    const secs = Number(header);
    if (Number.isFinite(secs)) return Math.min(Math.max(secs, 0) * 1000, 30_000);
    const when = Date.parse(header);
    if (Number.isFinite(when)) return Math.min(Math.max(when - Date.now(), 0), 30_000);
  }
  return Math.min(base, 30_000);
};

/** `--flag value`, or the fallback. */
export const argOf = (name, fallback = null) => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : fallback;
};

export const has = (name) => process.argv.includes(name);

/**
 * Fetch, or drift. Node's fetch has no timeout of its own and the vendor docs
 * hosts do go quiet, so every request is bounded.
 *
 * **On the proxy, which is fiddlier than it looks.** Node's fetch ignores
 * `http_proxy`/`https_proxy` unless the process starts with
 * `NODE_USE_ENV_PROXY=1` — `curl` honours them by default, so a source that works
 * from the shell can still fail here, and that difference is worth knowing before
 * concluding a vendor has started blocking us.
 *
 * But turning the proxy on for everything is worse than leaving it off: measured
 * from this machine, exactly one source needs it, `docs.x.ai`, and routing the
 * rest through it breaks sources that work fine direct. So the setting that
 * actually works is the proxy plus an exclusion list:
 *
 *   NODE_USE_ENV_PROXY=1 https_proxy=http://127.0.0.1:1087 \
 *   NO_PROXY=openrouter.ai,anthropic.com,minimaxi.com,deepseek.com,bigmodel.cn,\
 * volcengine.com,aliyun.com,kimi.com,mimo.mi.com,z.ai node scripts/fetch-all.mjs
 *
 * Which hosts need which is a property of the network you are on, so keep
 * `scripts/probe-sources.mjs` around for re-measuring rather than trusting this
 * list anywhere else.
 */
export const get = async (url, { headers = {}, timeout = TIMEOUT, retries = RATE_LIMIT_RETRIES } = {}) => {
  // A 429 is the one status that says "try again shortly", not "this is the
  // wrong page": Azure's retail-price feed pages ~24 deep and throttles the
  // later `$skip` pages to a rate that a single pass trips, so the whole
  // azure-openai entry read as unreadable on every run. Retrying a 429 a few
  // times, honouring `Retry-After` when the host states it, is the difference
  // between "this runner is over its budget right now" and "the page is gone".
  // Any other non-2xx still drifts on the first try — a 404 or 403 is final.
  for (let attempt = 0; ; attempt++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeout);
    try {
      const res = await fetch(url, { signal: ctrl.signal, headers: { "user-agent": UA, ...headers } });
      if (res.status === 429 && attempt < retries) {
        clearTimeout(timer);
        await sleep(retryDelayMs(res, attempt));
        continue;
      }
      if (!res.ok) drift(`${url}: HTTP ${res.status}`);
      return res;
    } catch (err) {
      if (err instanceof Drift) throw err;
      // A connection that never made it, or a reply that never came. Deliberately
      // *not* a Drift: a host that refuses this network (a Chinese site refusing
      // foreign datacentre IPs, an unresolvable route) says nothing about the
      // vendor's page, and the runner distinguishes the two.
      if (err.name === "AbortError") network(`${url}: no response in ${timeout / 1000}s`);
      network(`${url}: ${err.message}`);
    } finally {
      clearTimeout(timer);
    }
  }
};

export const getText = async (url, opts) => (await get(url, opts)).text();

export const getJson = async (url, opts) => {
  const res = await get(url, { headers: { accept: "application/json", ...opts?.headers }, ...opts });
  try {
    return await res.json();
  } catch (err) {
    drift(`${url}: the response is not JSON (${err.message})`);
  }
};

/** A plain decimal, however the vendor spelled the currency around it. */
export const decimal = (s, what = "price") => {
  const v = String(s).trim().replace(/^[¥$]\s*/, "");
  if (!/^\d+(\.\d+)?$/.test(v)) drift(`"${s}" is not a plain decimal ${what}`);
  return v;
};

/** Per-token USD decimal -> per-million, moving the point in the string.
    Arithmetic would carry float noise: 0.00000003 * 1_000_000 is not 0.03.
    The digits are the integer `whole+frac`, and the point moves `frac.length - 6`
    places from its right — which is why a short fraction gains zeros (`0.00001`
    becomes `10`, not `1`). */
export const perMillion = (s) => {
  const v = decimal(s, "per-token price");
  const [whole, frac = ""] = v.split(".");
  const digits = (whole + frac).replace(/^0+/, "");
  if (digits === "") return "0";
  const k = frac.length - 6;
  const out = k <= 0
    ? digits + "0".repeat(-k)
    : digits.length > k
      ? `${digits.slice(0, digits.length - k)}.${digits.slice(digits.length - k)}`
      : `0.${"0".repeat(k - digits.length)}${digits}`;
  return out.replace(/(\.\d*?)0+$/, "$1").replace(/\.$/, "");
};

/**
 * Value equality that does not care how an object was written down.
 *
 * `JSON.stringify(a) === JSON.stringify(b)` is what you reach for and it is
 * wrong here: key order is part of the string, so the same `long_context` coming
 * from an adapter as `{over,in,out,cache_read}` and sitting in the entry as
 * `{over,in,out}` compares unequal, and an unchanged row becomes a change to
 * write. That silently breaks the one property the whole run rests on — that a
 * second pass with no new information writes nothing.
 *
 * Deliberately *not* used for prices, where "0.20" and "0.2" are the same number
 * spelled two ways and the runner coerces before comparing.
 */
export const sameValue = (a, b) => {
  if (a === b) return true;
  if (a === undefined || b === undefined) return false;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) return a.length === b.length && a.every((v, i) => sameValue(v, b[i]));
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  return keys.every((k) => Object.hasOwn(b, k) && sameValue(a[k], b[k]));
};

/**
 * The two ways a source can decide which models an entry holds.
 *
 * `follow` — the source is the list. A model it drops leaves the entry, a model
 * it adds joins it. Right for a vendor pricing its own catalogue: the page is a
 * complete statement of what they sell.
 *
 * `intersect` — the source only prices what something else already chose. An
 * entry can be a deliberate selection from a much larger catalogue, and letting
 * the price list decide membership would replace twenty curated rows with four
 * hundred. Right for an aggregator, whose catalogue is other people's models.
 */
export const MEMBERSHIP = { FOLLOW: "follow", INTERSECT: "intersect" };

export const readEntry = (id) => {
  const modelsPath = path.join(repo, `entries/${id}/models.json`);
  return {
    modelsPath,
    prov: JSON.parse(readFileSync(path.join(repo, `entries/${id}/provider.json`), "utf8")),
    models: JSON.parse(readFileSync(modelsPath, "utf8")),
  };
};
