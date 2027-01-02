/** What `record` itself holds under a step's id, which can be the name of something every object has, such as `constructor`. */
export const own = <T>(record: Readonly<Record<string, T>>, id: string): T | undefined => (Object.hasOwn(record, id) ? record[id] : undefined);
