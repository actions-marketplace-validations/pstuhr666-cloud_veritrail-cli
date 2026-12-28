// What a scan did not read, in words: for the command line and SARIF. See reader() in files.js for the record itself.

export const WHY = { size: "larger than 600 KB", binary: "not plain text", minified: "minified code", generated: "generated: a line of over 20,000 characters", unreadable: "could not be opened", link: "a link to a folder, which is not followed", repo: "a Git repository of its own: scan it separately", export: "left out of the archive by .gitattributes (export-ignore)" };
const files = (n) => `${n} file${n === 1 ? "" : "s"}`;
const list = (xs, name) => xs.slice(0, 5).map((x) => `${x[name]}${x.files ? ` (${files(x.files)})` : ""}`).join(", ") + (xs.length > 5 ? ` and ${xs.length - 5} more` : "");

/** One line per kind of gap, the ones that matter most first. Empty when everything was read and followed. */
export function coverageNotes(c) {
  const out = [];
  if (c.languages.length) out.push(`${list(c.languages, "name")}: not a kind of file Veritrail checks, so nothing in it would be found.`);
  if (c.submodules) out.push("Git submodules are repositories of their own: scan each of them.");
  if (c.notFollowed.length) out.push(`${list(c.notFollowed, "name")}: checked by the rules, but personal data is not followed through this code.`);
  if (c.stopped) out.push("Personal data was followed through part of the code only: the project is too large for the time set aside.");
  if (c.unparsed?.length) out.push(`Personal data was not followed through ${files(c.unparsed.length)} that could not be parsed: ${c.unparsed.slice(0, 5).join(", ")}${c.unparsed.length > 5 ? " …" : ""}`);
  if (c.cut.length) out.push(`Lines over 4,000 characters were read without their end in ${files(c.cut.length)}: ${c.cut.slice(0, 5).join(", ")}${c.cut.length > 5 ? " …" : ""}`);
  if (c.ignored.length) out.push(`Left out by you with veritrail-ignore-file: ${c.ignored.slice(0, 5).join(", ")}${c.ignored.length > 5 ? ` and ${c.ignored.length - 5} more` : ""}`);
  if (c.folders.length) out.push(`Dependencies and build output are not read: ${list(c.folders, "path")}.`);
  return out;
}
