const timers = new WeakMap();
let lastMessage = '';

function report(button, ok) {
  const tip = button.nextElementSibling;
  clearTimeout(timers.get(button));
  button.removeAttribute('data-copied');
  button.removeAttribute('data-failed');

  let message = ok ? 'Copied' : 'Copy failed';
  if (message === lastMessage) message += '\u00A0';
  lastMessage = message;

  if (tip) tip.textContent = '';
  void button.offsetWidth;
  button.setAttribute(ok ? 'data-copied' : 'data-failed', '');
  button.textContent = ok ? 'Copied' : 'Failed';
  requestAnimationFrame(() => {
    if (tip) tip.textContent = message;
  });

  timers.set(
    button,
    setTimeout(() => {
      button.removeAttribute('data-copied');
      button.removeAttribute('data-failed');
      button.textContent = 'Copy';
      if (tip) tip.textContent = '';
    }, 2000),
  );
}

async function copy(button, target) {
  const text = target.matches('input, textarea') ? target.value : target.innerText.trim();
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
    report(button, true);
  } catch {
    report(button, false);
  }
}

document.addEventListener(
  'command',
  event => {
    if (event.command === '--copy' && event.source && event.target) {
      copy(event.source, event.target);
    }
  },
  true,
);

if (!('CommandEvent' in window)) {
  document.addEventListener('click', event => {
    if (event.defaultPrevented) return;
    const button = event.target instanceof Element ? event.target.closest('button[command="--copy"]') : null;
    if (!button) return;
    const targetId = button.getAttribute('commandfor');
    const target = targetId ? document.getElementById(targetId) : null;
    if (target) copy(button, target);
  });
}
