import type { ImageBatchState, Work } from '../shared/types';

interface WorkSelectionInput {
  jobId: string;
  works: readonly Work[];
  activeId?: string | null;
  batch?: ImageBatchState | null;
}

export function selectCurrentWork({
  jobId,
  works,
  activeId = null,
  batch = null,
}: WorkSelectionInput): Work | null {
  const initial = works.find((work) => work.id === jobId) ?? null;
  if (!batch || (initial && initial.metadata?.batchId !== batch.batchId)) {
    return initial;
  }

  const batchWorks = works
    .filter((work) => work.metadata?.batchId === batch.batchId)
    .sort((left, right) =>
      (left.metadata?.batchIndex ?? 0) - (right.metadata?.batchIndex ?? 0)
    );
  const active = batchWorks.find((work) => work.id === activeId);
  const failed = batchWorks.find((work) => work.id === batch.failedWorkId);
  const current = batchWorks.find(
    (work) => work.metadata?.batchIndex === batch.current,
  );
  const completed = batchWorks.filter((work) => work.status === 'done');
  const lastCompleted = completed[completed.length - 1];

  if (batch.status === 'running') {
    return active ?? current ?? failed ?? initial;
  }
  if (batch.status === 'failed') {
    return failed ?? current ?? active ?? initial;
  }
  if (batch.status === 'done') {
    return (current?.status === 'done' ? current : undefined) ??
      lastCompleted ?? current ?? active ?? failed ?? initial;
  }
  return current ?? active ?? failed ?? lastCompleted ?? initial;
}
