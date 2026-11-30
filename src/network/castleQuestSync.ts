import type { RealtimeChannel, SupabaseClient } from '@supabase/supabase-js';
import { Emitter } from './emitter';
import { initialCastleQuestState, parseCastleMemoryRound, parseCastleQuestState, type CastleAnswer, type CastleAnswerResult, type CastleQuestState } from '../game/quest/castleQuestTypes';

export class CastleQuestSync extends Emitter<{ castleState: CastleQuestState }> {
  private state = initialCastleQuestState();
  private ready = false;
  private closed = false;
  private clockOffset = 0;
  private channel: RealtimeChannel | null = null;

  constructor(private readonly client: SupabaseClient, private readonly roomCode: string) { super(); }

  getState(): CastleQuestState { return this.state; }
  isReady(): boolean { return this.ready; }

  async start(): Promise<void> {
    await this.refresh();
    if (this.closed) return;
    this.channel = this.client.channel(`castle-quest:${this.roomCode}`).on(
      'postgres_changes',
      { event: 'UPDATE', schema: 'public', table: 'castle_quest_states', filter: `room_code=eq.${this.roomCode}` },
      ({ new: row, commit_timestamp: committed }) => this.apply({
        revision: row.revision, openedMask: row.opened_mask,
        mirrorTeam: this.state.mirrorTeam, mirrorHolds: row.mirror_holds, boss: row.boss,
      }, Date.parse(committed)),
    );
    this.channel.subscribe((status) => {
      if (status === 'SUBSCRIBED') void this.refresh().catch(() => undefined);
    });
  }

  async refresh(): Promise<void> { await this.act(); }
  answer(seal: number, answer?: string): Promise<CastleAnswer> { return this.act(seal, answer); }

  hitDragon(round: number): Promise<CastleAnswer> { return this.act(undefined, `BOSS_HIT:${round}`); }

  async destroy(): Promise<void> {
    this.closed = true;
    this.clearListeners();
    if (this.channel) await this.client.removeChannel(this.channel).catch(() => undefined);
    this.channel = null;
  }

  private async act(seal?: number, answer?: string): Promise<CastleAnswer> {
    if (this.closed) return { result: 'loading' };
    const sentAt = Date.now();
    const { data, error } = await this.client.rpc('castle_quest_action', {
      p_room_code: this.roomCode,
      p_seal: seal ?? null,
      p_answer: answer?.trim().toUpperCase() ?? null,
    });
    if (error) throw error;
    const response = data as { result?: CastleAnswerResult; state?: unknown; memory?: unknown; serverTime?: number } | null;
    const serverTime = response?.serverTime;
    if (typeof serverTime === 'number' && Number.isFinite(serverTime)) {
      this.clockOffset = serverTime - (sentAt + Date.now()) / 2;
    }
    if (!this.apply(response?.state, serverTime, true)) throw new Error('Invalid castle quest state');
    const result = response?.result ?? 'loading';
    if (result !== 'memory') return { result };
    const memory = parseCastleMemoryRound(response?.memory);
    if (!memory) throw new Error('Invalid castle memory round');
    return { result, memory };
  }

  private apply(raw: unknown, serverTime?: number, fromRpc = false): boolean {
    const state = parseCastleQuestState(raw, Number.isFinite(serverTime) ? serverTime : undefined, this.clockOffset);
    if (!state) return false;
    if (!this.closed && (!this.ready || state.revision > this.state.revision ||
        (fromRpc && state.boss && state.revision === this.state.revision && state.boss.startsAt !== this.state.boss?.startsAt))) {
      this.ready = true;
      this.state = state;
      this.emit('castleState', state);
    }
    return true;
  }
}
