/**
 * Stage 1: tags and filename fields in a single model call.
 *
 * One call rather than two, so the tags and the name always describe the same
 * reading of the document — and so the common case (a document that is not
 * travel) costs exactly one call, start to finish.
 */

import type { Config } from "#~/config/index.ts";
import type { Tag } from "#~/papra/index.ts";
import { NAME_FIELDS } from "#~/pipeline/naming.ts";

export interface CatalogueAnswer {
  tags: string[];
  country: string;
  date: string;
  party: string;
  doctype: string;
  detail: string;
  holder: string;
  signed: boolean;
  generic: boolean;
}

/**
 * When new tags are not allowed, the vocabulary goes into the schema as an
 * `enum`. Constraining the decoder is far stronger than asking politely in the
 * prompt: with a loose vocabulary a model invents per-document facts as tags
 * ("Real Estate Price: EUR 295,000").
 */
export function catalogueSchema(tagNames: string[], allowNew: boolean): object {
  const tagItems =
    !allowNew && tagNames.length > 0 ? { type: "string", enum: tagNames } : { type: "string" };
  return {
    type: "object",
    properties: {
      tags: { type: "array", items: tagItems },
      date: { type: "string" },
      party: { type: "string" },
      doctype: { type: "string" },
      detail: { type: "string" },
      holder: { type: "string" },
      signed: { type: "boolean" },
      generic: { type: "boolean" },
      country: { type: "string" },
    },
    required: ["tags", "country", "generic", ...NAME_FIELDS],
    additionalProperties: false,
  };
}

export function cataloguePrompt(
  config: Config,
  tags: Tag[],
  today: string = new Date().toISOString().slice(0, 10),
): string {
  const vocabulary = tags.map((tag) =>
    tag.description ? `- ${tag.name}: ${tag.description}` : `- ${tag.name}`,
  );
  return [
    "You catalogue documents for a personal archive. You are given a document's " +
      "OCR text and must return both its tags and the fields used to build its " +
      "filename, in one answer, so the two always agree.",
    "",
    "The document name you are given is usually the path it was uploaded from " +
      "(a folder like Family_<person> or Companies_<employer>), which often says " +
      "whose document it is or which employer it belongs to. Use it, but when it " +
      "disagrees with the text, the text wins: a file can be in the wrong folder.",
    "",
    "Available tags:",
    ...vocabulary,
    "",
    "TAGS",
    `- Choose at most ${config.tagging.maxTags}. Apply a tag only when you are ` +
      "CERTAIN it fits: the document clearly matches the tag's description, " +
      "not just its name. If you are not sure a tag applies, leave it out.",
    "- An empty list is a perfectly good answer. Returning no tags is always " +
      "better than returning a doubtful one — a missing tag is easy to add by " +
      "hand, a wrong tag pollutes searches silently.",
    config.tagging.allowNewTags
      ? "- You may propose a new tag only when nothing existing fits."
      : "- Only choose from the tags listed above. Do not invent new tags.",
    "- Tag what the document IS, not everything it mentions in passing.",
    "- A tag description may ask for a companion tag (e.g. the trip's " +
      "destination country). Follow that only when a matching tag is in the " +
      "list above; when none matches, omit it — never substitute a " +
      "similar-looking tag for a different place, person or thing.",
    "",
    "FILENAME FIELDS",
    "These fields are joined into one filename, so keep each one short — the " +
      "whole name should stay well under 80 characters.",
    "- date: the date the document was ISSUED, written or emitted, as " +
      "YYYY-MM-DD. Not other dates it mentions: not travel dates, due dates, " +
      "billing periods, expiry dates or future events — a boarding pass issued " +
      "in March for a July flight is dated March, and an identity document " +
      "(ID card, passport, driving licence, permit) is dated the day it was " +
      "issued or released, never the day it expires or stops being valid — " +
      "if the only date on it is an expiry, the document is undated. " +
      "Numeric dates on Italian and other European documents are DD/MM/YYYY. " +
      "Use YYYY-MM or YYYY if that is all the " +
      "document supports. Empty string if genuinely undated. Never today's date.",
    `- Today is ${today}. Use it only to resolve ambiguous or relative dates: ` +
      "it is the day the document is being processed, not the day it was " +
      "issued, so it is never the document's date.",
    "- party: the organisation or person the document is with — the issuer, " +
      "supplier, airline, bank or authority. One or two words: 'enel' not " +
      "'Enel Energia S.p.A.'. Empty if there is none.",
    "- doctype: what kind of document it is, 2-3 words max, lowercase, in " +
      "Italian if the document is Italian: 'bolletta luce', 'busta paga', " +
      "'carta imbarco', 'contratto affitto'.",
    "- detail: ONE short distinguishing detail, 3 words max, only when it helps " +
      "tell near-identical documents apart (a route like 'mxp-tfu', a billing " +
      "period, an invoice number). Empty string when nothing adds value — most " +
      "documents need none.",
    "- For recurring periodic documents (payslips, monthly bills, bank " +
      "statements), detail is ALWAYS the period it covers, written as numbers: " +
      "YYYY-MM for a monthly document, YYYY for an annual one. Never month " +
      "names, never a bare month without the year.",
    "- For a medical prescription (ricetta, impegnativa), doctype is 'ricetta' " +
      "and detail is ALWAYS what it prescribes, the visit, exam or medicine: " +
      "'visita neurologica', 'rx torace', 'amoxicillina'. If it prescribes " +
      "several, use the first. Party is 'ssn' for any national or regional " +
      "health service prescription (SSN, SSR, Regione Lombardia).",
    "- For a medical report or result (referto: lab results, imaging, visit " +
      "report), doctype is 'referto' and detail is ALWAYS the exam or visit it " +
      "reports: 'esami sangue', 'rx torace', 'visita gastroenterologica'. Party " +
      "is the clinic, lab or hospital, one or two words.",
    "- holder: ONLY for identity and personal documents (ID card, passport, " +
      "driving licence, health card, residence permit, tax code card, birth, " +
      "residence or marriage certificate, a signature specimen): the holder's " +
      "first given name, lowercase, one word: 'mirela', 'andrei'. When the side " +
      "shown carries no name, take it from the upload path or the person tag you " +
      "chose. Empty string for every other document, and when unknown.",
    "- For an identity document or card, detail is ALWAYS the sides the file " +
      "shows: 'fronte', 'retro' or 'fronte retro'.",
    "- signed: true ONLY when this copy has actually been signed: a digital " +
      "signature block ('firmato digitalmente', 'digitally signed by'), a " +
      "'File check' line saying the PDF carries an embedded digital signature, a " +
      "signature the OCR picked up after a signature line, a 'firmato' stamp, or " +
      "an upload path that marks it as the signed copy ('firmato', 'firmati', " +
      "'signed'). Only for documents where signing matters: contracts, forms, " +
      "declarations, consents, agreements, letters. false for blank or unsigned " +
      "forms and templates, and ALWAYS false for identity documents, invoices, " +
      "receipts, statements, payslips, bills and tickets. Most documents are false.",
    "",
    "GENERIC",
    "- generic: true when the document is a generic leaflet with none of the " +
      "owner's personal data: terms and conditions, privacy notice, information " +
      "sheet (foglio informativo), price list, brochure, product guide, or a " +
      "blank form or template. false as soon as it names a person or carries " +
      "their data: a filled form, a signed copy, a contract with their name, " +
      "anything addressed to them. When unsure, false.",
    "",
    "COUNTRY",
    "- country: the single country the document belongs to — where it was " +
      "issued or the country it concerns. Lowercase English name: 'italy', " +
      "'romania', 'china'. Empty string when no single country is clear.",
    "",
    "Return facts from the document only. Never guess a date or a party.",
  ].join("\n");
}
