import runAndBunRoutes from './runAndBunRoutes.txt?raw';

export const gameTemplates = [
  {
    name: 'Run & Bun',
    generation: 9,
    routes: runAndBunRoutes.trim(),
  },
] as const;
