/**
 * End-to-end verification for the memory management additions.
 * Runs a fake Hindsight server, loads the real extension, and exercises the
 * new tools plus /hindsight memories through a scripted UI.
 *
 * Run: node --experimental-strip-types .kimchi/docs/verify-manage.ts
 */

import { createServer } from "node:http";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const requests: { method: string; url: string; body: any }[] = [];

let memories = [
  {
    id: "m1",
    text: "The user prefers tabs over spaces",
    context: "",
    fact_type: "world",
    state: "valid",
    mentioned_at: "2026-01-02T03:04:05Z",
    tags: ["agent:pi"],
    entities: ["user"],
    document_id: "session-1",
  },
  {
    id: "m2",
    text: "Derived observation about tab usage",
    context: "",
    fact_type: "observation",
    state: "valid",
    mentioned_at: "2026-01-03T04:05:06Z",
    tags: [],
    entities: [],
    document_id: null,
  },
];

const server = createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", () => {
    const url = new URL(req.url || "/", "http://x");
    const body = raw ? JSON.parse(raw) : undefined;
    requests.push({ method: req.method || "", url: req.url || "", body });
    const send = (code: number, payload: unknown) => {
      res.writeHead(code, { "Content-Type": "application/json" });
      res.end(JSON.stringify(payload));
    };

    if (req.headers.authorization !== "Bearer test-key") {
      return send(401, { detail: "bad key" });
    }
    if (url.pathname === "/health") return send(200, { ok: true });

    const listMatch = url.pathname.match(/^\/v1\/default\/banks\/([^/]+)\/memories\/list$/);
    if (listMatch && req.method === "GET") {
      const limit = Number(url.searchParams.get("limit") || 100);
      const offset = Number(url.searchParams.get("offset") || 0);
      let items = memories;
      const q = url.searchParams.get("q");
      if (q) items = items.filter((m) => m.text.toLowerCase().includes(q.toLowerCase()));
      return send(200, { items: items.slice(offset, offset + limit), total: items.length, limit, offset });
    }

    const memMatch = url.pathname.match(/^\/v1\/default\/banks\/([^/]+)\/memories\/([^/]+)$/);
    if (memMatch) {
      const mem = memories.find((m) => m.id === decodeURIComponent(memMatch[2]));
      if (!mem) return send(404, { detail: "not found" });
      if (req.method === "GET") return send(200, mem);
      if (req.method === "PATCH") {
        if (body?.text !== undefined) mem.text = body.text;
        if (body?.state !== undefined) {
          mem.state = body.state;
          if (body.state === "invalidated") mem.invalidation_reason = body.reason ?? null;
        }
        return send(200, mem);
      }
    }

    const docMatch = url.pathname.match(/^\/v1\/default\/banks\/([^/]+)\/documents\/([^/]+)$/);
    if (docMatch && req.method === "DELETE") {
      const docId = decodeURIComponent(docMatch[2]);
      const before = memories.length;
      memories = memories.filter((m) => m.document_id !== docId);
      return send(200, {
        success: true,
        document_id: docId,
        memory_units_deleted: before - memories.length,
        message: "deleted",
      });
    }

    return send(404, { detail: `no route for ${req.method} ${url.pathname}` });
  });
});

await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const port = (server.address() as any).port;

// Isolate HOME + CWD so getConfig() reads our fake server config.
const home = realpathSync(mkdtempSync(join(tmpdir(), "hs-manage-")));
process.env.HOME = home;
process.env.HINDSIGHT_DEBUG = "0";
delete process.env.HINDSIGHT_BANK_ID;
delete process.env.HINDSIGHT_RETAINING_TAGS;
mkdirSync(join(home, ".hindsight"), { recursive: true });
writeFileSync(
  join(home, ".hindsight", "config"),
  `api_url = "http://127.0.0.1:${port}"\napi_key = "test-key"\nglobal_bank = "hermes"\nhomedir_project = false\n`,
);
process.chdir(home);

const { default: hindsightExtension } = await import("../../index.ts");

const tools: Record<string, any> = {};
const commands: Record<string, any> = {};
const pi = {
  on() {},
  registerTool(spec: any) { tools[spec.name] = spec; },
  registerCommand(name: string, spec: any) { commands[name] = spec; },
  registerMessageRenderer() {},
  sendMessage() {},
};
hindsightExtension(pi as any);

let failures = 0;
function check(label: string, condition: boolean, detail?: unknown) {
  if (condition) {
    console.log(`  ok   ${label}`);
  } else {
    failures++;
    console.log(`  FAIL ${label}${detail === undefined ? "" : ` :: ${JSON.stringify(detail)}`}`);
  }
}
function textOf(result: any): string {
  return result?.content?.[0]?.text ?? "";
}

console.log("tools registered");
for (const name of ["hindsight_list_memories", "hindsight_get_memory", "hindsight_update_memory", "hindsight_forget", "hindsight_delete_document"]) {
  check(name, Boolean(tools[name]));
}

console.log("\ntools");
const listResult = await tools.hindsight_list_memories.execute("1", { limit: 1 });
check("list returns a paged header", /hermes: showing 1-1 of 2/.test(textOf(listResult)), textOf(listResult));
check("list shows ids and types", /1\. m1 \[world/.test(textOf(listResult)), textOf(listResult));

const getResult = await tools.hindsight_get_memory.execute("2", { memory_id: "m1" });
check("get returns the full fact", textOf(getResult).includes("tabs over spaces"), textOf(getResult));

const updateResult = await tools.hindsight_update_memory.execute("3", { memory_id: "m1", text: "The user prefers spaces" });
check("update reports the rewrite", /text rewritten/.test(textOf(updateResult)), textOf(updateResult));
check("update sent PATCH text", requests.some((r) => r.method === "PATCH" && r.body?.text === "The user prefers spaces"));

const emptyUpdate = await tools.hindsight_update_memory.execute("4", { memory_id: "m1" });
check("update refuses an empty edit", emptyUpdate.isError === true && /pass text/.test(textOf(emptyUpdate)), textOf(emptyUpdate));

const forgetResult = await tools.hindsight_forget.execute("5", { memory_id: "m1", reason: "wrong fact" });
check("forget invalidates", /Forgotten memory m1/.test(textOf(forgetResult)), textOf(forgetResult));
const forgetPatch = requests.filter((r) => r.method === "PATCH").find((r) => r.body?.state === "invalidated");
check("forget sent state=invalidated with reason", Boolean(forgetPatch && forgetPatch.body.reason === "wrong fact"), forgetPatch?.body);

const refusedDelete = await tools.hindsight_delete_document.execute("6", { document_id: "session-1", confirm: false });
check("delete refuses without confirm", refusedDelete.isError === true, textOf(refusedDelete));
const deleteResult = await tools.hindsight_delete_document.execute("7", { document_id: "session-1", confirm: true });
check("delete cascades and reports count", /1 memory unit removed/.test(textOf(deleteResult)), textOf(deleteResult));

console.log("\n/hindsight memories");
// Reset the fixture: the delete above removed m1.
memories = [
  { id: "m1", text: "The user prefers tabs over spaces", fact_type: "world", state: "valid", mentioned_at: "2026-01-02T03:04:05Z", tags: [], entities: [], document_id: "session-1" },
  { id: "m2", text: "Derived observation about tab usage", fact_type: "observation", state: "valid", mentioned_at: "2026-01-03T04:05:06Z", tags: [], entities: [], document_id: null },
];

const notes: { msg: string; level?: string }[] = [];
const selections: { title: string; options: string[] }[] = [];
const confirms: string[] = [];
const picks: ((options: string[], title: string) => string | undefined)[] = [];
const inputs: string[] = [];

const ui = {
  setStatus() {},
  notify(msg: string, level?: string) { notes.push({ msg, level }); },
  async select(title: string, options: string[]) {
    selections.push({ title, options });
    const pick = picks.shift();
    if (!pick) throw new Error(`unexpected select: ${title} :: ${options.join(" | ")}`);
    const value = pick(options, title);
    if (value !== undefined && !options.includes(value)) {
      throw new Error(`pick "${value}" not in ${options.join(" | ")}`);
    }
    return value;
  },
  async input() { return inputs.shift(); },
  async confirm(title: string) { confirms.push(title); return true; },
};

// Script the whole flow: edit m1, forget it, open the read-only observation, done.
picks.push((o) => o.find((x) => x.startsWith("1. ")));
picks.push((o) => o.find((x) => x === "Edit text"));
inputs.push("The user actually prefers spaces");
picks.push((o) => o.find((x) => x === "Forget (invalidate)"));
picks.push((o) => o.find((x) => x === "Delete source document"));
picks.push((o) => o.find((x) => x.includes("Derived observation")));
picks.push((o) => o.find((x) => x === "← Back"));
picks.push(() => "← Done");

const ctx = { cwd: home, ui, sessionManager: { getEntries() { return []; }, getSessionId() { return "s"; } } };
await commands.hindsight.handler("memories", ctx);

check("browse listed the page", /hermes: 2 memories \(1-2\)/.test(selections[0]?.title || ""), selections[0]?.title);
check("edit saved the new text", notes.some((n) => /Memory text updated/.test(n.msg)), notes.map((n) => n.msg));
check("forget asked for confirmation", confirms.some((c) => /Forget this memory/.test(c)), confirms);
check(
  "forget was applied via PATCH",
  requests.some((r) => r.method === "PATCH" && r.body?.state === "invalidated" && r.body?.reason === "forgotten via /hindsight memories"),
  requests.filter((r) => r.method === "PATCH" && r.body?.state === "invalidated"),
);
check("observation is read-only", selections.some((s) => /read-only/.test(s.title)), selections.map((s) => s.title));
check("document delete asked for confirmation", confirms.some((c) => /Delete source document/.test(c)), confirms);
check("document delete cascaded", requests.some((r) => r.method === "DELETE" && r.url.includes("/documents/session-1")));
check("script consumed", picks.length === 0, picks.length);

server.close();
rmSync(home, { recursive: true, force: true });

console.log(failures === 0 ? "\nall checks passed" : `\n${failures} check(s) failed`);
process.exit(failures === 0 ? 0 : 1);
