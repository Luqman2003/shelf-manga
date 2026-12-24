// Searching, following and stopping, against the stand-in Suwayomi.
//
//   node --test

import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { startFake } from "./fake-suwayomi.mjs";
import { pickSources, rank, reason, score } from "./search.mjs";

// ---------------------------------------------------------- ranking

test("punctuation and case do not hide a title", () => {
  assert.equal(score("one punch man", "One-Punch Man"), 1);
  assert.equal(score("onepunch man", "One Punch-Man"), 1);
  assert.equal(score("re zero", "Re:Zero"), 1);
  assert.equal(score("葬送のフリーレン", "葬送のフリーレン"), 1);
  assert.ok(score("haikyu", "Haikyuu!!") >= 0.65);
  assert.ok(score("blue lock", "Koi Shitagari no Blue") < 0.65);
  assert.equal(score("berserk", "Naruto"), 0);
});

test("ranked before it is cut, so a match listed last is kept", () => {
  const names = ["Punch Up", "Punch!", "Man Punch", "One Step", "One Man", "One-Punch Man"];
  const top = rank("one punch man", names.map((name) => ({ name })), 2);
  assert.equal(top[0].name, "One-Punch Man");
  assert.equal(top.length, 2);
});

// ----------------------------------------------------- which sources

const from = (extension, ...langs) => langs.map((lang) => ({ id: `${extension}-${lang}`, lang, extension }));
const ids = (list) => list.map((s) => s.id);

test("an installed extension is searched whatever its language", () => {
  const all = [{ id: "0", lang: "localsourcelang", extension: "local" }, ...from("a", "en"), ...from("b", "fr")];
  assert.deepEqual(ids(pickSources(all, "en")), ["a-en", "b-fr"]);
});

test("one extension in many languages is asked in yours", () => {
  const all = from("many", "en", "fr", "pt-BR", "ja");
  assert.deepEqual(ids(pickSources(all, "fr")), ["many-fr"]);
  assert.deepEqual(ids(pickSources(all, "pt")), ["many-pt-BR"]);
  assert.deepEqual(ids(pickSources(all, "de")), ["many-en"]);
});

test("why a source failed, in plain words", () => {
  assert.match(reason(new Error("java.net.SocketTimeoutException: timeout")), /too long/);
  assert.match(reason(new Error("HTTP error 403")), /blocked/);
  assert.match(reason(new Error("java.net.UnknownHostException: x")), /reached/);
});

// ---------------------------------------------------- the whole service

let fake, shim, dir, base;

before(async () => {
  fake = await startFake({ installed: ["ext.en.first"] });
  dir = await mkdtemp(join(tmpdir(), "shelf-manga-"));
  const port = 20000 + Math.floor(Math.random() * 20000);
  base = `http://127.0.0.1:${port}`;
  shim = spawn(process.execPath, [new URL("./server.mjs", import.meta.url).pathname], {
    env: { ...process.env, MANGA_PORT: port, MANGA_HOST: "127.0.0.1", DATA_DIR: dir, SUWAYOMI_URL: fake.url,
      ADMIN_PASSWORD: "", SYNC_INTERVAL_HOURS: "0", MANGA_POLL_SECONDS: "0.05" },
    stdio: "ignore",
  });
  for (let i = 0; i < 100; i++) {
    if (await fetch(`${base}/healthz`).catch(() => null)) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("the service did not start");
});

after(async () => {
  shim.kill();
  fake.close();
  await rm(dir, { recursive: true, force: true });
});

const call = async (path, body) => {
  const res = await fetch(base + path, body && { method: "POST", body: JSON.stringify(body) });
  return res.json();
};
const settle = async (path) => {
  for (;;) {
    const job = await call(path);
    if (job.state !== "running") return job;
    await new Promise((r) => setTimeout(r, 30));
  }
};
const search = async (body) => settle(`/search/${(await call("/search", body)).jobId}`);
const change = async (pkg, action) => settle(`/jobs/${(await call(`/extensions/${pkg}`, { action })).jobId}`);

test("an extension is searched as soon as it is installed", async () => {
  assert.deepEqual((await search({ q: "one punch man" })).sources.map((s) => s.name), ["First Page (EN)"]);
  await change("ext.fr.lecture", "install");
  const job = await search({ q: "one punch man", lang: "en" });
  assert.deepEqual(job.sources.map((s) => [s.name, s.state]), [["First Page (EN)", "done"], ["Lecture (FR)", "done"]]);
  assert.equal(job.results[0].name, "One-Punch Man");
  assert.equal(job.results[1].name, "One-Punch Man");
});

test("one that fails the first time is asked again", async () => {
  await change("ext.en.shy", "install");
  const job = await search({ q: "haikyu" });
  assert.equal(job.failed, 0);
  assert.ok(job.results.some((r) => r.source === "Shy Scans (EN)"));
});

test("one that stays down is named, with the reason", async () => {
  await change("ext.en.down", "install");
  const job = await search({ q: "haikyu" });
  assert.equal(job.failed, 1);
  const down = job.sources.find((s) => s.state === "failed");
  assert.equal(down.name, "Down For Good (EN)");
  assert.match(down.error, /reached/);
  await change("ext.en.down", "uninstall");
});

test("a followed series lands on the disk, and is counted", async () => {
  const [found] = (await search({ q: "paper lanterns" })).results;
  const { jobId } = await call("/follow", { ref: found.ref, title: found.name });
  const again = await call("/follow", { ref: found.ref, title: found.name });
  assert.equal(again.jobId, jobId, "adding twice joins the first");
  const job = await settle(`/jobs/${jobId}`);
  assert.equal(job.state, "done");
  assert.deepEqual([job.done, job.total, job.partial], [7, 7, false]);

  const [item] = (await call("/library")).items;
  assert.equal(item.title, "Paper Lanterns");
  assert.equal(item.chapters, 7);
  assert.equal((await call("/jobs")).jobs[0].fetched, 7);
});

test("unfollowing takes out one line and keeps the chapters", async () => {
  const file = join(dir, "manga-library.txt");
  await writeFile(file, `# mine\n${await readFile(file, "utf8")}9:999  # by hand\n`);
  const { entries } = await call("/library");
  assert.equal((await call("/unfollow", { ref: entries[0] })).removed, true);
  assert.equal(await readFile(file, "utf8"), "# mine\n9:999  # by hand\n");
  const files = await readdir(join(dir, "books", "manga"), { recursive: true });
  assert.equal(files.filter((f) => f.endsWith(".cbz")).length, 7);
});

test("stopping part way keeps what arrived, and adding again finishes it", async () => {
  fake.pace(0.2);
  const found = (await search({ q: "lighthouse" })).results[0];
  const { jobId } = await call("/follow", { ref: found.ref });
  for (let job; !(job?.done >= 3);) {
    job = await call(`/jobs/${jobId}`);
    assert.equal(job.state, "running");
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal((await call("/unfollow", { ref: found.ref })).removed, true);
  const job = await settle(`/jobs/${jobId}`);
  assert.equal(job.state, "done");
  assert.match(job.warning, /^Stopped/);
  assert.ok(job.done >= 3 && job.done < 7, `kept ${job.done}`);
  assert.ok(!(await call("/library")).entries.includes(found.ref));

  fake.pace(0);
  const again = await settle(`/jobs/${(await call("/follow", { ref: found.ref })).jobId}`);
  assert.equal(again.done, 7 - job.done);
  const item = (await call("/library")).items.find((i) => i.ref === found.ref);
  assert.equal(item.chapters, 7);
});

test("an install that did nothing is not called installed", async () => {
  const job = await settle(`/jobs/${(await call("/extensions/ext.en.nowhere", { action: "install" })).jobId}`);
  assert.equal(job.state, "error");
  assert.match(job.error, /doesn’t know that extension/);
});

test("an install from an old list reads the list again", async () => {
  const before = fake.reads();
  const job = await change("ext.en.moved", "install");
  assert.equal(job.state, "done", job.error);
  assert.equal(fake.reads(), before + 1);
  await change("ext.en.moved", "uninstall");
});

test("a file missing from the newest list too is said plainly, after one more try", async () => {
  const before = fake.reads();
  const job = await change("ext.en.gone", "install");
  assert.equal(job.state, "error");
  assert.match(job.error, /^its download is missing/);
  assert.equal(fake.reads(), before + 1);
});

test("a list that can’t be read again is said plainly", async () => {
  fake.offline(true);
  const job = await change("ext.en.gone", "install");
  fake.offline(false);
  assert.equal(job.state, "error");
  assert.match(job.error, /list of extensions is old/);
});

test("a multiplication sign counts as the x people type", () => {
  assert.equal(score("spy x family", "Spy×Family"), 1);
});

test("several added at once are all followed", async () => {
  const { results } = await search({ q: "punch" });
  const refs = results.slice(0, 4).map((r) => r.ref);
  assert.ok(refs.length >= 3, `only ${refs.length} to add`);
  const started = await Promise.all(refs.map((ref) => call("/follow", { ref })));
  await Promise.all(started.map(({ jobId }) => settle(`/jobs/${jobId}`)));
  const { entries } = await call("/library");
  for (const ref of refs) assert.ok(entries.includes(ref), `${ref} was lost`);

  await Promise.all(refs.map((ref) => call("/unfollow", { ref })));
  const after = (await call("/library")).entries;
  for (const ref of refs) assert.ok(!after.includes(ref), `${ref} came back`);
});
