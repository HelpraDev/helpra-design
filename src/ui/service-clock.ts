import { submissionClockAhead, submissionClockDetails } from '../contracts/comment-submission.js';

interface Reception {
  at: number;
  order: number;
}

export class ServiceClock {
  private order = 0;
  private sample?: { time: number; received: Reception };

  receive(): Reception {
    return { at: performance.now(), order: ++this.order };
  }

  observeHeaders(response: Response, received: Reception): void {
    if (!response.ok || !response.headers.get('Cache-Control')?.includes('no-store')) return;
    const date = response.headers.get('Date');
    if (date) this.record(Date.parse(date), received);
  }

  observeError(status: number, received: Reception, error: { code: string; details?: unknown }): void {
    if (status !== 400 || error.code !== submissionClockAhead) return;
    const advisory = submissionClockDetails(error.details);
    if (advisory) this.record(advisory.serverTime, received);
  }

  private record(time: number, received: Reception): void {
    if (!Number.isFinite(time)) return;
    const previous = this.sample?.received;
    if (previous && (received.at < previous.at || received.at === previous.at && received.order < previous.order)) return;
    this.sample = { time, received };
  }

  get time(): number | undefined {
    return this.sample && this.sample.time + Math.floor(performance.now() - this.sample.received.at);
  }
}
