import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { existingStems, findDuplicates, nameStem, similarity } from "#~/pipeline/duplicates.ts";

const words = (n: number, salt = "") =>
  Array.from({ length: n }, (_, i) => `word${i}${salt}`).join(" ");

describe("duplicates", () => {
  it("matches signed copies and clash numbers, never a year or another invoice", () => {
    assert.equal(nameStem("widiba_contratto-conto_signed.pdf"), "widiba_contratto-conto");
    assert.ok(existingStems("widiba_contratto-conto_signed_2.pdf").has("widiba_contratto-conto"));
    assert.ok(existingStems("widiba_contratto-conto.jpg").has("widiba_contratto-conto"));
    assert.ok(
      !existingStems("orange-its_certificato-salario_2023.pdf").has(
        "orange-its_certificato-salario_2024",
      ),
    );
    assert.ok(!existingStems("elixir-press_fattura_30.pdf").has("elixir-press_fattura_25"));
    assert.ok(!existingStems("enel_bolletta_2026-10.pdf").has("enel_bolletta_2026-11"));
  });

  it("scores identical text 1, unrelated text 0, and too-short text 0", () => {
    assert.equal(similarity(words(50), words(50)), 1);
    assert.equal(similarity(words(50), words(50, "x")), 0);
    assert.equal(similarity("tessera sanitaria", "tessera sanitaria"), 0);
  });

  it("reports a same-stem copy, never a look-alike with another name", () => {
    const text = words(60);
    const others = [
      { id: "a", name: "aubay_dichiarazione-detrazioni.pdf", content: text },
      { id: "b", name: "orange-its_busta-paga_2024-10.pdf", content: text },
      { id: "c", name: "aubay_dichiarazione-detrazioni_signed.pdf", content: words(60, "x") },
      { id: "self", name: "scan.pdf", content: text },
    ];
    assert.deepEqual(
      findDuplicates({ id: "self", content: text }, "aubay_dichiarazione-detrazioni.pdf", others),
      ["aubay_dichiarazione-detrazioni.pdf"],
    );
  });
});
