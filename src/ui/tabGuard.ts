/**
 * One tab at a time writes the save.
 *
 * localStorage reaches every tab in one global order of writes, but late. A
 * tab's own write wins in its own view over older writes still on their way
 * to it, and it still gets their `storage` events. So, for writes to one key,
 * a tab can tell from its view whether a write came before or after its own:
 * if the view still shows its own value, the write was older. That is why
 * claims and releases share one key, `owner`:
 *
 * - `C|claim`: a tab wants the save, or owns it.
 * - `R|claim|to|time`: the owner holding `claim` wrote its progress and let
 *   go. `to` is the claim it saw waiting (its own if none).
 * - `Q|claim|to|time`: a tab that never held the save steps aside. Nobody
 *   held unsaved progress, so whoever is newest waits out a short pause and
 *   takes the save, unless an older release's rightful taker shows up first.
 *
 * Opening the game claims the save. If the last owner let go to nobody, the
 * save is free (after a short pause if that was a moment ago, in case a claim
 * it didn't see is on its way). Otherwise this tab waits, and never writes,
 * until a release lands after its claim. That release comes after the owner's
 * final save in every tab's order, so the newest claimant, reading it, already
 * sees that save: it starts over from it if it is newer, else carries on.
 *
 * If the owner never answers (it crashed, or the browser froze it), the
 * waiting tab asks the player. Continuing there is an explicit choice: if the
 * old tab answers after all, this tab writes its own state back.
 *
 * An owner that finds a newer save nobody handed it holds its writes. If no
 * release explains it, something outside this protocol is writing (an older
 * build of the game), and this tab stops rather than fight it.
 */

export interface KV {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem?(key: string): void;
}

/**
 * Web storage, or a stand-in that lasts until the page closes where the
 * browser refuses it (a sandboxed frame, blocked site data).
 */
export function openStorage(get: () => KV): { kv: KV; persistent: boolean } {
  try {
    const kv = get();
    const probe = 'line-rate-probe';
    kv.setItem(probe, '1');
    kv.removeItem?.(probe);
    return { kv, persistent: true };
  } catch {
    const m = new Map<string, string>();
    return { kv: { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => void m.set(k, v) }, persistent: false };
  }
}

export interface GuardKeys {
  save: string;
  owner: string;
  /** In per-tab session storage: what the last page in this tab was owed, for the next one. */
  token: string;
}

export interface GuardHooks {
  /** Write this tab's progress now: if it has unsaved changes, or always with `force`. */
  flush(force: boolean): void;
  /** Another tab owns the save: stop and say so. */
  stale(): void;
  /** The save holds newer progress handed over by another tab: start over from it. */
  adopt(): void;
  /** This tab owns the save: carry on. */
  ready(): void;
  /** The tab that owned the save has not answered: ask the player. */
  waiting(): void;
}

export type Role = 'owner' | 'waiting' | 'stale' | 'leaving';

/** How long to wait for an owner before asking the player, or to explain a newer save. */
export const WAIT_MS = 1500;
/** How long a fresh release to nobody waits for a claim it may not have seen. */
export const QUIET_MS = 500;

type Rec = { kind: 'C'; claim: string } | { kind: 'R' | 'Q'; claim: string; to: string; at: number };

function parse(v: string | null): Rec | null {
  const p = (v ?? '').split('|');
  if (p[0] === 'C' && p[1]) return { kind: 'C', claim: p[1] };
  if ((p[0] === 'R' || p[0] === 'Q') && p[1]) return { kind: p[0], claim: p[1], to: p[2] || p[1], at: Number(p[3]) || 0 };
  return null;
}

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
  role: Role = 'waiting';
  /** `savedAt` of the save this tab last loaded or wrote. */
  known = 0;
  /** Waiting out a short pause, rather than for a live owner. */
  private quiet = false;
  private waits = 0;
  /** Nonzero while an owner holds its writes over an unexplained newer save. */
  private held = 0;
  private holds = 0;
  /** The player chose this tab over a hand-off that hadn't come: it wins over a late one. */
  private chosen = false;
  /** This tab's newest claim. */
  private mine = '';
  private claims = 0;

  constructor(
    private kv: KV,
    private session: KV,
    private keys: GuardKeys,
    private hooks: GuardHooks,
    readonly id = Math.random().toString(36).slice(2, 10),
    private now: () => number = Date.now,
    private schedule: (fn: () => void, ms: number) => void = (fn, ms) => void setTimeout(fn, ms),
  ) {}

  /** After loading the save: claim it. */
  start(savedAt: number): void {
    this.known = savedAt;
    const token = this.get(this.session, this.keys.token) ?? '';
    if (token) this.set(this.session, this.keys.token, '');
    const [how, claim] = token.split(':');
    const v = this.view();
    if (how === 'handed' && claim && v?.kind === 'C') {
      // The last page in this tab was handed the save and reloaded to take it.
      this.mine = claim;
      if (v.claim === claim) return this.resolve();
      // A newer tab claimed it meanwhile: pass it on.
      this.role = 'owner';
      return this.letGo(v.claim, 'stale');
    }
    if (how === 'waiting' && claim && v?.kind === 'R' && v.to === claim) {
      // The last page in this tab was waiting, and the save was released to
      // it. Unless a newer claim the releaser hadn't seen takes it first.
      this.claim();
      return this.wait(QUIET_MS);
    }
    this.enter();
  }

  /** "Play here" in a stopped tab: claim the save back. */
  reclaim(): void {
    if (this.role === 'stale') this.enter();
  }

  /** The player chose to continue here without the other tab's hand-off. */
  continueHere(): void {
    if (this.role !== 'waiting') return;
    this.resolve();
    if ((this.role as Role) === 'owner') this.chosen = true;
  }

  /** The page is going away (pagehide). */
  leave(): void {
    if (this.role === 'owner') this.letGo(this.mine, 'leaving');
    else if (this.role === 'waiting') {
      if (this.quiet) this.stepAside(this.mine);
      else this.set(this.session, this.keys.token, `waiting:${this.mine}`);
      this.role = 'leaving';
    }
  }

  /** May this tab write its save now? */
  canWrite(): boolean {
    if (this.role !== 'owner' || this.held) return false;
    if (this.storedAt() > this.known) {
      this.hold();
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

  /** A `storage` event from another tab. Only its key matters: decisions read the view. */
  event(key: string | null): void {
    if (this.role === 'stale' || this.role === 'leaving') return;
    if (key === this.keys.save) {
      if (this.role !== 'owner' || this.storedAt() <= this.known) return;
      if (this.chosen) this.overwrite();
      else this.hold();
      return;
    }
    if (key !== this.keys.owner && key !== null) return;
    const v = this.view();
    if (v?.kind === 'C' && v.claim === this.mine) return; // older than our claim
    if (v?.kind === 'C') {
      // A newer claim. The owner hands over. A waiting tab steps aside, and if
      // it was only waiting out a release, says so: nobody else will.
      if (this.role === 'owner') this.letGo(v.claim, 'stale');
      else {
        if (this.quiet) this.stepAside(v.claim);
        this.goStale();
      }
      return;
    }
    if (v?.kind === 'Q') {
      // Someone who never held the save stepped aside after our claim.
      if (this.role === 'waiting') this.wait(QUIET_MS);
      return;
    }
    // A release after our claim (or the key was cleared).
    if (this.role === 'waiting') return this.resolve();
    // We own the save, yet another owner let go: two tabs both found it free.
    const newer = this.storedAt() > this.known;
    if (newer && !this.chosen) return this.resolve();
    if (newer) this.overwrite();
    this.chosen = false;
    this.claim();
  }

  private enter(): void {
    const v = this.view();
    this.claim();
    if (!v) return this.resolve();
    if (v.kind === 'Q' || (v.kind === 'R' && v.to === v.claim)) {
      // Nobody holds unsaved progress: free, once any claim we haven't seen has had time to land.
      const left = QUIET_MS - (this.now() - v.at);
      if (left <= 0) return this.resolve();
      return this.wait(Math.min(left, QUIET_MS));
    }
    this.wait(0);
  }

  /** Take the save: hold the newest claim, and start over from the save if it moved on. */
  private resolve(): void {
    const v = this.view();
    if (!(v?.kind === 'C' && v.claim === this.mine)) this.claim();
    this.quiet = false;
    this.held = 0;
    if (this.storedAt() > this.known) {
      this.role = 'leaving';
      this.chosen = false;
      this.set(this.session, this.keys.token, `handed:${this.mine}`);
      this.hooks.adopt();
      return;
    }
    this.role = 'owner';
    this.hooks.ready();
  }

  private claim(): void {
    this.mine = `${this.id}.${++this.claims}`;
    this.set(this.kv, this.keys.owner, `C|${this.mine}`);
  }

  private release(to: string): void {
    this.set(this.kv, this.keys.owner, `R|${this.mine}|${to}|${this.now()}`);
  }

  private stepAside(to: string): void {
    this.set(this.kv, this.keys.owner, `Q|${this.mine}|${to}|${this.now()}`);
  }

  /** Wait for the owner, or (`quiet` > 0) that long for a claim we haven't seen. */
  private wait(quiet: number): void {
    this.role = 'waiting';
    this.quiet = quiet > 0;
    const n = ++this.waits;
    this.schedule(
      () => {
        if (this.role !== 'waiting' || this.waits !== n) return;
        if (this.quiet) this.resolve();
        else this.hooks.waiting();
      },
      quiet || WAIT_MS,
    );
  }

  /** Put this tab's state back over a save the player chose to drop. */
  private overwrite(): void {
    this.known = this.storedAt();
    this.held = 0;
    this.hooks.flush(true);
  }

  /** Write unsaved progress, then release the save to the claim `to`. */
  private letGo(to: string, next: 'stale' | 'leaving'): void {
    this.hooks.flush(false);
    this.release(to);
    if (next === 'stale') this.goStale();
    else this.role = 'leaving';
  }

  private hold(): void {
    if (this.held) return;
    const n = (this.held = ++this.holds);
    this.schedule(() => {
      if (this.held !== n || this.role !== 'owner') return;
      // Nothing explained it: let go without writing, and stop.
      this.release(this.mine);
      this.goStale();
    }, WAIT_MS);
  }

  private goStale(): void {
    this.role = 'stale';
    this.quiet = false;
    this.held = 0;
    this.chosen = false;
    this.hooks.stale();
  }

  private view(): Rec | null {
    return parse(this.get(this.kv, this.keys.owner));
  }

  private storedAt(): number {
    return storedSavedAt(this.get(this.kv, this.keys.save));
  }

  private get(kv: KV, key: string): string | null {
    try {
      return kv.getItem(key);
    } catch {
      return null;
    }
  }

  private set(kv: KV, key: string, value: string): void {
    try {
      kv.setItem(key, value);
    } catch {
      /* full or refused: nothing more to do here */
    }
  }
}
