let idCounter = 0;
let idNamespace = '';

export function setAutoPlanActionIdNamespace(namespace: string): void {
  idNamespace = namespace;
}

export const nextId = (prefix: string) =>
  `${prefix}${idNamespace ? `-${idNamespace}` : ''}-auto-${++idCounter}`;
