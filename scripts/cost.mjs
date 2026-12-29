// What a job costs at Cloudflare's list prices, before the amounts included in Workers Paid.
import { INSTANCE } from '../worker/instance.ts';

/** https://developers.cloudflare.com/workers-ai/platform/pricing/ */
const USD_PER_NEURON = 0.011 / 1000;
// USD per second: https://developers.cloudflare.com/containers/pricing/ and .../durable-objects/platform/pricing/
const MEMORY = (INSTANCE.memoryMib / 1024) * 0.0000025;
const DISK = (INSTANCE.diskMb / 1000) * 0.00000007;
const CONTROLLER = 0.128 * 0.0000125; // the Durable Object that runs the container
/** Billed as used, which is not measured: this takes it as fully used, so it is the most it can be. */
const PROCESSOR = INSTANCE.vcpu * 0.00002;
const ON = MEMORY + DISK + CONTROLLER;
const WORKING = ON + PROCESSOR;

/** Each container has its own time, so its jobs are looked at apart. */
const byHost = (jobs) => [...Map.groupBy(jobs, (j) => j.host).values()];

/**
 * Seconds of a container that belong to each job, by id. Jobs that run at the
 * same time in one container share it, so each second is divided among them.
 */
export const shares = (jobs) => new Map(byHost(jobs).flatMap((own) => [...sharesOfOne(own)]));

function sharesOfOne(jobs) {
  const seconds = new Map(jobs.map((j) => [j.id, 0]));
  const events = jobs.flatMap((j) => [{ t: j.at - j.ms, id: j.id, start: true }, { t: j.at, id: j.id, start: false }]).sort((a, b) => a.t - b.t);
  const active = new Set();
  let last = 0;
  for (const { t, id, start } of events) {
    for (const other of active) seconds.set(other, seconds.get(other) + (t - last) / 1000 / active.size);
    last = t;
    if (start) active.add(id);
    else active.delete(id);
  }
  return seconds;
}

/** Seconds that containers were on without a job: after each job one stays for `idleMs`, unless another comes. */
export const idleSeconds = (jobs, idleMs, now) => byHost(jobs).reduce((sum, own) => sum + idleOfOne(own, idleMs, now), 0);

function idleOfOne(jobs, idleMs, now) {
  let idle = 0;
  let busyUntil = null;
  for (const { at, ms } of [...jobs].sort((a, b) => a.at - a.ms - (b.at - b.ms))) {
    if (busyUntil !== null) idle += Math.min(Math.max(at - ms - busyUntil, 0), idleMs);
    busyUntil = Math.max(busyUntil ?? 0, at);
  }
  if (busyUntil !== null) idle += Math.min(Math.max(now - busyUntil, 0), idleMs);
  return idle / 1000;
}

/** Adds `ai`, `container` and `total` in USD to jobs with `neurons`. Pass every job that ran at the same time too. */
export function withCost(jobs) {
  const seconds = shares(jobs);
  return jobs.map((j) => {
    const ai = (j.neurons ?? 0) * USD_PER_NEURON;
    const container = seconds.get(j.id) * WORKING;
    return { ...j, ai, container, total: ai + container };
  });
}

export const idleCost = (seconds) => seconds * ON;
export const aiCost = (neurons) => neurons * USD_PER_NEURON;
