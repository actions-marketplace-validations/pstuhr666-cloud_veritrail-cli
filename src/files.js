import { execFileSync } from "node:child_process";
import { closeSync, existsSync, lstatSync, openSync, readFileSync, readSync, readdirSync, statSync } from "node:fs";
import path from "node:path";

const SKIP_DIRS = new Set(["node_modules", ".git", ".next", ".next.nosync", "dist", "build", "out", "coverage", ".vercel", ".turbo", ".cache", "vendor", "__pycache__", ".venv", "venv", ".data", "target", "obj", ".gradle"]);
const TEXT_EXT = new Set([".js", ".jsx", ".mjs", ".cjs", ".ts", ".tsx", ".vue", ".svelte", ".astro", ".html", ".py", ".sql", ".json", ".toml", ".yaml", ".yml", ".env", ".example", ".md", ".prisma", ".rb", ".php", ".go", ".sh", ".csv",
  ".java", ".kt", ".kts", ".scala", ".cs", ".gradle", ".properties"]);
/** Dependency manifests of other languages that have no telling extension. */
const MANIFESTS = /^(requirements([-_.][\w.-]*)?\.(txt|in)|Pipfile|go\.mod|Gemfile|pom\.xml|packages\.config|Directory\.Packages\.props|[\w.-]+\.(cs|fs|vb)proj)$/;
const MAX_BYTES = 600_000;
/** A file that starts with this comment is skipped, e.g. a vendored copy of the rules themselves. */
// A bare "veritrail-ignore-file" skips the file. With rule IDs and a reason it is a decision: the file is read and
// its findings are listed under Ignored (see suppress.js).
const IGNORE_MARK = /veritrail-ignore-file(?!\s+VT-)/;

/** The files to scan. */
export const listFiles = (root) => filterPaths(listAll(root));

/** Every file of the project. Uses git when available, so ignored files (.env.local, build output) are never read. */
export function listAll(root, left = { folders: [], skipped: [] }) {
  let files = null;
  if (existsSync(path.join(root, ".git"))) {
    try {
      files = execFileSync("git", ["ls-files", "-co", "--exclude-standard", "-z"], { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
        .split("\0").filter(Boolean);
      // A folder that is a Git repository of its own is listed by name only, with a slash at the end.
      for (const f of files) if (f.endsWith("/")) (f.split("/").some((p) => SKIP_DIRS.has(p)) ? left.folders : left.skipped).push(f.slice(0, -1));
      files = files.filter((f) => !f.endsWith("/"));
      left.skipped = left.skipped.map((file) => ({ file, why: "repo" }));
    } catch { files = null; }
  }
  if (!files) {
    const ignored = gitignore(root);
    files = walk(root, "", left).filter((f) => !ignored(f));
    left.folders = left.folders.filter((f) => !ignored(`${f}/`));
    left.skipped = left.skipped.filter((x) => !ignored(`${x.file}/`));
  }
  return files;
}

/** Keeps the paths worth scanning: source, config and SQL; never dependencies, build output or lockfiles. */
export function filterPaths(files) {
  return files.filter((f) => !f.split("/").some((p) => SKIP_DIRS.has(p)) && isSource(f));
}
function isSource(f) {
  const base = f.slice(f.lastIndexOf("/") + 1);
  if (/^(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb)$/.test(base)) return false;
  const ext = path.extname(base).toLowerCase();
  return TEXT_EXT.has(ext) || /^\.env/.test(base) || base === "Dockerfile" || base === ".gitignore" || MANIFESTS.test(base);
}

/** Code the scanner cannot read at all, by file extension. Named in every scan that has it. */
const OTHER_CODE = {
  ".swift": "Swift", ".m": "Objective-C", ".mm": "Objective-C", ".dart": "Dart", ".rs": "Rust", ".ex": "Elixir", ".exs": "Elixir", ".erl": "Erlang", ".clj": "Clojure", ".cljs": "Clojure", ".hs": "Haskell",
  ".c": "C and C++", ".cc": "C and C++", ".cpp": "C and C++", ".h": "C and C++", ".hpp": "C and C++", ".lua": "Lua", ".pl": "Perl", ".r": "R", ".jl": "Julia", ".vb": "Visual Basic", ".fs": "F#", ".groovy": "Groovy", ".coffee": "CoffeeScript",
  ".ipynb": "Jupyter notebooks", ".mts": "TypeScript (.mts, .cts)", ".cts": "TypeScript (.mts, .cts)", ".cshtml": "Razor pages", ".razor": "Razor pages", ".erb": "Ruby templates", ".haml": "Ruby templates", ".slim": "Ruby templates",
  ".phtml": "PHP templates (.phtml)", ".aspx": "ASP.NET pages", ".ascx": "ASP.NET pages", ".cfm": "ColdFusion", ".hbs": "Handlebars templates", ".mustache": "Mustache templates", ".pug": "Pug templates", ".htm": "HTML (.htm)",
  ".bash": "Shell scripts (.bash, .zsh)", ".zsh": "Shell scripts (.bash, .zsh)", ".ps1": "PowerShell", ".bat": "Batch files", ".cmd": "Batch files", ".vbs": "VBScript", ".rake": "Ruby (.rake)", ".zig": "Zig", ".graphql": "GraphQL", ".gql": "GraphQL",
  ".ini": "Configuration (.ini, .conf, .cfg)", ".conf": "Configuration (.ini, .conf, .cfg)", ".cfg": "Configuration (.ini, .conf, .cfg)", ".jsonc": "JSON with comments", ".json5": "JSON with comments", ".jsp": "JSP pages", ".twig": "Twig templates", ".ejs": "EJS templates", ".mdx": "MDX", ".tf": "Terraform",
};
/** The rules know these by their lower-case extension only: C.JS is opened, but nothing in it is found. */
const LOWER_ONLY = new Set([".js", ".jsx", ".mjs", ".cjs", ".ts", ".tsx", ".vue", ".svelte", ".astro", ".py", ".rb", ".php", ".go", ".java", ".kt", ".scala", ".cs"]);
/** What a file the scanner does not check is called, or null. */
function otherCode(f) {
  const base = f.slice(f.lastIndexOf("/") + 1), ext = path.extname(base), low = ext.toLowerCase();
  if (ext !== low && LOWER_ONLY.has(low)) return `Upper-case extensions (${ext})`;
  if (isSource(f)) return null;
  if (/^\.?env([._-].+)?$/i.test(base)) return "Environment files with another name";
  if (/^(Dockerfile\..+|Containerfile)$/i.test(base)) return "Dockerfiles with another name";
  return base === "Rakefile" ? OTHER_CODE[".rake"] : OTHER_CODE[low] ?? null;
}
const most = (m, key) => [...m].map(([k, files]) => ({ [key]: k, files })).sort((a, b) => b.files - a.files || (a[key] < b[key] ? -1 : 1));

/**
 * What a scan did not read. `skipped`: files that belong in it but could not be read, and why (too large, binary,
 * minified, generated, unreadable). `ignored`: files the owner told us not to read (veritrail-ignore-file). `cut`:
 * files read without the end of very long lines. `folders`: dependencies and build output, with the number of files that
 * would have been read elsewhere (0: not counted). `languages`: code in languages the scanner does not know. File names only, never code.
 * Hand it every path of the project, then each text with add(), or the reason there is none with miss(). `left`: what
 * listing the files already left out.
 */
export function reader(all, left = { folders: [], skipped: [] }) {
  const folders = new Map(left.folders.map((f) => [f, 0])), languages = new Map();
  const count = (m, k) => m.set(k, (m.get(k) ?? 0) + 1);
  for (const f of all) {
    const parts = f.split("/"), at = parts.findIndex((p) => SKIP_DIRS.has(p));
    const other = otherCode(f);
    if (at > -1) { if (isSource(f) || other) count(folders, parts.slice(0, at + 1).join("/")); }
    else if (other) count(languages, other);
  }
  const files = [], coverage = {
    skipped: [...left.skipped], ignored: [], cut: [], folders: most(folders, "path"), languages: most(languages, "name"),
    ...(all.includes(".gitmodules") ? { submodules: true } : {}),
  };
  return {
    files, coverage, wanted: filterPaths(all),
    add(p, text) {
      const { file, cut, why } = takeText(p, text);
      if (file) { files.push(file); if (cut) coverage.cut.push(p); }
      else if (why === "ignored") coverage.ignored.push(p);
      else coverage.skipped.push({ file: p, why });
    },
    miss(p, why) { coverage.skipped.push({ file: p, why }); },
  };
}

/** Without git, honours the root .gitignore (simple globs), so local secrets like .env.local are not read. */
function gitignore(root) {
  let rules = [];
  try {
    rules = readFileSync(path.join(root, ".gitignore"), "utf8").split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith("#") && !l.startsWith("!"))
      .map((l) => {
        const anchored = l.startsWith("/"), dir = l.endsWith("/");
        const g = l.replace(/^\//, "").replace(/\/$/, "").replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*\*/g, "\u0000").replace(/\*/g, "[^/]*").replace(/\?/g, "[^/]").replace(/\u0000/g, ".*");
        return new RegExp(`${anchored || g.includes("/") ? "^" : "(^|/)"}${g}${dir ? "/" : "($|/)"}`);
      });
  } catch { /* no .gitignore */ }
  return (f) => rules.some((re) => re.test(f));
}

function walk(root, rel, left) {
  const out = [];
  // Sorted, so the same code gives the same privacy.yaml on every machine (file systems list folders in different orders).
  let names;
  try { names = readdirSync(path.join(root, rel)).sort(); } catch (e) { if (!rel) throw e; left.skipped.push({ file: rel, why: "unreadable" }); return out; }
  for (const name of names) {
    const r = rel ? `${rel}/${name}` : name;
    if (name === ".git") continue;
    let st;
    try {
      st = statSync(path.join(root, r));
      // Like git: a link to a folder is not followed. It can lead back to where it is, without end.
      if (st.isDirectory() && lstatSync(path.join(root, r)).isSymbolicLink()) { if (!SKIP_DIRS.has(name)) left.skipped.push({ file: r, why: "link" }); continue; }
    } catch { continue; } // a link to nothing
    if (SKIP_DIRS.has(name)) { if (st.isDirectory()) left.folders.push(r); continue; }
    if (st.isDirectory()) for (const f of walk(root, r, left)) out.push(f);
    else out.push(r);
  }
  return out;
}

/** Minified or bundled JavaScript/CSS (e.g. a vendored editor): not written by people, and very long lines are slow to scan. */
const isMinified = (p, text) => /\.min\.(m?js|css)$/.test(p) || (/\.(m?js|cjs|css)$/.test(p) && /[^\n]{5000}/.test(text));

/** Generated data (a bundled JSON, an inlined SVG, a data URL): no person writes a line this long. */
const MAX_LINE_SKIP = 20_000;
/** Longer lines are cut to this length, so every rule's regexes run on bounded input and a scan always finishes. */
const MAX_LINE = 4_000;

/** Turns in-memory text into the scanner's file shape, or says why it is not read. */
function takeText(p, text) {
  // Asked first: what the owner decided is not a gap, however large the file is.
  if (IGNORE_MARK.test(text.slice(0, 300))) return { why: "ignored" };
  if (text.length > MAX_BYTES) return { why: "size" };
  if (text.includes("\u0000")) return { why: "binary" };
  if (isMinified(p, text)) return { why: "minified" };
  let lines = text.split(/\r?\n/);
  if (!lines.some((l) => l.length > MAX_LINE)) return { file: { path: p, text, lines } };
  if (lines.some((l) => l.length > MAX_LINE_SKIP)) return { why: "generated" };
  lines = lines.map((l) => (l.length > MAX_LINE ? l.slice(0, MAX_LINE) : l));
  return { file: { path: p, text: lines.join("\n"), lines }, cut: true };
}
/** The file, or null when it is large, binary, minified or generated, or its owner said not to read it. */
export const toFile = (p, text) => takeText(p, text).file ?? null;

/** Reads a project once: { files: [{ path, text, lines }], coverage }. */
export function readAll(root) {
  const left = { folders: [], skipped: [] }, r = reader(listAll(root, left), left);
  readInto(r, root, r.wanted);
  return { files: r.files, coverage: r.coverage };
}
/** Reads the given files once. Returns [{ path, text, lines }]. Large and binary files are skipped. */
export function readFiles(root, files) {
  const r = reader([]);
  readInto(r, root, files);
  return r.files;
}
/** Reads files from disk into a reader. */
export function readInto(r, root, files) {
  for (const f of files) {
    const full = path.join(root, f);
    try {
      if (statSync(full).size > MAX_BYTES) { if (startsIgnored(full)) r.coverage.ignored.push(f); else r.miss(f, "size"); continue; }
      r.add(f, readFileSync(full, "utf8"));
    } catch (e) {
      // Deleted but not committed, or a link to a folder or to itself: there is no file to read.
      if (!["ENOENT", "EISDIR", "ENOTDIR", "ELOOP"].includes(e.code)) r.miss(f, "unreadable");
    }
  }
}
function startsIgnored(full) {
  const fd = openSync(full, "r"), b = Buffer.alloc(1200);
  try { return IGNORE_MARK.test(b.toString("utf8", 0, readSync(fd, b, 0, 1200, 0)).slice(0, 300)); } finally { closeSync(fd); }
}

/** Development and test configuration: not what runs in production for the client. */
export const isDevConfig = (p) => /(^|\/)\.env\.(development|dev|test|testing|ci|e2e)(\.local)?$/i.test(p)
  || /(^|\/)docker-compose\.(dev|development|test|ci|local)\.ya?ml$/i.test(p) || /(^|\/)config\/(development|test)\.[a-z]+$/i.test(p);
export const isClientFile = (p) => /(^|\/)(app|pages|components|src\/app|src\/components|src\/pages|public)\//.test(p) && !/(^|\/)(api|server|actions?)(\/|\.)/.test(p) && !/route\.(t|j)s$/.test(p);
// Test files in every supported language: tests/, spec/, x.test.ts, x_test.go, test_x.py, XTest.java, XTests.cs, x_spec.rb.
export const isTestFile = (p) => /(^|\/)(__tests__|__mocks__|mocks?|tests?|fixtures?|seed|eksempler|examples?|\.storybook|stories)\//i.test(p) || /\.(test|spec|stories|story)\./.test(p) || /\.d\.(m|c)?ts$/.test(p) || /seed/i.test(p)
  || /(_test\.(go|py)|(^|\/)test_\w+\.py|_spec\.rb|Tests?\.(java|kt|cs))$/.test(p) || /(^|\/)spec\/.+\.rb$/.test(p);
