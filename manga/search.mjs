// Which sources a search asks, and what order the answers go in.
//
// Kept apart from server.mjs because both halves can be wrong without
// anything failing: a source left out, or a match cut off, looks the
// same as a site that does not have the series.

/// Suwayomi's own folder of local files. It is always in the list and
/// is not somewhere to find something new.
const LOCAL = "0";

const base = (lang) => String(lang || "").toLowerCase().split("-")[0];

/// The sources a search with no list of its own should ask.
///
/// Every installed extension is asked. Somebody installed it on
/// purpose, so leaving it out because of its language makes it look
/// broken: that is what this used to do to anything not in English.
///
/// The language only decides between the sources of ONE extension. An
/// extension for a site in forty languages is forty sources with the
/// same series in each, and asking all of them buries everything else.
export function pickSources(everything, lang) {
  const byExtension = new Map();
  for (const source of searchable(everything)) {
    const key = source.extension || source.id;
    byExtension.set(key, [...(byExtension.get(key) ?? []), source]);
  }
  const wanted = base(lang) || "en";
  return [...byExtension.values()].flatMap((group) => {
    for (const test of [
      (s) => base(s.lang) === wanted || s.lang === "all",
      (s) => base(s.lang) === "en",
    ]) {
      const some = group.filter(test);
      if (some.length) return some;
    }
    return group;
  });
}

export const searchable = (everything) => everything.filter((s) => s.id !== LOCAL);

/// Letters and digits only, so "One-Punch Man" and "one punch man" are
/// the same title. Any alphabet, because people search in Japanese.
function words(text) {
  return String(text)
    // Written both ways: SPY x FAMILY, Spy×Family.
    .replaceAll("×", "x")
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

/// How well a title answers the query, 0 to 1, on the same scale as
/// shelf-novels: 0.65 and up means everything typed is in the title.
export function score(query, name) {
  const q = words(query);
  const n = words(name);
  if (!q || !n) return 0;
  const [qs, ns] = [q.replaceAll(" ", ""), n.replaceAll(" ", "")];
  if (qs === ns) return 1;

  const asked = q.split(" ");
  const title = n.split(" ");
  const matched = asked.filter((w) => title.includes(w)).length;
  let s = matched ? 0.65 * (matched / asked.length) + 0.35 * Math.min(matched / title.length, 1) : 0;
  // "haikyu" for "Haikyuu!!", "onepunch" for "One Punch Man".
  if (ns.startsWith(qs)) s = Math.max(s, 0.7) + 0.1;
  else if (qs.length > 3 && ns.includes(qs)) s = Math.max(s, 0.65);
  return Number(Math.min(s, 0.99).toFixed(3));
}

/// One source's answers, best first, then cut to `limit`.
///
/// In that order. Sites answer in an order of their own, and cutting
/// first threw away the exact title whenever a site listed it sixth.
export function rank(query, results, limit) {
  return results
    .map((r) => ({ ...r, score: score(query, r.name) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);
}

/// Why a source did not answer, in words for a person. Suwayomi passes
/// on whatever the extension threw, which is a line of Java.
export function reason(error) {
  const text = String(error?.message || error);
  if (error?.name === "AbortError" || /time(d )?.?out|aborted/i.test(text)) return "it took too long";
  if (/cloudflare|captcha|webview|\b403\b/i.test(text)) return "the site blocked the request";
  if (/\b429\b|too many requests/i.test(text)) return "the site asked us to slow down";
  if (/unknownhost|name resolution|no address|unable to resolve|connect/i.test(text)) return "the site can’t be reached";
  if (/\b5\d\d\b/.test(text)) return "the site is having trouble";
  return text.split("\n")[0].slice(0, 160);
}
