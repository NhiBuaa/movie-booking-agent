export interface TestClock {
  now(): Date;
  nowMs(): number;
  setNow(date: Date | number | string): void;
  advanceByMs(ms: number): Date;
  advanceSeconds(seconds: number): Date;
  advanceMinutes(minutes: number): Date;
  advanceHours(hours: number): Date;
  advanceDays(days: number): Date;
}

export function createTestClock(initial: Date | number | string = '2026-11-29T07:00:00.000Z'): TestClock {
  let currentMs = initial instanceof Date ? initial.getTime() : typeof initial === 'number' ? initial : Date.parse(initial);
  if (!Number.isFinite(currentMs)) {
    throw new Error(`Invalid initial clock timestamp: ${String(initial)}`);
  }

  return {
    now: () => new Date(currentMs),
    nowMs: () => currentMs,
    setNow(date) {
      const next = date instanceof Date ? date.getTime() : typeof date === 'number' ? date : Date.parse(date);
      if (!Number.isFinite(next)) throw new Error(`Invalid timestamp: ${String(date)}`);
      currentMs = next;
    },
    advanceByMs(ms) {
      currentMs += ms;
      return new Date(currentMs);
    },
    advanceSeconds(seconds) {
      return this.advanceByMs(seconds * 1000);
    },
    advanceMinutes(minutes) {
      return this.advanceByMs(minutes * 60_000);
    },
    advanceHours(hours) {
      return this.advanceByMs(hours * 3_600_000);
    },
    advanceDays(days) {
      return this.advanceByMs(days * 86_400_000);
    },
  };
}
