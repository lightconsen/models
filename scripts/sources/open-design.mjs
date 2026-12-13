/**
 * OpenDesign's CoRouter rates, from the catalogue page the vendor serves.
 *
 * OpenDesign (open-design.ai) sells a design agent and, behind it, CoRouter — a
 * team subscription (Go / Plus / Pro / Max, $10–$200 a month) whose usage is
 * metered at the per-token rates this adapter reads. That is why the entry's
 * `billing` is `both` rather than `plan`: the same address takes either a plan's
 * credit pool or a pay-as-you-go top-up, and both are drawn at the same token
 * rates, so the plan has no separate price to carry. The Design Plan credits a
 * subscription buys are converted by a per-model multiplier (0.5× to 4× of the
 * dollar value of usage) — a property of the subscription, not of a token, so
 * it has no field and lives here rather than in the entry.
 *
 * `https://corouter.open-design.ai/models/` is the vendor's own catalogue. It is
 * server-rendered, needs no key, and is the only complete machine-readable list —
 * the API's own `/v1/models` answers 401, and the per-model detail pages mostly
 * fall back to this same catalogue page instead of rendering, so a walk of them
 * would silently lose most of the line-up. The endpoint the entry points at is
 * documented beside it (`amr-link.open-design.ai`, Chat Completions and
 * Responses under `/v1`, Messages at the bare host), and all three answer 401
 * without a key.
 *
 * # The page, and what this reader reads off it
 *
 * The catalogue renders one `<article class="model-row" …>` per model, and the
 * figure a reader is billed is written into the row's own text line:
 *
 *   by OpenAI · $0.3/M in · $1.5/M out · $0.03/M cache · Text + Image → Text
 *
 * (a discounted row prints the struck official figure in front of the current
 * one — `$2 $0.3/M in` — so the price that counts is the number immediately
 * before `/M in`, which is what the regex anchors on. `data-input` on the same
 * row is the same figure as a machine field, and the two are cross-checked:
 * 70/70 rows agree, so a page that ever lets them disagree is a drift, not a
 * silent wrong price.)
 *
 * Only `data-type="llm"` rows carry a per-token price; the image, video, audio
 * and 3d rows bill per image, per second or per asset and have no field here, so
 * they are counted and skipped.
 *
 * # What the new page no longer states, and why that is not a deletion
 *
 * The older page priced a long-input tier per model (`Over 272,000 tokens`,
 * billed higher). The December 2026 rewrite shows one rate per model and only a
 * `data-context` window; the second tier is gone from what the page states. The
 * entry's existing `long_context` rows are therefore **left as they are** — the
 * merge keeps a field the source does not provide (`!(f in p)`, fetch-all.mjs),
 * and this adapter does not claim `long_context` in `owns`, so it neither writes
 * nor clears it. A source that stopped stating a number is not the source
 * saying the number is gone.
 *
 * Membership follows the page, which is a complete statement of what CoRouter
 * prices — the same basis `opencode.mjs` and `commandcode.mjs` use for their
 * gateways.
 */
import { getText, drift, decimal, MEMBERSHIP } from "../lib/fetch.mjs";

const URL = "https://corouter.open-design.ai/models/";

const strip = (s) =>
  s
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ")
    .replace(/&mdash;/g, "—")
    .replace(/\s+/g, " ")
    .trim();

/** `Up to 272,000 tokens` / `Over 272,000 tokens` / `No input-length tiers`.
    Kept from the tier-based reader and still exported for `test-sources.mjs`,
    which pins the three shapes; the December 2026 page no longer uses it, but a
    page that brings tiers back should read the same way. */
export const tierOf = (heading, what) => {
  if (/^no input-length tiers$/i.test(heading)) return { base: true };
  if (/^up to\s+[\d,]+\s+tokens$/i.test(heading)) return { base: true };
  const over = /^over\s+([\d,]+)\s+tokens$/i.exec(heading);
  if (over) return { over: Number(over[1].replace(/,/g, "")) };
  drift(`${what}: the tier heading "${heading}" is not one this reader knows`);
};

/** The vendor's id → this catalogue's canonical key. Anthropic is the only
    family spelled differently: `claude-opus-4.8` on the page, `claude-opus-4-8`
    everywhere else in the repo. Exported for the same reason as `tierOf`. */
export const idOf = (vendor, what) => {
  const id = vendor.startsWith("claude-") ? vendor.replace(/\./g, "-") : vendor;
  if (!/^[a-z0-9][a-z0-9.-]*$/.test(id)) drift(`${what}: "${vendor}" does not make a usable id`);
  return id;
};

/** The current price of one metric from a row's text line, or undefined.
    Anchored on `/M in`, `/M out`, `/M cache`: the number immediately before the
    unit is the one billed, which is what makes a struck `$2 $0.3/M in` read as
    `0.3` rather than the list `2`. */
const priceOf = (text, unit) => {
  const m = new RegExp(`\\$([\\d.]+)/M ${unit}\\b`).exec(text);
  return m ? decimal(m[1], unit) : undefined;
};

/** Every LLM row on the page → its parsed fields, before the id cross-check.
    Only `data-type="llm"` rows carry a per-token price. */
const llmRowsOf = (html) => {
  const articles = [
    ...html.matchAll(/<article class="model-row"[^>]*>([\s\S]*?)<\/article>/g),
  ]
    .map((m) => m[0])
    .filter((a) => /data-type="llm"/.test(a));

  if (articles.length === 0) drift("the catalogue carries no LLM rows — the page restructured");

  const rows = [];
  const seen = new Set();
  let skipped = 0;
  for (const article of articles) {
    const id = /data-id="([^"]+)"/.exec(article)?.[1];
    const name = /data-name="([^"]*)"/.exec(article)?.[1] ?? id;
    if (!id) drift("an LLM row carries no data-id — the page restructured");
    const what = id;

    const text = strip(article);
    const inRate = priceOf(text, "in");
    const outRate = priceOf(text, "out");
    if (inRate === undefined || outRate === undefined) {
      // The row is an LLM but states no per-token pair (a router or a
      // pre-launch card). Counted and skipped, the same way other adapters
      // drop a reasonless row rather than write a wrong price.
      skipped++;
      continue;
    }

    // The machine field and the text must agree; a page that lets them drift
    // would otherwise publish whichever this reader happened to prefer.
    const attrIn = /data-input="([^"]*)"/.exec(article)?.[1];
    if (attrIn !== undefined && attrIn !== "" && Math.abs(Number(attrIn) - Number(inRate)) > 1e-9) {
      drift(`${what}: data-input ${attrIn} disagrees with the printed $${inRate}/M in`);
    }

    const canonical = idOf(id, what);
    if (seen.has(canonical)) drift(`${what}: "${canonical}" is priced twice on the page`);
    seen.add(canonical);

    const row = { id: canonical, name: name ?? canonical, in: inRate, out: outRate };
    const cache = priceOf(text, "cache");
    if (cache !== undefined && cache !== "0") row.cache_read = cache;

    rows.push(row);
  }

  if (rows.length === 0) drift("the catalogue yielded no priced LLM rows");
  return { rows, skipped, total: articles.length };
};

export default {
  ids: ["open-design"],
  source: URL,
  membership: MEMBERSHIP.FOLLOW,
  // `long_context` is deliberately not owned: the page no longer states a
  // long-input tier, and the merge keeps an unowned field the source omits, so
  // the entry's existing long-context rows survive a run that cannot see them.
  owns: ["in", "out", "cache_read"],

  async read() {
    const html = await getText(URL, { headers: { accept: "text/html" } });
    const { rows, skipped, total } = llmRowsOf(html);
    return {
      rows: { "open-design": rows },
      notes: {
        "open-design": [
          `${rows.length} priced LLM models of ${total} LLM rows (${skipped} without a per-token pair skipped)`,
          "the plan's own credit multipliers (0.5×–4×) are a subscription property and have no field",
          "the page no longer states a long-input tier; existing long_context rows are left as they are",
        ],
      },
    };
  },
};
