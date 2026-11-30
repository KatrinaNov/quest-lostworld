export const CASTLE_BOSS_LIVES = 3;
const PREPARATION_MS = 6000;
const WARNING_MS = 2200;
const FIRE_MS = 1700;
const STRIKE_MS = 5000;
const STRIKE_OFFSET = WARNING_MS + FIRE_MS;
const WAVE_MS = STRIKE_OFFSET + STRIKE_MS;

export interface CastleBossState {
  startsAt: number;
  lives: number;
  hitRound: number;
  hits: string[];
}

export interface CastleBossWindow {
  phase: 'preparing' | 'warning' | 'fire' | 'strike' | 'recovery' | 'defeated';
  round: number;
  remaining: number;
  hits: readonly string[];
}

export function startCastleBoss(now = Date.now()): CastleBossState {
  return { startsAt: now + PREPARATION_MS, lives: CASTLE_BOSS_LIVES, hitRound: -1, hits: [] };
}

export function castleBossWindow(boss: CastleBossState, teamSize: number, now = Date.now()): CastleBossWindow {
  if (boss.lives === 0) return { phase: 'defeated', round: -1, remaining: 0, hits: [] };
  const elapsed = now - boss.startsAt;
  if (elapsed < 0) return { phase: 'preparing', round: -1, remaining: -elapsed, hits: [] };
  const round = Math.floor(elapsed / WAVE_MS);
  const offset = elapsed % WAVE_MS;
  if (offset < WARNING_MS) return { phase: 'warning', round, remaining: WARNING_MS - offset, hits: [] };
  if (offset < STRIKE_OFFSET) return { phase: 'fire', round, remaining: STRIKE_OFFSET - offset, hits: [] };
  const hits = boss.hitRound === round ? boss.hits : [];
  return { phase: hits.length >= teamSize && teamSize > 0 ? 'recovery' : 'strike', round, remaining: WAVE_MS - offset, hits };
}

export function parseCastleBoss(raw: unknown, team: readonly string[], clockOffset: number): CastleBossState | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const { startsAt, lives, hitRound, hits } = raw as Partial<CastleBossState>;
  if (typeof startsAt !== 'number' || !Number.isSafeInteger(startsAt) || startsAt < 0 ||
      typeof lives !== 'number' || !Number.isInteger(lives) || lives < 0 || lives > CASTLE_BOSS_LIVES ||
      typeof hitRound !== 'number' || !Number.isSafeInteger(hitRound) || hitRound < -1 || !Array.isArray(hits)) return null;
  return { startsAt: startsAt - clockOffset, lives, hitRound, hits: team.filter((id) => hits.includes(id)) };
}
