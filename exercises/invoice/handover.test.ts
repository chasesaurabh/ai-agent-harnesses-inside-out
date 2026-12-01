import assert from "node:assert/strict";
import test from "node:test";
import { classify } from "./decision.ts";

test("the example the departing engineer demonstrated", () => {
  assert.equal(classify({ amountCents: 12_500, limitCents: 10_000 }), "review");
});

// Add your independent case here. Keep it after you repair decision.ts.
