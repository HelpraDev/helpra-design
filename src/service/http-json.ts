import type { ServerResponse } from 'node:http';
import { DesignError } from '../contracts/design-error.js';
import { failure, statusFor } from './results.js';

export function sendJson(response: ServerResponse, status: number, value: unknown, maximumBytes?: number): void {
  let json = JSON.stringify(value);
  if (maximumBytes && Buffer.byteLength(json) > maximumBytes) {
    status = statusFor('resource_limit');
    json = JSON.stringify(failure(new DesignError('resource_limit', 'Operation response exceeds its byte limit.')));
  }
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  response.end(json);
}
