// Shared by the matrix and final campaign. A failed check never submits a transaction.
export function healthProblems(reply, expectedMode = 'real', service) {
  if (!['real', 'mock'].includes(expectedMode)) throw new Error('Invalid expected health mode');
  const problems = [];
  const data = reply.json?.data;
  if (reply.status !== 200) problems.push(`HTTP ${reply.status}`);
  if (data?.mode !== expectedMode) problems.push(`mode=${data?.mode}; expected=${expectedMode}`);
  if (service && data?.service !== service) problems.push(`service=${data?.service}; expected=${service}`);
  if (expectedMode === 'mock' && reply.json?.meta?.mode !== 'mock') problems.push('missing mock marker');
  const dependencies = Object.entries(data?.dependencies ?? {});
  if (expectedMode === 'real' && !dependencies.length) problems.push('missing dependencies');
  if (expectedMode === 'real') for (const [name, value] of dependencies) {
    if (value?.status !== 'UP') problems.push(`${name}=${value?.status}`);
  }
  return problems;
}
