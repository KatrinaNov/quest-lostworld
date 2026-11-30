import {
  REALTIME_CHANNEL_STATES,
  REALTIME_SUBSCRIBE_STATES,
  type RealtimeChannel,
  type SupabaseClient,
} from '@supabase/supabase-js';
import { APP_CONFIG } from '../config/appConfig';
import { createInitialQuestState } from '../game/quest/islandQuestState';
import { initialJungleQuestState } from '../game/quest/jungleQuestTypes';
import { initialTempleQuestState } from '../game/quest/templeQuestTypes';
import { IslandQuestSync } from './islandQuestSync';
import { JungleQuestSync } from './jungleQuestSync';
import { TempleQuestSync } from './templeQuestSync';
import { MazeQuestSync } from './mazeQuestSync';
import { initialMazeQuestState } from '../game/quest/mazeQuestTypes';
import { CastleQuestSync } from './castleQuestSync';
import { initialCastleQuestState } from '../game/quest/castleQuestTypes';
import type { IslandQuestState } from '../game/quest/islandQuestTypes';
import { Emitter } from './emitter';
import {
  GameError,
  type ConnectionStatus,
  type GameEvent,
  type Player,
  type Point,
  type PositionMessage,
  type PresencePayload,
  type RoomEvents,
  type RoomLeaveReason,
  type RoomMode,
  type RoomSession,
} from './types';

/** Через сколько после остановки один раз повторяем финальную позицию. */
const SETTLE_RESEND_MS = 350;

export interface ConnectOptions {
  mode: RoomMode;
  /** Стартовая точка для игрока, занявшего слот с номером slot (0..maxPlayers-1). */
  spawnForSlot: (slot: number) => Point;
}

/** Нормализация имени: без лишних пробелов и управляющих символов, ограниченной длины. */
export function sanitizePlayerName(raw: string): string {
  return raw
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, APP_CONFIG.playerNameMaxLength);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function parsePosition(raw: unknown): PositionMessage | null {
  if (!isRecord(raw)) return null;
  const { id, x, y, t } = raw;
  if (typeof id !== 'string' || !isFiniteNumber(x) || !isFiniteNumber(y)) return null;
  return { id, x, y, t: isFiniteNumber(t) ? t : 0 };
}

function parseGameEvent(raw: unknown): GameEvent | null {
  if (!isRecord(raw)) return null;
  const { type, from, payload, t } = raw;
  if (typeof type !== 'string' || typeof from !== 'string') return null;
  return { type, from, payload, t: isFiniteNumber(t) ? t : 0 };
}

/**
 * Сетевая сессия одной комнаты поверх Supabase Realtime.
 *
 *  - Presence: кто в комнате (имя, цвет, порядок входа). Источник правды о составе игроков.
 *  - Broadcast "pos": частые обновления координат (с ограничением частоты).
 *  - Broadcast "evt": универсальные игровые события (задел на будущие задания).
 *
 * Лимит игроков: порядок определяется парой (joinedAt, id). Видимыми считаются только первые
 * maxPlayers записей, поэтому лишний игрок никогда не отображается у остальных.
 */
export class RealtimeRoom extends Emitter<RoomEvents> implements RoomSession {
  readonly roomCode: string;
  readonly self: Player;

  private channel: RealtimeChannel | null = null;
  private players = new Map<string, Player>();
  private signature = '';
  private status: ConnectionStatus = 'connecting';
  private joinedAt = 0;

  private active = false;
  private closing = false;
  private sawSync = false;
  private pendingSubscribe: { resolve: () => void; reject: (e: GameError) => void } | null = null;
  private syncCheckers = new Set<() => void>();

  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempt = 0;

  private lastSent: Point = { x: Number.NaN, y: Number.NaN };
  private lastSentAt = 0;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private settleTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly minIntervalMs = 1000 / APP_CONFIG.positionSendHz;
  private quest: IslandQuestSync | null = null;
  private questOff: (() => void) | null = null;
  private jungleQuest: JungleQuestSync | null = null;
  private jungleOff: (() => void) | null = null;
  private templeQuest: TempleQuestSync | null = null;
  private templeOff: (() => void) | null = null;
  private templeStarting: Promise<void> | null = null;
  private mazeQuest: MazeQuestSync | null = null;
  private mazeStarting: Promise<void> | null = null;
  private castleQuest: CastleQuestSync | null = null;
  private castleStarting: Promise<void> | null = null;
  private lastWake = -Infinity;
  entryLocation?: 'temple';

  constructor(
    private readonly client: SupabaseClient,
    userId: string,
    name: string,
    roomCode: string,
  ) {
    super();
    this.roomCode = roomCode;
    this.self = {
      id: userId,
      name,
      color: APP_CONFIG.playerColors[0],
      x: 0,
      y: 0,
      connected: false,
      updatedAt: Date.now(),
    };
  }

  // ---------------------------------------------------------------- публичный API

  getPlayers(): Player[] {
    return [...this.players.values()];
  }

  getStatus(): ConnectionStatus {
    return this.status;
  }

  getQuestState() {
    return this.quest?.getState() ?? this.defaultQuestState();
  }

  questStartAdventure(): void {
    this.quest?.startAdventure();
  }

  questPickKey(slot: number) {
    return this.quest?.pickKey(slot) ?? 'slot';
  }

  questInsertKey(slot: number) {
    return this.quest?.insertKey(slot) ?? 'slot';
  }

  questAcknowledgePortal(): void {
    this.quest?.acknowledgePortal();
  }

  getJungleQuestState() {
    return this.jungleQuest?.getState() ?? initialJungleQuestState();
  }

  isJungleQuestReady(): boolean {
    return this.jungleQuest?.isReady() ?? false;
  }

  jungleClaimSymbol(symbol: import('../game/quest/jungleQuestTypes').JungleSymbolId) {
    return this.jungleQuest?.claimSymbol(symbol) ?? Promise.resolve('loading' as const);
  }

  jungleAcknowledgeMessage() {
    return this.jungleQuest?.acknowledgeMessage() ?? Promise.resolve('loading' as const);
  }

  jungleSubmitSecret(secret: string) {
    return this.jungleQuest?.submitSecret(secret) ?? Promise.resolve('loading' as const);
  }

  getTempleQuestState() {
    return this.templeQuest?.getState() ?? initialTempleQuestState();
  }

  isTempleQuestReady(): boolean { return this.templeQuest?.isReady() ?? false; }

  async templeStart(): Promise<void> {
    if (this.templeQuest?.isReady()) return;
    if (this.templeStarting) return this.templeStarting;
    const team = this.getPlayers().map(({ id, name, color }) => ({ id, name, color }));
    const sync = new TempleQuestSync(this.client, this.roomCode, team);
    this.templeQuest = sync;
    this.templeOff = sync.on('templeState', (state) => this.emit('templeState', state));
    this.templeStarting = sync.start().then(() => { if (this.templeQuest === sync) this.emit('templeState', sync.getState()); }).finally(() => { this.templeStarting = null; });
    return this.templeStarting;
  }

  templeSaveCheckpoint(index: number) {
    return this.templeQuest?.checkpoint(index) ?? Promise.resolve('loading' as const);
  }

  templeSetPlate(active: boolean) {
    return this.templeQuest?.setPlate(active) ?? Promise.resolve('loading' as const);
  }

  templeCollectStar(index: number) {
    return this.templeQuest?.collectStar(index) ?? Promise.resolve('loading' as const);
  }

  templeRevealHint() {
    return this.templeQuest?.revealHint() ?? Promise.resolve('loading' as const);
  }

  templeTransition() {
    return this.templeQuest?.transition() ?? Promise.resolve('loading' as const);
  }
  getMazeQuestState() { return this.mazeQuest?.getState() ?? initialMazeQuestState(); }
  isMazeQuestReady(): boolean { return this.mazeQuest?.isReady() ?? false; }
  async mazeStart(): Promise<void> {
    if (this.closing || this.mazeQuest?.isReady()) return;
    if (this.mazeStarting) return this.mazeStarting;
    const sync = new MazeQuestSync(this.client, this.roomCode, () => {
      const temple = this.getTempleQuestState();
      return temple.phase === 'transitioned'
        ? temple.team.map((member) => member.id)
        : this.getPlayers().map((player) => player.id);
    });
    this.mazeQuest = sync;
    sync.on('mazeState', (state) => this.emit('mazeState', state));
    this.mazeStarting = sync.start().catch(async (error: unknown) => {
      if (this.mazeQuest === sync) this.mazeQuest = null;
      await sync.destroy();
      throw error;
    }).finally(() => { this.mazeStarting = null; });
    return this.mazeStarting;
  }
  mazeSaveCheckpoint(index: number) { return this.mazeQuest?.checkpoint(index) ?? Promise.resolve('loading' as const); }
  mazeRefresh(): Promise<void> { return this.mazeQuest?.refresh() ?? Promise.resolve(); }
  mazeCollectLetter(index: number) { return this.mazeQuest?.collect(index) ?? Promise.resolve('loading' as const); }
  mazeArrive() { return this.mazeQuest?.arrive() ?? Promise.resolve('loading' as const); }
  mazeSolvePhrase(phrase: string) { return this.mazeQuest?.solve(phrase) ?? Promise.resolve('loading' as const); }
  mazeSubmitCode(code: string) { return this.mazeQuest?.submitCode(code) ?? Promise.resolve('loading' as const); }

  getCastleQuestState() { return this.castleQuest?.getState() ?? initialCastleQuestState(); }
  isCastleQuestReady(): boolean { return this.castleQuest?.isReady() ?? false; }

  async castleStart(): Promise<void> {
    if (this.closing || this.castleQuest?.isReady()) return;
    if (this.castleStarting) return this.castleStarting;
    const sync = new CastleQuestSync(this.client, this.roomCode);
    this.castleQuest = sync;
    sync.on('castleState', (state) => this.emit('castleState', state));
    this.castleStarting = sync.start().then(() => {
      if (this.closing) return;
      void this.mazeQuest?.destroy();
      this.mazeQuest = null;
    }).catch(async (error: unknown) => {
      if (this.castleQuest === sync) this.castleQuest = null;
      await sync.destroy();
      throw error;
    }).finally(() => { this.castleStarting = null; });
    return this.castleStarting;
  }

  castleAnswer(seal: number, answer?: string) {
    return this.castleQuest?.answer(seal, answer) ?? Promise.resolve({ result: 'loading' as const });
  }

  castleHitDragon(round: number) {
    return this.castleQuest?.hitDragon(round) ?? Promise.resolve({ result: 'loading' as const });
  }

  /**
   * Подключение к комнате с проверками:
   *  - create: комната с таким кодом не должна существовать;
   *  - join: в комнате уже должен кто-то быть, и не больше maxPlayers - 1 игроков.
   */
  async connect(options: ConnectOptions): Promise<void> {
    try {
      const subscribed = new Promise<void>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new GameError('timeout', 'Сервер не отвечает. Проверьте интернет и повторите попытку.')),
          APP_CONFIG.subscribeTimeoutMs,
        );
        this.pendingSubscribe = {
          resolve: () => {
            clearTimeout(timer);
            resolve();
          },
          reject: (e) => {
            clearTimeout(timer);
            reject(e);
          },
        };
      });
      this.openChannel();
      await subscribed;

      // 1. Смотрим, кто уже в комнате (себя ещё не объявляли — у остальных ничего не мигает).
      await this.waitForSync(() => this.sawSync, APP_CONFIG.initialPresenceWaitMs);
      const existing = this.readPresence().filter((p) => p.id !== this.self.id);

      if (options.mode === 'create' && existing.length > 0) {
        throw new GameError('invalid_code', 'Код комнаты уже занят.');
      }
      if (options.mode === 'join' && existing.length === 0) {
        throw new GameError('not_found', 'Комната с таким кодом не найдена. Проверьте код.');
      }
      if (existing.length >= APP_CONFIG.maxPlayers) {
        throw new GameError('full', `Комната заполнена (максимум ${APP_CONFIG.maxPlayers} игрока).`);
      }

      // 2. Объявляем себя. joinedAt всегда строго больше, чем у уже вошедших,
      //    даже если часы телефонов расходятся — так новичок не вытеснит старожилов.
      const spawn = options.spawnForSlot(existing.length);
      this.self.x = spawn.x;
      this.self.y = spawn.y;
      const saved = options.mode === 'resume' ? this.readIslandSnapshot() : null;
      const usedColors = existing.map((p) => p.color);
      const savedColor = saved?.color;
      this.self.color = typeof savedColor === 'number' && APP_CONFIG.playerColors.some((color) => color === savedColor) && !usedColors.includes(savedColor)
        ? savedColor : this.pickFreeColor(usedColors);
      this.joinedAt = Math.max(Date.now(), ...existing.map((p) => p.joinedAt + 1));

      const tracked = await this.trackSelf(this.channel);
      if (!tracked) throw new GameError('network', 'Не удалось зарегистрироваться в комнате.');

      const confirmed = await this.waitForSync(() => this.hasSelfPresence(), APP_CONFIG.presenceConfirmTimeoutMs);
      if (!confirmed) throw new GameError('timeout', 'Не удалось подтвердить подключение к комнате.');

      // 3. Проверка гонки: если одновременно вошли несколько игроков, лишний уходит.
      const rank = this.readPresence().findIndex((p) => p.id === this.self.id);
      if (rank >= APP_CONFIG.maxPlayers) {
        throw new GameError('full', `Комната заполнена (максимум ${APP_CONFIG.maxPlayers} игрока).`);
      }

      if (options.mode !== 'create') this.entryLocation = await this.resolveEntryLocation();

      this.active = true;
      this.self.connected = true;
      this.initQuestSync(saved?.state);
      this.applyPresence();
      this.setStatus('connected');
      if (existing.length > 0) this.quest?.requestFullState();
      this.startBackgroundWork();
    } catch (err) {
      await this.leave();
      if (err instanceof GameError) throw err;
      throw new GameError('network', 'Не удалось подключиться к комнате. Повторите попытку.');
    }
  }

  private async resolveEntryLocation(): Promise<'temple' | undefined> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), APP_CONFIG.subscribeTimeoutMs);
    try {
      const { data, error } = await this.client.rpc('temple_room_entry', {
        p_room_code: this.roomCode,
        p_name: this.self.name,
        p_color: this.self.color,
      }).abortSignal(controller.signal);
      if (error?.code === 'PGRST202') return undefined;
      if (error) throw new GameError('network', 'Не удалось определить локацию команды. Попробуйте подключиться ещё раз.');
      if (data === 'full') throw new GameError('full', 'В команде храма уже четыре участника.');
      return data === 'temple' ? 'temple' : undefined;
    } finally {
      clearTimeout(timeout);
    }
  }

  /** Отправка локальной позиции. Вызывать можно каждый кадр — частота ограничивается внутри. */
  sendPosition(x: number, y: number): void {
    this.self.x = x;
    this.self.y = y;
    this.self.updatedAt = Date.now();
    if (this.status !== 'connected') return;

    const rx = Math.round(x);
    const ry = Math.round(y);
    if (rx === this.lastSent.x && ry === this.lastSent.y) return;
    if (this.flushTimer !== null) return;

    const wait = this.minIntervalMs - (performance.now() - this.lastSentAt);
    if (wait <= 0) {
      this.flushPosition();
    } else {
      // A pending update sends the latest coordinates and rechecks the rate limit.
      this.flushTimer = setTimeout(() => {
        this.flushTimer = null;
        this.sendPosition(this.self.x, this.self.y);
      }, Math.ceil(wait));
    }
  }

  /** Универсальное игровое событие для всех участников (задел под будущие механики). */
  sendGameEvent(type: string, payload: unknown): void {
    this.sendGameEventRaw({ type, from: this.self.id, payload, t: Date.now() });
  }

  private sendGameEventRaw(event: GameEvent): void {
    if (this.status !== 'connected' || !this.channel) return;
    void this.channel.send({ type: 'broadcast', event: 'evt', payload: event });
  }

  async leave(): Promise<void> {
    if (this.closing) return;
    this.closing = true;
    this.active = false;
    void this.castleQuest?.destroy();
    this.castleQuest = null;
    void this.mazeQuest?.destroy();
    this.mazeQuest = null;
    this.pendingSubscribe = null;
    this.stopBackgroundWork();
    if (this.reconnectTimer !== null) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;

    const channel = this.channel;
    this.channel = null;
    if (channel) {
      try {
        await Promise.race([channel.untrack(), new Promise((r) => setTimeout(r, 1500))]);
      } catch {
        // игнорируем: выходим в любом случае
      }
      await this.client.removeChannel(channel).catch(() => undefined);
    }
    this.destroyQuestSync();
    void this.destroyJungleQuestSync();
    void this.destroyTempleQuestSync();
    this.setStatus('disconnected');
    this.clearListeners();
  }

  // ---------------------------------------------------------------- канал

  private openChannel(): void {
    const channel = this.client.channel(`room:${this.roomCode}`, {
      config: {
        presence: { key: this.self.id },
        broadcast: { self: false, ack: false },
      },
    });

    channel
      .on('presence', { event: 'sync' }, () => this.handleSync())
      .on('broadcast', { event: 'pos' }, ({ payload }) => this.handlePosition(payload))
      .on('broadcast', { event: 'evt' }, ({ payload }) => {
        const event = parseGameEvent(payload);
        if (!event || event.from === this.self.id) return;
        if (event.type.startsWith('quest_')) this.quest?.ingestRemoteEvent(event);
        this.emit('gameEvent', event);
      });

    this.channel = channel;
    this.sawSync = false;
    channel.subscribe((status) => this.onChannelStatus(channel, status));
  }

  private onChannelStatus(channel: RealtimeChannel, status: REALTIME_SUBSCRIBE_STATES): void {
    if (channel !== this.channel || this.closing) return;

    if (status === REALTIME_SUBSCRIBE_STATES.SUBSCRIBED) {
      if (this.pendingSubscribe) {
        const pending = this.pendingSubscribe;
        this.pendingSubscribe = null;
        pending.resolve();
      } else if (this.active) {
        void this.recover(channel);
      }
      return;
    }

    // CHANNEL_ERROR | TIMED_OUT | CLOSED
    if (this.pendingSubscribe) {
      const pending = this.pendingSubscribe;
      this.pendingSubscribe = null;
      pending.reject(new GameError('network', 'Не удалось подключиться к серверу. Проверьте интернет.'));
      return;
    }
    if (this.active) {
      this.setStatus('reconnecting');
      this.scheduleReconnect(APP_CONFIG.reconnectFirstDelayMs);
    }
  }

  /** Канал снова подписан (после обрыва): повторно объявляем себя и обновляем список игроков. */
  private async recover(channel: RealtimeChannel): Promise<void> {
    const tracked = await this.trackSelf(channel);
    if (channel !== this.channel || this.closing) return;
    const confirmed =
      tracked && (await this.waitForSync(() => this.hasSelfPresence(), APP_CONFIG.presenceConfirmTimeoutMs));
    if (channel !== this.channel || this.closing) return;

    if (!confirmed) {
      this.setStatus('reconnecting');
      this.scheduleReconnect(1000);
      return;
    }

    this.reconnectAttempt = 0;
    if (this.reconnectTimer !== null) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.applyPresence();
    if (!this.active) return;
    this.setStatus('connected');
    this.flushPosition();
    this.refreshActiveQuest();
  }

  private scheduleReconnect(delay: number): void {
    if (this.reconnectTimer !== null || this.closing) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.rebuild();
    }, delay);
  }

  /** Полностью пересоздаёт канал. Повторяется, пока соединение не восстановится. */
  private async rebuild(): Promise<void> {
    if (this.closing || !this.active || this.status === 'connected') return;
    this.reconnectAttempt += 1;

    const old = this.channel;
    this.channel = null;
    if (old) await this.client.removeChannel(old).catch(() => undefined);
    if (this.closing) return;

    // Обновляет токен, если он истёк, пока вкладка была в фоне.
    await this.client.auth.getSession().catch(() => undefined);
    if (this.closing) return;

    this.openChannel();
    const delay = Math.min(
      APP_CONFIG.reconnectFirstDelayMs * 1.5 ** this.reconnectAttempt,
      APP_CONFIG.reconnectMaxDelayMs,
    );
    this.scheduleReconnect(delay);
  }

  private rebuildNow(): void {
    if (this.closing || !this.active) return;
    if (this.reconnectTimer !== null) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.setStatus('reconnecting');
    void this.rebuild();
  }

  // ---------------------------------------------------------------- присутствие

  private presencePayload(): PresencePayload {
    return {
      id: this.self.id,
      name: this.self.name,
      color: this.self.color,
      joinedAt: this.joinedAt,
      x: Math.round(this.self.x),
      y: Math.round(this.self.y),
    };
  }

  private async trackSelf(channel: RealtimeChannel | null): Promise<boolean> {
    if (!channel) return false;
    try {
      return (await channel.track(this.presencePayload())) === 'ok';
    } catch {
      return false;
    }
  }

  /** Текущее состояние присутствия: по одной записи на игрока, отсортировано по порядку входа. */
  private readPresence(): PresencePayload[] {
    if (!this.channel) return [];
    const state = this.channel.presenceState<PresencePayload>();
    const result: PresencePayload[] = [];

    for (const [key, metas] of Object.entries(state)) {
      const meta = metas[metas.length - 1] as unknown;
      if (!isRecord(meta)) continue;
      const { name, color, joinedAt, x, y } = meta;
      if (typeof name !== 'string' || !isFiniteNumber(color) || !isFiniteNumber(joinedAt)) continue;
      result.push({
        id: key, // ключ присутствия = id пользователя
        name: sanitizePlayerName(name) || 'Игрок',
        color,
        joinedAt,
        x: isFiniteNumber(x) ? x : 0,
        y: isFiniteNumber(y) ? y : 0,
      });
    }

    result.sort((a, b) => a.joinedAt - b.joinedAt || (a.id < b.id ? -1 : 1));
    return result;
  }

  private hasSelfPresence(): boolean {
    return this.readPresence().some((p) => p.id === this.self.id);
  }

  private pickFreeColor(taken: readonly number[]): number {
    return APP_CONFIG.playerColors.find((c) => !taken.includes(c)) ?? APP_CONFIG.playerColors[0];
  }

  private handleSync(): void {
    this.sawSync = true;
    for (const check of [...this.syncCheckers]) check();
    if (this.active) this.applyPresence();
  }

  /** Приводит локальный список игроков в соответствие с Presence. */
  private applyPresence(): void {
    const entries = this.readPresence();
    const visible = entries.slice(0, APP_CONFIG.maxPlayers);
    const selfEntry = entries.find((p) => p.id === this.self.id);

    if (selfEntry && !visible.includes(selfEntry)) {
      this.kick('room_full');
      return;
    }

    // Два игрока одновременно выбрали один цвет: позже вошедший меняет свой.
    if (selfEntry) {
      const selfIndex = entries.indexOf(selfEntry);
      const conflict = entries.slice(0, selfIndex).some((p) => p.color === this.self.color);
      if (conflict) {
        this.self.color = this.pickFreeColor(visible.filter((p) => p.id !== this.self.id).map((p) => p.color));
        void this.trackSelf(this.channel);
      }
    }

    const next = new Map<string, Player>();
    let newcomer = false;
    for (const entry of visible) {
      if (entry.id === this.self.id) {
        next.set(entry.id, this.self);
        continue;
      }
      const prev = this.players.get(entry.id);
      if (prev) {
        prev.name = entry.name;
        prev.color = entry.color;
        prev.connected = true;
        next.set(entry.id, prev);
      } else {
        newcomer = true;
        next.set(entry.id, {
          id: entry.id,
          name: entry.name,
          color: entry.color,
          x: entry.x,
          y: entry.y,
          connected: true,
          updatedAt: Date.now(),
        });
      }
    }
    // Во время переподключения нашей записи в Presence может ещё не быть — себя не теряем.
    if (!next.has(this.self.id)) next.set(this.self.id, this.self);

    this.players = next;
    const signature = [...next.values()].map((p) => `${p.id}|${p.name}|${p.color}`).join(';');
    if (signature !== this.signature) {
      this.signature = signature;
      this.emit('players', this.getPlayers());
    }

    this.quest?.onPlayersChanged();

    // Появился новый игрок: один раз сообщаем ему свою актуальную позицию
    // (в Presence записана только позиция на момент входа). Это заменяет периодическую рассылку.
    if (newcomer) {
      this.flushPosition(true);
      this.quest?.broadcastFullStateIfNeeded();
    }
  }

  private kick(reason: RoomLeaveReason): void {
    if (!this.active) return;
    this.active = false;
    this.emit('kicked', reason);
  }

  // ---------------------------------------------------------------- позиции

  private handlePosition(raw: unknown): void {
    const msg = parsePosition(raw);
    if (!msg || msg.id === this.self.id) return;
    const player = this.players.get(msg.id);
    if (!player) return; // о нём ещё не пришёл Presence — стартовая позиция возьмётся оттуда
    player.x = msg.x;
    player.y = msg.y;
    player.updatedAt = Date.now();
    this.emit('position', { id: msg.id, x: msg.x, y: msg.y });
  }

  /**
   * Отправляет текущую позицию. После последней отправки запускается одна «страховочная»
   * повторная отправка (на случай потери пакета): она нужна только после остановки игрока
   * и не повторяется, пока он стоит.
   */
  private flushPosition(isSettle = false): void {
    if (this.status !== 'connected' || !this.channel) return;
    if (this.flushTimer !== null) clearTimeout(this.flushTimer);
    this.flushTimer = null;
    const x = Math.round(this.self.x);
    const y = Math.round(this.self.y);
    this.lastSent = { x, y };
    this.lastSentAt = performance.now();
    const message: PositionMessage = { id: this.self.id, x, y, t: Date.now() };
    void this.channel.send({ type: 'broadcast', event: 'pos', payload: message });

    if (isSettle) return;
    if (this.settleTimer !== null) clearTimeout(this.settleTimer);
    this.settleTimer = setTimeout(() => {
      this.settleTimer = null;
      if (Math.round(this.self.x) === this.lastSent.x && Math.round(this.self.y) === this.lastSent.y) {
        this.flushPosition(true);
      }
    }, SETTLE_RESEND_MS);
  }

  // ---------------------------------------------------------------- вспомогательное

  private setStatus(status: ConnectionStatus): void {
    if (this.status === status) return;
    this.status = status;
    this.self.connected = status === 'connected';
    this.emit('status', status);
  }

  private waitForSync(predicate: () => boolean, timeoutMs: number): Promise<boolean> {
    if (predicate()) return Promise.resolve(true);
    return new Promise((resolve) => {
      const done = (ok: boolean): void => {
        clearTimeout(timer);
        this.syncCheckers.delete(check);
        resolve(ok);
      };
      const check = (): void => {
        if (predicate()) done(true);
      };
      const timer = setTimeout(() => done(predicate()), timeoutMs);
      this.syncCheckers.add(check);
    });
  }

  private readonly onOnline = (): void => {
    if (this.status !== 'connected') this.rebuildNow();
  };

  private readonly onVisibility = (): void => {
    if (document.visibilityState !== 'visible' || !this.active) return;
    const now = performance.now();
    if (now - this.lastWake < 300) return;
    this.lastWake = now;
    if (this.channel?.state !== REALTIME_CHANNEL_STATES.joined || !this.client.realtime.isConnected()) this.rebuildNow();
    else this.refreshActiveQuest();
  };

  private refreshActiveQuest(): void {
    const quest = this.castleQuest ?? this.mazeQuest ?? this.templeQuest ?? this.jungleQuest;
    if (quest) void quest.refresh().catch(() => undefined);
    else {
      this.quest?.broadcastFullStateIfNeeded();
      this.quest?.requestFullState();
    }
  }

  private defaultQuestState() {
    return createInitialQuestState(3, this.roomCode);
  }

  private initQuestSync(saved?: IslandQuestState): void {
    this.destroyQuestSync();
    this.quest = new IslandQuestSync(
      this.self,
      this.roomCode,
      () => this.getPlayers(),
      (event) => this.sendGameEventRaw(event),
    );
    if (saved) this.quest.ingestSync({ state: saved });
    this.questOff = this.quest.on('questState', (state) => {
      this.rememberIslandState(state);
      // Квест джунглей нужен только во второй локации. Не создаём лишние RPC и
      // Postgres Realtime-канал, пока команда находится на острове с ключами.
      if (state.locationId === 2 && !this.entryLocation) this.initJungleQuestSync();
      this.emit('questState', state);
    });
    const initial = this.quest.getState();
    this.rememberIslandState(initial);
    if (initial.locationId === 2 && !this.entryLocation) this.initJungleQuestSync();
    this.emit('questState', initial);
  }

  private get islandSnapshotKey(): string {
    return `coopquest.island:${this.roomCode}:${this.self.id}`;
  }

  private readIslandSnapshot(): { state?: IslandQuestState; color?: number } | null {
    try {
      const saved = sessionStorage.getItem(this.islandSnapshotKey);
      return saved ? JSON.parse(saved) : null;
    } catch { return null; }
  }

  private rememberIslandState(state: IslandQuestState): void {
    try { sessionStorage.setItem(this.islandSnapshotKey, JSON.stringify({ state, color: this.self.color })); }
    catch { /* Состояние также приходит от участников комнаты. */ }
  }

  private initJungleQuestSync(): void {
    if (this.jungleQuest) return;
    const sync = new JungleQuestSync(this.client, this.roomCode);
    this.jungleQuest = sync;
    this.jungleOff = sync.on('jungleState', (state) => this.emit('jungleState', state));
    void sync.start().then(() => {
      if (this.jungleQuest === sync) this.emit('jungleState', sync.getState());
    }).catch(() => undefined);
  }

  private async destroyJungleQuestSync(): Promise<void> {
    this.jungleOff?.();
    this.jungleOff = null;
    const sync = this.jungleQuest;
    this.jungleQuest = null;
    if (sync) await sync.destroy();
  }

  private async destroyTempleQuestSync(): Promise<void> {
    this.templeOff?.(); this.templeOff = null;
    const sync = this.templeQuest;
    this.templeQuest = null; this.templeStarting = null;
    if (sync) await sync.destroy();
  }

  private destroyQuestSync(): void {
    this.questOff?.();
    this.questOff = null;
    this.quest = null;
  }

  private startBackgroundWork(): void {
    window.addEventListener('online', this.onOnline);
    document.addEventListener('visibilitychange', this.onVisibility);
    window.addEventListener('pageshow', this.onVisibility);
  }

  private stopBackgroundWork(): void {
    window.removeEventListener('online', this.onOnline);
    document.removeEventListener('visibilitychange', this.onVisibility);
    window.removeEventListener('pageshow', this.onVisibility);
    if (this.settleTimer !== null) clearTimeout(this.settleTimer);
    if (this.flushTimer !== null) clearTimeout(this.flushTimer);
    this.settleTimer = null;
    this.flushTimer = null;
  }
}
