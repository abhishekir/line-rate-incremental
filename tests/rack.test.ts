import { describe, expect, it } from 'vitest';
import { K } from '../src/core';
import { roles, scaleUpSize, scaleUpSwitches } from '../src/ui/rackView';

describe('scale-up racks (drawn only)', () => {
  it('start as 8-GPU servers and double every third accelerator up to a pod', () => {
    expect(scaleUpSize(0)).toBe(8);
    expect(scaleUpSize(2)).toBe(8);
    expect(scaleUpSize(3)).toBe(16);
    expect(scaleUpSize(21)).toBe(1024);
    expect(scaleUpSize(40)).toBe(1024);
  });

  it('line up with leaves and pods', () => {
    const leaf = K.fabric[2].portsPerSwitch;
    const pod = K.upper[0].childPorts;
    for (let a = 0; a <= 30; a++) {
      const n = scaleUpSize(a);
      expect(n % leaf === 0 || leaf % n === 0).toBe(true);
      expect(pod % n).toBe(0);
      expect(scaleUpSwitches(n)).toBeGreaterThanOrEqual(2);
    }
  });

  it('assign serving GPUs to the end of a leaf, idle last', () => {
    expect(roles(6, 3, 1, false)).toEqual(['train', 'train', 'train', 'serve', 'serve', 'idle']);
    expect(roles(4, 3, 0, true)).toEqual(['train', 'prefill', 'serve', 'serve']);
  });
});
