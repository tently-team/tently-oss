import { describe, expect, it, vi } from 'vitest';
import { JobInterruptedError } from './job-timeout.js';
import { isReportable, reportJobFailures } from './report-failures.js';

describe('reportJobFailures', () => {
  it('reports a failure with the queue, org and job id, then rethrows it', async () => {
    const report = vi.fn();
    const boom = new Error('clone failed');
    const handler = reportJobFailures(
      'review-pr',
      async () => {
        throw boom;
      },
      report,
    );
    await expect(handler({ id: 'job-1', data: { orgId: 'org-1' } })).rejects.toBe(boom);
    expect(report).toHaveBeenCalledWith(boom, {
      tags: { job: 'review-pr', org_id: 'org-1' },
      extra: { jobId: 'job-1' },
    });
  });

  it('leaves out the org tag when the job has no orgId', async () => {
    const report = vi.fn();
    const handler = reportJobFailures(
      'index-repo',
      async () => {
        throw new Error('x');
      },
      report,
    );
    await expect(handler({ id: 'job-2', data: {} })).rejects.toThrow('x');
    expect(report.mock.calls[0]?.[1]).toEqual({
      tags: { job: 'index-repo' },
      extra: { jobId: 'job-2' },
    });
  });

  it('skips deliberate retry signals but still rethrows them', async () => {
    const report = vi.fn();
    const interrupted = new JobInterruptedError('review-pr');
    const handler = reportJobFailures(
      'review-pr',
      async () => {
        throw interrupted;
      },
      report,
    );
    await expect(handler({ id: 'job-3', data: {} })).rejects.toBe(interrupted);
    expect(report).not.toHaveBeenCalled();
  });

  it('reports nothing when the handler succeeds', async () => {
    const report = vi.fn();
    const handler = reportJobFailures('mention', async () => undefined, report);
    await handler({ id: 'job-4', data: {} });
    expect(report).not.toHaveBeenCalled();
  });
});

describe('isReportable', () => {
  it('treats a shutdown interrupt as a retry signal, not a fault', () => {
    const err = Object.assign(new Error('interrupted'), { name: 'JobInterruptedError' });
    expect(isReportable(err)).toBe(false);
    expect(isReportable(new Error('real'))).toBe(true);
    expect(isReportable('a string')).toBe(true);
  });
});
