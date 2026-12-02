/**
 * Office intake on WhatsApp (tirth, 2 Dec 2026): tirth (and admin numbers he picks later) can send the school's
 * WhatsApp number an expense with its bill photo, a CV (PDF or photo), or a lead (a call-log screenshot or the
 * details typed out). The bot works out which it is, saves it into GLO Progress (Supabase) with the file
 * attached, and replies with what it saved. Parents never reach this: only numbers on the office list do.
 *
 * Where things go in GLO Progress:
 *  - expense  -> office_records (kind 'expense', data.bills = photo paths in parent-media school/bills/)
 *  - CV       -> candidates (source WhatsApp, status New, files in parent-media school/hiring/)
 *  - lead     -> leads, through bot_upsert_lead (one lead per phone, staff fields never overwritten)
 *
 * Who counts as office: OFFICE_WHATSAPP_NUMBERS on Render (comma separated) plus the numbers saved in the app
 * under Settings -> School details -> WhatsApp to the app (settings key 'wa_office'). Needs PROGRESS_SUPABASE_URL
 * and PROGRESS_SERVICE_KEY (already set for leads). With none of that set, nobody is office and nothing changes.
 *
 * Replies the bot understands from an office number: UNDO (removes what it saved last, within 30 minutes),
 * 1 / 2 / 3 or expense / cv / lead (answers "which is it?"), a plain amount (fills an expense it could not read),
 * HELP. Anything starting with "parent:" goes to the normal parent flow, for testing the admissions bot.
 */
import { GoogleGenerativeAI } from "@google/generative-ai";
import { config } from "./config.js";
import { sendWhatsAppText } from "./whatsapp.js";

const BUCKET = "parent-media";
const BATCH_WAIT_MS = 7000; // photos sent together arrive as separate messages a second or two apart
const UNDO_WINDOW_MS = 30 * 60 * 1000;
const MAX_FILE_BYTES = 15 * 1024 * 1024;

export const EXPENSE_CATS = ["Stationery & art", "Cleaning", "Food & snacks", "Repairs", "Electricity & internet", "Van fuel", "Events", "Rent", "Other"];
export const PAY_MODES = ["Petty cash", "UPI", "Bank", "Card"];
const POSITIONS = ["Teacher", "Assistant teacher", "Didi / helper", "Office / admin", "Driver", "Other"];

// ---------------------------------------------------------------- who is office

function progressEnv(): { url: string; key: string } | null {
  const url = process.env.PROGRESS_SUPABASE_URL;
  const key = process.env.PROGRESS_SERVICE_KEY;
  return url && key ? { url, key } : null;
}

function headers(key: string, extra: Record<string, string> = {}): Record<string, string> {
  // new-style secret keys (sb_secret_...) go only in apikey; old JWT service_role keys also go in Authorization
  return { apikey: key, ...(key.startsWith("eyJ") ? { Authorization: `Bearer ${key}` } : {}), ...extra };
}

export function last10(phone: string | undefined | null): string {
  return String(phone ?? "").replace(/\D/g, "").slice(-10);
}

let officeCache: { at: number; numbers: Set<string> } | null = null;

/** The office numbers (last 10 digits). Cached for a minute so a parent message costs no extra call. */
export async function officeNumbers(): Promise<Set<string>> {
  if (officeCache && Date.now() - officeCache.at < 60_000) return officeCache.numbers;
  const numbers = new Set<string>();
  for (const p of (process.env.OFFICE_WHATSAPP_NUMBERS ?? "").split(",")) if (last10(p).length === 10) numbers.add(last10(p));
  const env = progressEnv();
  if (env) {
    try {
      const res = await fetch(`${env.url}/rest/v1/settings?key=eq.wa_office&select=value`, { headers: headers(env.key) });
      if (res.ok) {
        const rows = (await res.json()) as { value?: { numbers?: { phone?: string; on?: boolean }[] } }[];
        for (const n of rows[0]?.value?.numbers ?? []) if (n?.on !== false && last10(n?.phone).length === 10) numbers.add(last10(n.phone));
      }
    } catch (err) {
      console.error("Office numbers: settings read failed:", err);
    }
  }
  // without the GLO Progress keys there is nowhere to save, so nobody is treated as office
  officeCache = { at: Date.now(), numbers: env ? numbers : new Set() };
  return officeCache.numbers;
}

// ---------------------------------------------------------------- incoming messages

export interface OfficeMsg {
  messageId: string;
  from: string;
  type: string; // text, image, document, ...
  text?: string; // text body or media caption
  mediaId?: string;
  mime?: string;
  filename?: string;
}

/** Every message in a webhook body, in the shape the office flow needs. */
export function extractOfficeMessages(body: unknown): OfficeMsg[] {
  const out: OfficeMsg[] = [];
  for (const entry of (body as any)?.entry ?? []) {
    for (const change of entry?.changes ?? []) {
      for (const msg of change?.value?.messages ?? []) {
        if (!msg?.id || !msg?.from) continue;
        if (msg.type === "text") {
          out.push({ messageId: msg.id, from: msg.from, type: "text", text: msg.text?.body ?? "" });
          continue;
        }
        const media = msg[msg.type] ?? {};
        out.push({
          messageId: msg.id,
          from: msg.from,
          type: msg.type,
          text: media.caption ?? (msg.type === "interactive" ? msg.interactive?.button_reply?.title : undefined),
          mediaId: media.id,
          mime: media.mime_type,
          filename: media.filename,
        });
      }
    }
  }
  return out;
}

/** "parent: hi" from an office number is passed on to the normal admissions flow (to test the bot). */
export function isParentTest(text: string | undefined): boolean {
  return /^\s*parent\s*:/i.test(text ?? "");
}

// ---------------------------------------------------------------- state per office phone

interface FileIn { mime: string; name: string; data: Buffer }
interface Saved { table: "office_records" | "candidates" | "leads"; id: string; paths: string[]; label: string; createdLead?: boolean; amountMissing?: boolean }
interface PhoneState {
  buffer: OfficeMsg[];
  timer?: NodeJS.Timeout;
  chain: Promise<void>;
  ask?: { texts: string[]; files: FileIn[]; at: number }; // waiting for "1 / 2 / 3"
  last?: { items: Saved[]; at: number }; // for UNDO and for a typed amount
}
const states = new Map<string, PhoneState>();
const seen = new Set<string>();

function stateFor(phone: string): PhoneState {
  let s = states.get(phone);
  if (!s) { s = { buffer: [], chain: Promise.resolve() }; states.set(phone, s); }
  return s;
}

/** Called by server.ts for every message from an office number. Messages that arrive close together are
 * handled as one (a caption, then three bill photos, is one expense). */
export function receiveOfficeMessage(m: OfficeMsg): void {
  if (seen.has(m.messageId)) return;
  seen.add(m.messageId);
  const s = stateFor(m.from);
  s.buffer.push(m);
  if (s.timer) clearTimeout(s.timer);
  // a lone short text (undo, 1, 450...) needs no waiting
  const quick = s.buffer.length === 1 && m.type === "text" && parseCommand(m.text ?? "", !!s.ask, !!s.last).kind !== "none";
  s.timer = setTimeout(() => {
    const batch = s.buffer.splice(0);
    s.chain = s.chain.then(() => handleBatch(m.from, batch)).catch(async (err) => {
      console.error("Office intake failed:", err);
      await reply(m.from, "Sorry, something went wrong saving that. Please add it in GLO Progress, or send it again in a minute.");
    });
  }, quick ? 0 : BATCH_WAIT_MS);
}

// ---------------------------------------------------------------- commands

export type Command =
  | { kind: "undo" }
  | { kind: "help" }
  | { kind: "choose"; pick: "expense" | "resume" | "lead" }
  | { kind: "amount"; amount: number }
  | { kind: "none" };

export function parseCommand(text: string, asking: boolean, hasLast: boolean): Command {
  const t = text.trim().toLowerCase().replace(/[.!]+$/, "");
  if (/^(undo|delete|remove|delete it|remove it|cancel)$/.test(t)) return { kind: "undo" };
  if (/^(help|menu|\?|hi|hello)$/.test(t)) return { kind: "help" };
  if (asking) {
    if (/^(1|expense|bill)$/.test(t)) return { kind: "choose", pick: "expense" };
    if (/^(2|cv|resume|candidate|job)$/.test(t)) return { kind: "choose", pick: "resume" };
    if (/^(3|lead|enquiry|inquiry)$/.test(t)) return { kind: "choose", pick: "lead" };
  }
  if (hasLast) {
    const m = t.match(/^(?:rs\.?|₹|inr)?\s*(\d{1,7}(?:\.\d{1,2})?)\s*(?:rs|rupees|\/-)?$/);
    if (m) return { kind: "amount", amount: Number(m[1]) };
  }
  return { kind: "none" };
}

const HELP =
  "Send me any of these and I'll save it in GLO Progress:\n" +
  "• an expense: the bill photo, and/or a line like \"450 cleaning, phenyl, petty cash\"\n" +
  "• a CV: the PDF or photos of it (add the post in the caption if you like)\n" +
  "• a lead: a call-log screenshot, or the details typed out (name, phone, child, age)\n" +
  "Reply UNDO to remove what I saved last.";

// ---------------------------------------------------------------- the batch

async function handleBatch(phone: string, batch: OfficeMsg[]): Promise<void> {
  const s = stateFor(phone);
  const texts = batch.map((m) => (m.text ?? "").trim()).filter(Boolean);
  const media = batch.filter((m) => m.mediaId);

  if (!media.length && texts.length === 1) {
    const cmd = parseCommand(texts[0], !!s.ask && Date.now() - s.ask.at < UNDO_WINDOW_MS, !!s.last?.items.some((i) => i.amountMissing));
    if (cmd.kind === "undo") return undo(phone);
    if (cmd.kind === "help") return reply(phone, HELP);
    if (cmd.kind === "choose" && s.ask) {
      const { texts: t, files } = s.ask;
      s.ask = undefined;
      return readAndSave(phone, t, files, cmd.pick);
    }
    if (cmd.kind === "amount") return fillAmount(phone, cmd.amount);
  }

  const files: FileIn[] = [];
  const skipped: string[] = [];
  for (const m of media) {
    if (!["image", "document"].includes(m.type)) { skipped.push(m.type === "audio" ? "a voice note" : `a ${m.type}`); continue; }
    try {
      files.push(await downloadMedia(m.mediaId!, m.mime, m.filename));
    } catch (err) {
      console.error("Office intake: media download failed:", err);
      skipped.push(m.filename || "a file");
    }
  }
  if (!files.length && !texts.length) {
    return reply(phone, `I can read photos, PDFs and text, not ${skipped.join(", ") || "that"}. ${HELP}`);
  }
  await readAndSave(phone, texts, files, undefined, skipped);
}

// ---------------------------------------------------------------- reading with Gemini

export interface ReadItem {
  type: "expense" | "resume" | "lead" | "unclear";
  files: number[];
  expense?: { amount?: number | null; day?: string | null; what?: string; cat?: string; mode?: string; paid_to?: string; bill_no?: string };
  candidate?: { name?: string; phone?: string; email?: string; position?: string; qualification?: string; experience?: string; prev_employer?: string; address?: string; languages?: string; notes?: string };
  leads?: { parent_name?: string; phone?: string; child_name?: string; child_age?: string; class_wanted?: string; address?: string; source?: string; call_time?: string; notes?: string }[];
}

function readPrompt(today: string, nFiles: number, forced?: string): string {
  return `You file things for GLO Preschool & Daycare, Tezpur (Assam, India). The owner sent the school's WhatsApp number
${nFiles} file(s) (numbered 0 to ${nFiles - 1} in the order given) and/or text. Today is ${today} (IST).
Decide what was sent. Usually it is ONE thing; split into several items only if clearly unrelated things were sent together.
Types:
- "expense": a bill, receipt, UPI/GPay payment screenshot, or text about money the school spent.
- "resume": a CV / biodata / job application of a person wanting a job at the school.
- "lead": a parent interested in admission: a phone call-log screenshot (each number in it is a lead; skip numbers saved
  with names that are clearly not parents, e.g. "Electrician", "Van driver"), a contact card, or typed details.
- "unclear": you cannot tell which of the three it is.
${forced ? `The owner says this is a "${forced}". Use that type.\n` : ""}
Return JSON only: {"items":[{"type":"...","files":[indices of the files that belong to this item],
 "expense":{"amount":number or null (the total paid, in rupees),"day":"YYYY-MM-DD" or null,"what":"short, e.g. Phenyl and brooms",
   "cat":one of ${JSON.stringify(EXPENSE_CATS)},"mode":one of ${JSON.stringify(PAY_MODES)} or "","paid_to":"shop/person","bill_no":""},
 "candidate":{"name":"","phone":"10-digit","email":"","position":one of ${JSON.stringify(POSITIONS)},"qualification":"short",
   "experience":"short, e.g. 3 yrs preschool teacher","prev_employer":"","address":"town/area","languages":"","notes":"anything useful, 1 line"},
 "leads":[{"parent_name":"","phone":"10-digit","child_name":"","child_age":"e.g. 3 yrs","class_wanted":"Playgroup/Nursery/Jr KG/Sr KG/Daycare or ''",
   "address":"","source":"Phone call / Walk-in / Referral / ... or ''","call_time":"as shown, e.g. 2 Dec 10:41 or ''","notes":"1 line"}]}]}
Only fill the block for the item's type. Never invent: leave "" or null when not shown. Dates in the text like "yesterday" are relative to today.
UPI "paid to" is the payee. A call-log screenshot: missed or incoming calls from unsaved numbers are the leads.`;
}

export function normaliseRead(raw: unknown, nFiles: number): ReadItem[] {
  const items: ReadItem[] = [];
  for (const it of ((raw as any)?.items ?? []) as any[]) {
    const type = ["expense", "resume", "lead"].includes(it?.type) ? it.type : "unclear";
    const files = (Array.isArray(it?.files) ? it.files : []).map(Number).filter((i: number) => Number.isInteger(i) && i >= 0 && i < nFiles);
    const item: ReadItem = { type, files };
    if (type === "expense") {
      const e = it.expense ?? {};
      const amount = typeof e.amount === "number" ? e.amount : Number(String(e.amount ?? "").replace(/[^\d.]/g, "")) || null;
      item.expense = {
        amount: amount && amount > 0 ? Math.round(amount * 100) / 100 : null,
        day: /^\d{4}-\d{2}-\d{2}$/.test(e.day ?? "") ? e.day : null,
        what: str(e.what), cat: EXPENSE_CATS.includes(e.cat) ? e.cat : "Other",
        mode: PAY_MODES.includes(e.mode) ? e.mode : "", paid_to: str(e.paid_to), bill_no: str(e.bill_no),
      };
    } else if (type === "resume") {
      const c = it.candidate ?? {};
      item.candidate = Object.fromEntries(Object.entries(c).map(([k, v]) => [k, str(v)])) as ReadItem["candidate"];
      if (item.candidate && !POSITIONS.includes(item.candidate.position ?? "")) item.candidate.position = item.candidate.position ? "Other" : "";
    } else if (type === "lead") {
      item.leads = ((it.leads ?? []) as any[]).map((l) => Object.fromEntries(Object.entries(l ?? {}).map(([k, v]) => [k, str(v)])));
    }
    items.push(item);
  }
  // files nobody claimed go to the first item, so no photo is lost
  const claimed = new Set(items.flatMap((i) => i.files));
  const loose = Array.from({ length: nFiles }, (_, i) => i).filter((i) => !claimed.has(i));
  if (loose.length) { if (items[0]) items[0].files.push(...loose); else items.push({ type: "unclear", files: loose }); }
  return items;
}

function str(v: unknown): string {
  return typeof v === "string" ? v.trim().slice(0, 300) : typeof v === "number" ? String(v) : "";
}

async function readWithGemini(texts: string[], files: FileIn[], forced?: string): Promise<ReadItem[]> {
  const genAI = new GoogleGenerativeAI(config.gemini.apiKey);
  const model = genAI.getGenerativeModel({ model: config.gemini.model, generationConfig: { responseMimeType: "application/json" } });
  const parts: any[] = [{ text: readPrompt(todayIst(), files.length, forced) }];
  files.forEach((f, i) => {
    if (f.mime === "application/pdf" || f.mime.startsWith("image/")) {
      parts.push({ text: `File ${i}: ${f.name}` }, { inlineData: { mimeType: f.mime, data: f.data.toString("base64") } });
    } else {
      parts.push({ text: `File ${i}: ${f.name} (${f.mime}, cannot be shown; judge from its name)` });
    }
  });
  if (texts.length) parts.push({ text: `Text sent:\n${texts.join("\n")}` });
  const res = await model.generateContent(parts);
  return normaliseRead(JSON.parse(res.response.text().trim()), files.length);
}

// ---------------------------------------------------------------- save

async function readAndSave(phone: string, texts: string[], files: FileIn[], forced?: ReadItem["type"], skipped: string[] = []): Promise<void> {
  let items: ReadItem[];
  try {
    items = await readWithGemini(texts, files, forced);
  } catch (err) {
    console.error("Office intake: reading failed:", err);
    items = [{ type: forced ?? "unclear", files: files.map((_, i) => i) }];
  }
  if (forced) items = items.map((i) => (i.type === "unclear" ? { ...i, type: forced } : i));
  if (!items.length || items.every((i) => i.type === "unclear")) {
    stateFor(phone).ask = { texts, files, at: Date.now() };
    return reply(phone, "Is this:\n1 an expense\n2 a CV (job seeker)\n3 a lead (admission enquiry)?\nReply 1, 2 or 3.");
  }
  const saved: Saved[] = [];
  const lines: string[] = [];
  for (const it of items) {
    const mine = it.files.map((i) => files[i]).filter(Boolean);
    try {
      if (it.type === "expense") saved.push(await saveExpense(it, mine, texts, phone));
      else if (it.type === "resume") saved.push(await saveCandidate(it, mine, phone));
      else if (it.type === "lead") {
        const leads = await saveLeads(it, phone);
        if (!leads.length) lines.push("I couldn't find a 10-digit phone number for the lead. Please send it with the number.");
        saved.push(...leads);
      } else lines.push(`I wasn't sure about ${mine.length ? `${mine.length} file(s)` : "part of that"}, so I left it. Send it again with a word like "expense", "cv" or "lead".`);
    } catch (err) {
      console.error(`Office intake: saving ${it.type} failed:`, err);
      lines.push(`Saving the ${it.type === "resume" ? "CV" : it.type} failed. Please add it in GLO Progress.`);
    }
  }
  if (saved.length) stateFor(phone).last = { items: saved, at: Date.now() };
  if (skipped.length) lines.push(`Not saved: ${skipped.join(", ")} (I only read photos, PDFs and text).`);
  const body = [...saved.map((s) => s.label), ...lines].join("\n");
  const tail = saved.some((s) => s.amountMissing)
    ? "\nI couldn't read the amount. Reply with it (e.g. 450) and I'll add it."
    : saved.length ? "\nReply UNDO to remove it." : "";
  await reply(phone, body + tail);
}

async function saveExpense(it: ReadItem, files: FileIn[], texts: string[], by: string): Promise<Saved> {
  const e = it.expense ?? {};
  const id = crypto.randomUUID();
  const paths: string[] = [];
  for (const [n, f] of files.entries()) paths.push(await uploadFile(`school/bills/wa-${id}-${n + 1}.${extOf(f)}`, f));
  const day = e.day ?? todayIst();
  const data = {
    bills: paths, day, what: e.what || texts.join(" ").slice(0, 80) || "Bill from WhatsApp", cat: e.cat || "Other",
    amount: e.amount ?? "", mode: e.mode || "", paid_to: e.paid_to || "", bill: e.bill_no || "",
    via: "WhatsApp", sent_by: last10(by),
  };
  const row = await insert("office_records", { id, kind: "expense", day, status: null, data, created_by: "whatsapp" });
  return {
    table: "office_records", id: row.id, paths,
    label: `✅ Expense saved: ${e.amount ? `₹${fmt(e.amount)}` : "amount ?"} · ${data.cat} · ${data.what}${data.paid_to ? ` · ${data.paid_to}` : ""} · ${prettyDay(day)}${paths.length ? ` · ${paths.length} photo${paths.length > 1 ? "s" : ""}` : ""}`,
    amountMissing: !e.amount,
  };
}

async function saveCandidate(it: ReadItem, files: FileIn[], by: string): Promise<Saved> {
  const c = it.candidate ?? {};
  const env = needEnv();
  const paths: string[] = [];
  for (const f of files) paths.push(await uploadFile(`school/hiring/wa-${crypto.randomUUID()}.${extOf(f)}`, f));
  const p10 = last10(c.phone);
  const at = new Date().toISOString();
  const note = { at, by: "WhatsApp", what: `CV sent on WhatsApp${paths.length ? ` (${paths.length} file${paths.length > 1 ? "s" : ""})` : ""} by ${last10(by)}` };
  // same person again (same phone): add the files to them instead of a second candidate
  if (p10.length === 10) {
    const res = await fetch(`${env.url}/rest/v1/candidates?phone=like.*${p10}&select=id,name,files,history&limit=1`, { headers: headers(env.key) });
    const found = res.ok ? ((await res.json()) as any[])[0] : null;
    if (found) {
      await patch("candidates", found.id, { files: [...(found.files ?? []), ...paths], history: [...(found.history ?? []), note], updated_at: at });
      return { table: "candidates", id: found.id, paths, label: `✅ CV added to ${found.name} (already in Hiring) · ${paths.length} file(s)` };
    }
  }
  const row = await insert("candidates", {
    name: c.name || `CV from WhatsApp ${prettyDay(todayIst())}`, phone: p10.length === 10 ? p10 : c.phone || null, email: c.email || null,
    position: c.position || null, source: "WhatsApp", status: "New", applied_on: todayIst(), address: c.address || null,
    qualification: c.qualification || null, experience: c.experience || null, prev_employer: c.prev_employer || null,
    languages: c.languages || null, notes: c.notes || null, files: paths, history: [note], created_by: "whatsapp",
  });
  return {
    table: "candidates", id: row.id, paths,
    label: `✅ CV saved in Hiring: ${row.name}${c.position ? ` · ${c.position}` : ""}${c.experience ? ` · ${c.experience}` : ""}${p10.length === 10 ? ` · ${p10}` : " · no phone found"}`,
  };
}

async function saveLeads(it: ReadItem, by: string): Promise<Saved[]> {
  const env = needEnv();
  const out: Saved[] = [];
  for (const l of (it.leads ?? []).slice(0, 15)) {
    const p10 = last10(l.phone);
    if (p10.length !== 10) continue;
    // a lead that is already there gets a dated line; a new one is created
    const before = await fetch(`${env.url}/rest/v1/leads?phone10=eq.${p10}&select=id&limit=1`, { headers: headers(env.key) });
    const existed = before.ok && ((await before.json()) as any[]).length > 0;
    const details = [l.child_age && `age ${l.child_age}`, l.class_wanted, l.call_time && `call ${l.call_time}`, l.notes].filter(Boolean).join(", ");
    const res = await fetch(`${env.url}/rest/v1/rpc/bot_upsert_lead`, {
      method: "POST",
      headers: headers(env.key, { "Content-Type": "application/json" }),
      body: JSON.stringify({
        p_phone: p10, p_parent: l.parent_name || null, p_child: l.child_name || null, p_age: l.child_age || null,
        p_source: l.source || "Phone call", p_remark: null, p_address: l.address || null, p_quality: null,
        p_note: `[${prettyDay(todayIst())}] Added on WhatsApp by ${last10(by)}${details ? `: ${details}` : ""}`,
      }),
    });
    if (!res.ok) throw new Error(`bot_upsert_lead ${res.status} ${await res.text()}`);
    const id = String(await res.json()).replace(/"/g, "");
    // the class wanted and a first call date, only where staff left them empty
    if (l.class_wanted) await fetch(`${env.url}/rest/v1/leads?id=eq.${id}&class_int=eq.`, { method: "PATCH", headers: headers(env.key, { "Content-Type": "application/json" }), body: JSON.stringify({ class_int: l.class_wanted }) });
    if (!existed) await fetch(`${env.url}/rest/v1/leads?id=eq.${id}&next_followup=is.null`, { method: "PATCH", headers: headers(env.key, { "Content-Type": "application/json" }), body: JSON.stringify({ next_followup: todayIst() }) });
    out.push({
      table: "leads", id, paths: [], createdLead: !existed,
      label: `✅ Lead ${existed ? "updated" : "saved"}: ${[l.parent_name, l.child_name && `child ${l.child_name}`, details].filter(Boolean).join(" · ") || "no name"} · ${p10}`,
    });
  }
  return out;
}

async function fillAmount(phone: string, amount: number): Promise<void> {
  const s = stateFor(phone);
  const it = s.last?.items.find((i) => i.amountMissing && i.table === "office_records");
  if (!it) return reply(phone, HELP);
  const env = needEnv();
  const res = await fetch(`${env.url}/rest/v1/office_records?id=eq.${it.id}&select=data`, { headers: headers(env.key) });
  const data = res.ok ? ((await res.json()) as any[])[0]?.data : null;
  if (!data) return reply(phone, "I couldn't find that expense any more.");
  await patch("office_records", it.id, { data: { ...data, amount }, updated_at: new Date().toISOString() });
  it.amountMissing = false;
  await reply(phone, `✅ Amount added: ₹${fmt(amount)} · ${data.cat} · ${data.what}`);
}

async function undo(phone: string): Promise<void> {
  const s = stateFor(phone);
  if (!s.last || Date.now() - s.last.at > UNDO_WINDOW_MS) return reply(phone, "There's nothing from the last 30 minutes to remove. Please change it in GLO Progress.");
  const env = needEnv();
  const done: string[] = [];
  for (const it of s.last.items) {
    if (it.table === "leads" && !it.createdLead) { done.push("a lead that was already there (left as it was, remove the note in the app if needed)"); continue; }
    if (it.table === "candidates" && it.label.includes("already in Hiring")) { done.push("files added to an existing candidate (left, remove them in Hiring)"); continue; }
    await fetch(`${env.url}/rest/v1/${it.table}?id=eq.${it.id}`, { method: "DELETE", headers: headers(env.key) });
    if (it.paths.length) await fetch(`${env.url}/storage/v1/object/${BUCKET}`, { method: "DELETE", headers: headers(env.key, { "Content-Type": "application/json" }), body: JSON.stringify({ prefixes: it.paths }) }).catch(() => 0);
    done.push(it.table === "office_records" ? "the expense" : it.table === "candidates" ? "the CV" : "the lead");
  }
  s.last = undefined;
  await reply(phone, `🗑️ Removed ${done.join(", ")}.`);
}

// ---------------------------------------------------------------- plumbing

function needEnv(): { url: string; key: string } {
  const env = progressEnv();
  if (!env) throw new Error("PROGRESS_SUPABASE_URL / PROGRESS_SERVICE_KEY not set");
  return env;
}

async function insert(table: string, row: Record<string, unknown>): Promise<any> {
  const env = needEnv();
  const res = await fetch(`${env.url}/rest/v1/${table}`, {
    method: "POST",
    headers: headers(env.key, { "Content-Type": "application/json", Prefer: "return=representation" }),
    body: JSON.stringify(row),
  });
  if (!res.ok) throw new Error(`${table} insert ${res.status} ${await res.text()}`);
  return ((await res.json()) as any[])[0];
}

async function patch(table: string, id: string, body: Record<string, unknown>): Promise<void> {
  const env = needEnv();
  const res = await fetch(`${env.url}/rest/v1/${table}?id=eq.${id}`, { method: "PATCH", headers: headers(env.key, { "Content-Type": "application/json" }), body: JSON.stringify(body) });
  if (!res.ok) throw new Error(`${table} update ${res.status} ${await res.text()}`);
}

async function uploadFile(path: string, f: FileIn): Promise<string> {
  const env = needEnv();
  const res = await fetch(`${env.url}/storage/v1/object/${BUCKET}/${path}`, {
    method: "POST",
    headers: headers(env.key, { "Content-Type": f.mime, "x-upsert": "false" }),
    body: new Uint8Array(f.data),
  });
  if (!res.ok) throw new Error(`upload ${res.status} ${await res.text()}`);
  return path;
}

async function downloadMedia(mediaId: string, mime?: string, filename?: string): Promise<FileIn> {
  const base = `https://graph.facebook.com/${config.whatsapp.graphVersion}`;
  const auth = { Authorization: `Bearer ${config.whatsapp.token}` };
  const meta = await fetch(`${base}/${mediaId}`, { headers: auth });
  if (!meta.ok) throw new Error(`media info ${meta.status}`);
  const info = (await meta.json()) as { url: string; mime_type?: string; file_size?: number };
  if ((info.file_size ?? 0) > MAX_FILE_BYTES) throw new Error("file too big");
  const bin = await fetch(info.url, { headers: auth });
  if (!bin.ok) throw new Error(`media download ${bin.status}`);
  const data = Buffer.from(await bin.arrayBuffer());
  const type = (info.mime_type || mime || "application/octet-stream").split(";")[0].trim();
  return { mime: type, name: filename || `file.${extOf({ mime: type, name: "" })}`, data };
}

export function extOf(f: { mime: string; name: string }): string {
  const fromName = f.name.match(/\.([a-z0-9]{2,5})$/i)?.[1]?.toLowerCase();
  if (fromName) return fromName;
  const map: Record<string, string> = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "application/pdf": "pdf", "image/heic": "heic",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx", "application/msword": "doc" };
  return map[f.mime] ?? "bin";
}

function todayIst(): string {
  return new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 10);
}
function prettyDay(ymd: string): string {
  const [y, m, d] = ymd.split("-").map(Number);
  return `${d} ${["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][m - 1]}${y !== Number(todayIst().slice(0, 4)) ? ` ${y}` : ""}`;
}
function fmt(n: number): string {
  return n.toLocaleString("en-IN", { maximumFractionDigits: 2 });
}

async function reply(phone: string, text: string): Promise<void> {
  try {
    await sendWhatsAppText(phone, text.slice(0, 4000));
  } catch (err) {
    console.error("Office intake: reply failed:", err);
  }
}
