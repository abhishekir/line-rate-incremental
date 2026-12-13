/**
 * One tab at a time writes the save.
 *
 * Opening the game claims the save (writes the owner key). The tab that owned
 * it sees the claim through a `storage` event, writes its latest state once
 * and stops: it never saves again. The new tab, if that hand-off save is newer
 * than what it loaded, starts over from it. A stale tab can take the save back
 * ("Play here"), which runs the same hand-off the other way.
 *
 * As a second line of defence, a tab never writes over a save newer than the
 * one it last loaded or wrote.
 */

export interface KV {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface GuardHooks {
  /** Write this tab's state now (we are handing the save over). */
  flush(): void;
  /** This tab no longer owns the save: stop and say so. */
  stale(): void;
  /** Another tab just handed us a newer save: start over from it. */
  newer(): void;
}

/** How long after claiming a newer save counts as the hand-off. */
const HANDOFF_MS = 3000;

/** The `savedAt` of a stored save, or 0. */
export function storedSavedAt(raw: string | null): number {
  if (!raw) return 0;
  try {
    const v = JSON.parse(raw)?.savedAt;
    return typeof v === 'number' ? v : 0;
  } catch {
    return 0;
  }
}

export class TabGuard {
  stale = false;
  /** `savedAt` of the save this tab last loaded or wrote. */
  known = 0;
  private claimedAt = -Infinity;

  constructor(
    private kv: KV,
    private keys: { save: string; owner: string },
    private hooks: GuardHooks,
    readonly id = Math.random().toString(36).slice(2, 10),
    private now: () => number = Date.now,
  ) {}

  /** After loading: remember what was loaded and claim the save. */
  start(savedAt: number): void {
    this.known = savedAt;
    this.claim();
  }

  claim(): void {
    this.claimedAt = this.now();
    try {
      this.kv.setItem(this.keys.owner, `${this.id}:${this.claimedAt}`);
    } catch {
      /* storage unavailable: nothing to coordinate */
    }
  }

  /** May this tab write its save now? */
  canWrite(): boolean {
    if (this.stale) return false;
    let stored = 0;
    try {
      stored = storedSavedAt(this.kv.getItem(this.keys.save));
    } catch {
      return true;
    }
    if (stored > this.known) {
      // Someone saved newer progress without us hearing about it.
      this.goStale();
      return false;
    }
    return true;
  }

  /** A `savedAt` for the next write, later than anything this tab has seen. */
  nextSavedAt(): number {
    return Math.max(this.now(), this.known + 1);
  }

  wrote(savedAt: number): void {
    this.known = savedAt;
  }

  /** A `storage` event from another tab. */
  event(key: string | null, value: string | null): void {
    if (this.stale) return;
    if (key === this.keys.owner && value && !value.startsWith(`${this.id}:`)) {
      // Another tab took over: hand it our latest state, then stop.
      this.hooks.flush();
      this.goStale();
    } else if (key === this.keys.save && storedSavedAt(value) > this.known) {
      // Right after claiming this is the hand-off; any other time, a tab we
      // can't coordinate with (say, an older version of the game) is saving.
      if (this.now() - this.claimedAt < HANDOFF_MS) this.hooks.newer();
      else this.goStale();
    }
  }

  private goStale(): void {
    if (this.stale) return;
    this.stale = true;
    this.hooks.stale();
  }
}
