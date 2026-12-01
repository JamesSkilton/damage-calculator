import { useEffect, useState } from 'react';
import { runtimeConfig } from '../config/runtimeConfig';
import { ACTIVE_RUN_CHANGED_EVENT, getActiveTarget } from './activeRun';
import { createNuzlockeClient } from './httpClient';
import type { RunInventoryItem } from './types';

// The bag of the run currently being tracked; undefined when no run is active.
export function useActiveInventory(): RunInventoryItem[] | undefined {
  const [inventory, setInventory] = useState<RunInventoryItem[]>();

  useEffect(() => {
    if (!runtimeConfig.presetApiUrl) return undefined;
    const client = createNuzlockeClient(runtimeConfig.presetApiUrl);
    let cancelled = false;
    const load = async () => {
      const target = getActiveTarget();
      if (!target) {
        setInventory(undefined);
        return;
      }
      try {
        const run = await client.getRun(target.ownerCode, target.runId);
        if (!cancelled) setInventory(run.inventory);
      } catch {
        if (!cancelled) setInventory(undefined);
      }
    };
    void load();
    window.addEventListener(ACTIVE_RUN_CHANGED_EVENT, load);
    return () => {
      cancelled = true;
      window.removeEventListener(ACTIVE_RUN_CHANGED_EVENT, load);
    };
  }, []);

  return inventory;
}
