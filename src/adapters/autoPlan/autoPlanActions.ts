let idCounter = 0;

export const nextId = (prefix: string) => `${prefix}-auto-${++idCounter}`;
