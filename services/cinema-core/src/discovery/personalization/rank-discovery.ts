import type { RankedCandidate } from '../search-results.ts';

export interface TastePreferences {
  preferredGenres: string[];
  preferredCinemas: string[];
  preferredFormats: string[];
}

function computeAffinityScore(
  candidate: RankedCandidate,
  taste: TastePreferences,
): number {
  let bonus = 0;
  if (candidate.card.genres.some((g) => taste.preferredGenres.includes(g))) {
    bonus += 3;
  }
  if (candidate.card.formats.some((f) => taste.preferredFormats.includes(f))) {
    bonus += 2;
  }
  if (
    candidate.card.nextShowtime?.cinemaId &&
    taste.preferredCinemas.includes(candidate.card.nextShowtime.cinemaId)
  ) {
    bonus += 2;
  }
  return bonus;
}

/**
 * Applies personalization strictly as an intra-tier tie-breaker:
 * Higher relevanceTier / exact match ALWAYS beats lower tier regardless of learned profile.
 */
export function rankWithPersonalizationTieBreak(
  candidates: RankedCandidate[],
  taste: TastePreferences,
): RankedCandidate[] {
  const hasPrefs =
    taste.preferredGenres.length > 0 ||
    taste.preferredCinemas.length > 0 ||
    taste.preferredFormats.length > 0;
  if (!hasPrefs) return candidates;

  return [...candidates]
    .map((item) => {
      const affinity = computeAffinityScore(item, taste);
      return {
        item: {
          ...item,
          card: {
            ...item.card,
            personalizedScoreApplied: affinity > 0,
          },
        },
        affinity,
      };
    })
    .sort((a, b) => {
      if (a.item.relevanceTier !== b.item.relevanceTier) {
        return b.item.relevanceTier - a.item.relevanceTier;
      }
      if (Math.abs(a.item.baseScore - b.item.baseScore) > 50_000) {
        return b.item.baseScore - a.item.baseScore;
      }
      if (a.affinity !== b.affinity) {
        return b.affinity - a.affinity;
      }
      return (
        b.item.baseScore - a.item.baseScore ||
        a.item.card.movieId.localeCompare(b.item.card.movieId)
      );
    })
    .map((entry) => entry.item);
}
