/**
 * Filename composition.
 *
 * The model never returns a filename. It returns four *fields* and this module
 * composes them, which is what makes path separators, `..` traversal and
 * 300-character names structurally impossible rather than merely discouraged.
 */

import type { Config } from "#~/config/index.ts";

export interface NameFields {
  date: string;
  party: string;
  doctype: string;
  detail: string;
  /** Whose identity or personal document it is: a first name, empty for everything else. */
  holder: string;
  /** A flag, written as the word "signed" when true and dropped when false. */
  signed: boolean;
}

export const NAME_FIELDS: (keyof NameFields)[] = [
  "date",
  "party",
  "doctype",
  "detail",
  "holder",
  "signed",
];

/** Lowercase, strip accents to ASCII, collapse everything else to single hyphens. */
export function slugify(value: unknown): string {
  return String(value ?? "")
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^A-Za-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .toLowerCase();
}

export function splitExtension(filename: string): string {
  const match = /(\.[A-Za-z0-9]{1,8})$/.exec(filename ?? "");
  return match ? match[1] : "";
}

export function composeName(
  config: Config,
  fields: Partial<NameFields>,
  extension: string,
): string | null {
  const parts: Record<string, string> = {};
  for (const key of NAME_FIELDS) {
    const raw = key === "signed" ? (fields.signed === true ? "signed" : "") : (fields[key] ?? "");
    parts[key] = config.renaming.slugifyFields ? slugify(raw) : String(raw);
  }

  let name = config.renaming.template;
  for (const key of NAME_FIELDS) name = name.replaceAll(`{${key}}`, parts[key]);

  // Collapse the separators an empty field leaves behind, e.g. a missing {detail}.
  name = name.replace(/[_-]{2,}/g, "_").replace(/^[_-]+|[_-]+$/g, "");
  name = name.slice(0, Math.trunc(config.renaming.maxLength)).replace(/^[_-]+|[_-]+$/g, "");
  if (!name) return null;
  return extension ? `${name}${extension}` : name;
}

/**
 * `name` itself, or the first of `name_2`, `name_3`, ... that `taken` does not
 * report. Two documents with one name cannot be told apart in Papra's list, so
 * the newcomer gets a number, still within `maxLength` (extension excluded).
 */
export function uniqueName(
  name: string,
  taken: (candidate: string) => boolean,
  maxLength: number,
): string {
  if (!taken(name)) return name;
  const extension = splitExtension(name);
  const base = name.slice(0, name.length - extension.length);
  for (let n = 2; ; n++) {
    const suffix = `_${n}`;
    const stem = base.slice(0, Math.trunc(maxLength) - suffix.length).replace(/[_-]+$/, "");
    const candidate = `${stem}${suffix}${extension}`;
    if (!taken(candidate)) return candidate;
  }
}
