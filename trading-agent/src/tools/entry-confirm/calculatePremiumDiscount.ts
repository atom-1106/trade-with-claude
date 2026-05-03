/**
 * H3. CalculatePremiumDiscount — HARD RULE: never buy in premium, never sell in discount.
 */

export interface CalculatePremiumDiscountInput {
  swingHigh: number;
  swingLow: number;
  currentPrice: number;
}

export interface CalculatePremiumDiscountOutput {
  position: "premium" | "equilibrium" | "discount";
  percentLevel: number;
  equilibriumPrice: number;
  distanceToEquilibrium: number;
  tradingImplication: "buy_only" | "sell_only" | "neutral";
}

export function calculatePremiumDiscount(input: CalculatePremiumDiscountInput): CalculatePremiumDiscountOutput {
  const { swingHigh, swingLow, currentPrice } = input;
  const range = swingHigh - swingLow;
  if (range <= 0) {
    return {
      position: "equilibrium",
      percentLevel: 50,
      equilibriumPrice: currentPrice,
      distanceToEquilibrium: 0,
      tradingImplication: "neutral",
    };
  }

  const percentLevel = ((currentPrice - swingLow) / range) * 100;
  const equilibriumPrice = swingLow + range * 0.5;
  const distanceToEquilibrium = Math.abs(currentPrice - equilibriumPrice);

  let position: "premium" | "equilibrium" | "discount";
  let tradingImplication: "buy_only" | "sell_only" | "neutral";

  if (percentLevel > 55) {
    position = "premium";
    tradingImplication = "sell_only";
  } else if (percentLevel < 45) {
    position = "discount";
    tradingImplication = "buy_only";
  } else {
    position = "equilibrium";
    tradingImplication = "neutral";
  }

  return {
    position,
    percentLevel: Math.round(percentLevel * 100) / 100,
    equilibriumPrice,
    distanceToEquilibrium,
    tradingImplication,
  };
}
