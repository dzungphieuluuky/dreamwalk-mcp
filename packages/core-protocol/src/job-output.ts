import type { JobOutput } from './schemas/builtin-tools';

export function formatJobStart(id: string, state: string, cursor: number): string {
  return `Started background job ${id} (state: ${state}, cursor: ${cursor}). Use dreamwalk.job to read output or cancel.`;
}

export function formatJobOutput(job: JobOutput): string {
  const state = job.canceled === false && job.state === 'running' ? 'cancellation pending' : job.state;
  const prefix = `[job ${job.job_id} · ${state}`;
  const exit = job.exitCode != null ? ` · exit ${job.exitCode}` : job.signal ? ` · ${job.signal}` : '';
  const reason = job.errorClass && job.errorClass !== 'ok' ? ` · ${job.errorClass}` : '';
  if (job.canceled !== undefined) return `${prefix}${exit}${reason}]`;
  const header = `${prefix}${exit}${reason} · cursor ${job.nextCursor}${job.hasMore ? ' · more' : ''}${job.truncated ? ' · truncated' : ''}]`;
  let body = '';
  let prevStream: 'stdout' | 'stderr' | undefined;
  for (const r of job.records ?? []) {
    if (!r.text) continue;
    if (r.stream === 'stderr' && prevStream !== 'stderr') {
      if (body && !body.endsWith('\n')) body += '\n';
      body += '[stderr] ';
    }
    body += r.text;
    prevStream = r.stream;
  }
  return body ? header + '\n' + body : header;
}
