import { useEffect, useState } from 'react';
import { X } from 'lucide-react';
import type { ImageBatchState, Work, WorkStatus } from '../shared/types';
import { errorMessage, readWorkExecution, readWorkProgress, WORK_STATUS_TEXT } from './ui';
import { selectCurrentWork } from './work-selection';
import { WorkProgressBar } from './WorkProgressBar';

const POLL_INTERVAL_MS = 400;

interface JobSnapshot {
  jobId: string;
  work: Work | null;
  batch: ImageBatchState | null;
  refreshError: string | null;
}

const BATCH_STATUS_TEXT: Record<ImageBatchState['status'], string> = {
  running: '批次生成中',
  done: '批次已完成',
  failed: '批次失败',
  cancelled: '批次已取消',
};

export function StatusBadge({ status }: { status: WorkStatus }) {
  return <span className={`status-badge status-${status}`}>{WORK_STATUS_TEXT[status]}</span>;
}

export function JobStatus({
  jobId,
  active = true,
  allowCancel = false,
}: {
  jobId: string | null;
  active?: boolean;
  allowCancel?: boolean;
}) {
  const [snapshot, setSnapshot] = useState<JobSnapshot | null>(null);
  const [cancelError, setCancelError] = useState<string | null>(null);
  const [canceling, setCanceling] = useState(false);

  useEffect(() => {
    if (jobId === null || !active) {
      return;
    }
    let mounted = true;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const refresh = async (): Promise<void> => {
      let work: Work | null = null;
      try {
        const works = await window.smo.works.list();
        if (!mounted) {
          return;
        }
        const initialWork = works.find((candidate) => candidate.id === jobId) ?? null;
        const batchId = initialWork?.metadata?.batchId;
        const jobState = typeof batchId === 'string'
          ? await window.smo.jobs.getState()
          : null;
        if (!mounted) {
          return;
        }
        const batch = jobState?.batch !== undefined && jobState.batch.batchId === batchId
          ? jobState.batch
          : null;
        const confirmedWorks = batch !== null && batch.status !== 'running'
          ? await window.smo.works.list()
          : works;
        if (!mounted) {
          return;
        }
        work = selectCurrentWork({
          jobId,
          works: confirmedWorks,
          activeId: jobState?.activeId,
          batch,
        });
        setSnapshot({ jobId, work, batch, refreshError: null });
        if (
          mounted && (
            (work?.status !== 'done' && work?.status !== 'failed') ||
            batch?.status === 'running'
          )
        ) {
          timer = setTimeout(() => void refresh(), POLL_INTERVAL_MS);
        }
      } catch (error) {
        if (!mounted) {
          return;
        }
        setSnapshot((current) => ({
          jobId,
          work: current?.jobId === jobId ? current.work : null,
          batch: current?.jobId === jobId ? current.batch : null,
          refreshError: errorMessage(error),
        }));
        timer = setTimeout(() => void refresh(), POLL_INTERVAL_MS);
      }
    };

    void refresh();
    return () => {
      mounted = false;
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    };
  }, [active, jobId]);

  if (jobId === null) {
    return null;
  }
  const current = snapshot?.jobId === jobId ? snapshot : null;
  const status = current?.work?.status ?? 'pending';
  const batch = current?.batch ?? null;
  const displayWorkId = current?.work?.id ?? jobId;

  const cancel = async (): Promise<void> => {
    setCanceling(true);
    setCancelError(null);
    try {
      await window.smo.jobs.cancel(jobId);
    } catch (error) {
      setCancelError(errorMessage(error));
    } finally {
      setCanceling(false);
    }
  };

  return (
    <section className="job-status" aria-live="polite" aria-label="任务状态">
      <div className="job-summary">
        <div>
          <span className="field-caption">任务 ID</span>
          <code>{displayWorkId}</code>
        </div>
        <StatusBadge status={status} />
      </div>
      <WorkProgressBar
        status={status}
        progress={readWorkProgress(current?.work)}
        execution={readWorkExecution(current?.work)}
        createdAt={current?.work?.createdAt}
        label={`生成进度 ${displayWorkId}`}
      />
      {batch && (
        <div
          className={`image-batch-progress image-batch-${batch.status}`}
          role="status"
          aria-label="当前批次进度"
        >
          <span>第 {batch.current} / {batch.total} 张</span>
          <span>{BATCH_STATUS_TEXT[batch.status]} · 已完成 {batch.completed} 张</span>
        </div>
      )}
      {current?.work?.error && <p className="form-error" role="alert">{current.work.error}</p>}
      {current?.refreshError && (
        <p className="form-error" role="alert">状态更新失败：{current.refreshError}</p>
      )}
      {cancelError && <p className="form-error" role="alert">取消失败：{cancelError}</p>}
      {allowCancel && (
        status === 'pending' || status === 'running' || batch?.status === 'running'
      ) && (
        <button className="button button-secondary" type="button" onClick={() => void cancel()} disabled={canceling}>
          <X size={16} aria-hidden="true" />
          {canceling ? '正在取消…' : '取消当前任务'}
        </button>
      )}
    </section>
  );
}
