const ports = [3101, 3102, 3103, 3104];
for (const port of ports) {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(8000) });
    const text = await response.text();
    console.log(`== ${port} == HTTP ${response.status} ${text}`);
  } catch (error) {
    console.log(`== ${port} == ERR ${error?.cause?.code ?? error?.name}: ${error?.message}`);
  }
}
