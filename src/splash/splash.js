/* Splash / reconnect overlay controller. Plain DOM, no framework. */
// NOTE: `window.shell` is defined by the preload bridge; a top-level `const shell`
// would collide with that global property and break the whole script.
const root = document.getElementById('shell');
const stage = document.getElementById('stage');
const detail = document.getElementById('detail');
const actions = document.getElementById('actions');
const meta = document.getElementById('meta');
const retryButton = document.getElementById('retry');
const logsButton = document.getElementById('logs');
const authorizeForm = document.getElementById('authorize');
const tokenInput = document.getElementById('token-url');
const authorizeError = document.getElementById('authorize-error');
const authorizeSubmit = document.getElementById('authorize-submit');

function render(status) {
  if (!status) return;
  root.dataset.state = status.state;
  stage.textContent = status.message;
  if (status.detail) {
    detail.hidden = false;
    detail.textContent = status.detail;
  } else {
    detail.hidden = true;
    detail.textContent = '';
  }
  actions.hidden = status.state !== 'ERROR';
  // Only an expired session can be repaired with a pasted URL; a collision or a
  // missing runtime must not look like a sign-in problem (issue #58).
  const needsSignIn = status.state === 'ERROR' && status.authRequired === true;
  authorizeForm.hidden = !needsSignIn;
  // The 440x320 splash has no room for the ordinary spacing plus a form; compact
  // the gaps only while the form is shown.
  root.dataset.auth = needsSignIn ? 'yes' : 'no';
  const parts = [status.distro, `port ${status.port}`];
  if (status.attempt > 0) parts.push(`attempt ${status.attempt}/${status.maxAttempts}`);
  meta.textContent = parts.join(' · ');
}

retryButton.addEventListener('click', () => {
  retryButton.disabled = true;
  window.shell?.retry().finally(() => {
    retryButton.disabled = false;
  });
});

authorizeForm.addEventListener('submit', (event) => {
  event.preventDefault();
  const value = tokenInput.value.trim();
  if (value === '') return;
  authorizeSubmit.disabled = true;
  authorizeError.hidden = true;
  window.shell
    ?.authorizeExternal(value)
    .then(() => {
      tokenInput.value = '';
    })
    .catch((error) => {
      authorizeError.hidden = false;
      authorizeError.textContent = error instanceof Error ? error.message : String(error);
    })
    .finally(() => {
      authorizeSubmit.disabled = false;
    });
});

logsButton.addEventListener('click', () => {
  window.shell?.openLogs();
});

window.shell?.onStatus(render);
window.shell?.requestStatus().then(render).catch(() => undefined);
