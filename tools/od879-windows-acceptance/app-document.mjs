import { setTimeout as sleep } from 'node:timers/promises';

// CDP lists pending navigation targets before the committed document and the
// private Host API are usable. A target URL is not a renderer readiness signal.
export async function waitForAppDocument(evaluate, {
  timeoutMs = 30_000, delay = sleep, now = Date.now, log = () => {},
} = {}) {
  const end = now() + timeoutMs;
  let last, signature;
  do {
    try {
      last = await evaluate(`(async () => {
        const result = { protocol: location.protocol, host: location.hostname, ready: document.readyState };
        if (result.protocol !== 'opendirector:' || result.host !== 'app' || result.ready !== 'complete')
          return {...result, state: 'document-not-committed'};
        try { void localStorage.length; }
        catch (error) { return {...result, state: 'storage-unavailable', error: error.name}; }
        try {
          const response = await fetch('/api/creation/projects', {
            headers: { 'X-OpenDirector-Request': '1' }, signal: AbortSignal.timeout(1800), cache: 'no-store',
          });
          if (!response.ok) return {...result, state: 'host-http', status: response.status};
          const body = await response.json();
          return {...result, state: Array.isArray(body.projects) ? 'ready' : 'host-response-invalid'};
        } catch (error) { return {...result, state: 'host-unavailable', error: error.name}; }
      })()`);
    } catch (error) {
      if (!/execution context|cannot find context|inspected target navigated/i.test(error.message)) throw error;
      last = {state: 'renderer-context-replaced'};
    }
    const label = JSON.stringify(last);
    if (label !== signature) log('Renderer readiness: ' + label);
    signature = label;
    if (last?.state === 'ready') return last;
    if (now() < end) await delay(180);
  } while (now() < end);
  throw new Error('Installed renderer/Host not ready; last state: ' + JSON.stringify(last));
}


