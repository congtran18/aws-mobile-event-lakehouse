import { describe, expect, it } from 'vitest';
import { type DailyCount, findLoss } from '../src/reconcile.js';

const day = (app_id: string, dt: string, count: number): DailyCount => ({ app_id, dt, count });

describe('findLoss', () => {
  it('reports nothing when the lake holds exactly what was accepted', () => {
    const accepted = [day('bible_widget', '2026-12-01', 1_000)];
    expect(findLoss(accepted, [day('bible_widget', '2026-12-01', 1_000)])).toEqual([]);
  });

  it('does not report a surplus in the lake, which is a retry duplicate and not a loss', () => {
    const accepted = [day('bible_widget', '2026-12-01', 1_000)];
    expect(findLoss(accepted, [day('bible_widget', '2026-12-01', 1_040)])).toEqual([]);
  });

  it('reports a shortfall above the threshold, with the lost count and ratio', () => {
    const accepted = [day('bible_widget', '2026-12-01', 1_000)];
    expect(findLoss(accepted, [day('bible_widget', '2026-12-01', 950)])).toEqual([
      {
        app_id: 'bible_widget',
        dt: '2026-12-01',
        accepted: 1_000,
        landed: 950,
        lost: 50,
        lossRatio: 0.05,
      },
    ]);
  });

  it('stays quiet for a shortfall at or below the threshold', () => {
    // 0.1% of 10,000 is 10 events. A loss of 10 is at the limit and is not reported.
    const accepted = [day('bible_widget', '2026-12-01', 10_000)];
    expect(findLoss(accepted, [day('bible_widget', '2026-12-01', 9_990)])).toEqual([]);
    expect(findLoss(accepted, [day('bible_widget', '2026-12-01', 9_989)])).toHaveLength(1);
  });

  it('treats a missing partition as a total loss of that day', () => {
    const accepted = [day('bible_widget', '2026-12-01', 500)];
    const [finding] = findLoss(accepted, []);
    expect(finding?.landed).toBe(0);
    expect(finding?.lossRatio).toBe(1);
  });

  it('sorts findings by app and day so the report is stable', () => {
    const accepted = [
      day('zeta_app', '2026-12-02', 100),
      day('alpha_app', '2026-12-03', 100),
      day('alpha_app', '2026-12-01', 100),
    ];
    const findings = findLoss(accepted, []);
    expect(findings.map((f) => `${f.app_id} ${f.dt}`)).toEqual([
      'alpha_app 2026-12-01',
      'alpha_app 2026-12-03',
      'zeta_app 2026-12-02',
    ]);
  });

  it('honours a caller-supplied threshold', () => {
    const accepted = [day('bible_widget', '2026-12-01', 1_000)];
    expect(findLoss(accepted, [day('bible_widget', '2026-12-01', 990)], 0)).toHaveLength(1);
    expect(findLoss(accepted, [day('bible_widget', '2026-12-01', 990)], 0.05)).toEqual([]);
  });

  it('rejects a negative or fractional count instead of comparing it', () => {
    expect(() => findLoss([day('a_app', '2026-12-01', -1)], [])).toThrow(RangeError);
    expect(() => findLoss([day('a_app', '2026-12-01', 1.5)], [])).toThrow(RangeError);
    expect(() => findLoss([], [day('a_app', '2026-12-01', -5)])).toThrow(RangeError);
  });

  it('refuses two rows for the same app and day, so counts are never added up silently', () => {
    const accepted = [day('a_app', '2026-12-01', 10), day('a_app', '2026-12-01', 10)];
    expect(() => findLoss(accepted, [])).toThrow(/two rows/);
  });

  it('hides a loss behind retry duplicates when landed is a raw row count, so landed must count distinct event_ids', () => {
    // 100 events were accepted and 10 never landed. 10 retried events landed twice, so the raw row count is 100.
    const accepted = [{ app_id: 'bible_widget', dt: '2026-12-01', count: 100 }];
    const rawRows = [{ app_id: 'bible_widget', dt: '2026-12-01', count: 100 }];
    const distinctIds = [{ app_id: 'bible_widget', dt: '2026-12-01', count: 90 }];

    expect(findLoss(accepted, rawRows)).toEqual([]);
    expect(findLoss(accepted, distinctIds)).toEqual([
      {
        app_id: 'bible_widget',
        dt: '2026-12-01',
        accepted: 100,
        landed: 90,
        lost: 10,
        lossRatio: 0.1,
      },
    ]);
  });

  it('rejects a threshold outside 0 to 1', () => {
    expect(() => findLoss([], [], -0.1)).toThrow(RangeError);
    expect(() => findLoss([], [], 1.5)).toThrow(RangeError);
    expect(() => findLoss([], [], Number.NaN)).toThrow(RangeError);
  });
});
