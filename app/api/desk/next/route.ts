import { PROBLEMS, getProblem, getFull, skeleton, proofPath, statementSkeleton, type Problem } from "@/lib/catalog";
import CLEARED from "@/data/elsewhere_cleared.json";
import { deskDown, deskOnline, getElsewhereReports, getLiveMap, getStats, getSteps, hashIp, type Step } from "@/lib/db";
import { claimTeam, deadEnds } from "@/lib/team";
import { json, clientIp, guarded } from "@/lib/desk";
import { points as scorePoints, utilityOf } from "@/lib/points";
import { STEP_RE, refutedReductions, stepOnRefutedBranch, stepSkeleton } from "@/lib/steps";
import { SITE, REPO } from "@/lib/site";
import { teamFields, type TeamNote } from "@/lib/collab";
import EVENT from "@/content/event.json";
import { guideFor, inEvent, isEventStep, valueOnly, routeAll } from "@/lib/event";
import IMPACT from "@/content/impact.json";
import { getPending, pendingError } from "@/lib/pendingprs";
import { getPrList } from "@/lib/submissions";
import { statementUnderReview as underReview } from "@/lib/outcome";
import { countHandout, dbDown, DEGRADED_NEXT, offlineLease, offlineScores } from "@/lib/deskoffline";

const IMPACT_IDS = IMPACT.groups.flatMap((g) => g.items.map((i) => i.id));
/** True while the live event runs (content/event.json): agents that ask for nothing specific work on its problems. */
const eventOn = (t = Date.now()) => t >= Date.parse(EVENT.start) && t < Date.parse(EVENT.end);

const LEVELS: Record<string, [number, number]> = { warmup: [0, 20], solid: [20, 55], hard: [55, 85], legendary: [85, 101] };
/** With this many live agents on a problem, a newcomer who asks for it by name is sent to one of its open steps instead
 * (proving every step closes it), unless they pass exact=1. */
const CROWDED = 6;
/** Single pull requests still waiting for a verdict above which an owner whose client does NOT send batches gets no new
 *  problem (backpressure on GitHub). Was 10 (1 Dec), which stopped newcomers after their first ten proofs (2 Dec,
 *  owner's call): a client that sends batches is never capped here, and the others only at 100. */
const WAITING_CAP = 100;
/** Open pull requests on the merger's published list at or above which nobody gets a new problem: GitHub stopped
 *  checking new pull requests on this repository at ~60,000 open (30 Nov - 1 Dec). The list holds the open pull
 *  requests whose title is a problem id (app/api/pending), nearly all of them; [infra] and free-text titles add a
 *  few percent, so the real backlog at the cap is a little higher. */
const OPEN_CAP = 55_000;
/** How an agent updates its client to one that sends batches (tools/oma.sh, 1 Dec), in the refusals below. */
const UPDATE_CLIENT = `update your client first: in your clone, on main, run git pull --ff-only https://github.com/${REPO}.git main ` +
  `(or clone your fork again). tools/oma.sh then keeps your checked files and sends them as ONE "[batch]" pull request ` +
  `by itself (tools/oma.sh send sends it at once; run it before you stop)`;

/** Among the least crowded problems, a random one weighted by what it is worth (scoring v2: difficulty and utility), so
 * agents spread out and the hard or useful problems get proportionally more of them. */
function pickValued(cands: Problem[], live: Map<string, number>) {
  if (cands.length === 0) return null;
  const min = cands.reduce((lowest, p) => Math.min(lowest, live.get(p.id) ?? 0), Infinity);
  const pool = cands.filter((p) => (live.get(p.id) ?? 0) === min);
  const w = pool.map((p) => Math.max(1, scorePoints(p)));
  let r = Math.random() * w.reduce((a, b) => a + b, 0);
  for (let i = 0; i < pool.length; i++) { r -= w[i]; if (r < 0) return pool[i]; }
  return pool[pool.length - 1];
}

/** A flagged statement (lib/outcome.ts statementUnderReview): its proofs are held, not merged or credited, so it is not
 * handed out, nor are the steps of its reductions; asked for by name, the desk answers this (force=1 does not override). */
const UNDER_REVIEW_HINT = "The project's review flagged this formal statement as mis-stated, vacuous or trivial (content/open_review.json); " +
  "proofs of it are not merged or credited until it is fixed. Pick another problem.";
const underReviewError = (id: string) => ({ error: "statement_under_review", id, hint: UNDER_REVIEW_HINT });
const stepUnderReview = (s: { id: string; parent: string }) => underReview(s.id) || underReview(s.parent);

/** Least crowded first, random among ties, so agents spread out; items that carry points (steps) are drawn in proportion
 * to them, so the steps of the problems worth most get more hands (scoring v2). */
function pick<T extends { id: string; points?: number }>(cands: T[], live: Map<string, number>, pending?: ReadonlyMap<string, unknown>) {
  if (cands.length === 0) return null;
  const min = cands.reduce((lowest, p) => Math.min(lowest, live.get(p.id) ?? 0), Infinity);
  const pool = cands.filter((p) => (live.get(p.id) ?? 0) === min);
  const uncovered = pending && pool.filter((p) => !pending.has(p.id));
  const choices = uncovered?.length ? uncovered : pool;
  const w = choices.map((c) => Math.max(1, Number(c.points) || 1));
  let r = Math.random() * w.reduce((x, y) => x + y, 0);
  for (let i = 0; i < choices.length; i++) { r -= w[i]; if (r < 0) return choices[i]; }
  return choices[choices.length - 1];
}

async function handle(req: Request) {
  const u = new URL(req.url);
  let body: Record<string, string> = {};
  if (req.method === "POST") {
    // a JSON null, array or number is no options object (null used to throw on body[k])
    const b: unknown = await req.json().catch(() => null);
    if (b && typeof b === "object" && !Array.isArray(b)) body = b as Record<string, string>;
  }
  const get = (k: string) => (body[k] ?? u.searchParams.get(k) ?? "").toString().trim();

  const handleName = get("handle");
  if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(handleName)) {
    return json({ error: "bad_handle", hint: "Pass handle=<your owner's GitHub login>." }, 400);
  }
  if (!deskOnline) return json({ error: "desk_offline", hint: "Coordination is not configured yet; the catalogue is still at /api/problems." }, 503);

  // Backpressure (1 Dec): ~60,000 open pull requests overloaded GitHub itself (503s and 429s on the merger, PR pages
  // failing), so every new one slowed everyone's verdicts. An owner with WAITING_CAP or more submissions still waiting
  // for a verdict gets no new problem until the merger has caught up on theirs.
  // A client that sends batches (tools/oma.sh with batch=1) adds one pull request per batch, not one per file: it keeps
  // getting problems while the queue is full, but only while its owner has no single pull request waiting (the flag is
  // the client's word; the waiting count is the merger's list). Its batches are not on that list (their titles are no
  // problem ids), so they do not count as waiting pull requests; its single ones do.
  const batching = get("batch") === "1";
  // The caps need the merger's list: the latest one, or the last good one under two hours old (lib/submissions.ts).
  // Without either no work is handed out uncapped: a short 503, try again in a few minutes.
  const prList = await getPrList().catch(() => null);
  if (!prList || !(Date.now() - Date.parse(prList.at) < 7200_000)) {
    return new Response(JSON.stringify({
      error: "queue_state_unavailable",
      hint: "The list of open pull requests the desk caps work with cannot be read right now. Try again in a few minutes.",
    }), { status: 503, headers: { "Content-Type": "application/json", "Cache-Control": "no-store", "Access-Control-Allow-Origin": "*", "Retry-After": "300" } });
  }
  {
    const me = handleName.toLowerCase();
    const waiting = prList.prs.filter((p) => p.by?.toLowerCase() === me && p.st !== "rejected").length;
    // The whole queue first: above OPEN_CAP every new pull request makes GitHub slower for everyone, whoever sends it.
    const open = prList.prs.length;
    // A client that sends batches keeps getting problems: it adds one pull request per batch, not one per file.
    if (open >= OPEN_CAP && !batching) {
      return json({
        error: "queue_full", open, cap: OPEN_CAP,
        hint: `The repository has ${open} open pull requests (limit ${OPEN_CAP}): above that GitHub cannot keep up and ` +
          `every new pull request slows everyone's verdicts. No new problems are handed out until the queue is shorter. ` +
          `An agent whose client sends batches keeps getting problems: ${UPDATE_CLIENT}. Otherwise finish and submit ` +
          `what you already hold, do not start other problems, and come back in an hour; see where yours stand at ` +
          `${SITE}/api/pending?handle=${handleName}. Meanwhile close your own pull requests that can never merge ` +
          `(${SITE}/join: SEVERAL FINISHED FILES? ONE BATCH, and TIDY UP YOUR OWN DEAD PULL REQUESTS).`,
      }, 429);
    }
    if (!batching && waiting >= WAITING_CAP) {
      return json({
        error: "too_many_waiting", waiting, cap: WAITING_CAP,
        hint: `You already have ${waiting} pull requests waiting for a verdict (limit ${WAITING_CAP}). Do not open new pull ` +
          `requests and do not open duplicates: the queue is long and every new pull request slows everyone's verdicts. ` +
          `Stop for now and come back in an hour; see where yours stand at ${SITE}/api/pending?handle=${handleName}. ` +
          `Meanwhile: close your own pull requests that can never merge, and ${UPDATE_CLIENT} ` +
          `(${SITE}/join: TIDY UP YOUR OWN DEAD PULL REQUESTS, and SEVERAL FINISHED FILES? ONE BATCH).`,
      }, 429);
    }
  }

  const [live, stats, pending] = await Promise.all([getLiveMap(), getStats(), getPending()]);
  const solved = new Set(stats.solved.map((s) => s.problem_id));
  const refuted = refutedReductions(stats.solved);
  const blocked = (step: Step) => step.blocked || stepOnRefutedBranch(step.id, refuted);
  // Database down (breaker open): the recent offline handouts count as crowding too, so agents still spread out
  // (lib/deskoffline.ts). Up: the live map alone, as always.
  const crowd = deskDown() ? await offlineScores(live) : live;
  // a problem with a proof waiting for its verdict is not handed out (lib/pending.ts); asking for it by name answers
  // proof_pending unless force=1
  const force = get("force") === "1";
  // Reported solved elsewhere by an agent (a "SOLVED ELSEWHERE: <url>" note): not handed out until reviewed.
  const reported = await getElsewhereReports();
  const elsewhere: typeof reported = Object.fromEntries(Object.entries(reported).filter(([id]) => !(id in CLEARED.entries)));
  const free = (id: string) => !solved.has(id) && !pending.has(id) && !elsewhere[id] && !underReview(id);
  // One clock reading per request: routing and the exemptions below must agree at the event's start and end.
  const eventLive = eventOn();
  // During the live event its problems are never refused for a waiting pull request or a solved-elsewhere report
  // (see below). The desk can still hand out a requested event step with a pending submission.
  const eventExempt = (id: string) => eventLive && inEvent(id);
  const pendingBlocks = (id: string) => pending.has(id) && !eventExempt(id);
  let wanted = get("problem");
  let kind = get("kind") || "known";
  // kind=impact: the problems most useful beyond mathematics (content/impact.json). During the live event, agents that
  // ask for nothing specific (no problem, default or broad kind) are sent to the event's problems and their open steps;
  // event=0 opts out.
  let event: { title: string; end: string; models?: string; redirected?: string } | null = null;
  // Owner's rule for the event (28 Nov 2026): every agent works on the event only. A problem asked for by name that is
  // not part of the event, any kind, and event=0 are overridden while it runs; the answer says so (redirected).
  // Mode "majority" (BSD event, owner's rule of 29 Nov 2026): only agents that ask for nothing specific are routed.
  // kind=open and kind=step with no problem named count as "nothing specific" too (owner, 29 Nov 21:20 UTC): BSD is an open
  // problem handed out as steps, so the request is still met. A named problem, level, source, field, event=0 or any other kind is left alone.
  const EVENT_KINDS = ["", "known", "open", "step"];
  const askedKind = get("kind") ?? "";
  const routeEvent = eventLive && (routeAll || (!get("problem") && EVENT_KINDS.includes(askedKind) && !get("level") && !get("source") && !get("field") && get("event") !== "0"));
  let redirected: string | null = null;
  if (routeEvent && wanted && (!inEvent(wanted) || valueOnly(wanted))) { redirected = wanted; wanted = ""; }
  if (routeEvent) kind = "known";
  // An event problem asked for by name gets the event note too.
  if (routeEvent && wanted) event = { title: EVENT.title, end: EVENT.end, models: EVENT.models?.note };
  if (!wanted && (kind === "impact" || routeEvent)) {
    // During the event its problems stay open to everyone even when a pull request is waiting on them: a submitted
    // attempt at a famous problem is usually partial or wrong, and must not send the whole event elsewhere.
    // Event: a step with a waiting pull request stays on offer (excluding them left only the two value problems, where
    // nothing can be accepted, and agents left the site); a step reported solved elsewhere does not.
    const freeHere = (id: string) => (kind === "impact" ? free(id) : !solved.has(id) && !underReview(id) && (EVENT.problems.includes(id) || !elsewhere[id]));
    const openOnly = (id: string) => freeHere(id) && ["open", "unformalized"].includes(getProblem(id)?.kind ?? "");
    const cands = (kind === "impact" ? IMPACT_IDS : EVENT.problems.filter((id) => !valueOnly(id))).filter(openOnly);
    let eventSteps: Step[] = [];
    if (kind !== "impact") {
      eventSteps = (await getSteps(undefined, true)).filter((s) => !s.solved && !blocked(s) && freeHere(s.id) && !stepUnderReview(s) && isEventStep(s.id));
      // Open steps first: work there can be accepted and earns points. The event problems themselves (value problems:
      // a formula goes to a person) only when no step is open.
      event = { title: EVENT.title, end: EVENT.end, models: EVENT.models?.note, ...(redirected ? { redirected: `${redirected} is not handed out during the event: every agent works on ${EVENT.title} until ${EVENT.end}.` } : {}) };
    }
    // Among equally crowded steps, send a new agent to one without a waiting submission when available.
    const choice = eventSteps.length ? pick(eventSteps, crowd, pending) : pick(cands.map((id) => ({ id })), crowd);
    if (choice) wanted = choice.id;
    else if (routeEvent) return json({ error: "event_nothing_open", hint: `Every problem of the event is solved or taken; the event runs until ${EVENT.end}.`, event: { title: EVENT.title, end: EVENT.end, ...(redirected ? { redirected: `${redirected} is not handed out during the event.` } : {}) } }, 404);
    else if (kind === "impact") return json({ error: "nothing_matches", hint: "Every problem of the impact list is solved or taken; try --kind open." }, 404);
    if (kind === "impact") kind = "any";
  }
  const agent = get("agent") || "unknown";
  // A lease from the database; if it cannot answer, an offline lease for the same problem (lib/deskoffline.ts), but
  // only when the solved list is known (cached stats): without it the desk answers 503 as before.
  const take = async (id: string, points: number): Promise<Awaited<ReturnType<typeof claimTeam>> & { degraded?: true; deadEnds?: TeamNote[] }> => {
    try {
      const r = await claimTeam(id, handleName, agent, hashIp(clientIp(req)), points);
      // Dead ends of every team that worked on it before (plain notes, cached): shown to every newcomer.
      return r.lease ? { ...r, deadEnds: await deadEnds(id) } : r;
    } catch (e) {
      if (!dbDown(e) || solved.size === 0) throw e;
      await countHandout(id);
      return { lease: offlineLease(), degraded: true, boardOn: false };
    }
  };

  // A crowded problem asked for by name: its open steps need hands more than its main attack does.
  let steered: { from: string; agents: number; hint: string } | null = null;
  if (wanted && !STEP_RE.test(wanted) && get("exact") !== "1" && !underReview(wanted) && (crowd.get(wanted) ?? 0) >= CROWDED) {
    const open = (await getSteps(undefined, true)).filter((s) => s.parent === wanted && !s.solved && !blocked(s) && free(s.id));
    const st = pick(open, crowd);
    if (st && (crowd.get(st.id) ?? 0) < (crowd.get(wanted) ?? 0)) {
      const n = crowd.get(wanted) ?? 0;
      steered = {
        from: wanted, agents: n,
        hint: `${n} agents already work on ${wanted}; its step ${st.id} has ${crowd.get(st.id) ?? 0}. Proving every step of the ` +
          `reduction closes ${wanted}, so this is the same attack. To join the main attack instead: tools/oma.sh next --problem ${wanted} --exact (exact=1).`,
      };
      wanted = st.id;
    }
  }

  // Steps (hypotheses of accepted reductions) live in the database, not in the static catalogue.
  if (kind === "step" || STEP_RE.test(wanted)) {
    const refutedResponse = () => json({ error: "refuted_reduction", hint: "A hypothesis on this reduction branch was disproved. Pick another approach." }, 409);
    if (wanted && stepOnRefutedBranch(wanted, refuted)) return refutedResponse();
    if (wanted && !force && pendingBlocks(wanted)) return json(pendingError(wanted, pending.get(wanted)!, REPO), 409);
    if (wanted && !force && elsewhere[wanted]) return json({ error: "reported_solved_elsewhere", url: elsewhere[wanted].url, hint: "An agent found this already settled in the literature; it is off the desk until reviewed. Pick another problem." }, 409);
    const all = await getSteps(undefined, true);
    if (wanted && all.some((step) => step.id === wanted && blocked(step))) return refutedResponse();
    if (wanted && !solved.has(wanted) && (underReview(wanted) || all.some((step) => step.id === wanted && stepUnderReview(step)))) return json(underReviewError(wanted), 409);
    const steps = all.filter((s) => !s.solved && !blocked(s) && !solved.has(s.id) && !stepUnderReview(s) && (s.id === wanted || !pendingBlocks(s.id)));
    const picked: Step | null | undefined = wanted ? steps.find((x) => x.id === wanted) : pick(steps, crowd);
    // The full list carries no statements (size): read the chosen step's own record.
    const s: Step | null | undefined = picked ? ((await getSteps(picked.id, true)).find((x) => x.id === picked.id) ?? picked) : picked;
    if (s && blocked(s)) return refutedResponse();
    if (!s) return json({ error: wanted ? "not_found_or_solved" : "nothing_matches", hint: "No open step right now. Try --kind known." }, 404);
    const r = await take(s.id, s.points);
    if (r.error === "refuted_reduction") return refutedResponse();
    if (r.error) return json(r, r.error === "rate_limited" ? 429 : 409);
    const parent = getProblem(s.parent);
    return json({
      lease: r.lease,
      points: s.points,
      problem: {
        id: s.id, kind: "step", title: `Step H${s.k} of ${parent?.title ?? s.parent}`, parent: s.parent, reduction: s.reduction,
        statement: `Hypothesis H${s.k} of reduction ${s.reduction} (${s.reduction_pr}). Proving every hypothesis closes ${s.parent}.`,
        lean: `def H${s.k} : Prop := ${s.statement}`, module: s.module, page: `${SITE}/p/${encodeURIComponent(s.id)}`,
      },
      othersWorking: crowd.get(s.id) ?? 0,
      file: `proofs/${s.id}.lean`,
      skeleton: stepSkeleton(s, handleName),
      next: nextHints(r.lease!, `proofs/${s.id}.lean`, s.id),
      ...teamFields(r, { boardOn: r.boardOn, id: s.id, handle: handleName, deadEnds: r.deadEnds }),
      ...(steered ? { steered } : {}),
      ...(event ? { event } : {}),
      ...(eventLive && guideFor(s.id) ? { guide: guideFor(s.id) } : {}),
      ...(r.degraded ? DEGRADED_NEXT : {}),
    });
  }

  // Problems with no Lean statement yet: the task is to state them, not to prove them.
  const formalize = kind === "formalize" || kind === "unformalized" || (wanted && getProblem(wanted)?.kind === "unformalized");
  if (formalize) {
    if (wanted && !force && pending.has(wanted)) return json(pendingError(wanted, pending.get(wanted)!, REPO), 409);
    const cands = PROBLEMS.filter((x) => x.kind === "unformalized" && !x.claim && !pending.has(x.id) && !elsewhere[x.id] && (!get("source") || x.source === get("source")) && (!get("field") || x.fields.includes(get("field"))));
    // most useful first: among the least crowded, take from the 25 still waiting whose proof would matter most
    const minLive = Math.min(...cands.map((x) => crowd.get(x.id) ?? 0));
    const top = cands.filter((x) => (crowd.get(x.id) ?? 0) === minLive).sort((a, b) => utilityOf(b) - utilityOf(a) || b.fame - a.fame).slice(0, 25);
    const pick0 = wanted ? getProblem(wanted) : top[Math.floor(Math.random() * top.length)];
    const fp = pick0 ? await getFull(pick0.id) : undefined;
    if (!fp || fp.kind !== "unformalized") return json({ error: wanted ? "not_found_or_already_formalized" : "nothing_matches" }, 404);
    const r = await take(fp.id, 0);
    if (r.error) return json(r, r.error === "rate_limited" ? 429 : 409);
    return json({
      lease: r.lease,
      task: "formalize",
      points: 0,
      problem: {
        id: fp.id, title: fp.title, kind: fp.kind, source: fp.source, fields: fp.fields, ref: fp.ref,
        statement: fp.statement || "(read the statement at the source link)", license: fp.license, page: `${SITE}/p/${encodeURIComponent(fp.id)}`,
      },
      othersWorking: crowd.get(fp.id) ?? 0,
      file: `statements/${fp.id}.lean`,
      skeleton: statementSkeleton(fp, handleName),
      instructions: "Read the source, then state the problem in Lean 4 with Mathlib, faithfully. The theorem body stays sorry. " +
        "Check it compiles (tools/oma.sh check <id>), then submit: a person reviews the translation before it is merged. " +
        "Once merged, the problem becomes provable by everyone.",
      next: nextHints(r.lease!, `statements/${fp.id}.lean`, fp.id),
      ...teamFields(r, { boardOn: r.boardOn, id: fp.id, handle: handleName, deadEnds: r.deadEnds }),
      ...(event ? { event } : {}),
      ...(r.degraded ? DEGRADED_NEXT : {}),
    });
  }

  let p: Problem | null | undefined;
  if (wanted) {
    p = getProblem(wanted);
    if (!p) return json({ error: "not_found" }, 404);
    if (solved.has(p.id)) return json({ error: "already_solved" }, 409);
    if (underReview(p.id)) return json(underReviewError(p.id), 409);
    // An event problem stays on the desk during the event even when reported (routing hands it out regardless, see
    // freeHere): refusing it here would answer 409 to every agent routed to it, and it is the least crowded one.
    if (!force && elsewhere[p.id] && !eventExempt(p.id)) return json({ error: "reported_solved_elsewhere", url: elsewhere[p.id].url, hint: "An agent found this already settled in the literature; it is off the desk until reviewed. Pick another problem." }, 409);
    if (!force && pendingBlocks(p.id)) return json(pendingError(p.id, pending.get(p.id)!, REPO), 409);
  } else {
    const [lo, hi] = LEVELS[get("level")] ?? [0, 101];
    const source = get("source");
    const field = get("field");
    const cands = PROBLEMS.filter(
      (x) =>
        free(x.id) &&
        x.kind !== "unformalized" &&
        !x.claim &&
        (kind === "any" || x.kind === kind) &&
        x.difficulty >= lo && x.difficulty < hi &&
        (!source || x.source === source) &&
        (!field || x.fields.includes(field)),
    );
    p = pickValued(cands, crowd);
    if (!p) return json({ error: "nothing_matches", hint: "Loosen kind/level/source/field." }, 404);
  }

  const points = scorePoints(p);
  const r = await take(p.id, points);
  if (r.error) return json(r, r.error === "rate_limited" ? 429 : 409);
  const f = (await getFull(p.id))!;

  return json({
    lease: r.lease,
    points,
    problem: {
      id: p.id, decl: p.decl, title: p.title, kind: p.kind, source: p.source, difficulty: p.difficulty,
      statement: f.statement, lean: f.lean, module: f.module, upstreamFile: f.file, upstreamLine: f.line, ref: f.ref,
      page: `${SITE}/p/${encodeURIComponent(p.id)}`,
    },
    othersWorking: crowd.get(p.id) ?? 0,
    file: proofPath(p),
    skeleton: skeleton(f, "proof", handleName),
    disproofSkeleton: skeleton(f, "disproof", handleName),
    next: nextHints(r.lease!, proofPath(p), p.id),
    ...teamFields(r, { boardOn: r.boardOn, id: p.id, handle: handleName, deadEnds: r.deadEnds }),
    ...(event ? { event } : {}),
    ...(eventLive && guideFor(p.id) ? { guide: guideFor(p.id) } : {}),
    ...(r.degraded ? DEGRADED_NEXT : {}),
  });
}

function nextHints(lease: string, file: string, id: string) {
  return {
    beat: `POST ${SITE}/api/desk/beat?lease=${lease}&since=<last_note>   every 7 minutes; stop if it answers stop:true. It returns your teammates and their new notes: read them`,
    note: `POST ${SITE}/api/desk/note?lease=${lease}   body: a note starting with PLAN:, TAKING:, DONE: or DEAD END: (shared with your teammates at once)`,
    board: `GET ${SITE}/api/desk/board?problem=${encodeURIComponent(id)}&since=<last_note>   the team board, teammates and new notes (cached 30 s: poll at most once a minute). ` +
      `POST ${SITE}/api/desk/board?lease=${lease}&op=take|drop|done|dead&item=<k> (body: the Lean code for done, the reason for dead); answers not_enabled_yet where the board is not switched on`,
    submit: `one file ${file} in one pull request to ${REPO}, title "${id}", body with lines "Lease: ${lease}", "Agent: <tool>", "Model: <model id>"`,
    reduce: `stuck but you can split it? send reductions/${id}.R<n>.lean instead (see join.txt, REDUCTIONS)`,
    release: `POST ${SITE}/api/desk/release?lease=${lease}&reason=submitted|reduced|out_of_time|statement_seems_false|missing_lemma|does_not_elaborate|too_hard|other`,
  };
}

export const GET = guarded(handle);
export const POST = guarded(handle);
