import assert from "node:assert/strict";
import { createGammaMathOnly } from "./gamma-math-only.js";

// Attribution: Discord Salsaman1007 and GitHub CondorCommodore.
// License: MIT.

const baseTs = Date.UTC(2026, 2, 31, 14, 0, 0);

function makeModel() {
  return createGammaMathOnly({
    iv: 0.19,
    straddleQuantity: 2,
    deltaThreshold: 0.1,
    rehedgeThreshold: 0.1,
    hedgeAmplifier: 1,
    minHedgeContracts: 1,
    optionStrikeIncrement: 5,
    optionUnderlyingScale: 1,
    spxMultiplier: 100,
    mesPointValue: 5,
    overshootTarget: 0.8,
    anchorLevel: 6450,
    anchorRadius: 40,
    salLevel: 6500,
  });
}

function runCase(name: string, fn: () => void) {
  fn();
  console.log(`ok - ${name}`);
}

runCase("does not hedge while delta stays inside threshold", () => {
  const model = makeModel();
  model.init({ tick: 1, tsMs: baseTs, mid: 6450 });
  const event = model.processTick({ tick: 2, tsMs: baseTs + 60_000, mid: 6451 });
  assert.equal(event, null);
});

runCase("leans short when price lifts above SML anchor", () => {
  const model = makeModel();
  model.init({ tick: 1, tsMs: baseTs, mid: 6450 });
  const event = model.processTick({ tick: 2, tsMs: baseTs + 60_000, mid: 6490 });
  assert.ok(event);
  assert.equal(event.hedgeDirection, "sell");
  assert.ok(event.targetDelta < 0);
});

runCase("leans long when price drops below SML anchor", () => {
  const model = makeModel();
  model.init({ tick: 1, tsMs: baseTs, mid: 6450 });
  const event = model.processTick({ tick: 2, tsMs: baseTs + 60_000, mid: 6410 });
  assert.ok(event);
  assert.equal(event.hedgeDirection, "buy");
  assert.ok(event.targetDelta > 0);
});

runCase("halts at SAL and resumes after clearing it", () => {
  const model = makeModel();
  model.init({ tick: 1, tsMs: baseTs, mid: 6450 });
  const halted = model.processTick({ tick: 2, tsMs: baseTs + 60_000, mid: 6501 });
  assert.equal(halted, null);
  const resumed = model.processTick({ tick: 3, tsMs: baseTs + 120_000, mid: 6494 });
  assert.ok(resumed);
});

console.log("gamma-math-only smoke test passed");
