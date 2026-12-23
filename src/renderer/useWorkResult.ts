import { useEffect, useState } from 'react';
import type { Work } from '../shared/types';
import { selectCurrentWork } from './work-selection';

export function useWorkResult(jobId: string | null): Work | null {
  const [work, setWork] = useState<Work | null>(null);

  useEffect(() => {
    if (jobId === null) {
      setWork(null);
      return;
    }

    let active = true;
    let timer: number | null = null;
    const read = async (): Promise<void> => {
      try {
        const works = await window.smo.works.list();
        if (!active) return;
        const initial = works.find((candidate) => candidate.id === jobId) ?? null;
        const batchId = initial?.metadata?.batchId;
        const jobState = typeof batchId === 'string'
          ? await window.smo.jobs.getState()
          : null;
        if (!active) return;
        const batch = jobState?.batch !== undefined && jobState.batch.batchId === batchId
          ? jobState.batch
          : null;
        const confirmedWorks = batch !== null && batch.status !== 'running'
          ? await window.smo.works.list()
          : works;
        if (!active) return;
        const current = selectCurrentWork({
          jobId,
          works: confirmedWorks,
          activeId: jobState?.activeId,
          batch,
        });
        setWork(current);
        if (
          batch?.status !== 'running' &&
          (current?.status === 'done' || current?.status === 'failed')
        ) {
          return;
        }
      } catch {
        // Keep retrying transient repository reads without replacing the result.
      }
      if (active) timer = window.setTimeout(read, 500);
    };

    setWork(null);
    void read();
    return () => {
      active = false;
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [jobId]);

  return work;
}
