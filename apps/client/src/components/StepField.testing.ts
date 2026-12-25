/** Finds a step's field by its visible words, required or not, for `getByLabelText`. */
export const fieldNamed = (words: string): RegExp => new RegExp(`^${words}( \\*)?$`);
