// Served only on the standalone comparison page, under its own script nonce.
export const comparisonScript = `
(() => {
  const rows = document.getElementById('comparison-rows');
  const status = document.getElementById('comparison-status');
  const show = document.getElementById('comparison-show');
  const endpoint = new URL(location.href);
  let current;
  let next;
  let timeout;
  const unavailable = 'Couldn’t verify sharing. Check access and try again.';
  const off = 'Sharing is off or the link has expired.';

  function clear(message) {
    current?.abort();
    current = undefined;
    clearTimeout(next);
    clearTimeout(timeout);
    rows.replaceChildren();
    status.textContent = message;
    show.disabled = false;
  }

  async function request(format, operation) {
    const url = new URL(endpoint);
    url.searchParams.set('format', format);
    timeout = setTimeout(() => {
      if (current === operation) clear(unavailable);
    }, 5000);
    try {
      const response = await fetch(url, {
        credentials: 'same-origin',
        cache: 'no-store',
        signal: operation.signal,
      });
      if (!response.ok) throw new Error('Comparison unavailable');
      return await response.json();
    } finally {
      // An aborted fetch may still settle after a new request has started.
      if (current === operation) clearTimeout(timeout);
    }
  }

  async function permitted(operation) {
    const permission = await request('permission', operation);
    if (current !== operation) return false;
    if (permission.active === true) return true;
    clear(permission.active === false ? off : unavailable);
    return false;
  }

  function monitor(operation) {
    if (current !== operation) return;
    next = setTimeout(async () => {
      if (current !== operation) return;
      try {
        if (await permitted(operation)) monitor(operation);
      } catch {
        if (current === operation) clear(unavailable);
      }
    }, 10000);
  }

  async function open() {
    if (document.hidden || current) return;
    const operation = new AbortController();
    current = operation;
    show.disabled = true;
    status.textContent = 'Checking sharing…';
    try {
      const result = await request('card', operation);
      if (current !== operation) return;
      if (result.visibility === 'off') return clear(off);
      if (result.visibility !== 'busy' || result.comparison !== 'work' || !Array.isArray(result.rows))
        return clear(unavailable);
      if (!(await permitted(operation)) || current !== operation) return;
      if (document.hidden) return hide();
      const clock = typeof result.timeZone === 'string'
        ? new Intl.DateTimeFormat('en-US', {
            timeZone: result.timeZone, month: 'short', day: 'numeric',
            hour: 'numeric', minute: '2-digit', timeZoneName: 'short',
          })
        : null;
      const items = result.rows.map(({ start, end }) => {
        if (typeof start !== 'string' || typeof end !== 'string' ||
            !Number.isFinite(Date.parse(start)) || Date.parse(start) >= Date.parse(end) ||
            !Number.isFinite(Date.parse(end)))
          throw new Error('Unavailable comparison interval');
        const item = document.createElement('li');
        const display = (value) => clock ? clock.format(new Date(value)) : value;
        item.textContent = display(start) + ' to ' + display(end);
        return item;
      });
      rows.replaceChildren(...items);
      status.textContent = items.length
        ? 'Work and the shared calendar both show busy. Confirm whether you need coverage for these times.'
        : 'No overlapping Work and shared busy times were found.';
      monitor(operation);
    } catch {
      if (current === operation) clear(unavailable);
    }
  }

  const hide = () => clear('Comparison hidden.');
  window.addEventListener('pagehide', hide);
  window.addEventListener('pageshow', (event) => { if (event.persisted) hide(); });
  document.addEventListener('visibilitychange', () => { if (document.hidden) hide(); });
  show.addEventListener('click', open);
  void open();
})();
`;
