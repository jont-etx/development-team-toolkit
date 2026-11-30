// Plans offers from a scheduling snapshot. Callers validate evidence and commit the winner under the queue transaction.
export function planRoutes(jobs, openSlots) {
  const byId = new Map(jobs.map((job) => [job.id, job]));
  if (byId.size !== jobs.length) throw new Error('Duplicate routing job ID.');

  const visited = new Set();
  const visiting = new Set();
  const ordered = [];
  function visit(job) {
    if (visiting.has(job.id)) throw new Error('Routing dependency cycle.');
    if (visited.has(job.id)) return;
    visiting.add(job.id);
    for (const id of job.dependsOn) {
      const prerequisite = byId.get(id);
      if (prerequisite) visit(prerequisite);
    }
    visiting.delete(job.id);
    visited.add(job.id);
    ordered.push(job);
  }
  for (const job of jobs) visit(job);

  const waiting = new Map();
  for (const job of ordered) {
    if (job.state !== 'queued') continue;
    for (const id of job.dependsOn) {
      const prerequisite = byId.get(id);
      if (!prerequisite) waiting.set(job.id, 'prerequisite-missing');
      else if (['failed', 'cancelled'].includes(prerequisite.state)) waiting.set(job.id, 'prerequisite-failed');
      else if (prerequisite.state === 'released') waiting.set(job.id, 'prerequisite-unverified');
      else if (prerequisite.state !== 'verified') {
        const upstream = waiting.get(id);
        if (upstream && upstream !== 'prerequisite-pending') waiting.set(job.id, upstream);
        else {
          if (!waiting.has(job.id)) waiting.set(job.id, 'prerequisite-pending');
          continue;
        }
      } else continue;
      break;
    }
  }

  const priority = new Set();
  for (const job of ordered.reverse()) {
    if (job.state !== 'queued' || !(job.approvedCritical || priority.has(job.id))) continue;
    priority.add(job.id);
    if (waiting.get(job.id) !== 'prerequisite-pending') continue;
    for (const id of job.dependsOn) {
      if (byId.get(id)?.state === 'queued') priority.add(id);
    }
  }
  const ready = jobs.filter((job) => job.state === 'queued' && !waiting.has(job.id))
    .sort((a, b) => Number(priority.has(b.id)) - Number(priority.has(a.id)) || a.sequence - b.sequence);
  const slots = new Set(openSlots);
  const owners = new Map();
  const assignments = new Map();
  function offer(job, seen) {
    // Prefer a free route before trying to move another job's uncommitted offer.
    const options = job.routes.filter((route) => slots.has(route) && !seen.has(route));
    const free = options.find((route) => !owners.has(route));
    if (free !== undefined) {
      owners.set(free, job);
      assignments.set(job.id, free);
      return true;
    }
    for (const route of options) {
      if (seen.has(route)) continue;
      seen.add(route);
      if (offer(owners.get(route), seen)) {
        owners.set(route, job);
        assignments.set(job.id, route);
        return true;
      }
    }
    return false;
  }
  for (const job of ready) {
    if (!offer(job, new Set())) waiting.set(job.id, job.routes.length ? 'capacity' : 'no-eligible-route');
  }
  return { assignments, waiting };
}