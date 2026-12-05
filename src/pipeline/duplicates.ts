/**
 * Possible-duplicate detection, free: no model call, only text already in Papra.
 *
 * Text similarity alone cannot tell a copy from the next month's payslip
 * (consecutive payslips share 75-90% of their word triples), so a document is
 * compared only with documents named like it: the same party, type, holder
 * and detail, give or take `_signed` and a `_2`-style clash number. The name
 * already carries the period of a periodic document (`_2024`, `_2026-03`), so
 * what is left is two copies of the same thing.
 */

import { splitExtension } from "#~/pipeline/naming.ts";

/** Share of word triples two texts must have in common to be reported. */
export const DUPLICATE_SIMILARITY = 0.7;

const withoutSigned = (stem: string) => stem.replace(/_signed$/, "");

/** A name without its extension and `_signed` marker: what a new document's proposed name is compared as. */
export function nameStem(name: string): string {
  return withoutSigned(name.slice(0, name.length - splitExtension(name).length).toLowerCase());
}

/**
 * The stems an existing document's name may stand for: as is, or with a clash
 * number taken off. Only one or two digits count as a clash number, so a year
 * (`_2024`) or an invoice number in the detail is never mistaken for one.
 */
export function existingStems(name: string): Set<string> {
  const plain = name.slice(0, name.length - splitExtension(name).length).toLowerCase();
  return new Set([withoutSigned(plain), withoutSigned(plain.replace(/_\d{1,2}$/, ""))]);
}

function wordTriples(text: string): Set<string> {
  const words = text.toLowerCase().match(/[a-z0-9]{2,}/g) ?? [];
  const triples = new Set<string>();
  for (let i = 0; i + 2 < words.length; i++)
    triples.add(`${words[i]} ${words[i + 1]} ${words[i + 2]}`);
  return triples;
}

/** Jaccard similarity of the two texts' word triples; 0 for texts too short to judge (OCR of a photo). */
export function similarity(a: string, b: string): number {
  const left = wordTriples(a);
  const right = wordTriples(b);
  if (left.size < 20 || right.size < 20) return 0;
  let shared = 0;
  for (const triple of left) if (right.has(triple)) shared++;
  return shared / (left.size + right.size - shared);
}

/** Names of other documents that look like copies of this one; `name` is its proposed name before any clash number. */
export function findDuplicates(
  doc: { id: string; content: string },
  name: string,
  others: { id: string; name: string; content: string }[],
): string[] {
  const stem = nameStem(name);
  return others
    .filter((other) => other.id !== doc.id && existingStems(other.name).has(stem))
    .filter((other) => similarity(doc.content, other.content) >= DUPLICATE_SIMILARITY)
    .map((other) => other.name);
}
