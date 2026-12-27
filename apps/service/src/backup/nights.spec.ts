import type { StoredVersion } from './backup-storage';
import { enoughOf, folderOf, nightsIn, smallUntil, spare, spent } from './nights';

const OWN = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const at = (day: number): Date => new Date(Date.UTC(2027, 0, day, 3, 0, 5));
const days = (from: number, to: number): number[] =>
  Array.from({ length: to - from + 1 }, (_, i) => from + i);

const version = (key: string, size: number, over: Partial<StoredVersion> = {}): StoredVersion => ({
  key,
  versionId: '1',
  size,
  storedAt: at(1),
  latest: true,
  deleteMarker: false,
  ...over,
});

function night(day: number, size = 1_000, snapshots = 3, install = OWN): StoredVersion[] {
  const folder = folderOf(install, at(day));
  return [
    version(`${folder}/config`, 0),
    version(`${folder}/data/ab/abcd`, size),
    ...Array.from({ length: snapshots }, (_, i) => version(`${folder}/snapshots/${String(i).repeat(64)}`, 0)),
  ];
}

const dates = (nights: { startedAt: Date }[]): number[] => nights.map((n) => n.startedAt.getUTCDate());

describe('which nights count and which go', () => {
  it('lists the nights of every install, newest first, and leaves anything else in the bucket alone', () => {
    const versions = [...night(1), ...night(2, 1_000, 3, OTHER), version('notes/readme.txt', 9), ...night(3)];
    const nights = nightsIn(versions, at(4));
    expect(dates(nights)).toEqual([3, 2, 1]);
    expect(nights.map((n) => n.install)).toEqual([OWN, OTHER, OWN]);
    expect(nights[0]).toMatchObject({ bytes: 1_000, complete: true, small: false });
  });

  it.each([
    ['with two of its three snapshots', night(1, 1_000, 2)],
    ['whose third snapshot is hidden', night(1).map((v, i) => (i === 4 ? { ...v, latest: false } : v))],
    [
      'whose third snapshot is a delete marker',
      night(1).map((v, i) => (i === 4 ? { ...v, deleteMarker: true } : v)),
    ],
    [
      'with something else under snapshots/',
      [...night(1, 1_000, 2), version(`${folderOf(OWN, at(1))}/snapshots/x`, 0)],
    ],
  ])('takes a night %s for a broken-off one', (_, versions) => {
    const nights = nightsIn(versions, at(2));
    expect(nights[0]!.complete).toBe(false);
    expect(spent(nights)).toEqual(nights);
  });

  it('keeps the newest seven complete nights', () => {
    const nights = nightsIn([...days(1, 9).flatMap((d) => night(d)), ...night(10, 1_000, 1)], at(10));
    expect(dates(spent(nights))).toEqual([10, 2, 1]);
  });

  it('keeps seven small nights beside the seven normal ones', () => {
    const versions = [...days(1, 7).flatMap((d) => night(d)), ...days(8, 16).flatMap((d) => night(d, 99))];
    const nights = nightsIn(versions, at(16));
    expect(dates(nights.filter((n) => n.small))).toEqual([16, 15, 14, 13, 12, 11, 10, 9, 8]);
    expect(dates(spent(nights))).toEqual([9, 8]);
    expect(smallUntil(nights)).toEqual(at(37));
  });

  it('counts small nights as normal once the newest normal night is more than 30 days old, so the large ones go', () => {
    const versions = [...days(1, 7).flatMap((d) => night(d)), ...days(31, 37).flatMap((d) => night(d, 99))];
    expect(spent(nightsIn(versions, at(37)))).toEqual([]);
    const later = nightsIn([...versions, ...night(38, 99)], at(38));
    expect(later.some((n) => n.small)).toBe(false);
    expect(dates(spent(later))).toEqual([31, 7, 6, 5, 4, 3, 2, 1]);
  });

  it('takes a tenth of the largest for normal, and a night before the first large one too', () => {
    const nights = nightsIn([...night(1, 10), ...night(2, 1_000), ...night(3, 100)], at(3));
    expect(nights.map((n) => n.small)).toEqual([false, false, false]);
  });

  it('measures a night against its own install’s alone', () => {
    const nights = nightsIn([...night(1, 1_000_000, 3, OTHER), ...night(2)], at(2));
    expect(nights.map((n) => n.small)).toEqual([false, false]);
  });

  it('frees room with as few nights as do, the youngest of them first, and with none when all are too few', () => {
    const nights = spare(
      nightsIn(
        days(1, 7).flatMap((d) => night(d)),
        at(7),
      ),
    );
    expect(dates(nights)).toEqual([1, 2, 3, 4, 5]);
    expect(dates(enoughOf(nights, 2_500)!)).toEqual([3, 2, 1]);
    expect(dates(enoughOf(nights, 1_000)!)).toEqual([1]);
    expect(enoughOf(nights, 5_001)).toBeNull();
  });

  it('makes room with small nights first, then the oldest, never with the newest two of either size', () => {
    const versions = [...days(1, 5).flatMap((d) => night(d)), ...days(6, 9).flatMap((d) => night(d, 99))];
    expect(dates(spare(nightsIn(versions, at(9))))).toEqual([6, 7, 1, 2, 3]);
  });
});
