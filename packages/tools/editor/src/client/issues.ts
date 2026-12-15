import type { DocumentIssue } from "@takten/scene";

import { isStaged, placeOf, shortName } from "./changes";
import type { EditorService } from "./editor";
import { t } from "./messages";
import { formatOwnedFile } from "./messages/assets";
import { componentName, fieldName } from "./values";

const unescape = (segment: string) => segment.replaceAll("~1", "/").replaceAll("~0", "~");

const keysOf = (pointer: string) => pointer.split("/").slice(1).map(unescape);

/** The entity, component and field that a problem is in. */
export const problemPlace = ({ path }: DocumentIssue) => placeOf(keysOf(path));

const words = t.problems.reasons;

/** The messages are made for code and agents. These are the ones that people meet in the editor. */
const inRange = (min = "", max = "", value = "") =>
  max === "Infinity" ? words.atLeast(min, value) : words.between(min, max, value);

const REASONS: readonly (readonly [RegExp, (...parts: string[]) => string])[] = [
  [/^expected a number (?:between|from) (\S+) (?:and|to) (\S+), got (.*)$/, inRange],
  [/^expected a whole number, got (.*)$/, words.integer],
  [/^expected an integer, got (.*)$/, words.integer],
  [/^expected a finite number, got (.*)$/, words.number],
  [/^expected true or false/, () => words.boolean],
  [/^expected one of (.*), got (.*)$/, words.oneOf],
  [/^expected a color/, () => words.color],
  [/^expected a (?:\S+) path/, () => words.path],
  [/^holds (\d+) items, at most (\d+) fit$/, words.tooMany],
  [/^there is no \S+ (.*); the project has (.*)$/, words.unknownName],
  [/^there is no sequence "(.*)"$/, words.noSequence],
  [/^unknown component "(.*)"$/, words.unknownComponent],
  [/has no field "(.*)"$/, words.unknownField],
  [/^prefab "(.*)" \(.*\) does not exist$/, words.noPrefab],
  [/ refers to "(.*)", which does not exist$/, words.noEntity],
  [/ refers to "(.*)", which is the same entity$/, () => words.itself],
  [/^parent "(.*)" of ".*" does not exist$/, words.noEntity],
  [/ of ".*" needs a target$/, () => words.noTarget],
  [/^parents form a cycle: (.*)$/, words.cycle],
  [/^the prefab already has an entity "(.*)"$/, words.inPrefab],
  [/which the prefab does not have$/, () => words.notInPrefab],
  [/^overrides \S+, but \S+ has no such field$/, () => words.notInPrefab],
  [/^(.*) is not on disk$/, (path = "") => (isStaged(path) ? words.backupGone : words.gone)],
  [
    /^(.*) has changed on disk since$/,
    (path = "") => (isStaged(path) ? words.backupChanged : words.changed),
  ],
  [/^(?:exists already|there already is)$/, () => words.taken],
  [/^would get another path too$/, () => words.movesToo],
  [/^two of the files would be$/, () => words.takenTwice],
  [/^is no path that references can hold: /, () => words.notNameable],
  [/^has unsaved(?: visual)? edits$/, () => words.unsaved],
  [/^has an unanswered conflict$/, () => words.unansweredConflict],
  [/^is read-only$/, () => words.readOnly],
  [/^is not a writable file$/, () => words.notWritableFile],
  [/^(?:file )?is no longer on disk$/, () => words.gone],
  [/^changed on disk$/, () => words.changedToo],
  [/^changed on disk meanwhile$/, () => words.changedMeanwhile],
  [/^names both the old and the new path$/, () => words.usesBoth],
  [/^names both the old and the new path \("(.*)" and "(.*)"\)$/, words.usesBothKeys],
  [/^expected key "(.*)" here$/, words.expectedKeyHere],
  [/^expected (\S+) here$/, words.expectedHere],
  [/^not valid JSONC?: /, () => words.invalidJson],
  [/^belongs to (.*)$/, words.belongsTo],
  [/^could not be put back$/, () => words.notPutBack],
  [/^cannot undo ".*" alone: files were renamed$/, () => words.filesWereRenamed],
  [/^there is no such step to undo$/, () => words.noStepToUndo],
  [/ moves files on disk, so it has to be a step of its own$/, () => words.aloneStep],
  [/^names (.*)$/, words.uses],
  [/^is a folder$/, () => words.folder],
  [/^may not be read$/, () => words.unreadable],
  [/^is a link to outside$/, () => words.linkOutside],
  [/^is a link to itself$/, () => words.linkLoop],
  [/ is not a valid id\b/, () => words.id],
  [/^".*" comes from prefab "(.*)"; (\S+) it there$/, words.inPrefabOnly],
  [/^a prefab cannot lose its root entity$/, () => words.keepRoot],
  [/^the root has no parent$/, () => words.rootParent],
  [/^every entity except the root "(.*)" needs a "parent"$/, words.needsParent],
  [/^a new entity needs a "parent"$/, () => words.newNeedsParent],
  [/ refers to "(.*)" in \S+, which was not copied$/, words.notCopied],
  [/ refers to "(.*)", which (?:would not be in|is outside) the prefab$/, words.outsidePrefab],
  [/^there is no ((?:"[^"]*"(?:, )?)+)$/, (names = "") => words.noValue(names.replaceAll('"', ""))],
  [/^"(.*)" would change when it becomes "(.*)"$/, words.wouldChangeAs],
  [/^"(.*)" would change$/, words.wouldChange],
  [
    /^this would no longer be so: (.*)$/s,
    (rest = "") => words.noLonger(issueReason({ message: rest })),
  ],
  [/^this would be new: (.*)$/s, (rest = "") => words.wouldBeNew(issueReason({ message: rest }))],
  [/ would be another kind of file than /, () => words.otherKind],
  [/^\S+ is inside \S+$/, () => words.insideItself],
  [/^\S+ is outside (\S+)$/, words.outsideAssets],
  [/^"(.*)" has a scale of 0, /, words.zeroScale],
  [/^"(.*)" would be skewed under "(.*)", /, words.skewed],
  [
    /^managed by tables in takten\.json; edit (.+) to rename$/,
    (schemaFile = "") => formatOwnedFile({ kind: "tables", schemaFile }).reason,
  ],
  [
    /^managed by i18n in takten\.json; edit takten\.json to rename$/,
    () => formatOwnedFile({ kind: "i18n", configFile: "takten.json" }).reason,
  ],
  [
    /^target override for "(.*)" in takten\.json$/,
    (target = "") =>
      formatOwnedFile({ kind: "override", target, configFile: "takten.json" }).reason,
  ],
  [
    /^referenced by compliance alias for "(.*)" in takten\.json; edit takten\.json to rename$/,
    (target = "") =>
      formatOwnedFile({ kind: "compliance-alias", target, configFile: "takten.json" }).reason,
  ],
  [
    /^entry of code subpackage "(.*)" in takten\.json; edit takten\.json to rename$/,
    (subpackage = "") =>
      formatOwnedFile({ kind: "subpackage-entry", subpackage, configFile: "takten.json" }).reason,
  ],
  [
    /^it is made from (.+) and has its name from there$/,
    (source = "") => formatOwnedFile({ kind: "generated-from", source, tool: "aseprite" }).reason,
  ],
  [
    /^it is imported from (.+) and has its name from there$/,
    (source = "") => formatOwnedFile({ kind: "generated-from", source, tool: "maps" }).reason,
  ],
  [
    /^the pictures and clips made from it have its name$/,
    () => formatOwnedFile({ kind: "source-of-generated", tool: "aseprite" }).reason,
  ],
  [
    /^the documents imported from it have its name$/,
    () => formatOwnedFile({ kind: "source-of-generated", tool: "maps" }).reason,
  ],
  [
    /^a map in (.+) names this image; choose another one there first$/,
    (folder = "") => formatOwnedFile({ kind: "referenced-by-map", folder }).reason,
  ],
];

/** Why a value cannot be used. What is not known here stays as it is: it still helps more than nothing. */
export function issueReason({ message }: Pick<DocumentIssue, "message">): string {
  for (const [pattern, text] of REASONS) {
    const found = pattern.exec(message);
    if (found) return text(...found.slice(1));
  }
  return message;
}

/** Where it is, in the words of the interface: `scenes/cellar · barrel-3 · Sprite · Texture`. */
export function issuePlace(editor: EditorService, issue: DocumentIssue): string {
  const { file } = issue;
  const { registry, connection, extensions } = editor;
  if (connection.state.data.has(file)) {
    const keys = keysOf(issue.path);
    const kind = extensions.state.dataFiles.find(({ suffix }) => file.endsWith(suffix));
    const name = keys.length > 0 ? (kind?.valueName?.(keys).title ?? keys.join(" · ")) : null;
    return [shortName(file), name].filter(Boolean).join(" · ");
  }
  const { entity, component, field } = problemPlace(issue);
  return [
    shortName(file),
    editor.nameOf(file, entity),
    component && componentName(registry, component),
    component && field && fieldName(registry, component, field),
  ]
    .filter(Boolean)
    .join(" · ");
}

/** For a notice, which has no room for all of them. */
export function issueLines(editor: EditorService, issues: readonly DocumentIssue[]): string {
  const lines = issues
    .slice(0, 3)
    .map((issue) => `${issuePlace(editor, issue)}: ${issueReason(issue)}`);
  return [...lines, ...(issues.length > 3 ? [`+${issues.length - 3}`] : [])].join("\n");
}
