import type { ChangedFile } from "@/bindings";

export type Area = "api" | "schema" | "candidate" | "config";
export type Finding = {
  area: Area;
  label: string;
  line: number;
  change: "added" | "modified" | "deleted";
  file: ChangedFile;
};
type Item = Pick<Finding, "area" | "label" | "line"> & { value: string };
const configFile =
  /(?:^|\/)(?:(?:application|bootstrap)(?:-[^/]*)?\.(?:ya?ml|properties)|[^/]+\.properties|pom\.xml)$/i;

export const scannable = (path: string) => /\.(?:java|sql|xml)$/i.test(path) || configFile.test(path);
const normalized = (s: string) => s.replace(/\s+/g, " ").trim();
function lineIndex(text: string) {
  const offsets = [0];
  for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) offsets.push(i + 1);
  return (pos: number) => {
    let lo = 0,
      hi = offsets.length;
    while (lo + 1 < hi) {
      const mid = (lo + hi) >>> 1;
      if (offsets[mid]! <= pos) lo = mid;
      else hi = mid;
    }
    return lo;
  };
}
const quoted = (s: string) => [...s.matchAll(/"([^"]*)"/g)].map((m) => m[1]!);
function paths(args: string) {
  const attr = /(?:^|,)\s*(?:(?:path|value)\s*=\s*)?(\{[^}]*\}|"[^"]*")/.exec(args);
  return attr ? quoted(attr[1]!) : [""];
}

function java(text: string, add: (area: Area, label: string, offset: number, value: string) => void) {
  const src = text.replace(/"(?:\\.|[^"\\])*"|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (s) =>
    s.startsWith("/") ? s.replace(/[^\n]/g, " ") : s,
  );
  const type = /\b(?:class|interface|record)\s+(\w+)/.exec(src);
  if (!type) return;
  const header = src.slice(0, type.index);
  const prefix = paths(/@RequestMapping\s*\(([^)]*)\)/.exec(header)?.[1] ?? "");
  const mapping = /@(Get|Post|Put|Delete|Patch|Request)Mapping\b(?:\s*\(((?:[^()"]|"(?:\\.|[^"\\])*")*)\))?/g;
  for (const match of src.matchAll(mapping)) {
    if (match.index < type.index) continue;
    const args = match[2] ?? "";
    const rest = src.slice(match.index + match[0].length, match.index + 4096);
    const signature = rest.split(/[;{]/, 1)[0]!;
    if (!signature.includes("(")) continue;
    const verbs =
      match[1] === "Request"
        ? [...args.matchAll(/RequestMethod\.(\w+)/g)].map((m) => m[1]!)
        : [match[1]!.toUpperCase()];
    for (const verb of verbs.length ? verbs : ["ANY"])
      for (const base of prefix)
        for (const suffix of paths(args)) {
          const url = ("/" + base + "/" + suffix).replace(/\/+/g, "/").replace(/\/$/, "") || "/";
          add("api", verb + " " + url, match.index, normalized(match[0] + signature));
        }
  }
  if (!/@(?:TableName|Table|Entity)\b/.test(header) && !/@(?:Column|TableField|TableId)\b/.test(src)) return;
  const table = /@(?:TableName|Table)\s*\(\s*(?:(?:value|name)\s*=\s*)?"([^"]+)"/.exec(header)?.[1] ?? type[1]!;
  for (const field of src.matchAll(
    /((?:@\w+(?:\s*\([^)]*\))?\s*)*)(?:private|protected|public)\s+([\w.$<>,?[\] ]+?)\s+(\w+)\s*(?:=[^;]*)?;/g,
  )) {
    if (/\b(?:static|transient)\b|@Transient\b|exist\s*=\s*false/.test(field[0])) continue;
    const column =
      /@(?:TableField|Column|TableId)\s*\(\s*(?:(?:name|value)\s*=\s*)?"([^"]+)"/.exec(field[1]!)?.[1] ?? field[3]!;
    add("candidate", table + "." + column, field.index, normalized(field[1] + field[2]!));
  }
}

function sql(text: string, add: (area: Area, label: string, offset: number, value: string) => void) {
  const src = text.replace(/'(?:''|[^'])*'|--[^\n]*|\/\*[\s\S]*?\*\//g, (s) => s.replace(/[^\n]/g, " "));
  for (const m of src.matchAll(
    /\b(ALTER|CREATE|DROP)\s+TABLE\s+(?:IF\s+(?:NOT\s+)?EXISTS\s+)?([\w."$\x60[\]]+)\s*([^;]*)/gi,
  )) {
    const table = m[2]!.replace(/["\x60[\]]/g, "");
    const operation = m[1]!.toUpperCase();
    const body = m[3]!;
    if (operation === "DROP") add("schema", "DROP TABLE " + table, m.index, normalized(m[0]));
    else {
      const create = operation === "CREATE";
      if (create) add("schema", "CREATE TABLE " + table, m.index, table);
      let found = false;
      const clauses = (create ? body.slice(body.indexOf("(") + 1, body.lastIndexOf(")")) : body).split(/,(?![^()]*\))/);
      for (const clause of clauses) {
        const column =
          /^\s*(?:(ADD|MODIFY|CHANGE|DROP|ALTER|RENAME)\s+(?:COLUMN\s+)?(?:IF\s+(?:NOT\s+)?EXISTS\s+)?)?["\x60[]?([\w$]+)/i.exec(
            clause,
          );
        if (
          !column ||
          (!create && !column[1]) ||
          /^(?:primary|unique|constraint|index|foreign|check|key|if)$/i.test(column[2]!)
        )
          continue;
        const op = column[1]?.toUpperCase() ?? "ADD";
        add("schema", op + " " + table + "." + column[2], m.index, normalized(clause));
        found = true;
      }
      if (!create && !found) add("schema", "ALTER TABLE " + table, m.index, normalized(body));
    }
  }
}

function items(path: string, text: string) {
  const values = new Map<string, Item>();
  const lineAt = lineIndex(text);
  const add = (area: Area, label: string, offset: number, value: string) => {
    const key = area + " " + label;
    const prior = values.get(key);
    if (prior) prior.value += "\n" + value;
    else values.set(key, { area, label, line: lineAt(offset), value });
  };
  if (/\.java$/i.test(path)) java(text, add);
  else if (/\.sql$/i.test(path)) sql(text, add);
  else if (/\.xml$/i.test(path)) {
    const xml = text.replace(/<!--[\s\S]*?-->/g, (s) => s.replace(/[^\n]/g, " "));
    if (/<mapper\b/.test(xml)) {
      for (const m of xml.matchAll(
        /<(?:id|result|association|collection)\b[^>]*\bcolumn\s*=\s*["']([\w.]+)["'][^>]*>/gi,
      ))
        add("candidate", m[1]!, m.index, normalized(m[0]));
      for (const m of xml.matchAll(
        /<(select|update|insert|delete|sql)\b[^>]*\bid=["']([^"']+)["'][^>]*>[\s\S]*?<\/\1>/gi,
      ))
        add("candidate", m[1] + " " + m[2], m.index, normalized(m[0]));
    }
    for (const m of xml.matchAll(
      /<(createTable|dropTable|addColumn|dropColumn|modifyDataType|renameColumn)\b[^>]*\btableName=["']([^"']+)["'][^>]*>/gi,
    )) {
      const block = m[0].endsWith("/>") ? m[0] : xml.slice(m.index, xml.indexOf("</" + m[1] + ">", m.index));
      const fields = [
        ...block.matchAll(/(?:\bcolumnName|\boldColumnName|\bnewColumnName|<column\s+name)=["']([^"']+)["']/g),
      ].map((c) => c[1]);
      add("schema", [m[1], m[2], ...fields].join(" "), m.index, normalized(block));
    }
    if (configFile.test(path))
      for (const m of xml.matchAll(/<dependency>[\s\S]*?<\/dependency>/g)) {
        const id = /<artifactId>([^<]+)</.exec(m[0])?.[1];
        if (id) add("config", id, m.index, normalized(m[0]));
      }
  } else if (configFile.test(path)) {
    const stack: { indent: number; key: string }[] = [];
    for (const m of text.matchAll(/^([ \t]*)([\w.-]+)\s*[:=][ \t]*(.*)$/gm)) {
      const indent = m[1]!.length;
      while (stack.length && stack[stack.length - 1]!.indent >= indent) stack.pop();
      if (!m[3] && !path.endsWith(".properties")) stack.push({ indent, key: m[2]! });
      else add("config", [...stack.map((s) => s.key), m[2]].join("."), m.index, m[3]!);
    }
  }
  return values;
}

/** Compare declarations, not changed lines: moving a method or editing its body keeps its API. */
export function scanChanges(file: ChangedFile, before: string, after: string): Finding[] {
  const old = items(file.oldPath ?? file.path, before),
    next = items(file.path, after);
  const result: Finding[] = [];
  for (const key of new Set([...old.keys(), ...next.keys()])) {
    const a = old.get(key),
      b = next.get(key);
    if (a?.value === b?.value) continue;
    const { area, label, line } = (b ?? a)!;
    result.push({ area, label, line, file, change: !a ? "added" : !b ? "deleted" : "modified" });
  }
  return result;
}
