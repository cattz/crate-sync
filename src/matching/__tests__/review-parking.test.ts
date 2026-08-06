import { describe, it, expect } from "vitest";
import { qualifiesForReviewParking } from "../index.js";
import type { MatchBreakdown } from "../../types/common.js";

const CFG = { nearMissThreshold: 0.5, notFoundThreshold: 0.65, nearMissTitleFloor: 0.6 };

function breakdown(title: number): MatchBreakdown {
  return {
    title,
    artist: 0.5,
    album: null,
    duration: 0.95,
    weights: { title: 0.35, artist: 0.35, album: 0, duration: 0.3 },
    titleFallback: "none" as MatchBreakdown["titleFallback"],
    artistUnknown: true,
    boosted: false,
  };
}

describe("qualifiesForReviewParking (bg76 near-miss title floor)", () => {
  it("rejects scores below the near-miss threshold", () => {
    expect(qualifiesForReviewParking(0.45, breakdown(1.0), CFG)).toBe(false);
  });

  it("always parks genuine proposals at/above notFoundThreshold, regardless of title", () => {
    expect(qualifiesForReviewParking(0.65, breakdown(0.3), CFG)).toBe(true);
    expect(qualifiesForReviewParking(0.8, breakdown(0.3), CFG)).toBe(true);
  });

  it("parks a near-miss only when the title clears the floor", () => {
    // The motivating flood shape: duration-carried, unknown-artist, title ~0.3
    expect(qualifiesForReviewParking(0.56, breakdown(0.3), CFG)).toBe(false);
    expect(qualifiesForReviewParking(0.56, breakdown(0.55), CFG)).toBe(false);
    // Exact/near-exact title — the genuine rescue candidates
    expect(qualifiesForReviewParking(0.56, breakdown(0.6), CFG)).toBe(true);
    expect(qualifiesForReviewParking(0.56, breakdown(1.0), CFG)).toBe(true);
  });

  it("leaves score-only behavior when there is no breakdown (non-fuzzy path)", () => {
    expect(qualifiesForReviewParking(0.56, undefined, CFG)).toBe(true);
    expect(qualifiesForReviewParking(0.45, undefined, CFG)).toBe(false);
  });

  it("uses defaults when config fields are absent", () => {
    expect(qualifiesForReviewParking(0.56, breakdown(0.3), {})).toBe(false);
    expect(qualifiesForReviewParking(0.7, breakdown(0.3), {})).toBe(true);
  });

  it("clamps the near-miss floor to notFoundThreshold", () => {
    // nearMiss configured above notFound: effective band collapses
    const cfg = { nearMissThreshold: 0.7, notFoundThreshold: 0.65, nearMissTitleFloor: 0.6 };
    expect(qualifiesForReviewParking(0.66, breakdown(0.3), cfg)).toBe(true);
    expect(qualifiesForReviewParking(0.64, breakdown(0.3), cfg)).toBe(false);
  });
});
