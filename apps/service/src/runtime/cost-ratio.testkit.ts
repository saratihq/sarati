/** How many times the CPU time of `few` it takes to do `many`, each by its cheapest round, so what a busy machine or another thread adds to a round doesn't count. Ends once that is under `enough`. */
export function costRatio(few: () => void, many: () => void, enough: number): number {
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
  return most / least;
}
