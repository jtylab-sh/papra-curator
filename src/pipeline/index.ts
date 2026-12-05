/**
 * The pipeline: one document in, tags + a proposed name out, and for travel
 * documents only, flights into AirTrail.
 *
 *     document  ->  [tag + rename]  one model call
 *                        |
 *      tags include a flights tag?  ->  [flights]  second call  ->  AirTrail
 *
 * `reconcile` never runs on its own: a sweep costs one model call per document
 * that is not already recorded done, so it happens only when asked for.
 */

import type { Config, Stage } from "#~/config/index.ts";
import { catalogueSchema, cataloguePrompt, type CatalogueAnswer } from "#~/pipeline/catalogue.ts";
import { handleFlights } from "#~/flights/index.ts";
import { findDuplicates } from "#~/pipeline/duplicates.ts";
import { composeName, splitExtension, uniqueName, NAME_FIELDS } from "#~/pipeline/naming.ts";
import type { Document } from "#~/papra/index.ts";
import type { Ports } from "#~/ports/index.ts";
import type { State } from "#~/state/index.ts";

/** Applied when the model finds nothing and the document has no tags at all — see below. */
export const UNTAGGED = "untagged";

export interface RunOptions {
  dryRun?: boolean;
  force?: boolean;
  /** Suppress the per-document push; sweeps set this and send one summary instead. */
  quiet?: boolean;
}

export interface CatalogueResult {
  applied: string[];
  /** Tags this service applied on an earlier run and took off because it no longer chose them. */
  removed: string[];
  proposed: string | null;
  /** Country filed into the configured custom property, or null when none was written. */
  country: string | null;
  /** Issue date written into Papra's document date field, or null when none was. */
  date: string | null;
  /** True when the rename was actually sent to Papra, not proposed or dry-run. */
  renamed: boolean;
  /** Names of documents this one looks like a copy of. */
  duplicates: string[];
}

/**
 * The `[tagging] implies` and `excludes` rules, in code because the model
 * follows "apply together with" in a tag description only most of the time.
 * Drops what a present tag excludes, then adds what the remaining tags imply
 * (one level: no rule chains). Tags already on the document count as present
 * but are never removed here.
 */
export function applyTagRules(config: Config, chosen: string[], already: Set<string>): string[] {
  const { implies, excludes } = config.tagging;
  const present = new Set([...already, ...chosen]);
  const blocked = new Set([...present].flatMap((tag) => excludes[tag] ?? []));
  const result = chosen.filter((tag) => !blocked.has(tag));
  for (const tag of [...result, ...already].filter((tag) => !blocked.has(tag))) {
    for (const implied of implies[tag] ?? []) {
      if (!blocked.has(implied) && !result.includes(implied)) result.push(implied);
    }
  }
  return result;
}

export async function runTaggingAndRename(
  config: Config,
  state: State,
  ports: Ports,
  doc: Document,
  options: RunOptions,
): Promise<CatalogueResult> {
  const dryRun = options.dryRun ?? false;
  const tags = ports.listTags();
  const idByName = new Map(tags.map((tag) => [tag.name, tag.id]));

  // The markers are applied by code below, never offered to the model: in the
  // vocabulary "untagged" would invite a lazy answer for weak documents, and
  // the generic tag is decided by its own yes/no field.
  const markers = new Set([UNTAGGED, config.tagging.genericTag]);
  const vocabulary = tags.filter((tag) => !markers.has(tag.name));

  // A digital signature lives in the file, not in the OCR text: say so.
  const fileCheck = ports.digitallySigned(doc.id)
    ? "File check: the PDF carries an embedded digital signature.\n"
    : "";
  const answer: CatalogueAnswer = await ports.askModel(
    "catalogue",
    cataloguePrompt(config, vocabulary),
    `Document name: ${doc.originalName || doc.name}\n${fileCheck}\n${doc.content.slice(0, config.papra.contentLimit)}`,
    catalogueSchema(
      vocabulary.map((tag) => tag.name),
      config.tagging.allowNewTags,
    ),
  );

  const applied: string[] = [];
  const removed: string[] = [];
  if (config.tagging.enabled) {
    const already = new Set(ports.documentTags(doc.id));
    const chosen = applyTagRules(
      config,
      [...new Set(answer?.tags ?? [])].slice(0, config.tagging.maxTags),
      already,
    );
    if (answer?.generic === true && config.tagging.genericTag)
      chosen.push(config.tagging.genericTag);
    // A run replaces this service's own tags: whatever it applied last time and
    // no longer chooses comes off. Tags it never applied (added by hand, or by
    // an older tagger) are not its to remove.
    const previous = await state.stageRow(doc.id, "tagging");
    const owned = new Set((previous?.result as { tags?: string[] } | null)?.tags ?? []);

    for (const tagName of chosen) {
      if (already.has(tagName)) {
        applied.push(tagName);
        continue;
      }
      let tagId = idByName.get(tagName);
      if (tagId === undefined) {
        // The model ignored the enum. Drop the tag rather than create it —
        // an unconstrained vocabulary is how per-document facts become tags.
        if (!config.tagging.allowNewTags) continue;
        if (dryRun) {
          applied.push(tagName);
          continue;
        }
        const created = await ports.createTag(tagName);
        if (!created) continue;
        tagId = created;
      }
      if (!dryRun) await ports.applyTag(doc.id, tagId);
      applied.push(tagName);
    }
    if (applied.length === 0 && [...already].every((tagName) => owned.has(tagName))) {
      // Nothing fit and nobody tagged it by hand: mark it, so documents the
      // model could not place are findable instead of looking untouched.
      // The tag is created on first use (needs the tags:create permission);
      // failing to mark must not park the document, so errors only log.
      try {
        const untaggedId =
          idByName.get(UNTAGGED) ?? (dryRun ? null : await ports.createTag(UNTAGGED));
        if (!dryRun && untaggedId && !already.has(UNTAGGED)) {
          await ports.applyTag(doc.id, untaggedId);
        }
        if (untaggedId || dryRun) applied.push(UNTAGGED);
      } catch (error) {
        ports.log(
          `  ${doc.name.slice(0, 50)}: could not apply ${UNTAGGED}: ${(error as Error).message}`,
        );
      }
    }
    for (const tagName of owned) {
      const tagId = idByName.get(tagName);
      if (applied.includes(tagName) || !already.has(tagName) || tagId === undefined) continue;
      if (!dryRun) await ports.removeTag(doc.id, tagId);
      removed.push(tagName);
    }
    await state.setStage(doc.id, "tagging", "done", config.tagging.promptVersion, {
      result: { tags: applied },
      dryRun,
    });
  }

  // The same catalogue answer also names the document's country; file it into
  // a custom property when one is configured — same model call, no extra cost.
  const country = String(answer?.country ?? "")
    .trim()
    .toLowerCase();
  let filedCountry: string | null = null;
  if (config.tagging.countryProperty && country && !dryRun) {
    await setDocumentProperty(ports, config.tagging.countryProperty, doc.id, country);
    filedCountry = country;
  }

  // The issue date goes into Papra's native document date field, which its UI
  // shows and sorts by. Only a full date is written: Papra stores a timestamp,
  // so a bare year or month would fabricate a precision the document lacks.
  // A shape check alone is not enough: the model has produced days that do not
  // exist (a Nov 31), which Papra rejects with a 400 that fails the whole stage.
  const answerDate = String(answer?.date ?? "").trim();
  // A future day is never an issue date either — despite the prompt, the model
  // keeps filing expiry dates it finds on identity cards (MRZ lines especially).
  const parsedDate = new Date(answerDate);
  const isRealDate =
    /^\d{4}-\d{2}-\d{2}$/.test(answerDate) &&
    !Number.isNaN(parsedDate.getTime()) &&
    parsedDate.toISOString().slice(0, 10) === answerDate &&
    answerDate <= new Date().toISOString().slice(0, 10);
  let filedDate: string | null = null;
  if (config.tagging.setDocumentDate && isRealDate && !dryRun) {
    await ports.setDocumentDate(doc.id, answerDate);
    filedDate = answerDate;
  }

  let proposed: string | null = null;
  let composed: string | null = null;
  let renamed = false;
  if (config.renaming.enabled) {
    const fields = Object.fromEntries(
      NAME_FIELDS.map((key) => [key, (answer as any)?.[key] ?? ""]),
    );
    composed = composeName(config, fields, splitExtension(doc.originalName || doc.name));
    proposed = composed;
    if (composed) {
      proposed = uniqueName(
        composed,
        (name) => ports.nameTaken(name, doc.id),
        config.renaming.maxLength,
      );
    }

    const renameDry = dryRun || config.renaming.dryRun;
    renamed = Boolean(proposed && proposed !== doc.name && !renameDry);
    if (renamed) {
      await ports.renameDocument(doc.id, proposed!);
      await setDocumentProperty(
        ports,
        config.renaming.originalNameProperty,
        doc.id,
        doc.originalName || doc.name,
      );
    }
    // Recorded even when skipped, and the proposal is stored: `--apply-renames`
    // can then write these through later with no further model call.
    await state.setStage(
      doc.id,
      "renaming",
      renameDry ? "skipped" : "done",
      config.renaming.promptVersion,
      {
        result: { from: doc.name, to: proposed, applied: !renameDry },
        dryRun,
      },
    );
  }

  // Free: compares text already in Papra, and only with same-stem names.
  const duplicates = config.notify.onDuplicate
    ? findDuplicates(doc, composed ?? doc.name, ports.allDocuments())
    : [];

  return {
    applied,
    removed,
    proposed,
    renamed,
    country: filedCountry,
    date: filedDate,
    duplicates,
  };
}

/**
 * Write a value into a named Papra custom property, creating the property
 * definition on first use. Used for the preserved original filename and the
 * document's country — a custom property shows in Papra's UI where internal
 * columns do not.
 */
async function setDocumentProperty(
  ports: Ports,
  propertyName: string,
  docId: string,
  value: string,
): Promise<void> {
  if (!propertyName || !value) return;
  const propertyId =
    ports.customPropertyId(propertyName) ?? (await ports.createCustomProperty(propertyName));
  if (!propertyId) return;
  await ports.setCustomProperty(docId, propertyId, value);
}

export interface ProcessResult {
  /** True when the document needed work (a model call was made or attempted) — what `--limit` counts. */
  worked: boolean;
  tags: string[];
  renamed: boolean;
  proposed: string | null;
  flights: number;
  errors: number;
}

export async function processDocument(
  config: Config,
  state: State,
  ports: Ports,
  docId: string,
  doc: Document | null,
  options: RunOptions = {},
): Promise<ProcessResult> {
  const dryRun = options.dryRun ?? false;
  const force = options.force ?? false;
  const quiet = options.quiet ?? false;
  const result: ProcessResult = {
    worked: false,
    tags: [],
    renamed: false,
    proposed: null,
    flights: 0,
    errors: 0,
  };

  if (doc === null) {
    ports.log(`  ${docId}: not found or deleted`);
    return result;
  }
  if (!config.model.spend) {
    // Skipped, not failed: recording an error here would burn one of the
    // document's `max_attempts` for every delivery received while spending is
    // off, and park it for good before it was ever tried.
    ports.log(`  ${doc.name.slice(0, 50)}: [model] spend is false, leaving untouched`);
    return result;
  }
  if (!doc.content.trim()) {
    // Nothing recorded: the model only ever reads the extracted text, so there
    // is nothing to classify. If Papra extracts text later, its
    // document:updated webhook processes the document then.
    ports.log(`  ${doc.name.slice(0, 50)}: no extracted content, skipping`);
    return result;
  }
  if (!dryRun && (await state.recordDocument(doc.id, doc.content, doc.originalName))) {
    ports.log(`  ${doc.name.slice(0, 50)}: content changed since last run, stages re-queued`);
  }

  const maxAttempts = config.model.maxAttempts;
  const catalogueStages: Stage[] = [];
  if (config.tagging.enabled) catalogueStages.push("tagging");
  if (config.renaming.enabled) catalogueStages.push("renaming");
  const staleStages = await Promise.all(
    catalogueStages.map((stage) =>
      state.stageNeedsRun(doc.id, stage, config[stage].promptVersion, maxAttempts),
    ),
  );
  const needsCatalogue = force || staleStages.some(Boolean);
  result.worked = needsCatalogue;

  // At most ONE push per document, assembled from everything done to it; the
  // on_* switches choose which lines appear in it, not separate messages.
  const lines: string[] = [];
  // Tapping the push opens the document, e.g. in the Papra Android app.
  const click = config.notify.clickUrl
    ? config.notify.clickUrl.replaceAll("{id}", doc.id)
    : undefined;

  let applied = ports.documentTags(doc.id);
  if (needsCatalogue) {
    try {
      const catalogue = await runTaggingAndRename(config, state, ports, doc, options);
      applied = catalogue.applied;
      result.tags = catalogue.applied;
      result.renamed = catalogue.renamed;
      result.proposed = catalogue.proposed;
      ports.log(
        `  ${doc.name.slice(0, 44).padEnd(46)} tags=${applied.join(",") || "-"}` +
          (catalogue.removed.length ? `  removed=${catalogue.removed.join(",")}` : "") +
          `  name=${catalogue.proposed ?? "-"}`,
      );
      if (config.notify.onTagged && applied.length > 0) lines.push(`tags: ${applied.join(", ")}`);
      if (config.notify.onTagged && catalogue.removed.length > 0) {
        lines.push(`removed: ${catalogue.removed.join(", ")}`);
      }
      if (config.notify.onTagged && catalogue.country) lines.push(`country: ${catalogue.country}`);
      if (config.notify.onTagged && catalogue.date) lines.push(`date: ${catalogue.date}`);
      if (config.notify.onRenamed && catalogue.renamed) {
        lines.push(`renamed: ${doc.name} -> ${catalogue.proposed}`);
      }
      if (catalogue.duplicates.length > 0) {
        ports.log(`    possible duplicate of: ${catalogue.duplicates.join(", ")}`);
        lines.push(`possible duplicate of: ${catalogue.duplicates.join(", ")}`);
      }
    } catch (error) {
      const message = String((error as Error).message ?? error).slice(0, 400);
      for (const stage of catalogueStages) {
        await state.setStage(doc.id, stage, "error", config[stage].promptVersion, {
          error: message,
          dryRun,
        });
      }
      ports.log(`  ! ${doc.name.slice(0, 44)}: catalogue failed: ${message}`);
      result.errors += 1;
      if (config.notify.onError) {
        await ports.notify(
          "papra-curator error",
          `${doc.name}: tagging/renaming failed: ${message}`,
          "high",
          click,
        );
      }
      return result;
    }
  }

  // Second model call only for documents the tags say are travel. This gate is
  // the cost control: everything else stops here having used exactly one call.
  if (config.flights.enabled) {
    const wanted = new Set(config.flights.tags.map((tag) => tag.toLowerCase()));
    const isTravel = applied.some((tag) => wanted.has(tag.toLowerCase()));
    if (
      isTravel &&
      (force ||
        (await state.stageNeedsRun(doc.id, "flights", config.flights.promptVersion, maxAttempts)))
    ) {
      result.worked = true;
      const flightsDry = dryRun || config.flights.dryRun;
      try {
        const added = await handleFlights(config, ports, doc, flightsDry);
        await state.setStage(doc.id, "flights", "done", config.flights.promptVersion, {
          result: { added },
          dryRun,
        });
        result.flights = added.length;
        if (added.length > 0) {
          ports.log(`    flights: ${added.join(", ")}`);
          // A dry run files nothing, so it has nothing to announce.
          if (config.notify.onFlights && !flightsDry) lines.push(`flights: ${added.join(", ")}`);
        }
      } catch (error) {
        const message = String((error as Error).message ?? error).slice(0, 400);
        await state.setStage(doc.id, "flights", "error", config.flights.promptVersion, {
          error: message,
          dryRun,
        });
        ports.log(`  ! ${doc.name.slice(0, 44)}: flights failed: ${message}`);
        result.errors += 1;
        if (config.notify.onError) {
          await ports.notify(
            "papra-curator error",
            `${doc.name}: flights failed: ${message}`,
            "high",
            click,
          );
        }
      }
    }
  }

  if (!dryRun && !quiet && lines.length > 0) {
    const title = result.renamed && result.proposed ? result.proposed : doc.name;
    await ports.notify(title.slice(0, 60), lines.join("\n"), "default", click);
  }
  return result;
}

/**
 * Apply rename proposals already stored in the state DB. Zero model calls.
 *
 * This exists because turning `[renaming] dry_run` off would otherwise apply
 * nothing: those stages are recorded `skipped` at the current prompt version, so
 * `stageNeedsRun` correctly considers them settled. Bumping the version to force
 * a re-run would re-pay the model for names it already decided.
 */
export async function applyPendingRenames(
  config: Config,
  state: State,
  ports: Ports,
  options: { dryRun?: boolean; limit?: number } = {},
): Promise<number> {
  const dryRun = options.dryRun ?? false;
  let proposals = await state.pendingRenames();
  if (options.limit && options.limit > 0) proposals = proposals.slice(0, options.limit);
  ports.log(`${proposals.length} stored rename(s) to apply${dryRun ? " (dry run)" : ""}`);

  let applied = 0;
  for (const proposal of proposals) {
    try {
      // Stored proposals can be old: another document may have taken the name since.
      const to = uniqueName(
        proposal.to,
        (name) => ports.nameTaken(name, proposal.docId),
        config.renaming.maxLength,
      );
      if (!dryRun) {
        await ports.renameDocument(proposal.docId, to);
        await setDocumentProperty(
          ports,
          config.renaming.originalNameProperty,
          proposal.docId,
          proposal.originalName || proposal.from,
        );
        await state.setStage(proposal.docId, "renaming", "done", config.renaming.promptVersion, {
          result: { from: proposal.from, to, applied: true },
        });
        if (config.notify.onRenamed) {
          await ports.notify("Renamed", `${proposal.from} -> ${to}`);
        }
      }
      ports.log(`  ${dryRun ? "would rename" : "renamed"}: ${proposal.from} -> ${to}`);
      applied++;
    } catch (error) {
      ports.log(`  ! ${proposal.docId}: rename failed: ${(error as Error).message}`);
    }
  }
  return applied;
}
