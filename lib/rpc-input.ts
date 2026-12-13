// bb refuses a server call whose input holds `undefined`, so a field with no
// value has to be left out.

export const set = <T extends object>(input: T): T =>
  Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined)) as T;
