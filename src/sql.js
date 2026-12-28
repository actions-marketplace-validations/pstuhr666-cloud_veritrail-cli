import { classifyField, isPersonObject } from "./pii.js";
import { parseModels } from "./models.js";

// Reads SQL migrations: tables, columns, Row Level Security and retention jobs.

// A migration can be up to 600 KB, and a broken or hostile one must not stop a scan: every search below walks the file a
// limited number of times, however many brackets or statements never end.

/** Work on table bodies before an unclosed one is cut at the next create table. No real file comes near it. */
const MAX_BODY_WORK = 5_000_000;
/** A policy is one short statement; without a ";" the search for its end stops here. */
const MAX_POLICY = 5_000;

/** The line of a position. Asked with rising positions it reads the text once. */
const lineCounter = (t) => {
  let at = 0, line = 1;
  return (i) => { if (i < at) { at = 0; line = 1; } for (let n = t.indexOf("\n", at); n >= 0 && n < i; n = t.indexOf("\n", at)) { line++; at = n + 1; } return line; };
};
/** The text up to the last match of an ending. Behind it nothing that needs that ending can match. */
const upToLast = (t, ending) => { let end = 0; for (const m of t.matchAll(ending)) end = m.index + m[0].length; return t.slice(0, end); };

const ident = (s) => s.replace(/["`]/g, "").split(".").pop().toLowerCase();

export function parseSql(files) {
  const tables = new Map();
  const rls = new Map(); // table → "file:line" of the statement that turns RLS on
  const deletes = [];
  const openRead = new Map(); // table → "anyone" or "signed-in"
  const publicBuckets = [];
  for (const f of files.filter((x) => x.path.endsWith(".sql"))) {
    const t = f.text;
    const re = /create\s+table\s+(?:if\s+not\s+exists\s+)?([\w."]+)\s*\(/gi;
    let m, work = 0, lineAt = lineCounter(t);
    while ((m = re.exec(t))) {
      const name = ident(m[1]);
      let depth = 1, i = re.lastIndex;
      const next = work > MAX_BODY_WORK ? t.slice(i).search(/create\s+table/i) : -1, stop = next < 0 ? t.length : i + next;
      while (i < stop && depth > 0) { if (t[i] === "(") depth++; else if (t[i] === ")") depth--; i++; }
      work += i - re.lastIndex;
      const body = withoutBlockComments(t.slice(re.lastIndex, i - 1).replace(/--[^\n]*/g, ""));
      const columns = splitTop(body).map((c) => c.trim()).filter((c) => c && !/^(primary|unique|constraint|foreign|check|exclude)\b/i.test(c))
        .map((c) => ident(c.split(/\s+/)[0]));
      const line = lineAt(m.index);
      const schema = (m[1].includes(".") ? m[1].split(".")[0] : "public").replace(/"/g, "").toLowerCase();
      // Rows that belong to an account and go with it (references auth.users / users … on delete cascade).
      const cascadeUser = /references\s+(?:"?auth"?\.)?"?(users|accounts|profiles)"?\s*(\([^)]{0,200}\))?\s*(?:match\s+\w+\s+)?(?:on\s+update\s+\w+(\s+\w+)?\s+)?on\s+delete\s+cascade/i.test(body);
      tables.set(name, { name, schema, columns, file: f.path, line, cascadeUser });
    }
    lineAt = lineCounter(t);
    for (const r of t.matchAll(/alter\s+table\s+(?:only\s+)?(?:if\s+exists\s+)?([\w."]+)\s+enable\s+row\s+level\s+security/gi)) if (!rls.has(ident(r[1]))) rls.set(ident(r[1]), `${f.path}:${lineAt(r.index)}`);
    for (const d of t.matchAll(/delete\s+from\s+([\w."]+)/gi)) deletes.push(ident(d[1]));
    // One statement at a time: when the first "create policy" in it does not match, a later one in it cannot either.
    if (/create\s+policy/i.test(t)) for (const part of t.split(";")) {
      const at = part.search(/create\s+policy\s/i);
      if (at < 0) continue;
      const s = part.slice(at, at + MAX_POLICY).replace(/\s+/g, " ");
      for (const p of s.matchAll(/create policy [^;]*? on ([\w."]+) (?:as \w+ )?(?:for (select|all) )?(?:to ([\w", ]+?) )?using ?\( ?true ?\)/gi)) {
        // No "to", or to public or anon: anyone with the public key. Only a server role (service_role, postgres …): not open.
        const roles = (p[3] || "public").replace(/"/g, "").toLowerCase().split(/\s*,\s*/).map((x) => x.trim());
        const who = roles.some((x) => x === "public" || x === "anon") ? "anyone" : roles.includes("authenticated") ? "signed-in" : null;
        if (who && openRead.get(ident(p[1])) !== "anyone") openRead.set(ident(p[1]), who);
      }
    }
    for (const b of t.matchAll(/insert\s+into\s+storage\.buckets\s*\([^)]{0,2000}\)\s*values\s*\(\s*'([\w-]+)'\s*,\s*'[\w-]+'\s*,\s*true/gi)) publicBuckets.push({ bucket: b[1], file: f.path, line: t.slice(0, b.index).split("\n").length });
    for (const c of upToLast(t, /\)\s*;/g).matchAll(/cron\.schedule\s*\(([\s\S]*?)\)\s*;/gi)) for (const d of c[1].matchAll(/delete\s+from\s+([\w."]+)/gi)) deletes.push(ident(d[1]) + "#cron");
  }
  // Prisma models: model User { email String ... }
  for (const f of files.filter((x) => x.path.endsWith(".prisma"))) {
    for (const m of upToLast(f.text, /^\s*\}/gm).matchAll(/^\s*model\s+(\w+)\s*\{([\s\S]*?)^\s*\}/gm)) {
      const columns = m[2].split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("//") && !l.startsWith("@@")).map((l) => l.split(/\s+/)[0]);
      const map = m[2].match(/@@map\(\s*"([\w]+)"/);
      const name = (map ? map[1] : m[1]).toLowerCase();
      tables.set(name, { name, schema: "public", columns, file: f.path, line: f.text.slice(0, m.index).split("\n").length + 1, orm: "prisma" });
    }
  }
  // Drizzle tables: pgTable("users", { email: text("email") })
  for (const f of files.filter((x) => /\.(t|j)s$/.test(x.path) && /(pg|mysql|sqlite)Table\(/.test(x.text))) {
    for (const m of upToLast(f.text, /\}\s*[,)]/g).matchAll(/(?:pg|mysql|sqlite)Table\(\s*["'`](\w+)["'`]\s*,\s*\{([\s\S]*?)\}\s*[,)]/g)) {
      const columns = [...m[2].matchAll(/^\s*(\w+)\s*:/gm)].map((c) => c[1]);
      const name = m[1].toLowerCase();
      if (!tables.has(name)) tables.set(name, { name, schema: "public", columns, file: f.path, line: f.text.slice(0, m.index).split("\n").length, orm: "drizzle" });
    }
  }
  // Django, SQLAlchemy, Rails, JPA, Entity Framework and GORM models (see models.js).
  for (const t of parseModels(files)) if (!tables.has(t.name)) tables.set(t.name, t);
  const out = [];
  for (const tb of tables.values()) {
    let fields = tb.columns.map((c) => ({ column: c, pii: classifyField(c) })).filter((x) => x.pii);
    // A pivot or framework table (role_user, password_resets, sessions, jobs) is not its own record of people.
    const FRAMEWORK = /^(password_resets?|password_reset_tokens|sessions|failed_jobs|jobs|job_batches|cache|cache_locks|migrations|personal_access_tokens|oauth_\w+|telescope_\w+)$/;
    const onlyIds = tb.columns.every((c) => /^(id|uuid|\w+_id|created_at|updated_at|deleted_at)$/i.test(String(c).replace(/["`']/g, "")));
    let personTable = !FRAMEWORK.test(tb.name) && !onlyIds && (isPersonObject(tb.name) || /^(.*_)?(user|customer|patient|member|profile|applicant|employee|lead|contact|booking|candidate)s?$/.test(tb.name));
    // A lead with no name, email or phone of its own is a sales opportunity (title, revenue, status) tied to a company.
    if (personTable && /^(.*_)?leads?$/.test(tb.name) && !fields.length) personTable = false;
    // A business, place or money record (a hotel, a company account, a transaction): its name, phone, address and
    // coordinates belong to the business, not to a person.
    const BUSINESS = /^(.*_)?(hotels?|companies|company|organi[sz]ations?|accounts?|branches?|stores?|shops?|clinics?|salons?|venues?|rooms?|properties|property|products?|items?|categories|category|transactions?|incomes?|expenses?|invoices?|suppliers?|vendors?|departments?|specialit(y|ies)|services?)$/;
    // Places of a business (a branch location, an office, a site): their name and address are the business's. Their
    // coordinates still count, because a "locations" table can just as well hold where riders were picked up.
    const PLACES = /^(.*_)?(locations?|places?|sites?|offices?|warehouses?|facilit(y|ies)|buildings?)$/;
    if (FRAMEWORK.test(tb.name) || onlyIds) fields.length = 0;
    // Chats with an AI or between people: the text people write is personal data, whatever the column is called.
    const CONVERSATION = /^(.*_)?(messages?|chats?|chat_messages|chat_history|conversations?|threads?|prompts?|completions?|transcripts?|memories|memory)$/i;
    if (CONVERSATION.test(tb.name) && !onlyIds) {
      const text = tb.columns.find((c) => /^(content|message|text|body|prompt|response|answer|question|transcript|input|output|messages)$/i.test(String(c).replace(/["`']/g, "")));
      if (text && !fields.some((x) => x.column === text)) fields.push({ column: text, pii: { category: "conversation_text", special: false } });
    }
    // Its email is the business's too, unless the table also holds a password: then it is a sign-in account of a person.
    else if (BUSINESS.test(tb.name) && !personTable) {
      const signIn = fields.some((x) => x.pii.category === "credentials");
      fields = fields.filter((x) => !["name", "address", "phone", "location", ...(signIn ? [] : ["email"])].includes(x.pii.category));
    }
    else if (PLACES.test(tb.name) && !personTable && !fields.some((x) => x.pii.category === "location")) fields = fields.filter((x) => !["name", "address", "phone", "email"].includes(x.pii.category));
    // A bare "name" column only counts when the table is about people or holds other personal fields.
    if (!personTable && fields.every((x) => x.pii.category === "name")) fields = [];
    const financial = /^(.*_)?(transactions?|payments?|posteringer|bank_?lines?|statements?)$/.test(tb.name);
    // Transaction lines are a person's finances when they belong to someone (a user, a customer, a bank account);
    // with no such link they are a business's own bookkeeping (income, expenses).
    const owned = tb.columns.some((c) => /(user|customer|client|member|employee|patient|owner|profile|person|account|wallet|sender|receiver|recipient|payer|payee|beneficiary)\w*?_?id$/i.test(String(c).replace(/["`']/g, "")));
    if (financial && !fields.length && (owned || !/^(.*_)?transactions?$/.test(tb.name))) fields = [{ column: "(transaction lines)", pii: { category: "financial_records", special: false } }];
    out.push({ ...tb, openRead: false, rls: rls.has(tb.name), rlsSource: rls.get(tb.name) ?? null, personal: fields.length > 0 || personTable, fields,
      retentionJob: deletes.includes(tb.name + "#cron"), deletedSomewhere: deletes.includes(tb.name) });
  }
  for (const t of out) t.openRead = openRead.get(t.name) ?? false;
  out.openRead = openRead;
  out.publicBuckets = publicBuckets;
  return out;
}

/** Like replace(/\/\*[\s\S]*?\*\//g, ""), but an opening without an end is looked for once. */
function withoutBlockComments(s) {
  let out = "", i = 0;
  for (let a = s.indexOf("/*"); a >= 0; a = s.indexOf("/*", i)) {
    const b = s.indexOf("*/", a + 2);
    if (b < 0) break;
    out += s.slice(i, a); i = b + 2;
  }
  return out + s.slice(i);
}

function splitTop(body) {
  const parts = []; let depth = 0, cur = "";
  for (const ch of body) {
    if (ch === "(") depth++;
    if (ch === ")") depth--;
    if (ch === "," && depth === 0) { parts.push(cur); cur = ""; } else cur += ch;
  }
  if (cur.trim()) parts.push(cur);
  return parts.map((p) => p.replace(/--.*$/gm, ""));
}
