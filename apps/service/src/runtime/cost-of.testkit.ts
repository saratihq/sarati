/**
 * What `many` costs in CPU time, in `ms` and in `times` what `few` does, each by its cheapest round, so what a busy machine or
 * another thread adds to a round doesn't count. What slows both alike shows in `ms` alone. Ends once `times` is under `enough`.
 */
export function costOf(few: () => void, many: () => void, enough: number): { times: number; ms: number } {
  const cost = (work: () => void): number => {
    const before = process.cpuUsage();
    work();
    const { user, system } = process.cpuUsage(before);
    return user + system;
  };
  let [least, most] = [Infinity, Infinity];
  // The first rounds also pay for compiling the code, `few` before `many`.
  for (let round = 1; round <= 3 || (round <= 8 && most / least >= enough); round++) {
    least = Math.max(1, Math.min(least, cost(few)));
    most = Math.min(most, cost(many));
  }
  return { times: most / least, ms: most / 1000 };
}
