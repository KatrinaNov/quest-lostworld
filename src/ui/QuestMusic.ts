import musicUrl from '../audio/quest-theme.mp3';

const MUSIC_PREFERENCE = 'coop-quest-music';

export class QuestMusic {
  private enabled = true;
  private audio: HTMLAudioElement | null = null;
  private starting = false;

  constructor(private readonly button: HTMLButtonElement) {
    try {
      this.enabled = localStorage.getItem(MUSIC_PREFERENCE) !== 'off';
    } catch {
      // The control still works in browsers where storage is unavailable.
    }
    this.updateButton();
    button.addEventListener('click', this.toggle);
    window.addEventListener('click', this.playAfterInteraction, true);
    window.addEventListener('keydown', this.playAfterInteraction, true);
    window.addEventListener('pageshow', this.syncPlayback);
    window.addEventListener('pagehide', this.pause);
    document.addEventListener('visibilitychange', this.syncPlayback);
    this.syncPlayback();
  }

  destroy(): void {
    this.button.removeEventListener('click', this.toggle);
    window.removeEventListener('click', this.playAfterInteraction, true);
    window.removeEventListener('keydown', this.playAfterInteraction, true);
    window.removeEventListener('pageshow', this.syncPlayback);
    window.removeEventListener('pagehide', this.pause);
    document.removeEventListener('visibilitychange', this.syncPlayback);
    const audio = this.audio;
    if (audio) {
      audio.pause();
      audio.removeAttribute('src');
      audio.load();
      this.audio = null;
    }
  }

  private readonly toggle = (): void => {
    this.enabled = !this.enabled;
    try {
      localStorage.setItem(MUSIC_PREFERENCE, this.enabled ? 'on' : 'off');
    } catch {
      // The current session keeps the selected setting.
    }
    this.updateButton();
    this.syncPlayback();
  };

  private updateButton(): void {
    this.button.setAttribute('aria-pressed', String(this.enabled));
    this.button.title = this.enabled ? 'Выключить музыку' : 'Включить музыку';
  }

  private readonly playAfterInteraction = (event: Event): void => {
    if (event.target instanceof Node && this.button.contains(event.target)) return;
    this.syncPlayback();
  };

  private readonly pause = (): void => { this.audio?.pause(); };

  private readonly syncPlayback = (): void => {
    if (!this.enabled || document.hidden) {
      this.pause();
      return;
    }
    if (this.starting || this.audio?.paused === false) return;
    if (!this.audio) {
      this.audio = new Audio(musicUrl);
      this.audio.loop = true;
      this.audio.volume = 0.55;
    }
    this.starting = true;
    void this.audio.play().catch(() => {
      // Retry after an interaction when the browser blocks autoplay.
    }).finally(() => { this.starting = false; });
  };
}
