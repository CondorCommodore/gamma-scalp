import { bsCall, bsPut } from "../../black-scholes.js";

// Attribution: Discord Salsaman1007 and GitHub CondorCommodore.
// License: MIT.

const YEAR_SECONDS = 365.25 * 24 * 3600;
const DEFAULT_RATE = 0.045;

export interface PriceTick {
  tick: number;
  tsMs: number;
  mid: number;
}

export interface TimelineLevel {
  tsMs: number;
  level: number;
}

export interface BoxLevel {
  tsMs: number;
  box: number;
}

export interface GammaMathOnlyConfig {
  iv: number;
  straddleQuantity: number;
  deltaThreshold: number;
  rehedgeThreshold: number;
  hedgeAmplifier: number;
  minHedgeContracts: number;
  optionStrikeIncrement: number;
  optionUnderlyingScale: number;
  spxMultiplier: number;
  mesPointValue: number;
  overshootTarget: number;
  anchorLevel?: number;
  anchorRadius?: number;
  anchorEvents?: TimelineLevel[];
  boxEvents?: BoxLevel[];
  salLevel?: number;
  expiryTs?: number;
}

export interface MathOnlyHedgeEvent {
  tick: number;
  tsMs: number;
  mid: number;
  strike: number;
  portfolioDeltaBefore: number;
  portfolioDeltaAfter: number;
  targetDelta: number;
  hedgeDirection: "buy" | "sell";
  hedgeContracts: number;
  hedgePrice: number;
  straddleDelta: number;
  straddleGamma: number;
  straddleTheta: number;
  straddleValue: number;
  activeAnchor: number;
  activeSalLevel: number;
}

export interface MathOnlyState {
  strike: number;
  mesPosition: number;
  currentStraddleDelta: number;
  currentPortfolioDelta: number;
  currentStraddleValue: number;
  currentGamma: number;
  currentTheta: number;
  salHalted: boolean;
  hedges: MathOnlyHedgeEvent[];
}

function resolveLatestLevel<T extends { tsMs: number }>(timeline: T[] | undefined, tsMs: number): T | null {
  if (!timeline || timeline.length === 0) return null;
  let best: T | null = null;
  for (const entry of timeline) {
    if (entry.tsMs <= tsMs) best = entry;
    else break;
  }
  return best;
}

function straddleGreeks(S: number, K: number, T: number, sigma: number) {
  const call = bsCall(S, K, T, DEFAULT_RATE, sigma);
  const put = bsPut(S, K, T, DEFAULT_RATE, sigma);
  return {
    price: call.price + put.price,
    delta: call.delta + put.delta,
    gamma: call.gamma + put.gamma,
    theta: call.theta + put.theta,
  };
}

function optionPointValuePerHedgePoint(config: GammaMathOnlyConfig): number {
  return config.spxMultiplier * config.optionUnderlyingScale;
}

function roundToIncrement(value: number, increment: number): number {
  return Math.round(value / increment) * increment;
}

function scaleOvershoot(config: GammaMathOnlyConfig, tsMs: number): number {
  const base = config.overshootTarget || 0;
  const box = resolveLatestLevel(config.boxEvents, tsMs)?.box ?? 0;
  if (box >= 3) return 0;
  if (box >= 2) return base * 0.5;
  return base;
}

function activeAnchor(config: GammaMathOnlyConfig, tsMs: number): number {
  return resolveLatestLevel(config.anchorEvents, tsMs)?.level ?? config.anchorLevel ?? 0;
}

function activeSal(config: GammaMathOnlyConfig): number {
  return config.salLevel ?? 0;
}

export function createGammaMathOnly(config: GammaMathOnlyConfig) {
  let state: MathOnlyState | null = null;

  function init(firstTick: PriceTick): MathOnlyState {
    const scaledMid = firstTick.mid * config.optionUnderlyingScale;
    const strike = roundToIncrement(scaledMid, config.optionStrikeIncrement);
    const expiryTs = config.expiryTs ?? (firstTick.tsMs + 6.5 * 3600 * 1000);
    const T = Math.max((expiryTs - firstTick.tsMs) / 1000, 1) / YEAR_SECONDS;
    const greeks = straddleGreeks(scaledMid, strike, T, config.iv);

    state = {
      strike,
      mesPosition: 0,
      currentStraddleDelta: greeks.delta * config.straddleQuantity,
      currentPortfolioDelta: greeks.delta * config.straddleQuantity,
      currentStraddleValue: greeks.price * config.spxMultiplier * config.straddleQuantity,
      currentGamma: greeks.gamma * config.straddleQuantity,
      currentTheta: greeks.theta * config.straddleQuantity,
      salHalted: false,
      hedges: [],
    };
    return getState();
  }

  function processTick(tick: PriceTick): MathOnlyHedgeEvent | null {
    if (!state) throw new Error("Strategy not initialized");

    const scaledMid = tick.mid * config.optionUnderlyingScale;
    const expiryTs = config.expiryTs ?? (tick.tsMs + 6.5 * 3600 * 1000);
    const T = Math.max((expiryTs - tick.tsMs) / 1000, 1) / YEAR_SECONDS;
    const greeks = straddleGreeks(scaledMid, state.strike, T, config.iv);
    const straddleDelta = greeks.delta * config.straddleQuantity;
    const straddleGamma = greeks.gamma * config.straddleQuantity;
    const straddleTheta = greeks.theta * config.straddleQuantity;
    const mesDeltaEquiv = state.mesPosition * (config.mesPointValue / optionPointValuePerHedgePoint(config));
    const portfolioDelta = straddleDelta + mesDeltaEquiv;

    state.currentStraddleDelta = straddleDelta;
    state.currentPortfolioDelta = portfolioDelta;
    state.currentStraddleValue = greeks.price * config.spxMultiplier * config.straddleQuantity;
    state.currentGamma = straddleGamma;
    state.currentTheta = straddleTheta;

    const currentSal = activeSal(config);
    if (currentSal > 0) {
      const distance = Math.abs(tick.mid - currentSal);
      if (distance <= 2) {
        state.salHalted = true;
        return null;
      }
      if (state.salHalted && distance > 5) {
        state.salHalted = false;
      }
      if (state.salHalted) return null;
    }

    const baseThreshold = Math.max(config.deltaThreshold, config.rehedgeThreshold);
    if (Math.abs(portfolioDelta) < baseThreshold) {
      return null;
    }

    const currentAnchor = activeAnchor(config, tick.tsMs);
    const overshoot = scaleOvershoot(config, tick.tsMs);
    let targetDelta = 0;
    if (currentAnchor > 0 && overshoot > 0) {
      const distanceFromAnchor = tick.mid - currentAnchor;
      const radius = config.anchorRadius ?? 30;
      const absDistance = Math.abs(distanceFromAnchor);
      if (absDistance <= radius && absDistance > 0) {
        const scaledOvershoot = overshoot * (absDistance / radius);
        targetDelta = distanceFromAnchor > 0 ? -scaledOvershoot : scaledOvershoot;
      }
    } else if (overshoot > 0) {
      targetDelta = portfolioDelta > 0 ? -overshoot : overshoot;
    }

    const deltaToClose = portfolioDelta - targetDelta;
    const desiredContracts = -deltaToClose
      * Math.max(config.hedgeAmplifier, 1)
      * optionPointValuePerHedgePoint(config)
      / config.mesPointValue;
    const minIncrement = Math.max(config.minHedgeContracts, 1);
    const roundedMagnitude = Math.round(Math.abs(desiredContracts) / minIncrement) * minIncrement;
    const hedgeContracts = roundedMagnitude === 0 ? 0 : (desiredContracts > 0 ? roundedMagnitude : -roundedMagnitude);
    if (hedgeContracts === 0) return null;

    state.mesPosition += hedgeContracts;
    const event: MathOnlyHedgeEvent = {
      tick: tick.tick,
      tsMs: tick.tsMs,
      mid: tick.mid,
      strike: state.strike,
      portfolioDeltaBefore: portfolioDelta,
      portfolioDeltaAfter: straddleDelta + state.mesPosition * (config.mesPointValue / optionPointValuePerHedgePoint(config)),
      targetDelta,
      hedgeDirection: hedgeContracts > 0 ? "buy" : "sell",
      hedgeContracts: Math.abs(hedgeContracts),
      hedgePrice: tick.mid,
      straddleDelta,
      straddleGamma,
      straddleTheta,
      straddleValue: state.currentStraddleValue,
      activeAnchor: currentAnchor,
      activeSalLevel: currentSal,
    };
    state.currentPortfolioDelta = event.portfolioDeltaAfter;
    state.hedges.push(event);
    return event;
  }

  function seedMesPosition(position: number): void {
    if (!state) throw new Error("Strategy not initialized");
    state.mesPosition = position;
    state.currentPortfolioDelta = state.currentStraddleDelta
      + position * (config.mesPointValue / optionPointValuePerHedgePoint(config));
  }

  function getState(): MathOnlyState {
    if (!state) throw new Error("Strategy not initialized");
    return {
      ...state,
      hedges: state.hedges.map((hedge) => ({ ...hedge })),
    };
  }

  return {
    init,
    processTick,
    seedMesPosition,
    getState,
  };
}
