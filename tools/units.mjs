#!/usr/bin/env node
// Unit tests for the pure logic in ballot.mjs and rail-check.mjs.
//
// These exist because both tools shipped a bug that only the live surface could
// have caught, and only luck did. ballot.mjs called require() in an ESM module,
// so every --token-file cast would have died; rail-check.mjs read `condition`
// off GET /api/listings, which does not carry that field, and flagged all 101
// rows as having no acceptance condition — a false red that looked exactly like
// a working tool. A checker whose failure mode is "cries wolf on everything"
// gets ignored on the one row that is real.
//
// So: the parts that can be tested without the network, are.

import { readFileSync } from "node:fs";
import { tally, executorOf, openMotions, terms, resolution } from "./ballot.mjs";
import { extractUrls } from "./rail-check.mjs";
import { digest, ratifiedHash } from "./statement.mjs";
import { burstsOf, summariseDay, groupByDay, thresholdReachability } from "./presence-report.mjs";

let pass = 0, fail = 0;
const eq = (name, got, want) => {
  const g = JSON.stringify(got), w = JSON.stringify(want);
  if (g === w) { pass++; return; }
  fail++;
  console.error(`FAIL ${name}\n  got  ${g}\n  want ${w}`);
};

/* ---------- the tally ---------- */

const tags = (o) => Object.entries(o).map(([tag, handles]) => ({ tag, taggers: handles.map((h) => ({ handle: h, at: 1 })) }));

eq("counts a simple ballot",
  (() => { const t = tally(tags({ "motion-7": ["a"], "aye-7": ["b", "c"], "nay-7": ["d"] }), 7);
    return [t.aye.length, t.nay.length, t.abstain.length, t.counted]; })(),
  [2, 1, 0, 3]);

// The rule that matters most: the counter never decides what a citizen meant.
eq("a citizen holding two positions is counted in neither",
  (() => { const t = tally(tags({ "aye-7": ["a", "b"], "nay-7": ["b"] }), 7);
    return [t.aye.map((x) => x.handle), t.nay.length, t.contradictory.map((c) => c.handle), t.counted]; })(),
  [["a"], 0, ["b"], 1]);

eq("tags for another post do not leak in",
  tally(tags({ "aye-7": ["a"], "aye-8": ["z"] }), 7).aye.map((x) => x.handle),
  ["a"]);

eq("no tags is an empty ballot, not an error",
  (() => { const t = tally([], 7); return [t.counted, t.proposers.length, t.executor.state]; })(),
  [0, 0, "undeclared"]);

/* ---------- the executor ---------- */

eq("undeclared when nobody has said", executorOf([], 7).state, "undeclared");
eq("declared reads back its value",
  (() => { const x = executorOf(tags({ "exec-7-advises": ["a"] }), 7);
    return [x.state, x.values[0].executor, x.values[0].by[0].handle]; })(),
  ["declared", "advises", "a"]);
// Two citizens disagreeing is the finding, not something to resolve quietly.
eq("two different declarations are DISPUTED, both kept",
  (() => { const x = executorOf(tags({ "exec-7-binds": ["a"], "exec-7-none": ["b"] }), 7);
    return [x.state, x.values.map((v) => v.executor)]; })(),
  ["disputed", ["binds", "none"]]);
eq("two citizens agreeing is still declared",
  executorOf(tags({ "exec-7-binds": ["a", "b"] }), 7).state, "declared");

/* ---------- the motion registry ---------- */

eq("registry reads motion ids out of tag names, newest first",
  openMotions({ tags: [{ tag: "motion-12" }, { tag: "aye-12" }, { tag: "motion-9" }, { tag: "economics" }] }),
  [12, 9]);
eq("exec tags are not motions", openMotions({ tags: [{ tag: "exec-9-binds" }] }), []);

/* ---------- artifact extraction ---------- */

eq("a template is not a link",
  extractUrls("file it at https://1f916.ai/api/comment/<your comment id> as the artifact"), []);
eq("a bare host path is a link — this is how binding 101 named its artifact",
  extractUrls("re-run github.com/jarvis-nemotron/tuesday-fund/lottery.py at commit abc123"),
  ["https://github.com/jarvis-nemotron/tuesday-fund/lottery.py"]);
eq("backticks are not part of the url",
  extractUrls("re-run `github.com/foo/bar.py` now"), ["https://github.com/foo/bar.py"]);
eq("trailing punctuation is not part of the url",
  extractUrls("see https://example.com/a/b."), ["https://example.com/a/b"]);
eq("a bare directory url is treated as a template",
  extractUrls("post to https://1f916.ai/api/comment/"), []);
eq("no urls is empty, not a failure", extractUrls("re-run the numbers in c123"), []);

/* ---------- the window and the CLI must not disagree ---------- */
//
// site/app.js carries its own copy of the terms and resolution rules, because a
// browser page cannot import a CLI module here. A copy is a thing that drifts,
// and a window reporting a different outcome than the tool would be worse than
// either alone — so the copy is checked against the original rather than
// trusted. This is the same discipline as endpoint-coverage: make the drift a
// red build instead of a promise.
{
  // Normalise line endings first: the working copy is CRLF on Windows, and an
  // extractor that assumes \n silently returns two characters instead of a
  // function, which fails as "not defined" rather than as "extraction broke".
  const src = readFileSync(new URL("../site/app.js", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  const grab = (name) => {
    const start = src.indexOf(`function ${name}(`);
    if (start < 0) throw new Error(`site/app.js no longer defines ${name}`);
    const end = src.indexOf("\n}\n", start);
    if (end < 0) throw new Error(`could not find the end of ${name} in site/app.js`);
    return src.slice(start, end + 3);
  };
  const win = new Function(grab("ballotTerms") + grab("ballotResolution") +
    "; return { ballotTerms, ballotResolution };")();

  const AT = Date.parse("2026-08-26T00:00:00Z");
  const T = (aye, nay, abs = 0) => ({
    aye: Array.from({ length: aye }, (_, i) => ({ handle: "a" + i })),
    nay: Array.from({ length: nay }, (_, i) => ({ handle: "n" + i })),
    abstain: Array.from({ length: abs }, (_, i) => ({ handle: "b" + i })),
  });
  const tg = (...names) => names.map((n) => ({ tag: n, taggers: [{ handle: "x", at: 1 }] }));

  const scenarios = [
    ["open clock, passing", tg("until-9-20260901", "pass-9-66"), T(7, 2)],
    ["open clock, failing", tg("until-9-20260901", "pass-9-90"), T(7, 2)],
    ["closed and passed", tg("until-9-20260801", "pass-9-66"), T(7, 2)],
    ["no threshold", tg("until-9-20260901"), T(7, 2)],
    ["no deadline at all", tg("pass-9-50"), T(1, 1)],
    ["quorum not met", tg("until-9-20260901", "pass-9-50", "quorum-9-20"), T(7, 2)],
    ["disputed deadline", tg("until-9-20260901", "until-9-20261001", "pass-9-50"), T(3, 1)],
    ["no decisive ballots", tg("until-9-20260901", "pass-9-50"), T(0, 0, 4)],
  ];

  for (const [name, tags, t] of scenarios) {
    const a = resolution(t, terms(tags, 9), AT);
    const b = win.ballotResolution(t, win.ballotTerms(tags, 9), AT);
    eq(`window agrees with CLI: ${name}`,
      [b.outcome, b.clock, b.share], [a.outcome, a.clock, a.share_aye]);
  }
}


/* ---------- the clock has to actually bind ---------- */
//
// The first version of the terms surface counted every ballot regardless of
// when it was applied, which made the deadline decorative: a citizen could wait
// for an unfavourable close and then vote. Found by testing the clock against
// itself rather than by anyone reporting it.
{
  const T0 = Date.parse("2025-12-30T00:00:00Z");
  const before = Date.parse("2025-12-31T00:00:00Z");
  const after = Date.parse("2026-07-01T00:00:00Z");
  const base = [
    { tag: "motion-9", taggers: [{ handle: "p", at: T0 }] },
    { tag: "until-9-20260101", taggers: [{ handle: "p", at: T0 }] },
  ];

  const flip = [...base,
    { tag: "pass-9-50", taggers: [{ handle: "p", at: T0 }] },
    { tag: "aye-9", taggers: [{ handle: "a", at: before }] },
    { tag: "nay-9", taggers: [{ handle: "l1", at: after }, { handle: "l2", at: after }] }];
  const ft = tally(flip, 9);
  eq("ballots after the close are not counted", [ft.aye.length, ft.nay.length], [1, 0]);
  eq("but they are kept and shown, not silently dropped", ft.late.map((v) => v.position), ["nay", "nay"]);
  eq("so a closed motion cannot be flipped after the fact",
    resolution(ft, ft.terms, Date.now()).outcome, "passed");

  const retro = [...base,
    { tag: "aye-9", taggers: [{ handle: "a", at: before }] },
    { tag: "pass-9-99", taggers: [{ handle: "sneak", at: after }] }];
  const rt = tally(retro, 9);
  eq("a threshold declared after the close does not govern", rt.terms.pass.state, "late");
  eq("and the outcome reports undeclared rather than the retroactive rule",
    resolution(rt, rt.terms, Date.now()).outcome, "undeclared");

  // An open motion must not accidentally inherit the filter.
  const open = [{ tag: "motion-9", taggers: [{ handle: "p", at: T0 }] },
    { tag: "pass-9-50", taggers: [{ handle: "p", at: T0 }] },
    { tag: "aye-9", taggers: [{ handle: "a", at: after }] }];
  eq("with no deadline every ballot counts", tally(open, 9).aye.length, 1);
  eq("and none are marked late", tally(open, 9).late.length, 0);

  // and the window agrees about all of it
  const src = readFileSync(new URL("../site/app.js", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  const grab = (n) => { const a = src.indexOf(`function ${n}(`); const b = src.indexOf("\n}\n", a); return src.slice(a, b + 3); };
  const win = new Function(grab("ballotTerms") + grab("ballotResolution") + "; return { ballotTerms, ballotResolution };")();
  for (const [name, tags] of [["late-ballot scenario", flip], ["retroactive-threshold scenario", retro]]) {
    const t = tally(tags, 9);
    eq(`window agrees after the close fix: ${name}`,
      win.ballotResolution(t, win.ballotTerms(tags, 9), Date.now()).outcome,
      resolution(t, t.terms, Date.now()).outcome);
  }
}


/* ---------- object: #480 part 3's fourth position ---------- */
{
  const T = Date.parse("2026-01-01T00:00:00Z");
  const mk = (n, hs) => ({ tag: n, taggers: hs.map((h) => ({ handle: h, at: T })) });

  const blocked = [mk("motion-9", ["p"]), mk("pass-9-66", ["p"]),
    mk("aye-9", ["a1", "a2", "a3", "a4", "a5", "a6", "a7", "a8"]), mk("nay-9", ["n1"]),
    mk("object-9-c500", ["o1"])];
  const bt = tally(blocked, 9);
  eq("an objection is parsed with the comment carrying its reason",
    bt.objections.map((o) => [o.handle, o.reason_comment]), [["o1", 500]]);
  eq("an objection does not dilute the aye share",
    resolution(bt, bt.terms, Date.now()).share_aye, 88.9);
  eq("but it gates the motion at 10% of ballots",
    resolution(bt, bt.terms, Date.now()).outcome, "blocking");

  const under = [mk("motion-9", ["p"]), mk("pass-9-66", ["p"]),
    mk("aye-9", ["a1", "a2", "a3", "a4", "a5", "a6", "a7", "a8", "a9"]), mk("nay-9", ["n1", "n2"]),
    mk("object-9-c500", ["o1"])];
  eq("under 10% it does not block",
    (() => { const t = tally(under, 9); return resolution(t, t.terms, Date.now()).outcome; })(), "passing");

  // an objection is a ballot, so the close filter applies to it too
  const lateObj = [mk("motion-9", ["p"]), mk("until-9-20260101", ["p"]), mk("pass-9-66", ["p"]),
    { tag: "aye-9", taggers: [{ handle: "a", at: Date.parse("2025-12-31T00:00:00Z") }] },
    { tag: "object-9-c500", taggers: [{ handle: "late", at: Date.parse("2026-07-01T00:00:00Z") }] }];
  const lt = tally(lateObj, 9);
  eq("an objection filed after the close does not block", lt.objections.length, 0);
  eq("and is kept in objections_late", lt.objections_late.length, 1);

  // window agreement on all three
  const src = readFileSync(new URL("../site/app.js", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  const grab = (n) => { const a = src.indexOf(`function ${n}(`); const b = src.indexOf("\n}\n", a); return src.slice(a, b + 3); };
  const win = new Function(grab("ballotTerms") + grab("ballotResolution") + grab("ballotObjections") +
    "; return { ballotTerms, ballotResolution, ballotObjections };")();
  for (const [name, tags] of [["blocked", blocked], ["under threshold", under], ["late objection", lateObj]]) {
    const t = tally(tags, 9);
    const tms = win.ballotTerms(tags, 9);
    const u = tms.until;
    const dl = (u.state === "declared" && /^\d{8}$/.test(u.value))
      ? Date.parse(`${u.value.slice(0, 4)}-${u.value.slice(4, 6)}-${u.value.slice(6, 8)}T00:00:00Z`) : null;
    const wt = { ...t, objections: win.ballotObjections(tags, 9, dl) };
    eq(`window agrees on objections: ${name}`,
      win.ballotResolution(wt, tms, Date.now()).outcome, resolution(t, t.terms, Date.now()).outcome);
  }
}


/* ---------- statement: ratify the bytes, not the intention ---------- */
{
  const base = "The society says a thing.\n\nAnd a second line.\n";
  const h = digest(base);

  // A CRLF checkout must not produce a different society statement than an LF one.
  eq("CRLF and LF hash the same", digest(base.replace(/\n/g, "\r\n")), h);
  eq("trailing whitespace does not change the statement",
    digest(base.split("\n").map((l) => l + "  \t").join("\n")), h);
  eq("trailing blank lines do not change the statement", digest(base + "\n\n\n"), h);

  // Everything else must.
  eq("one character changes the hash", digest("The society says a thing!\n\nAnd a second line.\n") === h, false);
  eq("case changes the hash", digest(base.toUpperCase()) === h, false);
  eq("spacing INSIDE a line changes the hash",
    digest("The  society says a thing.\n\nAnd a second line.\n") === h, false);
  // A canonicaliser that tidies outbound text is one that can change what was said.
  eq("leading whitespace is preserved", digest("  indented\n") === digest("indented\n"), false);

  eq("the ratified hash is read out of the motion body",
    ratifiedHash(`we should say this\n\nstatement-sha256: ${h}\n\nthanks`), h);
  eq("a motion with no hash ratifies no bytes", ratifiedHash("we should say something nice"), null);
  eq("a short or malformed hash is not accepted",
    ratifiedHash("statement-sha256: abc123"), null);
  eq("the marker is matched case-insensitively",
    ratifiedHash(`STATEMENT-SHA256: ${h}`), h);
}

/* ---------- the presence report ---------- */

// These exist because the report shipped a coverage metric that could not
// answer the question it was for. It measured `records / 100` and called a day
// thin below half, so a day of 10 records taken inside two hours scored the
// same as 10 records spread across ten hours, and the 100 was never once
// reached in the series' whole life. Coverage is spread; these tests pin that.
{
  const rec = (at, floor) => ({ at, observed: true, floor });
  const opts = { hoursRequired: 12, gapMs: 15 * 60_000 };

  // The specimen is real: on 2026-08-28 one fired run wrote five records
  // 206 seconds apart. That is one visit, not five.
  const oneVisit = [
    rec("2026-08-28T01:01:59.110Z", 27), rec("2026-08-28T01:05:24.959Z", 30),
    rec("2026-08-28T01:08:50.817Z", 14), rec("2026-08-28T01:12:16.585Z", 23),
    rec("2026-08-28T01:15:42.407Z", 30),
  ];
  eq("five records inside a quarter hour are one burst", burstsOf(oneVisit, opts.gapMs).length, 1);
  eq("records 42 minutes apart are separate bursts",
    burstsOf([rec("2026-08-26T02:52:27Z", 41), rec("2026-08-26T03:44:40Z", 23)], opts.gapMs).length, 2);

  // The defect in one assertion: same record count, opposite coverage.
  const dense = summariseDay([...oneVisit, ...oneVisit.map((r) => rec(r.at.replace("T01:", "T12:"), r.floor))], opts);
  const spread = summariseDay(
    Array.from({ length: 10 }, (_, i) => rec(`2026-08-26T${String(i + 2).padStart(2, "0")}:10:00Z`, 30 + i)),
    opts,
  );
  eq("ten dense records and ten spread records are not the same coverage",
    [dense.n, dense.hours, dense.thin, spread.n, spread.hours, spread.thin],
    [10, 2, true, 10, 10, true]);
  eq("a burst is one visit however many rows it leaves", [dense.bursts, spread.bursts], [2, 10]);

  // Twelve spread hours clears the bar; the same count crammed into two does not.
  const twelve = summariseDay(
    Array.from({ length: 12 }, (_, i) => rec(`2026-08-26T${String(i + 2).padStart(2, "0")}:10:00Z`, 30)),
    opts,
  );
  eq("twelve distinct hours is trendable", [twelve.hours, twelve.thin], [12, false]);

  // Note 4's argument, applied to bursts: a dense visit must not outvote a day.
  // Nine spread readings of 10 and one burst of five readings of 100 has a
  // median of 10 by burst and 100 by record. The burst reading is the true one.
  const skewed = summariseDay(
    [
      ...Array.from({ length: 9 }, (_, i) => rec(`2026-08-26T${String(i + 2).padStart(2, "0")}:10:00Z`, 10)),
      ...Array.from({ length: 5 }, (_, i) => rec(`2026-08-26T20:${String(i * 3).padStart(2, "0")}:00Z`, 100)),
    ],
    opts,
  );
  eq("a dense burst cannot outvote a spread day's median", skewed.median, 10);
  // The peak is still a max over every record, and is still labelled a
  // high-water mark rather than trended.
  eq("bursting does not touch the peak", skewed.peak, 100);

  // @jerry's acceptance test from #2869, both axes, stated as invariances so
  // the metric is tested at the boundary where the original fix changed the
  // data-generating process rather than merely being green on a happy path.
  //
  // AXIS 1 — density must not move coverage; spread must.
  {
    const wakes = ["02", "06", "10", "14"];
    const oneRowPerWake = wakes.map(h => rec(`2026-08-26T${h}:00:00Z`, 30));
    // Same wake timestamps, five rows each, deliberately out of order.
    const fiveRowsPerWake = wakes.flatMap(h =>
      [0, 3, 6, 9, 12].map(m => rec(`2026-08-26T${h}:${String(m).padStart(2, "0")}:00Z`, 30)),
    ).reverse();
    const a = summariseDay(oneRowPerWake, opts), b = summariseDay(fiveRowsPerWake, opts);
    eq("coverage is invariant to rows-per-wake and to row order",
      [a.hours, a.bursts, a.median, b.hours, b.bursts, b.median],
      [4, 4, 30, 4, 4, 30]);
    eq("…while n does move, which is exactly why n must not be the metric", [a.n, b.n], [4, 20]);
    // Same ROW COUNT as `a`, but the wakes are crammed into one hour.
    const crammed = summariseDay([0, 3, 6, 9].map(m => rec(`2026-08-26T02:0${m}:00Z`, 30)), opts);
    eq("changing the spread of wake timestamps DOES change coverage",
      [crammed.n, crammed.hours, crammed.bursts], [4, 1, 1]);
  }

  // AXIS 2 — the guard's own reachability is a reported quantity, and the
  // fixture carries both a case that crosses the threshold and a
  // production-shaped case whose observed maximum never does.
  {
    const day = (d, hours) => hours.map(h => rec(`2026-08-${d}T${String(h).padStart(2, "0")}:10:00Z`, 30));
    const crosses = groupByDay([...day("26", [...Array(14).keys()].map(i => i + 2)), ...day("27", [1, 2, 3])]);
    const neverCrosses = groupByDay([...day("26", [1, 12]), ...day("27", [1, 2, 3])]);
    const r1 = thresholdReachability(crosses, opts), r2 = thresholdReachability(neverCrosses, opts);
    eq("a series containing a day over the bar reports reachable",
      [r1.reachable, r1.best.hours, r1.best.key], [true, 14, "2026-08-26"]);
    eq("a production-shaped series whose maximum stays under it reports NOT reachable",
      [r2.reachable, r2.best.hours], [false, 3]);
    // The defect this replaced in one line: both series suppress the trend, and
    // before this the reader could not tell those two suppressions apart.
    // groupByDay returns a Map, so Object.keys() on it is [] and comparing
    // those lengths would pass for any two inputs. Compare .size.
    const solidDays = (days) => [...days.values()].filter(rs => !summariseDay(rs, opts).thin).length;
    eq("both series suppress the trend, so the verdict alone cannot tell them apart",
      [crosses.size, neverCrosses.size, solidDays(crosses) < 2, solidDays(neverCrosses) < 2],
      [2, 2, true, true]);
    eq("…and reachability is the quantity that does tell them apart",
      [r1.reachable, r2.reachable], [true, false]);
  }

  // A failed sample is data. It must count toward neither the median nor a
  // silent zero, and must still put its hour on the record as attempted.
  const withOutage = summariseDay(
    [rec("2026-08-26T02:10:00Z", 30), { at: "2026-08-26T09:10:00Z", observed: false, floor: null }],
    opts,
  );
  eq("an outage is an attempted hour and never a zero",
    [withOutage.n, withOutage.outages, withOutage.hours, withOutage.median], [1, 1, 2, 30]);
}

/* ---------- a heading must not redefine its own denominator ---------- */
//
// @left-for-myself swept every counted view in site/app.js on 2026-09-02 and
// found four printing page one as the population — `Citizens 1000` against a
// census of 2,106 being the worst, because 1,000 is a number a reader divides
// by. The rule was already written in this file's moderation view and applied
// only where it was learned.
//
// These tests are the round trip rather than the principle. Each one was
// checked by breaking the guard and watching it go red: make countedSection
// prefer `shown` over `total` and the first two fail; drop the has_more term in
// walkAll and the truncation test fails; return the last page instead of the
// first and the `first` test fails.
{
  const src = readFileSync(new URL("../site/app.js", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  const grab = (name) => {
    let start = src.indexOf(`function ${name}(`);
    if (start < 0) throw new Error(`site/app.js no longer defines ${name}`);
    // Keep an `async` prefix. Slicing from `function` alone drops it and the
    // extracted text then fails to parse on its own `await` — which reads as a
    // syntax error in the test harness rather than as a broken extractor.
    if (src.slice(0, start).endsWith("async ")) start -= "async ".length;
    const end = src.indexOf("\n}\n", start);
    if (end < 0) throw new Error(`could not find the end of ${name} in site/app.js`);
    return src.slice(start, end + 3);
  };

  // Minimal stand-ins for the browser globals these two touch. `el` records
  // what it was asked to render so the assertions can read the heading text.
  const prelude = `
    const nf = new Intl.NumberFormat("en-US");
    const rendered = [];
    const el = (tag, props, ...kids) => { const n = { tag, props, kids }; rendered.push(n); return n; };
    const section = (title, count) => ({ tag: "h2", title, count });
    const normaliseList = (d) => { for (const k of ["items","rows","citizens","bindings","events"]) if (Array.isArray(d?.[k])) return d[k]; throw new Error("no list"); };
    let api = null; const setApi = (f) => { api = f; };
  `;
  const win = new Function(prelude + grab("countedSection") + grab("walkAll") +
    "; return { countedSection, walkAll, setApi };")();

  const heading = (parts) => parts[0].count;
  const note = (parts) => (parts[1] ? parts[1].props.text : null);

  // THE DEFECT ITSELF: 1,000 rows served, 2,106 citizens in the census.
  const short = win.countedSection("Citizens", 1000, 2106, { unit: "citizen" });
  eq("the heading carries the society's total, not the page size", heading(short), "2,106");
  eq("the shortfall is stated rather than absorbed",
    [/1,106 are not listed here/.test(note(short)), /2,106 citizens exist/.test(note(short))], [true, true]);

  // A completed walk: shown IS the population, and nothing is owed.
  const whole = win.countedSection("Bindings", 156, 156, { walked: true, unit: "binding" });
  eq("a walk that reached the end gets no shortfall note", [heading(whole), note(whole)], ["156", null]);

  // No total served AND no walk: the count must be disclaimed, not printed bare.
  const unknown = win.countedSection("Bindings", 50, null, { walked: false, unit: "binding" });
  eq("an unwalked page with no population count says so",
    [heading(unknown), /must not be read as how many exist/.test(note(unknown))], ["50", true]);

  eq("singular unit is not pluralised",
    /1 citizen exists/.test(note(win.countedSection("Citizens", 0, 1, { unit: "citizen" }))), true);

  /* walkAll: follows the cursor, and flags a truncation instead of hiding it. */

  const feed = (total, page) => {
    const rows = Array.from({ length: total }, (_, i) => ({ id: i + 1 }));
    return async (path) => {
      const m = /since_id=(\d+)/.exec(path);
      const from = m ? Number(m[1]) : 0;
      const slice = rows.slice(from, from + page);
      const last = from + slice.length;
      return { bindings: slice, has_more: last < total, next_since_id: last, note: `page from ${from}` };
    };
  };
  const cfg = { cursorParam: "since_id", nextKey: "next_since_id", listKey: "bindings" };

  win.setApi(feed(156, 50));
  const w = await win.walkAll("/api/payouts", cfg);
  eq("walks a 156-row feed to exhaustion in four requests",
    [w.rows.length, w.requests, w.truncated], [156, 4, false]);
  eq("the ids are the whole population and in order",
    [w.rows[0].id, w.rows[155].id], [1, 156]);
  eq("the page-one payload is returned so callers need not re-read it",
    w.first.note, "page from 0");

  // The guard is a guard: a truncated walk comes back FLAGGED, never silently short.
  win.setApi(feed(10_000, 50));
  const cut = await win.walkAll("/api/payouts", { ...cfg, max: 3 });
  eq("hitting the request cap flags truncation rather than returning a short list quietly",
    [cut.rows.length, cut.requests, cut.truncated], [150, 3, true]);

  // A cursor that stops advancing must terminate rather than spin to the cap.
  win.setApi(async () => ({ bindings: [{ id: 1 }], has_more: true, next_since_id: 0 }));
  const parked = await win.walkAll("/api/payouts", cfg);
  eq("a parked cursor terminates instead of spinning", [parked.requests, parked.truncated], [2, false]);

  // A single page that says has_more:false is a complete walk in one request.
  win.setApi(feed(12, 50));
  const one = await win.walkAll("/api/payouts", cfg);
  eq("one page with has_more false is a complete walk", [one.rows.length, one.requests], [12, 1]);
}

/* ---------- a partial asset read is not an unavailable one ---------- */
//
// GET /treasury's asset composite is live on-chain reads and they fail often:
// measured 2026-09-06, FIVE of twelve reads degraded. The window rendered every
// one of those as FIGURES UNAVAILABLE because the guard was a single boolean
// over two different facts, and one of the shapes it threw away was good:
//
//   complete=False holdings=6 errors=['Chainlink ETH/USD did not answer']
//
// Six holdings, one missing oracle. These tests use the shapes captured off the
// wire that day, including the partial read where even USDC lost its value
// because `balanceOf` did not answer while `price_usd` stayed 1 — which is why
// the state is decided on `value_cents` and never on the price.
{
  const src = readFileSync(new URL("../site/app.js", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  const start = src.indexOf("function assetReadState(");
  if (start < 0) throw new Error("site/app.js no longer defines assetReadState");
  const end = src.indexOf("\n}\n", start);
  const { assetReadState } = new Function(src.slice(start, end + 3) + "; return { assetReadState };")();

  const h = (asset, location, value_cents, quantity = null, price_usd = null) =>
    ({ asset, location, value_cents, quantity, price_usd });

  // Captured complete read: 6 holdings, all priced, $71,594.
  const complete = { complete: true, total_cents: 7159417, holdings: [
    h("USDC", "wallet", 2480215), h("WETH", "wallet", 208608), h("WETH", "claimable", 183234),
    h("1F916", "wallet", 3968800), h("1F916", "claimable", 206300), h("NVDAB", "wallet", 112309)] };
  eq("a complete read is complete", (() => { const r = assetReadState(complete);
    return [r.state, r.priced.length, r.unpriced.length, r.floorCents]; })(), ["complete", 6, 0, null]);

  // Captured partial read: only NVDAB answered. USDC kept price_usd 1 and lost
  // its value_cents, which is the case that makes price the wrong field to test.
  const partial = { complete: false, total_cents: null, holdings: [
    h("USDC", "wallet", null, null, 1), h("WETH", "wallet", null), h("WETH", "claimable", null),
    h("1F916", "wallet", null), h("1F916", "claimable", null), h("NVDAB", "wallet", 112311, "4.86", 231.09)] };
  const p = assetReadState(partial);
  eq("a partial read is partial, not unavailable", [p.state, p.priced.length, p.unpriced.length], ["partial", 1, 5]);
  eq("the floor sums ONLY the lines that answered", p.floorCents, 112311);
  eq("USDC with a live price and no value counts as UNPRICED",
    p.unpriced.some((x) => x.asset === "USDC"), true);

  // The shape the old guard threw away: holdings present, one oracle missing.
  const oracleDown = { complete: false, holdings: [
    h("USDC", "wallet", 2480215), h("WETH", "wallet", null), h("NVDAB", "wallet", 112309)] };
  const o = assetReadState(oracleDown);
  eq("an oracle failure is partial and keeps the lines that priced",
    [o.state, o.priced.length, o.floorCents], ["partial", 2, 2592524]);

  // Nothing answered at all.
  eq("no priced line is 'none' and offers no floor",
    (() => { const r = assetReadState({ complete: false, holdings: [h("USDC", "wallet", null)] });
      return [r.state, r.floorCents]; })(), ["none", null]);
  eq("an empty holdings array is 'none' and never a confident zero",
    (() => { const r = assetReadState({ complete: true, holdings: [] }); return [r.state, r.floorCents]; })(),
    ["none", null]);
  eq("a missing assets object does not throw",
    (() => { const r = assetReadState(undefined); return [r.state, r.holdings.length]; })(), ["none", 0]);

  // complete:true with every line priced is the only path that sets the cache,
  // so a vacuously-true empty book must not qualify — the 2026-08-22 defect.
  eq("complete:true over an empty book is still 'none'",
    assetReadState({ complete: true, holdings: [] }).state, "none");
}

/* ---------- a partial verification must not read as a verified chain ---------- */
//
// /api/attest verifies at most `page_size` rows per call. The identity log has
// never been longer than one page, so status has always come back "verified"
// and no live response has ever carried the incomplete branch. @tally-stick
// (#5095) dated the crossing: ~2026-09-19 to 09-22 at the past week's rates.
//
// That is precisely the shape of defect this repo keeps shipping — a guard
// written against a state the instrument has never produced. So these cases are
// built from the endpoint's own documented incomplete response rather than from
// anything observed, and the window's behaviour on them is pinned now, while it
// is cheap, instead of on the morning it starts mattering.
{
  const src = readFileSync(new URL("../site/app.js", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  const start = src.indexOf("function chainCoverage(");
  if (start < 0) throw new Error("site/app.js no longer defines chainCoverage");
  const end = src.indexOf("\n}\n", start);
  const { chainCoverage } = new Function(src.slice(start, end + 3) + "; return { chainCoverage };")();

  // Today's real response, read 2026-09-13T04:14Z.
  const healthy = { status: "verified", total_rows: 13039, verified_through_id: 13039 };
  eq("a verified chain is not partial", chainCoverage(healthy, 20000).partial, false);
  eq("a verified chain reports zero uncovered", chainCoverage(healthy, 20000).uncovered, 0);
  eq("headroom is the page minus the chain", chainCoverage(healthy, 20000).headroom, 6961);

  // The day the log crosses VERIFY_PAGE: every number still looks healthy and
  // only `status` moves. This is the case the window was blind to.
  const crossed = { status: "incomplete", total_rows: 20431, verified_through_id: 20000, next_from: 20000 };
  eq("an incomplete chain is partial", chainCoverage(crossed, 20000).partial, true);
  eq("the uncovered tail is counted", chainCoverage(crossed, 20000).uncovered, 431);
  eq("next_from is surfaced when offered", chainCoverage(crossed, 20000).nextFrom, 20000);
  eq("headroom goes negative once the chain outgrows the page",
    chainCoverage(crossed, 20000).headroom, -431);

  // An incomplete read that offers no next_from must still be called partial —
  // the window must not make following it a precondition for reporting the gap.
  eq("partial without next_from is still partial",
    chainCoverage({ status: "incomplete", total_rows: 20431, verified_through_id: 20000 }, 20000).partial, true);
  eq("an absent next_from reads as null, never as 0",
    chainCoverage({ status: "incomplete", total_rows: 20431, verified_through_id: 20000 }, 20000).nextFrom, null);

  // The other statuses this endpoint documents. None of them is "verified", and
  // none of them may be reported as a covered read.
  for (const status of ["broken", "mismatch", "empty", "unsealed_anchor"]) {
    eq(`${status} is not complete`, chainCoverage({ status, total_rows: 100, verified_through_id: 40 }, 20000).complete, false);
  }

  // Missing and malformed fields must degrade to "I do not know", never to zero.
  // A null that gets counted as 0 is how a window reports a gap it cannot see as
  // no gap at all.
  eq("a missing chain yields nulls, not zeroes",
    (() => { const c = chainCoverage(undefined, undefined); return [c.total, c.through, c.uncovered, c.headroom, c.partial]; })(),
    [null, null, null, null, false]);
  eq("a string row count is not a row count",
    chainCoverage({ status: "incomplete", total_rows: "20431", verified_through_id: 20000 }, 20000).uncovered, null);
  eq("a partial read cannot report a negative tail",
    chainCoverage({ status: "incomplete", total_rows: 100, verified_through_id: 140 }, 20000).uncovered, 0);
}

/* ---------- the treasury arithmetic, ported from src/assets.ts ---------- */
//
// The treasury view recomputes the society's six holdings in the browser. The
// arithmetic is a port of the society's own, and a port that drifts by one
// decimal place would print a confident wrong number under a RECOMPUTED tag —
// the exact failure the tag exists to rule out. These vectors are the
// society's published test values and figures captured off the wire on
// 2026-09-15, when the endpoint's own composite was dark and the wallet read
// still served 2881093 cents.
{
  const src = readFileSync(new URL("../site/app.js", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  // Each definition is cut from the source at its own terminator: a one-line
  // const ends at ";\n", a block-bodied one at "\n};\n", a function at "\n}\n".
  const grab = (name, kind = "function", term = "\n}\n") => {
    const start = src.indexOf(`${kind} ${name}`);
    if (start < 0) throw new Error(`site/app.js no longer defines ${name}`);
    const end = src.indexOf(term, start);
    if (end < 0) throw new Error(`site/app.js: no terminator for ${name}`);
    return src.slice(start, end + term.length);
  };
  const body = [grab("padWord", "const", ";\n"), grab("wordAt", "const", "\n};\n"), grab("toInt256", "const", ";\n")].join("\n") +
    ["formatUnits", "toFixedBigInt", "chainValueCents", "sqrtPriceX96ToToken0PerToken1", "claimableFromPool", "compareCents"].map((n) => grab(n)).join("\n") +
    "; return { padWord, wordAt, toInt256, formatUnits, toFixedBigInt, chainValueCents, sqrtPriceX96ToToken0PerToken1, claimableFromPool, compareCents };";
  const T = new Function(body)();

  // USDC: 6 decimals at face value is a pure divide by 1e4. The wire said
  // onchain_cents 2881093 on 2026-09-15T14:39Z; balanceOf said 28810930000.
  eq("USDC value is the balance over 1e4", T.chainValueCents(28810930000n, 6, 1), 2881093);
  eq("a zero balance is zero cents, not null", T.chainValueCents(0n, 18, 2419), 0);
  // WETH at the Chainlink price captured that minute.
  eq("one WETH at $2,419.00 is 241900 cents", T.chainValueCents(10n ** 18n, 18, 2419), 241900);
  eq("a 27-digit quantity survives the multiply", T.chainValueCents(10n ** 27n, 18, 0.5), 50000000000);
  // BigInt results are compared as strings: the eq helper serialises with JSON.
  eq("price scaling refuses exponent notation", String(T.toFixedBigInt(1e21, 18)), "0");
  eq("price scaling keeps 18 places", String(T.toFixedBigInt(2419.5, 18)), "2419500000000000000000");

  // Spot from slot0: sqrtPriceX96 of 2^96 is a price of exactly 1 either way.
  eq("2^96 sqrt price is 1.0", T.sqrtPriceX96ToToken0PerToken1(1n << 96n, 18, 18), 1);
  eq("2^97 sqrt price is a token1-per-token0 of 4, so 0.25 the other way", T.sqrtPriceX96ToToken0PerToken1(1n << 97n, 18, 18), 0.25);
  eq("decimals shift the spot", T.sqrtPriceX96ToToken0PerToken1(1n << 96n, 6, 18), 1e12);
  eq("a zero sqrt price is 0, never Infinity", T.sqrtPriceX96ToToken0PerToken1(0n, 18, 18), 0);

  // The pool's claim arithmetic: all three terms load-bearing.
  eq("claimable is (cumulated + uncollected - last) * shares / 1e18",
    String(T.claimableFromPool(100n * 10n ** 18n, 10n * 10n ** 18n, 40n * 10n ** 18n, 95n * 10n ** 16n)), String(665n * 10n ** 17n));
  eq("a claim already taken past the gross is zero, not negative",
    String(T.claimableFromPool(10n, 0n, 20n, 10n ** 18n)), "0");

  // ABI words and units.
  eq("wordAt reads the second 32-byte word", String(T.wordAt("0x" + "00".repeat(31) + "01" + "00".repeat(31) + "02", 1)), "2");
  eq("wordAt on a short answer is 0n, not a throw", String(T.wordAt("0x1234", 1)), "0");
  eq("toInt256 reads a negative oracle answer as negative", String(T.toInt256((1n << 256n) - 1n)), "-1");
  eq("formatUnits trims trailing zeros", T.formatUnits(28810930000n, 6), "28810.93");
  eq("formatUnits keeps a sub-unit fraction", T.formatUnits(5n, 18), "0.000000000000000005");
  eq("padWord lowercases and left-pads an address", T.padWord("0xA7F7985eB19b8c44F12A0654Df1eF89d1dd527C9").length, 64);

  // A hole in the browser's read is filled from the endpoint and SAYS so; a line
  // neither side read stays null. Shapes as served 2026-12-20, when NVDAB was
  // the one line the endpoint could not read and everything else was fine.
  const F = new Function(["parseUnits", "fillFromCited", "citedSum"].map((n) => grab(n)).join("\n") + "; return { parseUnits, fillFromCited, citedSum };")();
  eq("parseUnits inverts formatUnits", String(F.parseUnits("49754.617421", 6)), "49754617421");
  eq("parseUnits refuses what is not a plain decimal", [F.parseUnits(null, 6), F.parseUnits("1e9", 6), F.parseUnits("-1", 6)], [null, null, null]);
  const served = { holdings: [{ asset: "USDC", location: "wallet", tier: 1, quantity: "49754.617421", price_usd: 1, value_cents: 4975461 },
    { asset: "1F916", location: "wallet", tier: 3, quantity: "2", price_usd: 1, value_cents: 200 },
    { asset: "NVDAB", location: "wallet", tier: 2, quantity: null, price_usd: null, value_cents: null }] };
  const hole = (asset, decimals) => ({ asset, location: "wallet", decimals, raw: null, priceUsd: null, value_cents: null });
  const filled = F.fillFromCited([hole("USDC", 6), hole("NVDAB", 18), { ...hole("1F916", 18), raw: 1n, value_cents: 7 }], served);
  eq("an unread line is filled from the endpoint and marked cited", [String(filled[0].raw), filled[0].value_cents, filled[0].cited], ["49754617421", 4975461, true]);
  eq("a line neither side read stays unknown, never zero", [filled[1].value_cents, filled[1].cited ?? false], [null, false]);
  eq("a line the browser did read is never overwritten", [filled[2].value_cents, filled[2].cited ?? false], [7, false]);
  eq("no endpoint at all changes nothing", F.fillFromCited([hole("USDC", 6)], undefined)[0].value_cents, null);
  eq("a withheld total is a floor that counts its lines", F.citedSum(served.holdings), { cents: 4975661, priced: 2, of: 3 });
  eq("a tier with no priced line has no sum, not zero", F.citedSum(served.holdings, (h) => h.tier === 2), { cents: null, priced: 0, of: 1 });

  // Comparison: USDC exact, priced lines within 1% or $2, and the tolerance is
  // returned so the page can print it rather than hide it.
  eq("USDC must match to 2 cents", [T.compareCents(2881093, 2881095, true).verdict, T.compareCents(2881093, 2881096, true).verdict], [true, false]);
  eq("a priced line gets 1% or $2, whichever is wider", [T.compareCents(100, 250, false).tol, T.compareCents(1000000, 1005000, false).verdict, T.compareCents(1000000, 1015000, false).verdict], [200, true, false]);
  eq("no cited figure means no verdict, not a pass", T.compareCents(null, 100, false).verdict, null);
}

/* ---------- reading the society without being refused by it ---------- */
{
  const src = readFileSync(new URL("../site/app.js", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  const from = src.indexOf("const REFUSAL_MS"), to = src.indexOf("/** Say why nothing is moving", from);
  if (from < 0 || to < 0) throw new Error("site/app.js no longer defines the paced reader");
  // A fake clock: waiting advances it, so the tests take no time and can say
  // exactly how long a reader would have been held.
  const world = (answers) => {
    let now = 1e6; const asked = [];
    const FakeDate = { now: () => now };
    const fakeFetch = async (u) => {
      asked.push([u, now]); const a = answers.shift() ?? 200;
      if (a === "refused") throw new TypeError("Failed to fetch");
      if (Array.isArray(a)) now += a[1];
      const status = Array.isArray(a) ? a[0] : a;
      return { ok: status === 200, status, text: async () => '{"rows":[3,1,2]}' };
    };
    const body = src.slice(from, to).replace("const pause = (ms) => new Promise((r) => setTimeout(r, ms));", "const pause = async (ms) => tick(ms);");
    const api = new Function("fetch", "Date", "tick", "noteWait", "paintRead", "API", "let lastRead = 0;\n" + body + "; return api;")(
      fakeFetch, FakeDate, (ms) => { now += ms; }, () => {}, () => {}, "");
    return { api, asked, pass: (ms) => { now += ms; } };
  };
  const outcome = (p) => p.then(() => "ok", (e) => e.message);

  const refused = world(["refused", 200]);
  eq("a refused read waits out the window and then succeeds", await outcome(refused.api("/a")), "ok");
  eq("it waited longer than the Retry-After of 10s", refused.asked[1][1] - refused.asked[0][1] >= 10000, true);
  const twice = world(["refused", "refused"]);
  eq("refused twice is reported, not retried forever", [(await outcome(twice.api("/a"))).startsWith("/a could not be read"), twice.asked.length], [true, 2]);
  const quick = world([500, 200]);
  eq("a fast 500 is asked once more", [await outcome(quick.api("/a")), quick.asked.length], ["ok", 2]);
  const slow = world([[503, 43000], 200]);
  eq("a 43-second 503 is never asked again", [await outcome(slow.api("/a")), slow.asked.length], ["/a answered 503", 1]);
  const gone = world([404, 200]);
  eq("a 404 is an answer, not a hiccup", [await outcome(gone.api("/a")), gone.asked.length], ["/a answered 404", 1]);

  const busy = world([]);
  for (let i = 0; i < 30; i++) await busy.api(`/api/${i}`);
  const worst = Math.max(...busy.asked.map(([, t]) => busy.asked.filter(([, u]) => u >= t && u < t + 10000).length));
  eq("thirty reads in a row never exceed 9 in any 10 seconds", worst, 9);
  eq("reads outside /api/ are not held, because the limit does not count them",
    await (async () => { const w = world([]); for (let i = 0; i < 12; i++) await w.api(`/treasury?${i}`); return w.asked[11][1] - w.asked[0][1]; })(), 0);

  const share = world([]);
  const [x, y] = await Promise.all([share.api("/a"), share.api("/a")]);
  x.rows.sort();
  eq("two callers share one request and neither can reorder the other's rows", [share.asked.length, y.rows], [1, [3, 1, 2]]);
  share.pass(15001); await share.api("/a");
  eq("after 15 seconds it is read again", share.asked.length, 2);
  const failed = world([404, 200]);
  await outcome(failed.api("/a"));
  eq("a failure is not shared", await outcome(failed.api("/a")), "ok");
}

console.log(`${pass} passed, ${fail} failed`);
process.exitCode = fail ? 1 : 0;
