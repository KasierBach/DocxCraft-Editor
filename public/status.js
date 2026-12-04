async function checkStatus(path, id, label, success) {
  const result = document.getElementById(id);
  try {
    const response = await fetch(path, { cache: 'no-store', signal: AbortSignal.timeout(5000) });
    result.dataset.state = response.ok ? 'ok' : 'error';
    result.textContent = `${label}: ${response.ok ? success : 'unavailable'}`;
  } catch {
    result.dataset.state = 'error';
    result.textContent = `${label}: unreachable`;
  }
}

void checkStatus('/api/health', 'health', 'API', 'running');
void checkStatus('/api/ready', 'ready', 'Document storage', 'ready');
